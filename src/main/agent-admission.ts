import { execFile } from 'node:child_process';
import nodePath from 'node:path';
import { promisify } from 'node:util';
import type { AgentInfo, SessionSummary } from '../shared/session.js';
import { getConfig } from './config.js';
import { MAX_MESSAGE_CHARS, noteAgentContextTokens, onAgentsReset, persistCriticalSwarmNow, stageSpawn, markStagedWorkerWorktree, swarmStateForCaller, type Caller, type SpawnInput } from './agents.js';
import { logWarn } from './logger.js';
import { getSessionProject } from './projects.js';
import { setWorkspaceFor, workspaceForAgent, workspaceForChat } from './workspace.js';
import { findSessionByConversation, getSession, peekCachedSessionSummary } from './session/store.js';
import { isGitRepository } from './toolchain.js';
import { allocWorkerWorkspace, prepareWorkerWorkspaceSource, validateWorkerWorkspaceLease, WorkerWorktreeError, type WorkerWorktreeLease, type WorkerWorkspace } from './worktrees/index.js';

const execFileAsync = promisify(execFile);
const WORKER_GIT_SNAPSHOT_MAX = 64;
const WORKER_GIT_STATUS_TIMEOUT_MS = 1_500;
const WORKER_GIT_STATUS_MAX_BUFFER = 256 * 1024;
const WORKER_DIRTY_NOTICE_MAX_PATHS = 8;

const workerGitPorcelainByAgentKey = new Map<string, { cwd: string; entries: Map<string, string> }>();
const inFlightPorcelainByCwd = new Map<string, Promise<Map<string, string> | null>>();

function workerSnapshotKey(info: Pick<AgentInfo, 'id' | 'runId' | 'workerAllocationRunId' | 'conversationId'>): string {
  if (info.workerAllocationRunId) return `${info.workerAllocationRunId}\0${info.id}`;
  if (info.conversationId) return `conv:${info.conversationId}`;
  return `${info.runId ?? 'run'}\0${info.id}`;
}

async function readGitPorcelainEntries(cwd: string): Promise<Map<string, string> | null> {
  if (!cwd) return null;
  const cacheKey = nodePath.resolve(cwd);
  const existing = inFlightPorcelainByCwd.get(cacheKey);
  if (existing) return existing;
  const flight = (async (): Promise<Map<string, string> | null> => {
    try {
      if (!isGitRepository(cwd)) return null;
      const { stdout } = await execFileAsync(
        'git',
        ['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall'],
        { cwd, timeout: WORKER_GIT_STATUS_TIMEOUT_MS, windowsHide: true, maxBuffer: WORKER_GIT_STATUS_MAX_BUFFER, encoding: 'utf8' }
      );
      const entries = new Map<string, string>();
      for (const line of String(stdout ?? '').split(/\r?\n/)) {
        if (line.length < 4) continue;
        const rest = line.slice(3).trim();
        if (!rest) continue;
        const arrow = rest.indexOf(' -> ');
        const relPath = arrow >= 0 ? rest.slice(arrow + 4) : rest;
        if (relPath) entries.set(relPath, line);
      }
      return entries;
    } catch {
      return null;
    }
  })().finally(() => {
    if (inFlightPorcelainByCwd.get(cacheKey) === flight) inFlightPorcelainByCwd.delete(cacheKey);
  });
  inFlightPorcelainByCwd.set(cacheKey, flight);
  return flight;
}

async function resolveWorkerGitCwd(info: AgentInfo): Promise<string | null> {
  const direct = workspaceForAgent(info.workerAllocationRunId ?? info.runId, info.id, info.conversationId)?.real ?? null;
  if (direct) return direct;
  const primeCwd = info.primeConversationId ? workspaceForChat(info.primeConversationId)?.real ?? null : null;
  if (primeCwd) return primeCwd;
  const convId = info.conversationId ?? info.primeConversationId ?? null;
  if (!convId) return null;
  const summary = await findSessionByConversation(convId, { requireUnique: true }).catch(() => null);
  if (!summary) return null;
  return (await getSessionProject(summary.id).catch(() => null))?.real ?? null;
}

