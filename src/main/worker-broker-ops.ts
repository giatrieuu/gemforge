/**
 * Shared validation schemas and broker operations for loopback worker routes
 * (`agy-worker-broker.ts` and `control-workers.ts`).
 *
 * One owner for schemas, worker projection, inbox offer redaction, spawn/message/resume/ack
 * execution, and event-driven change waits. Transport authentication, lease serialization,
 * readiness hooks, and projectLock policy remain owned by each caller.
 */

import { z } from 'zod';
import { geminiWorkerModel, requiredGeminiAccount } from '../shared/gemini-account-routing.js';
import {
  acceptAgentMutation,
  measureSleepingWorkers,
  prepareDirtyWorktreeNotices,
  spawnAgentWorkers
} from './agent-admission.js';
import {
  acknowledgeLocalReports,
  hasOfferableAgentMessages,
  offerMessagesForCaller,
  onSwarmChange,
  persistCriticalSwarmNow,
  requestWorkerBootstraps,
  requestWorkerRevivals,
  stageMessages,
  stageQueuedWorkerRevivalForCaller,
  statusForCaller,
  swarmChangeVersion,
  type Caller
} from './agents.js';
import { effectiveCapabilities, getConfig } from './config.js';
import { projectWorkspace } from './projects.js';
import { redactSecretText } from './redaction.js';
import { recordAgentMessage } from './session/recorder.js';
import { findSessionByConversation } from './session/store.js';

export type HttpErrorFactory = (status: number, code: string) => Error;

const defaultHttpError: HttpErrorFactory = (status, code) =>
  Object.assign(new Error(code), { status });

const WORKER_ID_PATTERN = /^worker-[1-9][0-9]{0,5}$/;
const SETTLED_AGENT_STATES: ReadonlySet<string> = new Set(['sleeping', 'finished', 'failed']);

export const WORKER_WAIT_MIN_MS = 1_000;
export const WORKER_WAIT_MAX_MS = 60_000;
export const WORKER_WAIT_DEFAULT_MS = 30_000;

export const workerUuidSchema = z.string().uuid().refine(value => value === value.toLowerCase());
export const workerRunFieldSchema = { runId: workerUuidSchema.optional() };

export const workerSpawnSchema = z.object({
  ...workerRunFieldSchema,
  projectId: workerUuidSchema.optional(),
  context: z.string().max(4000).optional(),
  workers: z.array(z.object({
    label: z.string().trim().min(1).max(60).optional(),
    task: z.string().trim().min(1).max(4000),
    provider: z.enum(['chatgpt', 'gemini']).optional(),
    model: z.string().trim().max(80).optional(),
    reasoning_effort: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'pro']).optional()
  }).strict()).min(1).max(8)
}).strict();

export const workerMessageSchema = z.object({
  ...workerRunFieldSchema,
  messages: z.array(z.object({
    to: z.string().regex(WORKER_ID_PATTERN),
    text: z.string().trim().min(1).max(4000),
    label: z.string().trim().min(1).max(60).optional()
  }).strict()).min(1).max(16)
}).strict();

export const workerAckSchema = z.object({
  ...workerRunFieldSchema,
  messageIds: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,100}$/)).min(1).max(128)
}).strict();

export const workerResumeQueuedSchema = z.object({
  ...workerRunFieldSchema,
  workerId: z.string().regex(WORKER_ID_PATTERN)
}).strict();

export const workerWaitQuerySchema = {
  ...workerRunFieldSchema,
  ids: z.string().min(1).transform((value, ctx) => {
    const parts = value.split(',');
    if (parts.length < 1 || parts.length > 16 || parts.some(part => !WORKER_ID_PATTERN.test(part))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'invalid_worker_ids' });
      return z.NEVER;
    }
    return [...new Set(parts)];
  }).optional(),
  timeoutMs: z.string().regex(/^\d{1,10}$/).transform((value, ctx) => {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'invalid_timeout' });
      return z.NEVER;
    }
    return Math.min(WORKER_WAIT_MAX_MS, Math.max(WORKER_WAIT_MIN_MS, parsed));
  }).optional(),
  sinceVersion: z.string().regex(/^\d{1,16}$/).transform((value, ctx) => {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'invalid_since_version' });
      return z.NEVER;
    }
    return parsed;
  }).optional()
};

