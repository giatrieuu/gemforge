/**
 * Scoped, ephemeral loopback worker broker for GemForge AGY Prime sessions.
 *
 * Allows an AGY Prime subprocess (`--mode auto --sandbox`) to spawn, message, read reports from,
 * and acknowledge ChatGPT Web (`Profile 2`) and Gemini Web (`Profile 8`) sub-agent workers
 * without requiring the global Control API to be enabled and without mutating global
 * `~/.gemini/` configuration files.
 *
 * Security invariants:
 * - Binds strictly to `127.0.0.1:0` (ephemeral loopback port).
 * - Each AGY turn gets its own 32-byte random bearer token scoped strictly to that session's
 *   `conversationId` (`agy-...`), `sessionId`, and `projectId`, written with `0600` mode to
 *   `<userData>/state/agy-broker/<runId>.json` and deleted the moment the turn exits.
 * - Tokens are verified via SHA-256 + `crypto.timingSafeEqual` and are never logged or embedded
 *   in prompts/CLI arguments.
 * - Uses `conversationId` (`agy-...`) as the broker `Caller`, so worker fleets belong to the
 *   exact same `primeConversationId` ownership domain as Gemini Web / ChatGPT Web and move
 *   atomically on `Rotate Prime` (`beginPrimeTransfer` → `commitPrimeTransfer`).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { app } from 'electron';
import { z } from 'zod';
import type { BrowserProvider } from '../shared/chat-provider.js';
import { geminiWorkerModel, requiredGeminiAccount } from '../shared/gemini-account-routing.js';
import { acceptAgentMutation, measureSleepingWorkers, spawnAgentWorkers } from './agent-admission.js';
import {
  acknowledgeLocalReports,
  offerMessagesForCaller,
  persistCriticalSwarmNow,
  requestWorkerBootstraps,
  requestWorkerRevivals,
  stageMessages,
  stageQueuedWorkerRevivalForCaller,
  statusForCaller,
  type Caller
} from './agents.js';
import { effectiveCapabilities, getConfig } from './config.js';
import { logInfo, logWarn } from './logger.js';
import { projectWorkspace } from './projects.js';
import { redactSecretText } from './redaction.js';
import { findSessionByConversation } from './session/store.js';

const MAX_BODY_BYTES = 128 * 1024;
const uuid = z.string().uuid().refine(value => value === value.toLowerCase());
const runField = { runId: uuid.optional() };

const spawnSchema = z.object({
  ...runField,
  projectId: uuid.optional(),
  context: z.string().max(4000).optional(),
  workers: z.array(z.object({
    label: z.string().trim().min(1).max(60).optional(),
    task: z.string().trim().min(1).max(4000),
    provider: z.enum(['chatgpt', 'gemini']).optional(),
    model: z.string().trim().max(80).optional(),
    reasoning_effort: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'pro']).optional()
  }).strict()).min(1).max(8)
}).strict();

const messageSchema = z.object({
  ...runField,
  messages: z.array(z.object({
    to: z.string().regex(/^worker-[1-9][0-9]{0,5}$/),
    text: z.string().trim().min(1).max(4000),
    label: z.string().trim().min(1).max(60).optional()
  }).strict()).min(1).max(16)
}).strict();

const ackSchema = z.object({
  ...runField,
  messageIds: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,100}$/)).min(1).max(128)
}).strict();

const resumeQueuedSchema = z.object({
  ...runField,
  workerId: z.string().regex(/^worker-[1-9][0-9]{0,5}$/)
}).strict();

interface WorkerLease {
  runId: string;
  tokenDigest: Buffer;
  sessionId: string;
  conversationId: string;
  projectId: string | null;
  setupProfileId: string;
  ticketPath: string;
  closed: boolean;
  opChain: Promise<unknown>;
}

export interface AgyWorkerLeaseHandle {
  runId: string;
  ticketPath: string;
  helperPath: string;
  port: number;
  promptNote: string;
  updateConversationId: (nextConversationId: string) => void;
  /** Serializes conversation rebind against in-flight broker spawns for this lease. */
  withConversationLock: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Masks this run's ephemeral bearer token if ever echoed in tool/CLI output. */
  scrub: (text: string) => string;
  close: () => Promise<void>;
}

