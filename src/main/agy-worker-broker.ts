/**
 * Scoped, ephemeral loopback worker broker for GemForge AGY Prime sessions.
 *
 * Allows an AGY Prime subprocess (`--mode auto --sandbox`) to spawn, message, read reports from,
 * wait for changes on, and acknowledge ChatGPT Web (`Profile 2`) and Gemini Web (`Profile 8`)
 * sub-agent workers without requiring the global Control API to be enabled and without mutating
 * global `~/.gemini/` configuration files.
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
import type { BrowserProvider } from '../shared/chat-provider.js';
import { statusForCaller, type Caller } from './agents.js';
import { getConfig } from './config.js';
import { logInfo, logWarn } from './logger.js';
import { redactSecretText } from './redaction.js';
import {
  ackBrokerReports,
  checkQueuedGeminiRevivalEligible,
  listBrokerWorkers,
  messageBrokerWorkers,
  offerBrokerReports,
  parseStrictQueryParams,
  resumeQueuedBrokerWorker,
  spawnBrokerWorkers,
  waitForBrokerWorkerChanges,
  workerAckSchema,
  workerMessageSchema,
  workerResumeQueuedSchema,
  workerRunFieldSchema,
  workerSpawnSchema,
  workerWaitQuerySchema
} from './worker-broker-ops.js';

const MAX_BODY_BYTES = 128 * 1024;
const MAX_WAITERS_PER_LEASE = 4;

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
  waitCancels: Set<() => void>;
  scrub: (text: string) => string;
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

function cancelLeaseWaiters(lease: WorkerLease): void {
  const cancels = [...lease.waitCancels];
  lease.waitCancels.clear();
  for (const cancel of cancels) cancel();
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
  if (res.writableEnded || res.destroyed) return;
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
  const assertLease = () => assertEnabled(lease);

  try {
    assertLease();

    if (method === 'GET' && (route === '/workers' || route === '/workers/reports')) {
      const query = parseStrictQueryParams(url.searchParams, workerRunFieldSchema);
      if (!query.ok) {
        sendJson(res, 400, { error: 'invalid_query' });
        return;
      }
      const caller = makeCaller(lease, query.data.runId);
      const body = route === '/workers'
        ? await listBrokerWorkers(caller, assertLease, { includeWorkerMeta: true })
        : offerBrokerReports(caller, lease.scrub);
      sendJson(res, 200, body);
      return;
    }

    if (method === 'GET' && route === '/workers/wait') {
      const query = parseStrictQueryParams(url.searchParams, workerWaitQuerySchema);
      if (!query.ok) {
        sendJson(res, 400, { error: 'invalid_query' });
        return;
      }
      if (lease.waitCancels.size >= MAX_WAITERS_PER_LEASE) {
        sendJson(res, 503, { error: 'waiter_capacity_exceeded' });
        return;
      }
      const isDisconnected = () => res.destroyed || res.writableEnded || (!req.complete && req.destroyed);
      const result = await waitForBrokerWorkerChanges({
        getCaller: () => makeCaller(lease, query.data.runId),
        assertCurrent: assertLease,
        ids: query.data.ids,
        timeoutMs: query.data.timeoutMs,
        sinceVersion: query.data.sinceVersion,
        includeWorkerMeta: true,
        scrub: lease.scrub,
        isDisconnected,
        registerCancel: (cancel) => {
          const onReqClose = () => { if (!req.complete) cancel(); };
          const onResClose = () => { if (!res.writableEnded) cancel(); };
          lease.waitCancels.add(cancel);
          req.on('close', onReqClose);
          res.on('close', onResClose);
          if (isDisconnected()) cancel();
          return () => {
            lease.waitCancels.delete(cancel);
            req.off('close', onReqClose);
            res.off('close', onResClose);
          };
        }
      });
      if (result) sendJson(res, 200, result);
      return;
    }

    if (method === 'POST' && route === '/workers/spawn') {
      const parsed = workerSpawnSchema.safeParse(await readJsonBody(req));
      if (!parsed.success) {
        sendJson(res, 400, { error: 'invalid_body', detail: parsed.error.issues[0]?.message });
        return;
      }
      const body = parsed.data;
      // Confine spawned workers strictly to the owning AGY session's project when bound or locked.
      if (getConfig().ui.projectLock === true && !lease.projectId) {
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
        assertLease();
      }
      const spawned = await serializeLease(lease, async () => {
        assertLease();
        return spawnBrokerWorkers({
          caller: makeCaller(lease, body.runId),
          projectId: effectiveProjectId,
          context: body.context,
          workers: body.workers,
          assertCurrent: assertLease,
          includeWorkerMeta: true
        });
      });
      logInfo(`agy-broker: spawned ${spawned.workers.length} worker(s) for session ${lease.sessionId} (run=${spawned.runId})`);
      sendJson(res, 202, spawned);
      return;
    }

    if (method === 'POST' && route === '/workers/message') {
      const parsed = workerMessageSchema.safeParse(await readJsonBody(req));
      if (!parsed.success) {
        sendJson(res, 400, { error: 'invalid_body' });
        return;
      }
      const body = parsed.data;
      if (readinessHook) {
        assertLease();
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
          assertLease();
        }
      }
      const staged = await serializeLease(lease, () =>
        messageBrokerWorkers(makeCaller(lease, body.runId), body.messages, assertLease)
      );
      sendJson(res, 202, staged);
      return;
    }

    if (method === 'POST' && route === '/workers/resume-queued') {
      const parsed = workerResumeQueuedSchema.safeParse(await readJsonBody(req));
      if (!parsed.success) {
        sendJson(res, 400, { error: 'invalid_body' });
        return;
      }
      const body = parsed.data;
      if (readinessHook) {
        const pre = await serializeLease(lease, () =>
          checkQueuedGeminiRevivalEligible(makeCaller(lease, body.runId), body.workerId, assertLease)
        );
        if (pre !== 'ok') {
          sendJson(res, 409, { error: pre });
          return;
        }
        await readinessHook(['gemini']);
        assertLease();
      }
      const outcome = await serializeLease(lease, () =>
        resumeQueuedBrokerWorker(makeCaller(lease, body.runId), body.workerId, assertLease)
      );
      sendJson(res, 202, outcome);
      return;
    }

    if (method === 'POST' && route === '/workers/ack') {
      const parsed = workerAckSchema.safeParse(await readJsonBody(req));
      if (!parsed.success) {
        sendJson(res, 400, { error: 'invalid_body' });
        return;
      }
      const body = parsed.data;
      const acked = await serializeLease(lease, () =>
        ackBrokerReports(makeCaller(lease, body.runId), body.messageIds, assertLease)
      );
      sendJson(res, 200, acked);
      return;
    }

    sendJson(res, 404, { error: 'not_found' });
  } catch (error) {
    const status = typeof (error as { status?: unknown })?.status === 'number'
      ? (error as { status: number }).status
      : 400;
    const closeAfter = (error as { closeAfter?: unknown })?.closeAfter === true;
    const message = error instanceof Error ? lease.scrub(redactSecretText(error.message)) : 'request_failed';
    if (closeAfter && !res.writableEnded && !res.destroyed) {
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

  const scrub = (text: string): string => {
    if (!text || !token) return text;
    return text.includes(token) ? text.split(token).join('[REDACTED]') : text;
  };
  const lease: WorkerLease = {
    runId: options.runId,
    tokenDigest: sha256(token),
    sessionId: options.sessionId,
    conversationId: options.conversationId,
    projectId: options.projectId,
    setupProfileId: cfg.tunnel.profileId ?? 'default',
    ticketPath,
    closed: false,
    opChain: Promise.resolve(),
    waitCancels: new Set(),
    scrub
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
    scrub,
    async close() {
      if (lease.closed) return;
      lease.closed = true;
      cancelLeaseWaiters(lease);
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
  for (const lease of active) {
    lease.closed = true;
    cancelLeaseWaiters(lease);
  }
  await Promise.all(active.map(lease => removeFileQuietly(lease.ticketPath)));
  await sweepStaleAgyWorkerTickets();
  await maybeStopIdleServer();
}