const SLEEPING_WORKER_MEASURE_CACHE_MAX = 256;
const sleepingWorkerMeasureCache = new Map<string, { sleptAt: number; summary: SessionSummary }>();
onAgentsReset(() => {
  sleepingWorkerMeasureCache.clear();
});

export function resetSleepingWorkerMeasureCacheForTest(): void {
  sleepingWorkerMeasureCache.clear();
}

export function resetWorkerGitSnapshotsForTest(): void {
  workerGitPorcelainByAgentKey.clear();
  inFlightPorcelainByCwd.clear();
  sleepingWorkerMeasureCache.clear();
}

/** Capture a sleeping worker's `git status --porcelain` baseline right after `finish` commits. */
export async function captureWorkerGitPorcelainSnapshot(info: AgentInfo): Promise<void> {
  if (info.role !== 'worker' || info.state !== 'sleeping') return;
  try {
    const cwd = await resolveWorkerGitCwd(info);
    if (!cwd) return;
    const entries = await readGitPorcelainEntries(cwd);
    if (!entries) return;
    const key = workerSnapshotKey(info);
    if (workerGitPorcelainByAgentKey.has(key)) {
      workerGitPorcelainByAgentKey.delete(key);
    } else if (workerGitPorcelainByAgentKey.size >= WORKER_GIT_SNAPSHOT_MAX) {
      const oldest = workerGitPorcelainByAgentKey.keys().next().value;
      if (oldest !== undefined) workerGitPorcelainByAgentKey.delete(oldest);
    }
    workerGitPorcelainByAgentKey.set(key, { cwd, entries });
  } catch {
    // Advisory freshness hint only; never block worker completion.
  }
}

function diffPorcelainPaths(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] {
  const changed: string[] = [];
  for (const [relPath, line] of after) {
    if (before.get(relPath) !== line) changed.push(relPath);
  }
  for (const relPath of before.keys()) {
    if (!after.has(relPath)) changed.push(relPath);
  }
  changed.sort();
  return changed;
}

/** Append a bounded dirty-worktree notice to messages waking sleeping workers whose repo status shifted.
 * Call `commit()` only after the broker mutation is durably accepted so rejected sends keep the snapshot. */
export async function prepareDirtyWorktreeNotices<T extends { to: string; text: string; label?: string }>(
  caller: Caller,
  items: readonly T[]
): Promise<{ items: T[]; commit(): void }> {
  if (workerGitPorcelainByAgentKey.size === 0 || items.length === 0) {
    return { items: [...items], commit: () => {} };
  }
  let agents: AgentInfo[];
  try {
    agents = swarmStateForCaller(caller).agents;
  } catch {
    return { items: [...items], commit: () => {} };
  }
  const byId = new Map<string, AgentInfo>();
  for (const info of agents) {
    if (info.role === 'worker' && info.state === 'sleeping') byId.set(info.id, info);
  }
  if (byId.size === 0) return { items: [...items], commit: () => {} };

  const consumedKeys = new Set<string>();
  const noticeByKey = new Map<string, string | null>();
  const currentByCwd = new Map<string, Promise<Map<string, string> | null>>();
  const out: T[] = [];
  for (const item of items) {
    const targetId = item.to.trim();
    const info = byId.get(targetId);
    if (!info) {
      out.push(item);
      continue;
    }
    const key = workerSnapshotKey(info);
    const snapshot = workerGitPorcelainByAgentKey.get(key);
    if (!snapshot) {
      out.push(item);
      continue;
    }
    consumedKeys.add(key);
    let notice = noticeByKey.get(key);
    if (notice === undefined) {
      const cwdKey = nodePath.resolve(snapshot.cwd);
      let currentPromise = currentByCwd.get(cwdKey);
      if (!currentPromise) {
        currentPromise = readGitPorcelainEntries(snapshot.cwd);
        currentByCwd.set(cwdKey, currentPromise);
      }
      const current = await currentPromise;
      if (current) {
        const changed = diffPorcelainPaths(snapshot.entries, current);
        if (changed.length > 0) {
          const shown = changed.length > WORKER_DIRTY_NOTICE_MAX_PATHS
            ? `${changed.slice(0, WORKER_DIRTY_NOTICE_MAX_PATHS).join(', ')}, +${changed.length - WORKER_DIRTY_NOTICE_MAX_PATHS} more`
            : changed.join(', ');
          notice = `\n\n[GemForge workspace notice: files changed since your previous turn (${shown}) — re-read modified files before citing lines or editing.]`;
        } else {
          notice = null;
        }
      } else {
        notice = null;
      }
      noticeByKey.set(key, notice);
    }
    if (notice && item.text.length + notice.length <= MAX_MESSAGE_CHARS) {
      out.push({ ...item, text: `${item.text}${notice}` });
    } else {
      out.push(item);
    }
  }
  return {
    items: out,
    commit: () => {
      for (const key of consumedKeys) workerGitPorcelainByAgentKey.delete(key);
    }
  };
}