type ProviderReadinessHook = (providers: readonly BrowserProvider[]) => Promise<void>;

let server: http.Server | null = null;
let serverPort = 0;
let serverStarting: Promise<number> | null = null;
let brokerEpoch = 0;
let readinessHook: ProviderReadinessHook | null = null;
const leases = new Map<string, WorkerLease>();

function serializeLease<T>(lease: WorkerLease, fn: () => Promise<T>): Promise<T> {
  const next = lease.opChain.then(fn, fn);
  lease.opChain = next.then(() => undefined, () => undefined);
  return next;
}

export function setAgyWorkerReadinessHook(hook: ProviderReadinessHook | null): void {
  readinessHook = hook;
}

function brokerDir(): string {
  return path.join(app.getPath('userData'), 'state', 'agy-broker');
}

export function resolveAgyWorkerHelperPath(): string | null {
  const candidates: string[] = [];
  if (app.isPackaged && typeof process.resourcesPath === 'string') {
    candidates.push(path.join(process.resourcesPath, 'gf-workers.mjs'));
  }
  try {
    candidates.push(path.join(app.getAppPath(), 'resources', 'gf-workers.mjs'));
  } catch {
    /* ignore in unit tests */
  }
  candidates.push(path.resolve(process.cwd(), 'resources', 'gf-workers.mjs'));
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* continue */
    }
  }
  return null;
}