/** Rejects duplicate, unknown, or malformed URL query parameters. */
export function parseStrictQueryParams<T extends z.ZodRawShape>(
  params: URLSearchParams,
  shape: T
): { ok: true; data: z.infer<z.ZodObject<T>> } | { ok: false; detail?: string } {
  const raw: Record<string, string> = Object.create(null);
  for (const [key, value] of params) {
    if (Object.hasOwn(raw, key)) return { ok: false, detail: 'duplicate_query_param' };
    raw[key] = value;
  }
  const parsed = z.object(shape).strict().safeParse(raw);
  if (!parsed.success) return { ok: false, detail: parsed.error.issues[0]?.message };
  return { ok: true, data: parsed.data };
}

export async function listBrokerWorkers(
  caller: Caller,
  assertCurrent: () => void,
  opts: { includeWorkerMeta: boolean }
) {
  const measuredSessions = await measureSleepingWorkers(caller);
  assertCurrent();
  const current = statusForCaller(caller);
  const workerAgents = current.state.agents.filter(agent => agent.role === 'worker');
  const sessions = await Promise.all(
    workerAgents.map(worker => {
      if (!worker.conversationId) return Promise.resolve(null);
      if (measuredSessions.has(worker.conversationId)) {
        return Promise.resolve(measuredSessions.get(worker.conversationId) ?? null);
      }
      return findSessionByConversation(worker.conversationId, { requireUnique: true });
    })
  );
  assertCurrent();
  const workers = workerAgents.map((worker, index) => ({
    id: worker.id,
    runId: worker.runId ?? null,
    label: worker.label,
    ...(opts.includeWorkerMeta ? {
      provider: worker.provider,
      model: worker.model,
      reasoningEffort: worker.reasoningEffort
    } : {}),
    state: worker.state,
    conversationId: worker.conversationId,
    sessionId: sessions[index]?.id ?? null,
    revivable: worker.revivable,
    pending: worker.pending,
    awaitingAck: worker.awaitingAck,
    contextTokens: worker.contextTokens
  }));
  return {
    runId: current.runId,
    freeWorkerSlots: current.freeWorkerSlots,
    retainedHistory: current.state.retainedHistory === true,
    workers
  };
}

export function offerBrokerReports(caller: Caller, scrub?: (text: string) => string) {
  statusForCaller(caller); // Reject foreign/unknown run selection before any inbox offer.
  const offered = offerMessagesForCaller(caller)?.messages ?? [];
  return {
    messages: offered.map(message => {
      const redacted = redactSecretText(message.text);
      return {
        id: message.id,
        runId: message.runId ?? caller.runId ?? null,
        from: message.from,
        time: message.time,
        text: scrub ? scrub(redacted) : redacted
      };
    })
  };
}

export async function spawnBrokerWorkers(options: {
  caller: Caller;
  projectId: string | undefined;
  context: string | undefined;
  workers: z.infer<typeof workerSpawnSchema>['workers'];
  assertCurrent: () => void;
  includeWorkerMeta: boolean;
  makeError?: HttpErrorFactory;
  rootsSnapshot?: string;
}) {
  const makeError = options.makeError ?? defaultHttpError;
  const roots = options.rootsSnapshot ?? JSON.stringify(getConfig().roots);
  const workspace = options.projectId ? await projectWorkspace(options.projectId) : null;
  const result = await spawnAgentWorkers(
    { caller: options.caller, projectId: options.projectId, context: options.context, workers: options.workers },
    async () => workspace,
    () => {
      const caps = effectiveCapabilities(getConfig());
      return caps.command && caps.create && caps.edit;
    },
    {
      workspace,
      assertCurrent: () => {
        options.assertCurrent();
        if (workspace && JSON.stringify(getConfig().roots) !== roots) {
          throw makeError(409, 'project_roots_changed');
        }
      },
      validate: async () => {
        if (options.projectId) await projectWorkspace(options.projectId);
      }
    }
  );
  requestWorkerBootstraps(result.created.map(worker => worker.id), result.runId);
  return {
    runId: result.runId,
    workers: result.created.map(worker => ({
      id: worker.id,
      label: worker.label,
      ...(options.includeWorkerMeta ? { provider: worker.provider } : {}),
      state: worker.state
    })),
    notes: [...(result.defaultNotes ?? []), ...result.isolationNotes]
  };
}