/** Convenience wrapper that prepares and immediately consumes matching dirty-worktree snapshots. */
export async function consumeDirtyWorktreeNotice<T extends { to: string; text: string; label?: string }>(
  caller: Caller,
  items: readonly T[]
): Promise<T[]> {
  const prepared = await prepareDirtyWorktreeNotices(caller, items);
  prepared.commit();
  return prepared.items;
}

/**
 * Re-measures how full each sleeping worker's chat is before status or a possible wake.
 *
 * The context ceiling is what makes a stop final, and it is measured from the app's own
 * durable session for that conversation rather than from anything a model reported. The
 * broker keeps the figure in memory and in its snapshot, but a chat that grew while this app
 * was not running, or one whose snapshot predates the measurement entirely, would otherwise
 * be woken into a conversation with no room left in it. Reading it again before a wake makes
 * the ceiling survive a crash rather than a restart quietly handing back a worker the prime
 * was already told was finished.
 */
export async function measureSleepingWorkers(
  caller: Caller,
  sessionCache?: Map<string, SessionSummary | null>
): Promise<Map<string, SessionSummary | null>> {
  const measured = sessionCache ?? new Map<string, SessionSummary | null>();
  const state = swarmStateForCaller(caller);
  if (state.agents.length === 0) return measured;
  const sleeping = state.agents.filter(
    (info): info is AgentInfo & { conversationId: string } =>
      info.role === 'worker' && info.state === 'sleeping' && Boolean(info.conversationId)
  );
  if (sleeping.length > 0) {
    const toMeasure: Array<AgentInfo & { conversationId: string }> = [];
    for (const info of sleeping) {
      const convId = info.conversationId;
      const sleptAt = info.sleptAt;
      const cached = typeof sleptAt === 'number' ? sleepingWorkerMeasureCache.get(convId) : undefined;
      const live = cached ? peekCachedSessionSummary(cached.summary.id) : null;
      const fresh = Boolean(
        cached &&
        cached.sleptAt === sleptAt &&
        live &&
        live.conversationId === convId &&
        live.updatedAt === cached.summary.updatedAt &&
        live.events === cached.summary.events &&
        live.contextTokens === cached.summary.contextTokens
      );
      if (cached && fresh) {
        measured.set(convId, cached.summary);
        noteAgentContextTokens(convId, cached.summary.contextTokens);
      } else {
        if (cached) sleepingWorkerMeasureCache.delete(convId);
        toMeasure.push(info);
      }
    }
    if (toMeasure.length > 0) {
      const results = await Promise.all(
        toMeasure.map(info =>
          findSessionByConversation(info.conversationId, { requireUnique: true })
            .then(summary => ({ ok: true as const, summary }))
            .catch(() => ({ ok: false as const, summary: null }))
        )
      );
      for (let i = 0; i < toMeasure.length; i++) {
        const info = toMeasure[i]!;
        const convId = info.conversationId;
        const result = results[i]!;
        if (result.ok) measured.set(convId, result.summary);
        if (result.summary) {
          noteAgentContextTokens(convId, result.summary.contextTokens);
          const modelSettled =
            result.summary.provider !== 'gemini' ||
            result.summary.selectedModel?.conversationId === convId;
          if (typeof info.sleptAt === 'number' && modelSettled) {
            sleepingWorkerMeasureCache.delete(convId);
            while (sleepingWorkerMeasureCache.size >= SLEEPING_WORKER_MEASURE_CACHE_MAX) {
              const oldest = sleepingWorkerMeasureCache.keys().next().value;
              if (oldest === undefined) break;
              sleepingWorkerMeasureCache.delete(oldest);
            }
            sleepingWorkerMeasureCache.set(convId, { sleptAt: info.sleptAt, summary: result.summary });
          }
        }
      }
    }
  }
  // Measurement is usually telemetry, but crossing the worker ceiling revokes durable revival
  // authority and can terminalize a parked worker. `status` also calls this helper, so there is
  // no later message/spawn acceptance barrier we can rely on: make every critical revision seen
  // through the end of measurement durable before publishing the resulting state to the model.
  try {
    if (!(await persistCriticalSwarmNow())) {
      throw new Error('the broker has no immediate durable persistence sink');
    }
  } catch (error) {
    throw new Error(
      `Worker context/revival state could not cross its durable barrier. Retry the agents call. (${error instanceof Error ? error.message : String(error)})`
    );
  }
  return measured;
}