function sha256(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function authenticateLease(req: http.IncomingMessage): WorkerLease | null {
  if (req.headers.origin !== undefined) return null; // Never accept cross-origin browser requests (including empty Origin).
  const expectedHost = serverPort > 0 ? `127.0.0.1:${serverPort}` : '';
  const host = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
  if (!expectedHost || host !== expectedHost) return null; // Block DNS rebinding.
  const rawUrl = req.url ?? '';
  if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) return null; // Require origin-form request-target.
  const remote = req.socket.remoteAddress ?? '';
  if (remote !== '127.0.0.1' && remote !== '::ffff:127.0.0.1' && remote !== '::1') return null;
  const auth = req.headers.authorization;
  if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  if (token.length < 16 || token.length > 256) return null;
  const digest = sha256(token);
  for (const lease of leases.values()) {
    if (!lease.closed && crypto.timingSafeEqual(digest, lease.tokenDigest)) {
      return lease;
    }
  }
  return null;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const buf = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(buf.length),
    'cache-control': 'no-store'
  });
  res.end(buf);
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        req.pause();
        reject(Object.assign(new Error('payload_too_large'), { status: 413, closeAfter: true }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) { resolve({}); return; }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error('invalid_json'), { status: 400 }));
      }
    });
    req.on('error', err => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function makeCaller(lease: WorkerLease, runId?: string): Caller {
  return {
    conversationId: lease.conversationId,
    sessionId: lease.sessionId,
    provider: 'agy',
    setupProfileId: lease.setupProfileId,
    ...(runId ? { runId } : {})
  };
}

function assertEnabled(lease: WorkerLease): void {
  const cfg = getConfig();
  if (!cfg.multiAgent.enabled) throw Object.assign(new Error('workers_disabled'), { status: 403 });
  if (cfg.ui.agyEnabled !== true) throw Object.assign(new Error('agy_disabled'), { status: 403 });
  if (lease.closed) throw Object.assign(new Error('lease_closed'), { status: 401 });
  if ((cfg.tunnel.profileId ?? 'default') !== lease.setupProfileId) {
    throw Object.assign(new Error('connection_profile_changed'), { status: 409 });
  }
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const lease = authenticateLease(req);
  if (!lease) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const route = url.pathname;
  const method = (req.method ?? 'GET').toUpperCase();

  try {
    assertEnabled(lease);

    if (method === 'GET' && (route === '/workers' || route === '/workers/reports')) {
      const rawRunId = url.searchParams.get('runId') ?? undefined;
      const runParsed = z.object(runField).safeParse(rawRunId ? { runId: rawRunId } : {});
      if (!runParsed.success) {
        sendJson(res, 400, { error: 'invalid_query' });
        return;
      }
      const caller = makeCaller(lease, runParsed.data.runId);
      if (route === '/workers') {
        await measureSleepingWorkers(caller);
        assertEnabled(lease);
        const current = statusForCaller(caller);
        const workers = [];
        for (const worker of current.state.agents.filter(agent => agent.role === 'worker')) {
          const session = worker.conversationId
            ? await findSessionByConversation(worker.conversationId, { requireUnique: true })
            : null;
          workers.push({
            id: worker.id,
            runId: worker.runId ?? null,
            label: worker.label,
            provider: worker.provider,
            model: worker.model,
            reasoningEffort: worker.reasoningEffort,
            state: worker.state,
            conversationId: worker.conversationId,
            sessionId: session?.id ?? null,
            revivable: worker.revivable,
            pending: worker.pending,
            awaitingAck: worker.awaitingAck,
            contextTokens: worker.contextTokens
          });
        }
        sendJson(res, 200, {
          runId: current.runId,
          freeWorkerSlots: current.freeWorkerSlots,
          retainedHistory: current.state.retainedHistory === true,
          workers
        });
        return;
      }
      statusForCaller(caller);
      const offered = offerMessagesForCaller(caller)?.messages ?? [];
      sendJson(res, 200, {
        messages: offered.map(message => ({
          id: message.id,
          runId: message.runId ?? caller.runId ?? null,
          from: message.from,
          time: message.time,
          text: redactSecretText(message.text)
        }))
      });
      return;
    }

    if (method === 'POST' && route === '/workers/spawn') {
      const raw = await readJsonBody(req);
      const parsed = spawnSchema.safeParse(raw);
      if (!parsed.success) {
        sendJson(res, 400, { error: 'invalid_body', detail: parsed.error.issues[0]?.message });
        return;
      }
      const body = parsed.data;
      const cfg = getConfig();
      // Confine spawned workers strictly to the owning AGY session's project when bound or locked.
      if (cfg.ui.projectLock === true && !lease.projectId) {
        sendJson(res, 409, { error: 'project_lock_active' });
        return;
      }
      if (lease.projectId && body.projectId && body.projectId !== lease.projectId) {
        sendJson(res, 403, { error: 'project_scope_mismatch' });
        return;
      }
      const effectiveProjectId = lease.projectId ?? body.projectId;
      const providers = [...new Set(body.workers.map(w => (w.provider === 'gemini' ? 'gemini' : 'chatgpt') as BrowserProvider))];
      if (readinessHook) {
        await readinessHook(providers);
        assertEnabled(lease);
      }
      const result = await serializeLease(lease, async () => {
        assertEnabled(lease);
        const roots = JSON.stringify(getConfig().roots);
        const workspace = effectiveProjectId ? await projectWorkspace(effectiveProjectId) : null;
        const caller = makeCaller(lease, body.runId);
        const spawned = await spawnAgentWorkers(
          { caller, projectId: effectiveProjectId, context: body.context, workers: body.workers },
          async () => workspace,
          () => {
            const caps = effectiveCapabilities(getConfig());
            return caps.command && caps.create && caps.edit;
          },
          {
            workspace,
            assertCurrent: () => {
              assertEnabled(lease);
              if (workspace && JSON.stringify(getConfig().roots) !== roots) {
                throw Object.assign(new Error('project_roots_changed'), { status: 409 });
              }
            },
            validate: async () => {
              if (effectiveProjectId) await projectWorkspace(effectiveProjectId);
            }
          }
        );
        requestWorkerBootstraps(spawned.created.map(worker => worker.id), spawned.runId);
        return spawned;
      });
      logInfo(`agy-broker: spawned ${result.created.length} worker(s) for session ${lease.sessionId} (run=${result.runId})`);
      sendJson(res, 202, {
        runId: result.runId,
        workers: result.created.map(worker => ({
          id: worker.id,
          label: worker.label,
          provider: worker.provider,
          state: worker.state
        })),
        notes: [...(result.defaultNotes ?? []), ...result.isolationNotes]
      });
      return;
    }

    if (method === 'POST' && route === '/workers/message') {
      const raw = await readJsonBody(req);
      const parsed = messageSchema.safeParse(raw);
      if (!parsed.success) {
        sendJson(res, 400, { error: 'invalid_body' });
        return;
      }
      const body = parsed.data;
      if (readinessHook) {
        assertEnabled(lease);
        const targetProviders = await serializeLease(lease, async () => {
          const snapshot = statusForCaller(makeCaller(lease, body.runId));
          const wanted = new Set(body.messages.map(m => m.to));
          return [...new Set(
            snapshot.state.agents
              .filter(agent => agent.role === 'worker' && wanted.has(agent.id))
              .map(agent => (agent.provider === 'gemini' ? 'gemini' : 'chatgpt') as BrowserProvider)
          )];
        });
        if (targetProviders.length > 0) {
          await readinessHook(targetProviders);
          assertEnabled(lease);
        }
      }
      const staged = await serializeLease(lease, async () => {
        await measureSleepingWorkers(makeCaller(lease, body.runId));
        assertEnabled(lease);
        const next = stageMessages(makeCaller(lease, body.runId), body.messages);
        await acceptAgentMutation(next, 'Worker message admission failed.', undefined, {
          validate: async () => undefined,
          assertCurrent: () => assertEnabled(lease)
        });
        requestWorkerRevivals(next.waking, next.runId);
        return next;
      });
      sendJson(res, 202, {
        runId: staged.runId,
        queued: staged.messages.map(message => ({ id: message.id, to: message.to })),
        waking: staged.waking
      });
      return;
    }

    if (method === 'POST' && route === '/workers/resume-queued') {
      const raw = await readJsonBody(req);
      const parsed = resumeQueuedSchema.safeParse(raw);
      if (!parsed.success) {
        sendJson(res, 400, { error: 'invalid_body' });
        return;
      }
      const body = parsed.data;
      const checkEligible = async (): Promise<'ok' | 'queued_revival_not_eligible' | 'queued_revival_session_mismatch'> => {
        await measureSleepingWorkers(makeCaller(lease, body.runId));
        assertEnabled(lease);
        const workerInfo = statusForCaller(makeCaller(lease, body.runId)).state.agents.find(info => info.id === body.workerId && info.role === 'worker');
        if (!workerInfo?.conversationId || workerInfo.state !== 'sleeping' || !workerInfo.revivable || workerInfo.pending < 1) {
          return 'queued_revival_not_eligible';
        }
        const native = await findSessionByConversation(workerInfo.conversationId, { requireUnique: true });
        if (workerInfo.provider !== 'gemini' ||
            !geminiWorkerModel(workerInfo.model) || requiredGeminiAccount(workerInfo.model) !== 'pro' ||
            workerInfo.reasoningEffort !== 'high' ||
            !native || native.provider !== 'gemini' ||
            native.selectedModel?.conversationId !== workerInfo.conversationId ||
            native.selectedModel?.model !== workerInfo.model ||
            native.selectedModel?.reasoningEffort !== workerInfo.reasoningEffort) {
          return 'queued_revival_session_mismatch';
        }
        return 'ok';
      };
      if (readinessHook) {
        const pre = await serializeLease(lease, checkEligible);
        if (pre !== 'ok') {
          sendJson(res, 409, { error: pre });
          return;
        }
        await readinessHook(['gemini']);
        assertEnabled(lease);
      }
      const outcome = await serializeLease(lease, async () => {
        const verdict = await checkEligible();
        if (verdict !== 'ok') return { error: verdict } as const;
        const staged = stageQueuedWorkerRevivalForCaller(makeCaller(lease, body.runId), body.workerId);
        await acceptAgentMutation(staged, 'Queued worker revival admission failed.', undefined, {
          validate: async () => undefined,
          assertCurrent: () => assertEnabled(lease)
        });
        requestWorkerRevivals(staged.waking, staged.runId);
        return { runId: staged.runId, waking: staged.waking } as const;
      });
      if ('error' in outcome) {
        sendJson(res, 409, { error: outcome.error });
        return;
      }
      sendJson(res, 202, { runId: outcome.runId, waking: outcome.waking, queuedExistingOnly: true });
      return;
    }

    if (method === 'POST' && route === '/workers/ack') {
      const raw = await readJsonBody(req);
      const parsed = ackSchema.safeParse(raw);
      if (!parsed.success) {
        sendJson(res, 400, { error: 'invalid_body' });
        return;
      }
      const body = parsed.data;
      const result = await serializeLease(lease, async () => {
        assertEnabled(lease);
        const acknowledged = acknowledgeLocalReports(makeCaller(lease, body.runId), body.messageIds);
        const persisted = await persistCriticalSwarmNow();
        return { acknowledged, persisted };
      });
      if (!result.persisted) {
        sendJson(res, 503, { error: 'broker_persistence_failed' });
        return;
      }
      sendJson(res, 200, { acknowledged: result.acknowledged.map(message => message.id) });
      return;
    }

    sendJson(res, 404, { error: 'not_found' });
  } catch (error) {
    const status = typeof (error as { status?: unknown })?.status === 'number'
      ? (error as { status: number }).status
      : 400;
    const closeAfter = (error as { closeAfter?: unknown })?.closeAfter === true;
    const message = error instanceof Error ? redactSecretText(error.message) : 'request_failed';
    if (closeAfter && !res.writableEnded) {
      const buf = Buffer.from(JSON.stringify({ error: message }), 'utf8');
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(buf.length),
        'cache-control': 'no-store',
        connection: 'close'
      });
      res.end(buf, () => req.destroy());
      return;
    }
    sendJson(res, status, { error: message });
  }
}