export async function messageBrokerWorkers(
  caller: Caller,
  messages: z.infer<typeof workerMessageSchema>['messages'],
  assertCurrent: () => void
) {
  await measureSleepingWorkers(caller);
  assertCurrent();
  const dirtyNotice = await prepareDirtyWorktreeNotices(caller, messages);
  assertCurrent();
  const staged = stageMessages(caller, dirtyNotice.items);
  await acceptAgentMutation(staged, 'Worker message admission failed.', undefined, {
    validate: async () => undefined,
    assertCurrent
  });
  dirtyNotice.commit();
  requestWorkerRevivals(staged.waking, staged.runId);
  if (caller.conversationId || !caller.localOwnerId) {
    for (const msg of staged.messages) {
      await recordAgentMessage(msg, 'sent', caller.conversationId);
    }
  }
  return {
    runId: staged.runId,
    queued: staged.messages.map(message => ({ id: message.id, to: message.to })),
    waking: staged.waking
  };
}

export type QueuedRevivalEligibility =
  | 'ok'
  | 'queued_revival_not_eligible'
  | 'queued_revival_session_mismatch';

export async function checkQueuedGeminiRevivalEligible(
  caller: Caller,
  workerId: string,
  assertCurrent: () => void
): Promise<QueuedRevivalEligibility> {
  const measuredSessions = await measureSleepingWorkers(caller);
  assertCurrent();
  const workerInfo = statusForCaller(caller).state.agents.find(info => info.id === workerId && info.role === 'worker');
  if (!workerInfo?.conversationId || workerInfo.state !== 'sleeping' || !workerInfo.revivable || workerInfo.pending < 1) {
    return 'queued_revival_not_eligible';
  }
  const native = measuredSessions.has(workerInfo.conversationId)
    ? (measuredSessions.get(workerInfo.conversationId) ?? null)
    : await findSessionByConversation(workerInfo.conversationId, { requireUnique: true });
  assertCurrent();
  // The saved broker model is the immutable requirement for this worker.
  // Native UI proof must match the exact Neon/Hydrogen/legacy Argon High pair;
  // never revive a worker under a substituted native model.
  if (
    workerInfo.provider !== 'gemini' ||
    !geminiWorkerModel(workerInfo.model) || requiredGeminiAccount(workerInfo.model) !== 'pro' ||
    workerInfo.reasoningEffort !== 'high' ||
    !native || native.provider !== 'gemini' ||
    native.selectedModel?.conversationId !== workerInfo.conversationId ||
    native.selectedModel?.model !== workerInfo.model ||
    native.selectedModel?.reasoningEffort !== workerInfo.reasoningEffort
  ) {
    return 'queued_revival_session_mismatch';
  }
  return 'ok';
}

export async function resumeQueuedBrokerWorker(
  caller: Caller,
  workerId: string,
  assertCurrent: () => void,
  makeError: HttpErrorFactory = defaultHttpError
) {
  const verdict = await checkQueuedGeminiRevivalEligible(caller, workerId, assertCurrent);
  if (verdict !== 'ok') throw makeError(409, verdict);
  const staged = stageQueuedWorkerRevivalForCaller(caller, workerId);
  await acceptAgentMutation(staged, 'Queued worker revival admission failed.', undefined, {
    validate: async () => undefined,
    assertCurrent
  });
  requestWorkerRevivals(staged.waking, staged.runId);
  return { runId: staged.runId, waking: staged.waking, queuedExistingOnly: true as const };
}

export async function ackBrokerReports(
  caller: Caller,
  messageIds: string[],
  assertCurrent: () => void,
  makeError: HttpErrorFactory = defaultHttpError
) {
  assertCurrent();
  const acknowledged = acknowledgeLocalReports(caller, messageIds);
  if (!(await persistCriticalSwarmNow())) throw makeError(503, 'broker_persistence_failed');
  if (caller.conversationId || !caller.localOwnerId) {
    for (const msg of acknowledged) {
      await recordAgentMessage(msg, 'delivered', caller.conversationId);
    }
  }
  return { acknowledged: acknowledged.map(message => message.id) };
}

function shouldWake(caller: Caller, targetIds: readonly string[], sinceVersion: number | undefined): boolean {
  const version = swarmChangeVersion();
  const current = statusForCaller(caller);
  // Wake on both advanced versions and stale future cursors (`sinceVersion > version`).
  if (sinceVersion !== undefined && version !== sinceVersion) return true;
  if (hasOfferableAgentMessages(caller, sinceVersion === undefined)) return true;
  const workers = current.state.agents.filter(agent => agent.role === 'worker');
  const tracked = targetIds.length > 0 ? workers.filter(worker => targetIds.includes(worker.id)) : workers;
  return tracked.length > 0 && tracked.every(worker => SETTLED_AGENT_STATES.has(worker.state));
}