/** Publish a staged broker mutation only after its exact revision is durable. */
export async function acceptAgentMutation(
  staged: { commit(): void | boolean; rollback(): void },
  failure: string,
  commitFailure: string = failure,
  admission?: { validate(): Promise<void>; assertCurrent(): void }
): Promise<void> {
  try {
    let durable: boolean;
    try {
      durable = await persistCriticalSwarmNow();
    } catch (error) {
      throw new Error(`${failure} (${error instanceof Error ? error.message : String(error)})`);
    }
    if (!durable) throw new Error(failure);
    // The durable write itself awaits filesystem IO. Recheck live ownership after it,
    // then check the current policy synchronously beside the broker's commit.
    if (admission) {
      await admission.validate();
      admission.assertCurrent();
    }
    if (staged.commit() === false) throw new Error(commitFailure);
  } catch (error) {
    staged.rollback();
    if (admission) {
      // A rejected admission can happen after the persistence sink successfully wrote
      // the staged topology. Publish the compensating rollback before returning the
      // rejection, otherwise an immediate restart could restore unaccepted workers.
      try {
        if (!(await persistCriticalSwarmNow())) {
          throw new Error('the broker has no immediate durable persistence sink');
        }
      } catch (rollbackError) {
        throw new Error(`Worker admission rollback could not be made durable (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)})`);
      }
    }
    throw error;
  }
}