async function ensureServer(): Promise<number> {
  if (server && serverPort > 0) return serverPort;
  if (serverStarting) return serverStarting;
  serverStarting = new Promise<number>((resolve, reject) => {
    const instance = http.createServer((req, res) => {
      void handleRequest(req, res).catch(() => sendJson(res, 500, { error: 'internal_error' }));
    });
    instance.once('error', reject);
    instance.listen(0, '127.0.0.1', () => {
      const addr = instance.address();
      if (!addr || typeof addr === 'string') {
        instance.close();
        reject(new Error('Failed to bind AGY worker broker on 127.0.0.1'));
        return;
      }
      server = instance;
      serverPort = addr.port;
      instance.unref();
      resolve(addr.port);
    });
  }).finally(() => {
    serverStarting = null;
  });
  return serverStarting;
}

async function removeFileQuietly(target: string): Promise<void> {
  await fsp.unlink(target).catch(() => undefined);
}

async function maybeStopIdleServer(): Promise<void> {
  if (leases.size > 0 || !server) return;
  const closing = server;
  server = null;
  serverPort = 0;
  closing.closeIdleConnections?.();
  await new Promise<void>(resolve => {
    closing.close(() => resolve());
    closing.closeAllConnections?.();
  });
}

export function buildAgyWorkerPromptNote(helperPath: string): string {
  return [
    '[GemForge Browser Worker Broker — optional delegation]',
    'You can delegate independent parallel work to GemForge Chrome workers (ChatGPT Web and Gemini Web) using the scoped helper in GF_WORKER_HELPER (ticket pre-wired in GF_WORKER_TICKET; NEVER read or print the ticket token):',
    `- Status: \`node "${helperPath}" status\``,
    `- Spawn & wait: \`node "${helperPath}" spawn --json '{"workers":[{"provider":"chatgpt","label":"reviewer","task":"..."},{"provider":"gemini","model":"neon","reasoning_effort":"high","label":"analyst","task":"..."}]}' --wait 180\``,
    `- Message worker: \`node "${helperPath}" message --to worker-1 --text "..." --wait 180\``,
    `- Read & ack reports: \`node "${helperPath}" reports --ack\``,
    'Only spawn browser workers when delegation genuinely helps; for quick local checks, work directly.'
  ].join('\n');
}