export async function waitForBrokerWorkerChanges(options: {
  getCaller: () => Caller;
  assertCurrent: () => void;
  ids?: readonly string[];
  timeoutMs?: number;
  sinceVersion?: number;
  includeWorkerMeta: boolean;
  scrub?: (text: string) => string;
  /** Returns true when the client response can no longer be delivered, avoiding wasted offer bumps. */
  isDisconnected?: () => boolean;
  /** Registers an idempotent cancel callback and returns its unregister hook. */
  registerCancel?: (cancel: () => void) => () => void;
}) {
  const targetIds = options.ids ?? [];
  const timeoutMs = Math.min(WORKER_WAIT_MAX_MS, Math.max(WORKER_WAIT_MIN_MS, options.timeoutMs ?? WORKER_WAIT_DEFAULT_MS));
  options.assertCurrent();
  const startVersion = swarmChangeVersion();
  const staleCursor = options.sinceVersion !== undefined && options.sinceVersion > startVersion;
  const baseline = options.sinceVersion !== undefined && !staleCursor ? options.sinceVersion : startVersion;

  let timedOut = false;
  let cancelled = false;

  if (!shouldWake(options.getCaller(), targetIds, options.sinceVersion)) {
    const outcome = await new Promise<'woke' | 'timeout' | 'cancelled'>((resolve, reject) => {
      let done = false;
      let unsub: (() => void) | null = null;
      let unregisterCancel: (() => void) | null = null;
      let timer: NodeJS.Timeout | null = null;

      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (unsub) { const fn = unsub; unsub = null; fn(); }
        if (unregisterCancel) { const fn = unregisterCancel; unregisterCancel = null; fn(); }
      };
      const settle = (value: 'woke' | 'timeout' | 'cancelled') => {
        if (done) return;
        done = true;
        cleanup();
        resolve(value);
      };
      const fail = (error: unknown) => {
        if (done) return;
        done = true;
        cleanup();
        reject(error);
      };
      const check = () => {
        try {
          options.assertCurrent();
          if (shouldWake(options.getCaller(), targetIds, options.sinceVersion)) settle('woke');
        } catch (error) {
          fail(error);
        }
      };

      unsub = onSwarmChange(check);
      // Re-check synchronously immediately after subscribing to close any missed-edge window.
      check();
      if (done) return;

      timer = setTimeout(() => settle('timeout'), timeoutMs);
      timer.unref?.();
      unregisterCancel = options.registerCancel?.(() => {
        try {
          options.assertCurrent();
          settle('cancelled');
        } catch (error) {
          fail(error);
        }
      }) ?? null;
      if (done && unregisterCancel) {
        const fn = unregisterCancel;
        unregisterCancel = null;
        fn();
      }
    });
    if (outcome === 'cancelled') cancelled = true;
    if (outcome === 'timeout') timedOut = true;
  }

  if (cancelled || options.isDisconnected?.()) return null;

  const caller = options.getCaller();
  const list = await listBrokerWorkers(caller, options.assertCurrent, { includeWorkerMeta: options.includeWorkerMeta });
  if (options.isDisconnected?.()) return null;

  const preOfferVersion = swarmChangeVersion();
  const hasUnread = hasOfferableAgentMessages(caller, options.sinceVersion === undefined);
  const tracked = targetIds.length > 0 ? list.workers.filter(worker => targetIds.includes(worker.id)) : list.workers;
  const settled = tracked.length > 0 && tracked.every(worker => SETTLED_AGENT_STATES.has(worker.state));
  const changed = preOfferVersion > baseline || hasUnread;
  const shouldOffer = timedOut ? (changed || settled) : (!staleCursor || hasUnread || settled);
  const { messages } = shouldOffer ? offerBrokerReports(caller, options.scrub) : { messages: [] };
  const version = swarmChangeVersion();
  return {
    version,
    changed,
    timedOut: timedOut && !changed && !settled,
    settled,
    runId: list.runId,
    freeWorkerSlots: list.freeWorkerSlots,
    retainedHistory: list.retainedHistory,
    workers: list.workers,
    messages
  };
}