/** Allocate and accept new workers before publishing their workspaces or opening chats. */
export async function spawnAgentWorkers(
  input: SpawnInput,
  workspace: () => Promise<WorkerWorkspace | null>,
  canIsolate: () => boolean,
  admission?: { validate(): Promise<void>; assertCurrent(): void; workspace?: WorkerWorkspace | null }
) {
  admission?.assertCurrent();
  let effectiveInput = input;
  if (!input.caller.provider) {
    const summary =
      (input.caller.sessionId ? await getSession(input.caller.sessionId).catch(() => null) : null) ??
      (input.caller.conversationId ? await findSessionByConversation(input.caller.conversationId, { requireUnique: true }).catch(() => null) : null);
    if (summary) {
      effectiveInput = { ...input, caller: { ...input.caller, provider: summary.provider } };
    }
  }
  const staged = stageSpawn(effectiveInput);
  // Newly staged admissions alone may own Git branches. A repeated spawn may show
  // existing workers in `created`, but must never reallocate their checkouts.
  const allocated: WorkerWorktreeLease[] = [];
  const admittedLeases: WorkerWorktreeLease[] = [];
  const isolationNotes: string[] = [];
  let sourceDirty = false;
  let allocationAttempted = false;
  try {
    // The Goal step reviewer (#1832) reads the step's uncommitted changes, so it never gets a checkout of its own.
    if (staged.newlyStaged && input.workers.every(worker => worker.reviewer === true)) {
      isolationNotes.push('The reviewer works in the Goal chat\'s own folder, so it sees the step\'s uncommitted changes.');
    } else if (staged.newlyStaged && getConfig().multiAgent.autoWorktrees === true) {
      // A selected Local Project is durable even before this prime has made its first
      // file call. Fetch that binding explicitly instead of relying on the cwd cache.
      const source = await workspace();
      // Unfiled chats without any selected/learned folder can still delegate ordinary
      // work. Once a source exists, a Git checkout must pass strict isolation checks.
      // A server folder (#1469) has no checkout on this computer to branch from; its path may even
      // name an unrelated local folder, so it is never inspected here.
      const onServer = !!source && getConfig().roots.some(root => root.remote &&
        (source.virtual === `/${root.name}` || source.virtual.startsWith(`/${root.name}/`)));
      if (!source) {
        isolationNotes.push('No workspace is selected; workers were spawned without isolated Git worktrees.');
      } else if (onServer) {
        isolationNotes.push('Workers in a project on a server share its folder; separate worktrees are only made for projects on this computer.');
      } else if (isGitRepository(source.real)) {
        if (!canIsolate()) {
          throw new Error('WORKTREE_PERMISSION_REQUIRED: worker isolation requires Command, Create and Edit, with Read-only disabled.');
        }
        const preparedSource = staged.newlyStagedWorkerIds.length > 0
          ? (allocationAttempted = true, await prepareWorkerWorkspaceSource(source, getConfig().roots))
          : undefined;
        for (const agentId of staged.newlyStagedWorkerIds) {
          const liveConfig = getConfig();
          if (liveConfig.multiAgent.autoWorktrees !== true) {
            throw new Error('WORKTREE_POLICY_CHANGED: automatic worker isolation was disabled during the spawn.');
          }
          if (preparedSource && !liveConfig.roots.some(root =>
            !root.remote && root.name === preparedSource.approved.root.name && root.path === preparedSource.approved.root.path)) {
            throw new Error('WORKTREE_ROOT_REVOKED: the approved workspace root changed during the spawn.');
          }
          allocationAttempted = true;
          const lease = await allocWorkerWorkspace({
            runId: staged.runId,
            agentId,
            primeWorkspace: source,
            approvedRoots: liveConfig.roots,
            preparedSource
          });
          if (lease.newlyCreated) allocated.push(lease);
          admittedLeases.push(lease);
          sourceDirty ||= lease.sourceDirty;
          markStagedWorkerWorktree(staged.runId, agentId);
        }
        if (getConfig().multiAgent.autoWorktrees !== true) {
          throw new Error('WORKTREE_POLICY_CHANGED: automatic worker isolation was disabled during the spawn.');
        }
        isolationNotes.push(`${staged.newlyStagedWorkerIds.length} newly staged worker(s) received isolated Git worktrees.`);
        if (sourceDirty) {
          isolationNotes.push('Warning: the source checkout has uncommitted changes. Workers start from the committed Git base revision, so those uncommitted changes were not copied into their worktrees.');
        }
      } else {
        isolationNotes.push('The selected workspace is not a Git repository; no worktrees were allocated.');
      }
    }
    staged.prepareDurability();
    await acceptAgentMutation(staged,
      'The worker run could not cross its durable acceptance barrier. The spawn was rolled back; retry this same request.',
      undefined,
      admittedLeases.length || admission ? {
        validate: async () => {
          await admission?.validate();
          await Promise.all(admittedLeases.map(lease => validateWorkerWorkspaceLease(lease, getConfig().roots)));
        },
        assertCurrent: () => {
          admission?.assertCurrent();
          if (!admittedLeases.length) return;
          const liveConfig = getConfig();
          if (liveConfig.multiAgent.autoWorktrees !== true) {
            throw new Error('WORKTREE_POLICY_CHANGED: automatic worker isolation was disabled during the spawn.');
          }
          for (const lease of admittedLeases) {
            if (!liveConfig.roots.some(root => root.name === lease.approvedRoot.name &&
              nodePath.resolve(root.path) === nodePath.resolve(lease.approvedRoot.path))) {
              throw new WorkerWorktreeError('WORKTREE_ROOT_CHANGED', 'the owning approved root was revoked during worker admission');
            }
          }
        }
      } : undefined);
  } catch (error) {
    staged.rollback();
    // An unaccepted spawn never opened a worker chat, but user files can appear in a
    // checkout between a Git status check and `git worktree remove`. Even non-force
    // removal may erase ignored files. Retain these newly created leases on failure;
    // they are not broker-admitted and can be inspected/disposed of explicitly later.
    // In particular, a retry must not take another user's branch or remove its files.
    if (allocated.length) {
      const retained = allocated.map(lease => lease.worktreePath).join(', ');
      logWarn(`multi-agent: spawn failed (${error instanceof Error ? error.message : String(error)}); ${allocated.length} unaccepted managed worktree(s) retained for safe inspection: ${retained}`);
      throw new Error(`WORKTREE_ROLLBACK_RETAINED: ${allocated.length} unaccepted Git checkout(s) were kept to protect user files. Inspect the local app logs for their locations and the allocation error.`);
    }
    if (allocationAttempted) {
      // Even the first failed allocation can include a native path in a Git or
      // filesystem error (for example an unsafe managed parent directory).
      // Only a trusted worktree error code crosses the model-facing boundary.
      logWarn(`multi-agent: worker allocation failed: ${error instanceof Error ? error.message : String(error)}`);
      const code = error instanceof WorkerWorktreeError ? error.code : 'WORKTREE_ALLOCATION_FAILED';
      // A fixed, path-free reason the user can act on may cross; any other stays in the log.
      const hint = code === 'WORKTREE_STORAGE_UNAVAILABLE'
        ? 'Worker checkouts are kept next to the repository, inside an approved folder, so the approved folder must contain the repository rather than be it. Ask the user to approve the folder that contains this repository, or to turn off "Isolate new workers in Git worktrees" in Settings.'
        : 'See local app logs for details.';
      throw new Error(`${code}: isolated Git checkout allocation failed. ${hint} The worker spawn was rolled back.`);
    }
    throw error;
  }
  // Keep provisional workspaces out of the cwd cache until the broker has accepted
  // their owners. A failed stage retains its checkout but exposes no orphan cwd.
  for (const lease of admittedLeases) {
    setWorkspaceFor(`agent:${lease.runId}:${lease.agentId}`, lease.workspace);
  }
  if (admission?.workspace) {
    for (const agentId of staged.newlyStagedWorkerIds) {
      if (!admittedLeases.some(lease => lease.agentId === agentId)) setWorkspaceFor(`agent:${staged.runId}:${agentId}`, admission.workspace);
    }
  }
  const { created, becamePrime, runId, defaultNotes } = staged;
  return { created, becamePrime, runId, defaultNotes, isolationNotes };
}