/** Removes any stale ephemeral ticket files left behind by a crashed launch, skipping active leases. */
export async function sweepStaleAgyWorkerTickets(): Promise<void> {
  const dir = brokerDir();
  const activePaths = new Set([...leases.values()].map(lease => path.resolve(lease.ticketPath)));
  const entries = await fsp.readdir(dir).catch(() => [] as string[]);
  await Promise.all(
    entries
      .filter(name => name.endsWith('.json'))
      .map(name => path.join(dir, name))
      .filter(full => !activePaths.has(path.resolve(full)))
      .map(full => removeFileQuietly(full))
  );
}

/**
 * Mints a per-run scoped broker lease for an AGY Prime turn. Returns `null` when multi-agent
 * workers are disabled or the helper script is unavailable.
 */
export async function openAgyWorkerLease(options: {
  runId: string;
  sessionId: string;
  conversationId: string;
  projectId: string | null;
}): Promise<AgyWorkerLeaseHandle | null> {
  const cfg = getConfig();
  if (!cfg.multiAgent.enabled) return null;
  const helperPath = resolveAgyWorkerHelperPath();
  if (!helperPath) {
    logWarn('agy-broker: gf-workers.mjs helper not found; worker delegation disabled for this turn');
    return null;
  }

  const epoch = brokerEpoch;
  const port = await ensureServer();
  if (epoch !== brokerEpoch) return null;
  const dir = brokerDir();
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  if (epoch !== brokerEpoch) {
    await maybeStopIdleServer();
    return null;
  }

  const safeId = options.runId.replace(/[^0-9a-z-]/gi, '');
  const ticketPath = path.join(dir, `${safeId || crypto.randomUUID()}.json`);
  const token = crypto.randomBytes(32).toString('base64url');
  const ticketPayload = JSON.stringify({
    host: '127.0.0.1',
    port,
    token,
    sessionId: options.sessionId,
    projectId: options.projectId
  });
  await fsp.writeFile(ticketPath, ticketPayload, { encoding: 'utf8', mode: 0o600 });
  if (epoch !== brokerEpoch) {
    await removeFileQuietly(ticketPath);
    await maybeStopIdleServer();
    return null;
  }

  const lease: WorkerLease = {
    runId: options.runId,
    tokenDigest: sha256(token),
    sessionId: options.sessionId,
    conversationId: options.conversationId,
    projectId: options.projectId,
    setupProfileId: cfg.tunnel.profileId ?? 'default',
    ticketPath,
    closed: false,
    opChain: Promise.resolve()
  };
  leases.set(options.runId, lease);

  return {
    runId: options.runId,
    ticketPath,
    helperPath,
    port,
    promptNote: buildAgyWorkerPromptNote(helperPath),
    updateConversationId(nextConversationId: string) {
      if (!lease.closed && nextConversationId) {
        lease.conversationId = nextConversationId;
      }
    },
    withConversationLock<T>(fn: () => Promise<T>): Promise<T> {
      return serializeLease(lease, fn);
    },
    scrub(text: string): string {
      if (!text || !token) return text;
      return text.includes(token) ? text.split(token).join('[REDACTED]') : text;
    },
    async close() {
      if (lease.closed) return;
      lease.closed = true;
      leases.delete(options.runId);
      await removeFileQuietly(ticketPath);
      await maybeStopIdleServer();
    }
  };
}

/** Revokes every active lease, deletes ticket files, and closes the loopback listener on shutdown. */
export async function disposeAgyWorkerBroker(): Promise<void> {
  brokerEpoch += 1;
  const active = [...leases.values()];
  leases.clear();
  for (const lease of active) lease.closed = true;
  await Promise.all(active.map(lease => removeFileQuietly(lease.ticketPath)));
  await sweepStaleAgyWorkerTickets();
  await maybeStopIdleServer();
}
