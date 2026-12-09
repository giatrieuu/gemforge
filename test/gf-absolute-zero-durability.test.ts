/**
 * PROJECT ABSOLUTE ZERO — Section VI: Real Production-Path Durability,
 * Crash Recovery, Fault-Injection & Upgrade/Rollback Rehearsal Suite.
 *
 * ZERO algorithm-copy simulations: every suite executes against the REAL production
 * modules (`src/main/session/store.ts`, `src/main/durable.ts`, `src/main/session/search.ts`,
 * `src/main/session/search-worker.ts`, and `src/main/bridge.ts`):
 *
 *   Suite A: Real-Module Child-Process `SIGKILL` (`store.ts` + `durable.ts` bundled via esbuild)
 *            — 10 staggered OS `SIGKILL` trials + explicit 350 ms coalescing boundary & 5 flush barriers
 *   Suite B: Deterministic Fault-Injection Matrix (`store.ts`)
 *            — `EIO` / `EPERM` / `EXDEV` / `ENOSPC` across fsync, hardlink fallback, backup/primary rename,
 *              corrupt primary + NUL backup repair-first, and `evictIdleOpenSessions` dirty-state fence
 *   Suite C: Real `search-worker.ts` Crash & Re-Hydration
 *            — 30 sessions, worker telemetry, mid-query crash (0 false negatives), and mid-batch initial
 *              hydration crash re-hydrating 30/30 docs into respawned worker (`epoch >= 2`) (Defect #3)
 *   Suite D: Real `bridge.ts` MCP Bridge Ledger Faults, Transient `EBUSY` Recovery (Defect #4) &
 *            Post-Admission Crash / Cross-Conversation Rebind Restart Ownership
 *   Suite E: Isolated Upgrade (`v1 → v2`) & Rollback + Mutate + Re-Upgrade (`v2 → v1 → v2`, Defect #2)
 */
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

const electronMocks = vi.hoisted(() => ({
  getPath: vi.fn((_name: string) => ''),
  getAppPath: vi.fn(() => process.cwd())
}));

vi.mock('electron', () => ({
  app: {
    on: vi.fn(),
    once: vi.fn(),
    getPath: electronMocks.getPath,
    getAppPath: electronMocks.getAppPath,
    isPackaged: false,
    getVersion: () => '2.1.54'
  },
  ipcMain: {
    handle: vi.fn(),
    removeHandler: vi.fn()
  },
  BrowserWindow: class {},
  dialog: {},
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    getSelectedStorageBackend: vi.fn(() => 'unknown'),
    encryptStringAsync: vi.fn(async (value: string) => Buffer.from(value, 'utf8')),
    decryptStringAsync: vi.fn(async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false }))
  },
  clipboard: { readText: () => '', writeText: () => undefined },
  shell: { openExternal: async () => undefined, openPath: async () => '' },
  nativeTheme: { themeSource: 'system' }
}));

vi.mock('../src/main/browser.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/browser.js')>()),
  isPreferredBrowserRunning: async () => true,
  openInPreferredBrowser: async () => 'chrome.exe'
}));

vi.mock('../src/main/browser-startup.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/browser-startup.js')>()),
  wakeBrowserUrl: vi.fn(async () => true)
}));

vi.mock('../src/main/extension-path.js', () => ({
  extensionDir: () => process.cwd(),
  shippedExtensionBuild: () => null,
  extensionUpdateOffer: () => null,
  prepareExtensionUpdate: () => null,
  splitGeminiExtensionBuild: () => null
}));

import { defaultConfig, getConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initSecretsPath } from '../src/main/secrets.js';
import { flushDurable, initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import {
  appendEvent,
  createSession,
  evictIdleOpenSessions,
  flushSessions,
  getSession,
  initSessionStore,
  openSessionCount,
  readEvents,
  rebindSession,
  renameSession,
  resetSessionStoreForTests,
  sessionSearchIndexPath,
  sessionsRoot,
  upsertMessageEvent
} from '../src/main/session/store.js';
import {
  resetSessionSearchForTests,
  searchIndexingSettled,
  searchSessions
} from '../src/main/session/search.js';
import {
  currentSearchWorkerEpoch,
  getSearchWorkerStats,
  terminateSearchWorkerForTests
} from '../src/main/session/search-worker.js';
import { resetRecorderForTests } from '../src/main/session/recorder.js';
import { configureInputDelivery, enqueueInput, resetInputForTests } from '../src/main/session/input.js';
import { resetGeminiUsageForTests } from '../src/main/session/usage.js';
import { onSwarmPersistNow, resetAgentsForTests } from '../src/main/agents.js';
import { observeGeminiModels, resetGeminiModelsForTests } from '../src/main/gemini-models.js';
import { mainGeminiBrowserOwner } from '../src/main/gemini-main-browser-owner.js';
import { resetBlockedChatsForTests } from '../src/main/session/blocked-chats.js';
import { resetReleasedCallsForTests } from '../src/main/mcp/call-context.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { publishBridgeMcpEndpoint } from '../src/main/mcp/bridge-endpoint.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
import {
  DEFAULT_PORTS,
  resetBridgeForTests,
  selectGeminiEnrollment,
  shutdownBridge,
  startBridge
} from '../src/main/bridge.js';
import type { SessionEvent, SessionSummary, StoredText } from '../src/shared/session.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';

(DEFAULT_PORTS as unknown as number[]).splice(0, DEFAULT_PORTS.length, 0);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

const noopDeliveryHooks = {
  applyAutomation: async () => undefined,
  changed: () => undefined
};

function stored(text: string): StoredText {
  return { text, chars: text.length, truncated: false };
}

function errnoError(code: string, message?: string): NodeJS.ErrnoException {
  const err = new Error(message ?? `${code}: injected fault`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function httpJson(
  urlStr: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: any; text: string }> {
  const url = new URL(urlStr);
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: {
          ...(payload !== undefined
            ? {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                'content-length': Buffer.byteLength(payload)
              }
            : {}),
          ...headers
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: any = null;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = null;
          }
          resolve({ status: res.statusCode ?? 0, body: parsed, text });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function initTempRuntime(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  electronMocks.getPath.mockImplementation(() => dir);
  electronMocks.getAppPath.mockImplementation(() => process.cwd());
  initConfigPath(dir);
  initSecretsPath(dir);
  initDurableStore(dir);
  initSessionStore(dir);
  resetSessionSearchForTests();
  await saveConfig({
    ...defaultConfig(),
    sessions: { ...defaultConfig().sessions, record: true },
    multiAgent: { ...defaultConfig().multiAgent, enabled: true, allowUnattributedCalls: false, autoWorktrees: false }
  });
  return dir;
}

async function teardownTempRuntime(dir: string | null): Promise<void> {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await searchIndexingSettled().catch(() => undefined);
  resetSessionSearchForTests();
  await flushDurable().catch(() => undefined);
  resetGeminiUsageForTests();
  resetInputForTests();
  configureInputDelivery(noopDeliveryHooks);
  onSwarmPersistNow(null);
  resetAgentsForTests();
  resetRecorderForTests();
  resetGeminiModelsForTests();
  resetBlockedChatsForTests();
  resetReleasedCallsForTests();
  await flushSessions().catch(() => undefined);
  resetSessionStoreForTests();
  resetDurableForTests();
  if (dir) await removeTempDir(dir);
}

async function tryParseMetaFile(filePath: string, expectedSessionId: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || parsed.id !== expectedSessionId) return null;
    return parsed;
  } catch {
    return null;
  }
}

// ============================================================================
// SUITE A — Real-Module Child-Process SIGKILL (`store.ts` + `durable.ts`)
// ============================================================================

describe('Suite A: Real-module child-process SIGKILL (store.ts + durable.ts)', () => {
  let bundleDir: string | null = null;
  let workerBundlePath = '';
  const trialDirs: string[] = [];

  beforeAll(async () => {
    bundleDir = await makeTempDir('gf-az-sigkill-bundle-');
    workerBundlePath = path.join(bundleDir, 'real-store-sigkill-worker.mjs');

    // Bundle the REAL production `store.ts`, `durable.ts`, and `config.ts` with ONLY
    // the minimal in-memory `electron` mock plugin (ZERO duplicated write/hardlink/rename logic).
    const workerEntrySource = `
      import { defaultConfig, initConfigPath, saveConfig } from './src/main/config.ts';
      import { initDurableStore, writeDurableNow } from './src/main/durable.ts';
      import {
        appendEvent,
        createSession,
        flushSessions,
        initSessionStore,
        rebindSession,
        renameSession,
        upsertMessageEvent
      } from './src/main/session/store.ts';

      const userData = process.env.GF_WORKER_USER_DATA;
      const mode = process.env.GF_WORKER_MODE || 'sigkill-trial';
      const phase = process.env.GF_WORKER_PHASE || 'writeSummary';
      const trial = Number(process.env.GF_WORKER_TRIAL || '0');
      const barrier = process.env.GF_WORKER_BARRIER || 'none';

      if (!userData) {
        throw new Error('GF_WORKER_USER_DATA is required');
      }

      const send = (msg) => {
        if (typeof process.send === 'function') {
          process.send(msg);
        }
      };
      const mkStored = (text) => ({ text, chars: text.length, truncated: false });

      async function runSigkillTrial() {
        initConfigPath(userData);
        initDurableStore(userData);
        initSessionStore(userData);
        await saveConfig({
          ...defaultConfig(),
          sessions: { ...defaultConfig().sessions, record: true }
        });

        const convId = 'az-sigkill-conv-' + trial + '-' + Date.now().toString(16);
        const session = await createSession({
          conversationId: convId,
          provider: 'gemini',
          title: 'SIGKILL Trial ' + trial + ' Initial'
        });
        const baseTime = Date.now();
        await upsertMessageEvent(session.id, {
          kind: 'user_message',
          source: 'extension',
          time: baseTime,
          messageId: 'u-anchor-' + trial,
          conversationId: convId,
          message: mkStored('anchor prompt for trial ' + trial)
        });
        const anchorText = 'anchor-final-answer-trial-' + trial;
        await upsertMessageEvent(session.id, {
          kind: 'assistant_message',
          source: 'extension',
          time: baseTime + 1,
          messageId: 'a-anchor-' + trial,
          state: 'final',
          final: true,
          message: mkStored(anchorText)
        });
        await renameSession(session.id, 'SIGKILL Trial ' + trial + ' Anchor');
        await flushSessions();
        await writeDurableNow('durable-probe', { trial, phase, stage: 'anchor', iter: 0 }, { sync: true });

        send({ type: 'ready', sessionId: session.id, convId });
        send({ type: 'ack_final', messageId: 'a-anchor-' + trial, text: anchorText });

        if (phase === 'writeSummary') {
          for (let i = 1; i <= 500; i++) {
            await appendEvent(session.id, {
              kind: 'progress',
              source: 'app',
              time: baseTime + 10 + i,
              message: mkStored('progress-' + trial + '-' + i)
            });
            await renameSession(session.id, 'SIGKILL Summary Title ' + trial + ' #' + i);
            await writeDurableNow('durable-probe', { trial, phase, iter: i }, { sync: true });
            send({ type: 'tick', phase, iter: i });
          }
        } else if (phase === 'streaming-final') {
          for (let r = 1; r <= 250; r++) {
            const msgId = 'a-stream-final-' + trial + '-' + r;
            for (let c = 1; c <= 5; c++) {
              await upsertMessageEvent(session.id, {
                kind: 'assistant_message',
                source: 'extension',
                time: baseTime + r * 100 + c,
                messageId: msgId,
                state: 'streaming',
                final: false,
                message: mkStored('streaming-chunk-' + trial + '-' + r + '-' + c)
              });
            }
            const finalText = 'committed-final-trial-' + trial + '-round-' + r;
            await upsertMessageEvent(session.id, {
              kind: 'assistant_message',
              source: 'extension',
              time: baseTime + r * 100 + 20,
              messageId: msgId,
              state: 'final',
              final: true,
              message: mkStored(finalText)
            });
            send({ type: 'ack_final', messageId: msgId, text: finalText });
            await writeDurableNow('durable-probe', { trial, phase, round: r }, { sync: true });
            await renameSession(session.id, 'Streaming Round ' + trial + ' #' + r);
            send({ type: 'tick', phase, iter: r });
          }
        } else if (phase === 'turn-end-barrier') {
          for (let t = 1; t <= 250; t++) {
            const turnId = 'turn-' + t;
            const msgId = 'turn-msg-' + t;
            const expectedText = 'turn-end-barrier-trial-' + trial + '-turn-' + t;
            await appendEvent(session.id, {
              kind: 'turn_start',
              source: 'extension',
              time: baseTime + t * 100,
              turnId
            });
            for (let c = 1; c <= 4; c++) {
              await upsertMessageEvent(session.id, {
                kind: 'assistant_message',
                source: 'extension',
                time: baseTime + t * 100 + c,
                turnId,
                messageId: msgId,
                state: 'streaming',
                final: false,
                message: mkStored(c === 4 ? expectedText : ('partial-' + trial + '-' + t + '-' + c))
              });
            }
            // Defect #1 barrier: NEVER finalize with final:true; turn_end MUST flush pending shard BEFORE appending turn_end!
            await appendEvent(session.id, {
              kind: 'turn_end',
              source: 'extension',
              time: baseTime + t * 100 + 50,
              turnId,
              outcome: 'completed'
            });
            send({ type: 'ack_turn_end', turnId, messageId: msgId, text: expectedText });
            if (t % 2 === 0) {
              await writeDurableNow('durable-probe', { trial, phase, turn: t }, { sync: true });
              await renameSession(session.id, 'TurnEnd Barrier ' + trial + ' #' + t);
            }
            send({ type: 'tick', phase, iter: t });
          }
        } else {
          // rename-flush mixed phase
          for (let r = 1; r <= 250; r++) {
            const turnId = 'turn-' + r;
            const msgId = 'rf-msg-' + trial + '-' + r;
            const finalText = 'rename-flush-final-' + trial + '-' + r;
            await appendEvent(session.id, {
              kind: 'turn_start',
              source: 'extension',
              time: baseTime + r * 100,
              turnId
            });
            await upsertMessageEvent(session.id, {
              kind: 'assistant_message',
              source: 'extension',
              time: baseTime + r * 100 + 5,
              turnId,
              messageId: msgId,
              state: 'streaming',
              final: false,
              message: mkStored('rf-draft-' + trial + '-' + r)
            });
            await upsertMessageEvent(session.id, {
              kind: 'assistant_message',
              source: 'extension',
              time: baseTime + r * 100 + 10,
              turnId,
              messageId: msgId,
              state: 'final',
              final: true,
              message: mkStored(finalText)
            });
            send({ type: 'ack_final', messageId: msgId, text: finalText });
            await appendEvent(session.id, {
              kind: 'turn_end',
              source: 'extension',
              time: baseTime + r * 100 + 20,
              turnId,
              outcome: 'completed'
            });
            await renameSession(session.id, 'RenameFlush ' + trial + ' #' + r);
            await flushSessions();
            await writeDurableNow('durable-probe', { trial, phase, iter: r }, { sync: true });
            send({ type: 'tick', phase, iter: r });
          }
        }
      }

      async function runCoalescingBoundary() {
        initConfigPath(userData);
        initDurableStore(userData);
        initSessionStore(userData);
        await saveConfig({
          ...defaultConfig(),
          sessions: { ...defaultConfig().sessions, record: true }
        });

        const convA = 'a0a0a0a0-0001-4000-8000-000000000001';
        const convB = 'b0b0b0b0-0002-4000-8000-000000000002';
        const session = await createSession({
          conversationId: convA,
          provider: 'gemini',
          title: 'Coalescing Barrier ' + barrier
        });
        const now = Date.now();
        await upsertMessageEvent(session.id, {
          kind: 'user_message',
          source: 'extension',
          time: now,
          messageId: 'u-barrier-anchor',
          conversationId: convA,
          message: mkStored('barrier anchor question')
        });
        await flushSessions();

        const msgId = 'a-barrier-' + barrier;
        const streamText = 'barrier-stream-payload-' + barrier;
        await appendEvent(session.id, {
          kind: 'turn_start',
          source: 'extension',
          time: now + 1,
          turnId: 'turn-barrier-1'
        });
        await upsertMessageEvent(session.id, {
          kind: 'assistant_message',
          source: 'extension',
          time: now + 2,
          turnId: 'turn-barrier-1',
          messageId: msgId,
          state: 'streaming',
          final: false,
          message: mkStored(streamText)
        });

        if (barrier === 'none') {
          // Intentionally invoke NO flush barrier; kill immediately within <350 ms coalescing window.
        } else if (barrier === 'final') {
          await upsertMessageEvent(session.id, {
            kind: 'assistant_message',
            source: 'extension',
            time: now + 3,
            turnId: 'turn-barrier-1',
            messageId: msgId,
            state: 'final',
            final: true,
            message: mkStored(streamText + '-final')
          });
        } else if (barrier === 'turn_end') {
          await appendEvent(session.id, {
            kind: 'turn_end',
            source: 'extension',
            time: now + 3,
            turnId: 'turn-barrier-1',
            outcome: 'completed'
          });
        } else if (barrier === 'writeSummary') {
          await renameSession(session.id, 'Renamed Via writeSummary Barrier');
        } else if (barrier === 'rebindSession') {
          const moved = await rebindSession(session.id, convA, convB);
          if (!moved) throw new Error('rebindSession unexpectedly returned false');
        } else if (barrier === 'flushSessions') {
          await flushSessions();
        } else {
          throw new Error('Unknown barrier: ' + barrier);
        }

        send({ type: 'kill_now', sessionId: session.id, msgId, barrier });
        // Stay alive until parent delivers OS SIGKILL (never exit gracefully).
        setInterval(() => {}, 10_000);
      }

      const main = mode === 'coalescing-boundary' ? runCoalescingBoundary : runSigkillTrial;
      main().catch((err) => {
        send({ type: 'fatal', error: String(err && err.stack ? err.stack : err) });
        process.exit(2);
      });
    `;

    const electronShimPlugin = {
      name: 'az-electron-shim',
      setup(b: any) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'shim' }));
        b.onLoad({ filter: /^electron$/, namespace: 'shim' }, () => ({
          contents: `
            export const app = {
              isPackaged: false,
              getPath: () => process.env.GF_WORKER_USER_DATA || process.cwd(),
              getAppPath: () => process.cwd(),
              getVersion: () => '2.1.54',
              on: () => {},
              once: () => {}
            };
            export const safeStorage = {
              isAsyncEncryptionAvailable: async () => true,
              getSelectedStorageBackend: () => 'test',
              encryptStringAsync: async (v) => Buffer.from(v, 'utf8'),
              decryptStringAsync: async (buf) => ({ result: buf.toString('utf8'), shouldReEncrypt: false })
            };
            export const ipcMain = { on: () => {}, once: () => {}, off: () => {}, removeListener: () => {}, handle: () => {} };
            export const BrowserWindow = { getAllWindows: () => [] };
            export const clipboard = { readText: () => '', writeText: () => undefined };
            export const shell = { openExternal: async () => {}, openPath: async () => '' };
            export const nativeTheme = { themeSource: 'system', shouldUseDarkColors: false, on: () => {}, off: () => {} };
            export default { app, safeStorage, ipcMain, BrowserWindow, clipboard, shell, nativeTheme };
          `,
          loader: 'js'
        }));
      }
    };

    await esbuild({
      stdin: { contents: workerEntrySource, resolveDir: REPO_ROOT, loader: 'ts' },
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node22',
      outfile: workerBundlePath,
      external: ['node:*'],
      plugins: [electronShimPlugin]
    });
  }, 30_000);

  afterEach(async () => {
    await teardownTempRuntime(null);
  });

  afterAll(async () => {
    for (const dir of trialDirs.splice(0, trialDirs.length)) {
      await removeTempDir(dir).catch(() => undefined);
    }
    if (bundleDir) {
      await removeTempDir(bundleDir).catch(() => undefined);
      bundleDir = null;
    }
  });

  async function runRealSigkillTrial(
    trial: number,
    phase: 'writeSummary' | 'streaming-final' | 'turn-end-barrier' | 'rename-flush',
    triggerTicks: number,
    staggerDelayMs: number
  ): Promise<{
    trialDir: string;
    sessionId: string;
    ackFinals: Map<string, string>;
    ackTurnEnds: Map<string, { messageId: string; text: string }>;
    killObserved: boolean;
  }> {
    const trialDir = await makeTempDir(`gf-az-sigkill-t${trial}-`);
    trialDirs.push(trialDir);

    const ackFinals = new Map<string, string>();
    const ackTurnEnds = new Map<string, { messageId: string; text: string }>();
    let sessionId = '';
    let ticks = 0;
    let killSent = false;
    let fatalError: string | null = null;
    let killTimer: NodeJS.Timeout | null = null;

    const child = fork(workerBundlePath, [], {
      env: {
        ...process.env,
        GF_WORKER_USER_DATA: trialDir,
        GF_WORKER_MODE: 'sigkill-trial',
        GF_WORKER_PHASE: phase,
        GF_WORKER_TRIAL: String(trial)
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    });

    const stderrChunks: string[] = [];
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf8')));

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('close', (code, signal) => resolve({ code, signal }));
    });

    const triggerKill = (): void => {
      if (killSent) return;
      killSent = true;
      if (staggerDelayMs <= 0) {
        child.kill('SIGKILL');
      } else {
        killTimer = setTimeout(() => {
          child.kill('SIGKILL');
        }, staggerDelayMs);
      }
    };

    // Safety backstop so a stalled child can never hang the test
    const safetyTimer = setTimeout(() => {
      if (!killSent) {
        killSent = true;
        child.kill('SIGKILL');
      }
    }, 10_000);

    child.on('message', (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return;
      const msg = raw as Record<string, unknown>;
      if (msg.type === 'ready' && typeof msg.sessionId === 'string') {
        sessionId = msg.sessionId;
      } else if (msg.type === 'ack_final' && typeof msg.messageId === 'string' && typeof msg.text === 'string') {
        ackFinals.set(msg.messageId, msg.text);
      } else if (
        msg.type === 'ack_turn_end' &&
        typeof msg.turnId === 'string' &&
        typeof msg.messageId === 'string' &&
        typeof msg.text === 'string'
      ) {
        ackTurnEnds.set(msg.turnId, { messageId: msg.messageId, text: msg.text });
      } else if (msg.type === 'tick') {
        ticks += 1;
        if (sessionId && ticks >= triggerTicks) {
          triggerKill();
        }
      } else if (msg.type === 'fatal') {
        fatalError = String(msg.error ?? 'worker fatal error');
        child.kill('SIGKILL');
      }
    });

    const exitInfo = await exitPromise;
    clearTimeout(safetyTimer);
    if (killTimer) clearTimeout(killTimer);

    if (fatalError) {
      throw new Error(`Trial ${trial} worker failed: ${fatalError}\nstderr: ${stderrChunks.join('')}`);
    }
    expect(sessionId, `Trial ${trial} never reached ready checkpoint; stderr=${stderrChunks.join('')}`).toBeTruthy();

    const killObserved = killSent && (exitInfo.signal === 'SIGKILL' || exitInfo.code !== 0);
    return { trialDir, sessionId, ackFinals, ackTurnEnds, killObserved };
  }

  it('survives 10 isolated real-module child-process SIGKILL trials across writeSummary, streaming+final, turn_end barrier (Defect #1), and rename/flush with 0 dual corruption and 0 acknowledged message loss', async () => {
    const plan: Array<{
      phase: 'writeSummary' | 'streaming-final' | 'turn-end-barrier' | 'rename-flush';
      triggerTicks: number;
      staggerDelayMs: number;
    }> = [
      { phase: 'writeSummary', triggerTicks: 3, staggerDelayMs: 0 },
      { phase: 'writeSummary', triggerTicks: 5, staggerDelayMs: 4 },
      { phase: 'streaming-final', triggerTicks: 2, staggerDelayMs: 0 },
      { phase: 'streaming-final', triggerTicks: 3, staggerDelayMs: 3 },
      { phase: 'streaming-final', triggerTicks: 4, staggerDelayMs: 6 },
      { phase: 'turn-end-barrier', triggerTicks: 2, staggerDelayMs: 0 },
      { phase: 'turn-end-barrier', triggerTicks: 3, staggerDelayMs: 3 },
      { phase: 'turn-end-barrier', triggerTicks: 4, staggerDelayMs: 5 },
      { phase: 'rename-flush', triggerTicks: 2, staggerDelayMs: 0 },
      { phase: 'rename-flush', triggerTicks: 3, staggerDelayMs: 4 }
    ];

    let dualCorruptionCount = 0;

    for (let trial = 0; trial < plan.length; trial++) {
      const spec = plan[trial]!;
      const result = await runRealSigkillTrial(trial, spec.phase, spec.triggerTicks, spec.staggerDelayMs);
      expect(result.killObserved).toBe(true);

      const sessionPath = path.join(result.trialDir, 'sessions', result.sessionId);
      const primaryMetaPath = path.join(sessionPath, 'meta.json');
      const backupMetaPath = path.join(sessionPath, 'meta.backup.json');
      const durableProbePath = path.join(result.trialDir, 'state', 'durable-probe.json');

      // 1. Verify durable.ts sync-written file is present and parses cleanly on every trial.
      const probeRaw = await fs.readFile(durableProbePath, 'utf8').catch(() => null);
      expect(probeRaw, `trial ${trial}: expected durable-probe.json to survive SIGKILL`).not.toBeNull();
      const parsedProbe = JSON.parse(probeRaw!) as { trial?: number };
      expect(parsedProbe.trial).toBe(trial);

      // 2. Verify meta.json OR meta.backup.json is intact on disk BEFORE recovery runs (0 dual corruption).
      const rawPrimary = await tryParseMetaFile(primaryMetaPath, result.sessionId);
      const rawBackup = await tryParseMetaFile(backupMetaPath, result.sessionId);
      if (!rawPrimary && !rawBackup) {
        dualCorruptionCount += 1;
      }
      expect(rawPrimary !== null || rawBackup !== null).toBe(true);

      // 3. Cold recovery via real store.ts in parent process.
      resetSessionStoreForTests();
      electronMocks.getPath.mockImplementation(() => result.trialDir);
      initConfigPath(result.trialDir);
      initDurableStore(result.trialDir);
      initSessionStore(result.trialDir);

      const recoveredSummary = await getSession(result.sessionId);
      expect(recoveredSummary).not.toBeNull();
      expect(recoveredSummary!.id).toBe(result.sessionId);

      const allEvents = await readEvents(result.sessionId);
      const canonicalMsgs = await readEvents(result.sessionId, {
        kinds: ['user_message', 'assistant_message']
      });
      const byMessageId = new Map<string, Extract<SessionEvent, { kind: 'user_message' | 'assistant_message' }>>();
      for (const ev of canonicalMsgs) {
        if ((ev.kind === 'user_message' || ev.kind === 'assistant_message') && ev.messageId) {
          byMessageId.set(ev.messageId, ev);
        }
      }

      // 4. Every acknowledged final:true message BEFORE SIGKILL MUST be intact on disk.
      expect(result.ackFinals.size).toBeGreaterThanOrEqual(1);
      for (const [msgId, expectedText] of result.ackFinals) {
        const hit = byMessageId.get(msgId);
        expect(hit, `trial ${trial}: missing acknowledged final message ${msgId}`).toBeDefined();
        expect(hit!.message.text).toBe(expectedText);
        if (hit!.kind === 'assistant_message') {
          expect(hit!.final).toBe(true);
        }
      }

      // 5. Every turn_end-committed streaming message (Defect #1 fix!) — BOTH IPC-acked AND any
      //    turn_end line already written to events.jsonl before kill — MUST be intact on disk.
      for (const [turnId, expected] of result.ackTurnEnds) {
        const hit = byMessageId.get(expected.messageId);
        expect(hit, `trial ${trial}: missing IPC-acked turn_end streaming message for ${turnId}`).toBeDefined();
        expect(hit!.message.text).toBe(expected.text);
      }
      if (spec.phase === 'turn-end-barrier') {
        const diskTurnEnds = allEvents.filter(
          (ev): ev is Extract<SessionEvent, { kind: 'turn_end' }> => ev.kind === 'turn_end' && typeof ev.turnId === 'string'
        );
        expect(diskTurnEnds.length).toBeGreaterThanOrEqual(result.ackTurnEnds.size);
        for (const te of diskTurnEnds) {
          const match = /^turn-(\d+)$/.exec(te.turnId!);
          if (!match) continue;
          const tNum = match[1]!;
          const msgId = `turn-msg-${tNum}`;
          const hit = byMessageId.get(msgId);
          expect(hit, `trial ${trial}: turn_end ${te.turnId} committed on disk without streaming shard ${msgId}`).toBeDefined();
          expect(hit!.message.text).toBe(`turn-end-barrier-trial-${trial}-turn-${tNum}`);
        }
      }

      // 6. Verify torn-tail sealing and strictly monotonic seq with 0 glued JSON lines after recovery.
      const maxSeqBeforeAppend = allEvents.reduce((max, ev) => Math.max(max, ev.seq), 0);
      if (trial % 3 === 0) {
        // Inject a synthetic unterminated torn final line on selected trials to deterministically
        // exercise sealTornTail() even when OS SIGKILL landed on a clean line boundary.
        await fs.appendFile(path.join(sessionPath, 'events.jsonl'), '{"seq":999999,"kind":"note","torn_partial":', 'utf8');
        resetSessionStoreForTests();
        initSessionStore(result.trialDir);
      }
      const postRecoveryNote = await appendEvent(result.sessionId, {
        kind: 'note',
        source: 'app',
        time: Date.now(),
        message: stored(`post-recovery-note-trial-${trial}`)
      });
      expect(postRecoveryNote.seq).toBeGreaterThan(maxSeqBeforeAppend);

      // Verify raw events.jsonl has 0 glued JSON objects on the post-recovery line and strictly monotonic valid seqs.
      const journalRaw = await fs.readFile(path.join(sessionPath, 'events.jsonl'), 'utf8');
      const rawLines = journalRaw.split('\n').filter((line) => line.length > 0);
      let lastValidSeq = 0;
      let sawPostRecoveryNote = false;
      for (const line of rawLines) {
        if (line.includes('"torn_partial":')) {
          // Sealed torn line MUST NOT have the post-recovery JSON glued onto it.
          expect(line.includes(`post-recovery-note-trial-${trial}`)).toBe(false);
          continue;
        }
        const parsed = JSON.parse(line) as SessionEvent;
        expect(parsed.seq).toBeGreaterThan(lastValidSeq);
        lastValidSeq = parsed.seq;
        if (parsed.kind === 'note' && parsed.message.text === `post-recovery-note-trial-${trial}`) {
          sawPostRecoveryNote = true;
        }
      }
      expect(sawPostRecoveryNote).toBe(true);

      // 7. Post-recovery flush settles BOTH meta.json and meta.backup.json as valid JSON with distinct inodes.
      await renameSession(result.sessionId, `Post-Recovery Settled Trial ${trial}`);
      await flushSessions();
      const settledPrimary = await tryParseMetaFile(primaryMetaPath, result.sessionId);
      const settledBackup = await tryParseMetaFile(backupMetaPath, result.sessionId);
      expect(settledPrimary).not.toBeNull();
      expect(settledBackup).not.toBeNull();
      const [pStat, bStat] = await Promise.all([
        fs.lstat(primaryMetaPath, { bigint: true }),
        fs.lstat(backupMetaPath, { bigint: true })
      ]);
      expect(pStat.ino).not.toBe(bStat.ino);
      expect(pStat.nlink).toBe(1n);
      expect(bStat.nlink).toBe(1n);
    }

    expect(dualCorruptionCount).toBe(0);
  }, 60_000);

  it('documents and proves the 350 ms streaming coalescing boundary vs all 5 synchronous flush barriers under immediate OS SIGKILL', async () => {
    const barriers = ['none', 'final', 'turn_end', 'writeSummary', 'rebindSession', 'flushSessions'] as const;

    for (const barrier of barriers) {
      const trialDir = await makeTempDir(`gf-az-barrier-${barrier}-`);
      trialDirs.push(trialDir);

      let sessionId = '';
      let msgId = '';
      let fatalError: string | null = null;

      const child = fork(workerBundlePath, [], {
        env: {
          ...process.env,
          GF_WORKER_USER_DATA: trialDir,
          GF_WORKER_MODE: 'coalescing-boundary',
          GF_WORKER_BARRIER: barrier
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc']
      });

      const exitPromise = new Promise<void>((resolve) => {
        child.once('close', () => resolve());
      });

      const safety = setTimeout(() => child.kill('SIGKILL'), 10_000);
      child.on('message', (raw: unknown) => {
        if (!raw || typeof raw !== 'object') return;
        const msg = raw as Record<string, unknown>;
        if (msg.type === 'kill_now' && typeof msg.sessionId === 'string' && typeof msg.msgId === 'string') {
          sessionId = msg.sessionId;
          msgId = msg.msgId;
          // Immediate hard kill well inside the 350 ms STREAMING_MESSAGE_WRITE_DEBOUNCE_MS window.
          child.kill('SIGKILL');
        } else if (msg.type === 'fatal') {
          fatalError = String(msg.error ?? 'worker fatal');
          child.kill('SIGKILL');
        }
      });

      await exitPromise;
      clearTimeout(safety);
      if (fatalError) throw new Error(`Barrier ${barrier} worker failed: ${fatalError}`);
      expect(sessionId).toBeTruthy();

      resetSessionStoreForTests();
      electronMocks.getPath.mockImplementation(() => trialDir);
      initConfigPath(trialDir);
      initDurableStore(trialDir);
      initSessionStore(trialDir);

      const events = await readEvents(sessionId, { kinds: ['user_message', 'assistant_message'] });
      expect(events.some((e) => e.kind === 'user_message' && e.messageId === 'u-barrier-anchor')).toBe(true);
      const foundStream = events.find((e) => e.kind === 'assistant_message' && e.messageId === msgId);

      if (barrier === 'none') {
        // Explicit contract: unfinalized streaming chunks within <350 ms remain coalesced in
        // `pendingMessageWrites` until the debounce timer or an explicit flush barrier fires.
        expect(foundStream).toBeUndefined();
      } else {
        // Every explicit barrier (final:true, turn_end, writeSummary, rebindSession, flushSessions)
        // flushes pending streaming chunks synchronously to disk BEFORE returning.
        expect(foundStream, `barrier ${barrier} failed to flush streaming chunk synchronously before SIGKILL`).toBeDefined();
        expect(foundStream!.kind === 'assistant_message' ? foundStream!.message.text : '').toContain(
          `barrier-stream-payload-${barrier}`
        );
        if (barrier === 'rebindSession') {
          const summary = await getSession(sessionId);
          expect(summary?.conversationId).toBe('b0b0b0b0-0002-4000-8000-000000000002');
        }
      }
    }
  }, 45_000);
});

// ============================================================================
// SUITE B — Deterministic Fault-Injection Matrix (`src/main/session/store.ts`)
// ============================================================================

describe('Suite B: Deterministic fault-injection matrix (src/main/session/store.ts)', () => {
  let dir: string | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('B1: preserves existing meta.json & cleans temp files on ENOSPC before sync, EIO during sync, and EIO after sync in writeFileDurably', async () => {
    dir = await initTempRuntime('gf-az-b1-sync-');
    const session = await createSession({
      conversationId: 'az-b1-conv-0001',
      provider: 'gemini',
      title: 'Initial Valid Title'
    });
    await renameSession(session.id, 'Stable Baseline Title');
    await flushSessions();

    const sDir = path.join(sessionsRoot(), session.id);
    const metaPath = path.join(sDir, 'meta.json');
    const origOpen = fs.open.bind(fs);

    for (const stage of ['before-sync', 'during-sync', 'after-sync'] as const) {
      let closeCalled = false;
      let faultFired = false;
      const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (filePath: any, flags?: any, mode?: any) => {
        const handle = await origOpen(filePath, flags, mode);
        if (!faultFired && String(filePath).includes('meta.json.') && String(filePath).endsWith('.tmp')) {
          faultFired = true;
          const origWriteFile = handle.writeFile.bind(handle);
          const origSync = handle.sync.bind(handle);
          const origClose = handle.close.bind(handle);
          handle.writeFile = (async (...args: Parameters<typeof handle.writeFile>) => {
            if (stage === 'before-sync') throw errnoError('ENOSPC', 'injected ENOSPC before sync');
            return origWriteFile(...args);
          }) as typeof handle.writeFile;
          handle.sync = (async () => {
            if (stage === 'during-sync') throw errnoError('EIO', 'injected EIO during sync');
            return origSync();
          }) as typeof handle.sync;
          handle.close = (async () => {
            closeCalled = true;
            await origClose();
            if (stage === 'after-sync') throw errnoError('EIO', 'injected EIO after sync');
          }) as typeof handle.close;
        }
        return handle;
      }) as typeof fs.open);

      try {
        await expect(renameSession(session.id, `Faulted Title ${stage}`)).rejects.toThrow(/ENOSPC|EIO/);
      } finally {
        openSpy.mockRestore();
      }

      expect(faultFired).toBe(true);
      expect(closeCalled).toBe(true);

      // Existing meta.json MUST remain uncorrupted with the prior title, and 0 .tmp files may remain.
      const diskMeta = JSON.parse(await fs.readFile(metaPath, 'utf8')) as SessionSummary;
      expect(diskMeta.title).toBe('Stable Baseline Title');
      const leftoverTmps = (await fs.readdir(sDir)).filter((f) => f.endsWith('.tmp'));
      expect(leftoverTmps).toEqual([]);

      // Cold reopen still recovers cleanly.
      resetSessionStoreForTests();
      initSessionStore(dir);
      expect((await getSession(session.id))?.title).toBe('Stable Baseline Title');
    }

    // Subsequent un-faulted write succeeds cleanly.
    await renameSession(session.id, 'Recovered After Sync Faults');
    expect((await getSession(session.id))?.title).toBe('Recovered After Sync Faults');
  });

  it('B2: falls back cleanly to writeFileDurably backup with distinct inodes when fs.link throws EXDEV or EPERM', async () => {
    dir = await initTempRuntime('gf-az-b2-link-');
    const session = await createSession({
      conversationId: 'az-b2-conv-0001',
      provider: 'gemini',
      title: 'Title V0'
    });
    // Establish initial backup + verifiedPrimaryStat so subsequent writes enter the fast hardlink-rotate path.
    await renameSession(session.id, 'Title V1');
    await renameSession(session.id, 'Title V2');

    const sDir = path.join(sessionsRoot(), session.id);
    const primaryPath = path.join(sDir, 'meta.json');
    const backupPath = path.join(sDir, 'meta.backup.json');

    for (const [idx, code] of (['EXDEV', 'EPERM'] as const).entries()) {
      const prevTitle = idx === 0 ? 'Title V2' : 'Title After EXDEV';
      const nextTitle = `Title After ${code}`;
      let linkAttempts = 0;
      const linkSpy = vi.spyOn(fs, 'link').mockImplementation(async () => {
        linkAttempts += 1;
        throw errnoError(code, `injected ${code} on fs.link`);
      });

      try {
        await renameSession(session.id, nextTitle);
      } finally {
        linkSpy.mockRestore();
      }

      expect(linkAttempts).toBeGreaterThanOrEqual(1);
      const primary = JSON.parse(await fs.readFile(primaryPath, 'utf8')) as SessionSummary;
      const backup = JSON.parse(await fs.readFile(backupPath, 'utf8')) as SessionSummary;
      expect(primary.title).toBe(nextTitle);
      expect(backup.title).toBe(prevTitle);

      const [pStat, bStat] = await Promise.all([
        fs.lstat(primaryPath, { bigint: true }),
        fs.lstat(backupPath, { bigint: true })
      ]);
      expect(pStat.ino).not.toBe(bStat.ino);
      expect(pStat.nlink).toBe(1n);
      expect(bStat.nlink).toBe(1n);
      expect((await fs.readdir(sDir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    }
  });

  it('B3: preserves valid backup and commits primary when fs.rename(backupTmp, backup) throws EPERM', async () => {
    dir = await initTempRuntime('gf-az-b3-backup-rename-');
    const session = await createSession({
      conversationId: 'az-b3-conv-0001',
      provider: 'gemini',
      title: 'Backup EPERM V0'
    });
    await renameSession(session.id, 'Backup EPERM V1');
    await renameSession(session.id, 'Backup EPERM V2');

    const sDir = path.join(sessionsRoot(), session.id);
    const primaryPath = path.join(sDir, 'meta.json');
    const backupPath = path.join(sDir, 'meta.backup.json');
    const backupBefore = JSON.parse(await fs.readFile(backupPath, 'utf8')) as SessionSummary;
    expect(backupBefore.title).toBe('Backup EPERM V1');

    const origRename = fs.rename.bind(fs);
    let backupRenameRejected = 0;
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (path.resolve(String(newPath)) === path.resolve(backupPath)) {
        backupRenameRejected += 1;
        throw errnoError('EPERM', 'injected EPERM on backup rename');
      }
      return origRename(oldPath, newPath);
    });

    try {
      await renameSession(session.id, 'Backup EPERM V3');
    } finally {
      renameSpy.mockRestore();
    }

    expect(backupRenameRejected).toBeGreaterThanOrEqual(1);
    const primaryAfter = JSON.parse(await fs.readFile(primaryPath, 'utf8')) as SessionSummary;
    const backupAfter = JSON.parse(await fs.readFile(backupPath, 'utf8')) as SessionSummary;
    expect(primaryAfter.title).toBe('Backup EPERM V3');
    // Existing valid backup was NEVER clobbered or corrupted.
    expect(backupAfter.title).toBe('Backup EPERM V1');
    expect((await fs.readdir(sDir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('B4: preserves primary & backup integrity and refuses partial rebind when fs.rename(tmp, target) throws EIO', async () => {
    dir = await initTempRuntime('gf-az-b4-primary-rename-');
    const convA = 'a1111111-1111-4111-8111-111111111111';
    const convB = 'b2222222-2222-4222-8222-222222222222';
    const session = await createSession({
      conversationId: convA,
      provider: 'gemini',
      title: 'Primary EIO V0'
    });
    await renameSession(session.id, 'Primary EIO Stable');

    const sDir = path.join(sessionsRoot(), session.id);
    const primaryPath = path.join(sDir, 'meta.json');
    const backupPath = path.join(sDir, 'meta.backup.json');
    const origRename = fs.rename.bind(fs);
    let primaryRenameRejected = 0;
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (path.resolve(String(newPath)) === path.resolve(primaryPath)) {
        primaryRenameRejected += 1;
        throw errnoError('EIO', 'injected EIO on primary rename');
      }
      return origRename(oldPath, newPath);
    });

    try {
      await expect(renameSession(session.id, 'Primary EIO Should Fail')).rejects.toThrow(/EIO/);
      const moved = await rebindSession(session.id, convA, convB);
      expect(moved).toBe(false);
    } finally {
      renameSpy.mockRestore();
    }

    expect(primaryRenameRejected).toBeGreaterThanOrEqual(2);
    expect((await fs.readdir(sDir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);

    const primaryDisk = JSON.parse(await fs.readFile(primaryPath, 'utf8')) as SessionSummary;
    const backupDisk = JSON.parse(await fs.readFile(backupPath, 'utf8')) as SessionSummary;
    expect(primaryDisk.title).toBe('Primary EIO Stable');
    expect(primaryDisk.conversationId).toBe(convA);
    expect(backupDisk.id).toBe(session.id);

    // Cold recovery matches both disk and memory state identically.
    resetSessionStoreForTests();
    initSessionStore(dir);
    const recovered = await getSession(session.id);
    expect(recovered?.title).toBe('Primary EIO Stable');
    expect(recovered?.conversationId).toBe(convA);
  });

  it('B5: repairs corrupt/truncated primary meta.json first without clobbering valid backup, and rebuilds cleanly when backup is NUL-filled', async () => {
    dir = await initTempRuntime('gf-az-b5-corrupt-repair-');
    const session = await createSession({
      conversationId: 'az-b5-conv-0001',
      provider: 'gemini',
      title: 'Repair First V0'
    });
    const now = Date.now();
    await upsertMessageEvent(session.id, {
      kind: 'user_message',
      source: 'extension',
      time: now,
      messageId: 'u-b5-1',
      conversationId: 'az-b5-conv-0001',
      message: stored('durable user question B5')
    });
    await upsertMessageEvent(session.id, {
      kind: 'assistant_message',
      source: 'extension',
      time: now + 1,
      messageId: 'a-b5-1',
      state: 'final',
      final: true,
      message: stored('durable assistant answer B5')
    });
    await renameSession(session.id, 'Repair First V1');
    await renameSession(session.id, 'Repair First V2');
    await flushSessions();

    const sDir = path.join(sessionsRoot(), session.id);
    const primaryPath = path.join(sDir, 'meta.json');
    const backupPath = path.join(sDir, 'meta.backup.json');

    // Part 1: Truncate primary meta.json while backup is valid -> MUST recover from backup and
    // repair primary FIRST without overwriting meta.backup.json with corrupt bytes.
    await fs.writeFile(primaryPath, '{"id":"truncated-corrupt', 'utf8');
    resetSessionStoreForTests();
    initSessionStore(dir);

    const renameTargets: string[] = [];
    const origRename = fs.rename.bind(fs);
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      renameTargets.push(path.basename(String(newPath)));
      return origRename(oldPath, newPath);
    });
    try {
      const recoveredFromBackup = await getSession(session.id);
      expect(recoveredFromBackup?.title).toBe('Repair First V1');
      await renameSession(session.id, 'Repair First V3');
    } finally {
      renameSpy.mockRestore();
    }
    expect(renameTargets[0]).toBe('meta.json');
    expect((JSON.parse(await fs.readFile(primaryPath, 'utf8')) as SessionSummary).title).toBe('Repair First V3');
    expect((JSON.parse(await fs.readFile(backupPath, 'utf8')) as SessionSummary).title).toBe('Repair First V1');

    // Part 2: Corrupt primary meta.json + NUL-filled meta.backup.json (size > 0 crash-zeroed file)
    // -> MUST rebuild from durable history & repair primary first without copying NUL/corrupt bytes.
    await fs.writeFile(primaryPath, '{"id":', 'utf8');
    await fs.writeFile(backupPath, '\0'.repeat(1024), 'utf8');
    resetSessionStoreForTests();
    initSessionStore(dir);

    const rebuildRenames: string[] = [];
    const rebuildSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      rebuildRenames.push(path.basename(String(newPath)));
      return origRename(oldPath, newPath);
    });
    let rebuilt: SessionSummary | null = null;
    try {
      rebuilt = await getSession(session.id);
    } finally {
      rebuildSpy.mockRestore();
    }
    expect(rebuilt).not.toBeNull();
    expect(rebuilt!.userMessages).toBe(1);
    expect(rebuildRenames).toEqual(['meta.json']);
    const repairedPrimary = JSON.parse(await fs.readFile(primaryPath, 'utf8')) as SessionSummary;
    expect(repairedPrimary.id).toBe(session.id);
    expect(repairedPrimary.userMessages).toBe(1);

    // Next valid write establishes a fresh valid backup from repaired primary with distinct inodes.
    await renameSession(session.id, 'Rebuilt And Re-Backed');
    const [pStat, bStat] = await Promise.all([
      fs.lstat(primaryPath, { bigint: true }),
      fs.lstat(backupPath, { bigint: true })
    ]);
    expect(pStat.ino).not.toBe(bStat.ino);
    expect((JSON.parse(await fs.readFile(backupPath, 'utf8')) as SessionSummary).id).toBe(session.id);
  });

  it('B6: evictIdleOpenSessions refuses eviction while pendingMessageWrites or metaDirty is non-empty, flushes cleanly, and cold re-hydration matches pre-eviction state identically', async () => {
    dir = await initTempRuntime('gf-az-b6-evict-');
    const session = await createSession({
      conversationId: 'az-b6-conv-0001',
      provider: 'gemini',
      title: 'Eviction Guard Session'
    });
    const now = Date.now();
    await upsertMessageEvent(session.id, {
      kind: 'user_message',
      source: 'extension',
      time: now,
      messageId: 'u-b6-1',
      conversationId: 'az-b6-conv-0001',
      message: stored('eviction test user prompt')
    });
    await flushSessions();

    // Queue an unfinalized streaming message -> populates BOTH pendingMessageWrites AND metaDirty/metaTimer.
    await upsertMessageEvent(session.id, {
      kind: 'assistant_message',
      source: 'extension',
      time: now + 1,
      messageId: 'a-b6-stream-1',
      state: 'streaming',
      final: false,
      message: stored('streaming chunk pending flush before eviction')
    });

    // 1. Must refuse eviction while pendingMessageWrites is non-empty (and schedules immediate shard flush).
    expect(evictIdleOpenSessions(0, Date.now() + 60_000)).toBe(0);
    expect(openSessionCount()).toBe(1);

    // Wait briefly for the queued shard write triggered by evictIdleOpenSessions to finish,
    // while metaDirty / metaTimer (1500 ms) is STILL active.
    await new Promise((resolve) => setTimeout(resolve, 60));

    // 2. Must STILL refuse eviction while metaDirty / metaTimer is non-empty.
    expect(evictIdleOpenSessions(0, Date.now() + 60_000)).toBe(0);
    expect(openSessionCount()).toBe(1);

    // Capture pre-eviction authoritative summary & events.
    const preEvictSummary = await getSession(session.id);
    const preEvictEvents = await readEvents(session.id);
    expect(preEvictSummary).not.toBeNull();
    expect(preEvictEvents.some((e) => e.kind === 'assistant_message' && e.messageId === 'a-b6-stream-1')).toBe(true);

    // 3. Flush cleanly -> now eviction succeeds and drops openSessionCount to 0.
    await flushSessions();
    expect(evictIdleOpenSessions(0, Date.now() + 60_000)).toBe(1);
    expect(openSessionCount()).toBe(0);

    // 4. Cold re-hydration matches pre-eviction state identically.
    const postEvictSummary = await getSession(session.id);
    const postEvictEvents = await readEvents(session.id);
    expect(postEvictSummary).toEqual(preEvictSummary);
    expect(postEvictEvents).toEqual(preEvictEvents);
  });
});

// ============================================================================
// SUITE C — Real `search-worker.ts` Crash & Re-Hydration (Defect #3)
// ============================================================================

describe('Suite C: Real search-worker.ts crash & re-hydration (Defect #3)', () => {
  let dir: string | null = null;

  afterEach(async () => {
    await terminateSearchWorkerForTests().catch(() => undefined);
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('indexes 30 sessions with live telemetry, survives mid-query crash with 0 false negatives, and re-hydrates 30/30 docs into respawned worker (epoch >= 2) after mid-batch initial hydration crash', async () => {
    dir = await initTempRuntime('gf-az-search-worker-');
    const suffix = randomUUID().replace(/-/g, '').slice(0, 8);
    const sessions: Array<{ id: string; sentinel: string }> = [];
    const baseTime = Date.now() - 60_000;

    for (let i = 0; i < 30; i++) {
      const sentinel = `azfts_sentinel_${String(i).padStart(2, '0')}_${suffix}`;
      const session = await createSession({
        conversationId: `az-search-conv-${String(i).padStart(2, '0')}`,
        provider: 'gemini',
        title: `Catalog Session ${String(i).padStart(2, '0')}`
      });
      await upsertMessageEvent(session.id, {
        kind: 'user_message',
        source: 'extension',
        time: baseTime + i * 10,
        messageId: `u-s-${i}`,
        conversationId: session.conversationId ?? undefined,
        message: stored(`user inquiry number ${i}`)
      });
      await upsertMessageEvent(session.id, {
        kind: 'assistant_message',
        source: 'extension',
        time: baseTime + i * 10 + 1,
        messageId: `a-s-${i}`,
        state: 'final',
        final: true,
        message: stored(`detailed response body containing unique token ${sentinel} for verification`)
      });
      sessions.push({ id: session.id, sentinel });
    }
    await flushSessions();

    // 1. Initial index build + live search worker stats telemetry.
    await searchSessions('warm_initial_index_miss_token');
    await searchIndexingSettled();

    const stats1 = await getSearchWorkerStats();
    expect(stats1).not.toBeNull();
    expect(stats1!.epoch).toBeGreaterThanOrEqual(1);
    expect(stats1!.docCount).toBe(30);
    expect(stats1!.memoryUsage.heapUsed).toBeGreaterThan(0);

    // 2. Mid-query crash: terminate worker concurrently with searchSessions() -> 0 false negatives via search.txt fallback.
    const concurrentIndices = [0, 7, 14, 21, 29];
    const queryPromises = concurrentIndices.map((idx) => searchSessions(sessions[idx]!.sentinel));
    const terminatePromise = Promise.resolve().then(() => terminateSearchWorkerForTests());
    const [replies] = await Promise.all([Promise.all(queryPromises), terminatePromise]);

    for (let k = 0; k < concurrentIndices.length; k++) {
      const target = sessions[concurrentIndices[k]!]!;
      expect(replies[k]!.results.map((r) => r.id)).toContain(target.id);
    }

    // 3. Mid-batch initial hydration crash (verifying Defect #3 fix!).
    // Reset search state & terminate worker so all 30 sessions start unhydrated (`current` & `workerSyncedStamps` empty).
    await searchIndexingSettled();
    resetSessionSearchForTests();
    await terminateSearchWorkerForTests();
    expect(currentSearchWorkerEpoch()).toBe(0);

    // Trigger initial indexing across all 30 sessions (3 batches of 12 + 12 + 6).
    // Terminate the worker the instant batch 1 spawns it (`currentSearchWorkerEpoch() > 0`).
    let epochAtCrash = 0;
    const firstPassPromise = searchSessions('initial_hydration_trigger_miss');
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const liveEpoch = currentSearchWorkerEpoch();
      if (liveEpoch > 0) {
        epochAtCrash = liveEpoch;
        await terminateSearchWorkerForTests();
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await firstPassPromise;
    await searchIndexingSettled();
    expect(epochAtCrash).toBeGreaterThanOrEqual(1);
    // Prove the mid-batch crash genuinely left the worker under-hydrated (or dead) BEFORE Defect #3 re-hydration runs.
    const midCrashStats = await getSearchWorkerStats();
    expect(midCrashStats === null || midCrashStats.docCount < 30).toBe(true);

    // Trigger post-crash indexing pass: Defect #3 fix detects `!synced || synced.epoch !== liveWorkerEpoch`
    // as `workerStale` and re-hydrates ALL 30 sessions into the respawned worker!
    await searchSessions('post_crash_rehydration_trigger_miss');
    await searchIndexingSettled();

    const statsAfter = await getSearchWorkerStats();
    expect(statsAfter).not.toBeNull();
    expect(statsAfter!.epoch).toBeGreaterThanOrEqual(2);
    expect(statsAfter!.epoch).toBeGreaterThan(epochAtCrash);
    expect(statsAfter!.docCount).toBe(30);
    expect(statsAfter!.memoryUsage.heapUsed).toBeGreaterThan(0);

    // Verify 30/30 sentinel queries match accurately with 0 false negatives.
    for (const target of sessions) {
      const reply = await searchSessions(target.sentinel);
      expect(reply.results).toHaveLength(1);
      expect(reply.results[0]!.id).toBe(target.id);
    }
  }, 45_000);
});

// ============================================================================
// SUITE D — Real `bridge.ts` MCP Bridge Ledger Faults, Transient Recovery &
//           Restart / Rebind Ownership (Defect #4)
// ============================================================================

describe('Suite D: Real bridge.ts MCP bridge ledger faults, transient recovery (Defect #4) & restart ownership', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    publishBridgeMcpEndpoint(null);
    if (endpoint) {
      await endpoint.stop().catch(() => undefined);
      endpoint = null;
    }
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  async function setupBridgeWorkspace(prefix: string) {
    dir = await initTempRuntime(prefix);
    const workDir = path.join(dir, 'workspace');
    await fs.mkdir(workDir, { recursive: true });
    await fs.writeFile(path.join(workDir, 'readme.txt'), 'absolute zero bridge durability\n', 'utf8');

    const cfg = defaultConfig();
    await saveConfig({
      ...cfg,
      roots: [{ name: 'ws', path: workDir }],
      capabilities: { ...DEFAULT_CAPABILITIES, browse: true, search: true, read: true, metadata: true, create: true, edit: true },
      readOnly: false,
      sessions: { ...cfg.sessions, record: true },
      ui: { ...cfg.ui, geminiContextMode: false },
      multiAgent: { ...cfg.multiAgent, enabled: true, autoWorktrees: false, allowUnattributedCalls: false }
    });

    endpoint = await startMcpServer(() => {
      const live = getConfig();
      return {
        roots: live.roots,
        caps: { ...live.capabilities },
        readOnly: live.readOnly,
        sessionTools: live.sessions.record,
        agentTools: live.multiAgent.enabled
      };
    });
    const directDispatch = endpoint.callTool!;
    const callToolSpy = vi.fn(async (surface, name, args, options) =>
      directDispatch(surface, name, args, options)
    );
    publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication, callToolSpy);

    return { dir, workDir, directDispatch, callToolSpy };
  }

  async function bootPairedPrime(options: {
    baseDir: string;
    conv: string;
    slotId: string;
    browserId?: string;
    reuseSessionId?: string;
    inputId?: string;
    messageId?: string;
    source?: { tab: number; documentId: string; navigationEpoch: number };
    reAckExistingInput?: boolean;
    reuseProof?: string;
    reuseProtectedSnapshot?: string;
  }) {
    const port = await startBridge();
    expect(port).toBeGreaterThan(0);
    const base = `http://127.0.0.1:${port}`;
    const profileDir = path.join(options.baseDir, options.slotId, 'gemini-staging-chrome-profile');
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(
      path.join(profileDir, '.cos-staging-profile.json'),
      JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile: profileDir }),
      'utf8'
    );
    const browserId = options.browserId ?? randomUUID().replace(/-/g, '');
    let proof: string;
    if (options.reuseProof && options.reuseProtectedSnapshot) {
      // Simulate cold process restart: fresh GeminiMainBrowserOwner restores persisted grant from secrets.bin.
      (mainGeminiBrowserOwner as unknown as { slotGenerations?: Map<string, number> }).slotGenerations?.clear();
      const parsed = JSON.parse(options.reuseProtectedSnapshot) as Record<string, unknown>;
      parsed.bridgePort = port!;
      expect(mainGeminiBrowserOwner.restoreProtectedSnapshot(options.slotId, JSON.stringify(parsed))).toBe(true);
      proof = options.reuseProof;
    } else {
      proof = mainGeminiBrowserOwner.enrollAfterNativeApproval({
        approved: true,
        profilePath: profileDir,
        extensionOrigin: EXTENSION_ORIGIN,
        browserId,
        bridgePort: port!,
        tier: 'pro',
        slotId: options.slotId,
        label: 'AZ Pro'
      })!;
    }
    expect(mainGeminiBrowserOwner.selectSlot(options.slotId)).toBe(true);
    await selectGeminiEnrollment(options.slotId);
    observeGeminiModels(
      { ok: true, state: 'open', modes: [{ modeId: 'neon-az', label: '4 Neon', enabled: true, efforts: ['high'] }] },
      { slotId: options.slotId, accountTier: 'pro', passive: true }
    );

    const baseHeaders = {
      origin: EXTENSION_ORIGIN,
      'x-extension-host': 'browser',
      'x-extension-version': APP_VERSION,
      'x-extension-protocol': String(BRIDGE_PROTOCOL),
      'x-extension-browser': browserId
    };
    const hello = await httpJson(`${base}/hello`, 'GET', undefined, baseHeaders);
    expect(hello.status).toBe(200);
    const paired = await httpJson(`${base}/pair`, 'POST', { nonce: hello.body.pairNonce }, baseHeaders);
    expect(paired.status).toBe(200);
    const gHeaders = {
      ...baseHeaders,
      authorization: `Bearer ${paired.body.token}`,
      'x-extension-gemini-proof': proof
    };

    const sessionId =
      options.reuseSessionId ??
      (await createSession({ conversationId: options.conv, provider: 'gemini', title: 'AZ Bridge Prime' })).id;

    const inputId = options.inputId ?? randomUUID();
    const messageId = options.messageId ?? `u-${inputId.slice(0, 8)}`;
    const source = options.source ?? { tab: 91, documentId: `doc-az-${inputId.slice(0, 8)}`, navigationEpoch: 1 };
    const owner = `${source.tab}:${source.documentId}:0`;

    if (!options.reAckExistingInput) {
      await enqueueInput({
        id: inputId,
        sessionId,
        provider: 'gemini',
        geminiChatMode: 'chat',
        text: 'AZ durability prime prompt',
        mode: 'auto',
        dueAt: Date.now(),
        model: 'neon',
        reasoningEffort: 'high'
      });
      const claim1 = await httpJson(
        `${base}/input/claim`,
        'POST',
        { id: inputId, owner, conversationId: options.conv, requiresAuthorization: true, provider: 'gemini', source },
        gHeaders
      );
      expect(claim1.status).toBe(200);
      const claim2 = await httpJson(
        `${base}/input/claim`,
        'POST',
        { id: inputId, owner, conversationId: options.conv, authorize: true },
        gHeaders
      );
      expect(claim2.status).toBe(200);
    }

    const ack = await httpJson(
      `${base}/input/ack`,
      'POST',
      { id: inputId, owner, conversationId: options.conv, messageId, provider: 'gemini', source },
      gHeaders
    );
    expect(ack.status).toBe(200);

    return {
      base,
      gHeaders,
      browserId,
      proof,
      protectedSnapshot: mainGeminiBrowserOwner.protectedSnapshot(options.slotId)!,
      sessionId,
      inputId,
      messageId,
      source,
      owner
    };
  }

  it('D1: fails closed with HTTP 503 idempotency_state_unavailable and 0 tool executions on corrupt, truncated, NUL, and duplicate-key ledgers', async () => {
    const { dir: baseDir, callToolSpy } = await setupBridgeWorkspace('gf-az-d1-corrupt-');
    const ledgerPath = path.join(baseDir, 'state', 'mcp-bridge-calls.json');
    await fs.mkdir(path.dirname(ledgerPath), { recursive: true });

    const conv = '1111222233334444';
    const slotId = 'slot-azd111111111';
    const dupKey = createHash('sha256').update(`${conv}\0dup-call-1`).digest('hex');
    const dupFp = createHash('sha256').update('dup-fp-1').digest('hex');
    const dupRow = {
      key: dupKey,
      fingerprint: dupFp,
      callId: 'dup-call-1',
      requestId: `cosmcp_${dupKey}`,
      state: 'completed',
      conversationId: conv,
      mutating: false,
      response: { status: 200, body: { ok: true, content: [] } }
    };

    const corruptShapes: Array<{ label: string; raw: string }> = [
      { label: 'corrupt-json', raw: '{not valid json!!!' },
      { label: 'truncated-json', raw: `{"version":1,"calls":[{"key":"${'a'.repeat(64)}"` },
      { label: 'nul-filled', raw: '\0'.repeat(256) },
      { label: 'duplicate-key', raw: JSON.stringify({ version: 1, calls: [dupRow, dupRow] }) }
    ];

    let reuseSessionId: string | undefined;
    for (const shape of corruptShapes) {
      await shutdownBridge().catch(() => undefined);
      resetBridgeForTests();
      callToolSpy.mockClear();

      await fs.writeFile(ledgerPath, shape.raw, 'utf8');
      const boot = await bootPairedPrime({ baseDir, conv, slotId, reuseSessionId });
      reuseSessionId = boot.sessionId;

      const res = await httpJson(
        `${boot.base}/mcp-bridge/call`,
        'POST',
        {
          conversationId: conv,
          provider: 'gemini',
          agentCommandId: boot.inputId,
          callId: `d1-call-${shape.label}`,
          surface: 'core',
          name: 'read',
          arguments: { paths: ['/ws/readme.txt'] },
          source: boot.source
        },
        boot.gHeaders
      );
      expect(res.status, `shape ${shape.label}`).toBe(503);
      expect(res.body, `shape ${shape.label}`).toMatchObject({
        error: 'idempotency_state_unavailable',
        executed: false
      });
      expect(callToolSpy, `shape ${shape.label}`).toHaveBeenCalledTimes(0);
    }
  });

  it('D2: recovers cleanly from transient EBUSY lock and on-disk ledger repair without permanently poisoning ensureMcpBridgeLedger (Defect #4)', async () => {
    const { dir: baseDir, callToolSpy } = await setupBridgeWorkspace('gf-az-d2-ebusy-');
    const ledgerPath = path.join(baseDir, 'state', 'mcp-bridge-calls.json');
    await fs.mkdir(path.dirname(ledgerPath), { recursive: true });
    await fs.writeFile(ledgerPath, JSON.stringify({ version: 1, calls: [] }), 'utf8');

    const conv = '2222333344445555';
    const slotId = 'slot-azd222222222';

    // 1. Hold transient EBUSY lock across startBridge()'s eager ensureMcpBridgeLedger() AND the first
    //    /mcp-bridge/call -> startup stays alive and first call fails closed with 503.
    const origReadFile = fs.readFile.bind(fs);
    let ebusyCount = 0;
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (filePath: any, options?: any) => {
      if (path.resolve(String(filePath)) === path.resolve(ledgerPath)) {
        ebusyCount += 1;
        throw errnoError('EBUSY', 'EBUSY: resource busy or locked');
      }
      return origReadFile(filePath, options);
    }) as typeof fs.readFile);

    let boot!: Awaited<ReturnType<typeof bootPairedPrime>>;
    let lockedRes: { status: number; body: any; text: string };
    try {
      boot = await bootPairedPrime({ baseDir, conv, slotId });
      const countAfterBoot = ebusyCount;
      expect(countAfterBoot).toBeGreaterThanOrEqual(1);

      lockedRes = await httpJson(
        `${boot.base}/mcp-bridge/call`,
        'POST',
        {
          conversationId: conv,
          provider: 'gemini',
          agentCommandId: boot.inputId,
          callId: 'd2-ebusy-call-1',
          surface: 'core',
          name: 'read',
          arguments: { paths: ['/ws/readme.txt'] },
          source: boot.source
        },
        boot.gHeaders
      );
      expect(ebusyCount).toBeGreaterThan(countAfterBoot);
    } finally {
      readSpy.mockRestore();
    }

    expect(lockedRes!.status).toBe(503);
    expect(lockedRes!.body).toMatchObject({ error: 'idempotency_state_unavailable', executed: false });
    expect(callToolSpy).toHaveBeenCalledTimes(0);

    // 2. Lock released WITHOUT restarting bridge -> next call MUST succeed (ledger loader NOT poisoned!).
    const recoveredRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        agentCommandId: boot.inputId,
        callId: 'd2-ebusy-call-1',
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/ws/readme.txt'] },
        source: boot.source
      },
      boot.gHeaders
    );
    expect(recoveredRes.status).toBe(200);
    expect(recoveredRes.body?.ok).toBe(true);
    expect(JSON.stringify(recoveredRes.body?.content)).toContain('absolute zero bridge durability');
    expect(callToolSpy).toHaveBeenCalledTimes(1);

    // 3. Also verify corrupt-then-repair recovery on a fresh cold bridge without restarting after repair.
    await shutdownBridge();
    resetBridgeForTests();
    callToolSpy.mockClear();
    await fs.writeFile(ledgerPath, '{"corrupt', 'utf8');
    const boot2 = await bootPairedPrime({ baseDir, conv, slotId, reuseSessionId: boot.sessionId });

    const badRes = await httpJson(
      `${boot2.base}/mcp-bridge/call`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        agentCommandId: boot2.inputId,
        callId: 'd2-repair-call-2',
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/ws/readme.txt'] },
        source: boot2.source
      },
      boot2.gHeaders
    );
    expect(badRes.status).toBe(503);
    expect(callToolSpy).toHaveBeenCalledTimes(0);

    // Repair ledger on disk -> subsequent call on the SAME live bridge succeeds cleanly.
    await fs.writeFile(ledgerPath, JSON.stringify({ version: 1, calls: [] }), 'utf8');
    const repairedRes = await httpJson(
      `${boot2.base}/mcp-bridge/call`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        agentCommandId: boot2.inputId,
        callId: 'd2-repair-call-2',
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/ws/readme.txt'] },
        source: boot2.source
      },
      boot2.gHeaders
    );
    expect(repairedRes.status).toBe(200);
    expect(repairedRes.body?.ok).toBe(true);
    expect(callToolSpy).toHaveBeenCalledTimes(1);
  });

  it('D3: blocks post-admission crash replay across cold restart with exact 409 call_outcome_unknown and blocks mutated args with 409 call_id_conflict (0 executions)', async () => {
    const { dir: baseDir, directDispatch, callToolSpy } = await setupBridgeWorkspace('gf-az-d3-crash-');
    const ledgerPath = path.join(baseDir, 'state', 'mcp-bridge-calls.json');

    // Spy on fs.open to verify durable { sync: true } fsync executes on ledger temp file BEFORE tool dispatch.
    let ledgerSyncCount = 0;
    const origOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (filePath: any, flags?: any, mode?: any) => {
      const handle = await origOpen(filePath, flags, mode);
      if (String(filePath).includes('mcp-bridge-calls.json.') && String(filePath).endsWith('.tmp')) {
        const origSync = handle.sync.bind(handle);
        handle.sync = (async () => {
          ledgerSyncCount += 1;
          return origSync();
        }) as typeof handle.sync;
      }
      return handle;
    }) as typeof fs.open);

    const conv = '3333444455556666';
    const slotId = 'slot-azd333333333';
    const browserId = randomUUID().replace(/-/g, '');
    const inputId = randomUUID();
    const messageId = `u-d3-${inputId.slice(0, 8)}`;
    const source = { tab: 93, documentId: `doc-d3-${inputId.slice(0, 8)}`, navigationEpoch: 1 };
    const callId = 'az-d3-mutating-crash-001';
    const patchArgs = {
      patch: '*** Begin Patch\n*** Add File: /ws/d3-never-created.txt\n+should not execute on replay\n*** End Patch'
    };

    let syncsAtDispatch = 0;
    let diskStateAtDispatch: string | null = null;
    callToolSpy.mockImplementationOnce(async (_surface, _name, _args, options) => {
      syncsAtDispatch = ledgerSyncCount;
      const disk = JSON.parse(await fs.readFile(ledgerPath, 'utf8')) as {
        calls: Array<{ requestId: string; state: string; mutating?: boolean }>;
      };
      const row = disk.calls.find((c) => c.requestId === options.requestId);
      diskStateAtDispatch = row ? `${row.state}:mut=${String(row.mutating)}` : null;
      // Simulate process crash after durable admission before completion.
      throw new Error('simulated_crash_after_durable_admission');
    });

    const boot1 = await bootPairedPrime({ baseDir, conv, slotId, browserId, inputId, messageId, source });

    const crashedAttempt = await httpJson(
      `${boot1.base}/mcp-bridge/call`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        agentCommandId: inputId,
        callId,
        surface: 'core',
        name: 'apply_patch',
        arguments: patchArgs,
        source
      },
      boot1.gHeaders
    );
    openSpy.mockRestore();

    expect(crashedAttempt.status).toBe(503);
    expect(syncsAtDispatch).toBeGreaterThanOrEqual(1);
    expect(diskStateAtDispatch).toBe('admitted:mut=true');
    // Persisted ledger MUST still hold the uncompleted `admitted` record on disk before restart.
    const preRestartDisk = JSON.parse(await fs.readFile(ledgerPath, 'utf8')) as {
      calls: Array<{ callId: string; state: string; mutating?: boolean }>;
    };
    expect(preRestartDisk.calls.find((c) => c.callId === callId)).toMatchObject({
      callId,
      state: 'admitted',
      mutating: true
    });

    // Cold restart preserving durable input & ledger on disk, with IDENTICAL identity tuple.
    await flushDurable();
    await shutdownBridge();
    resetBridgeForTests();
    resetInputForTests();
    callToolSpy.mockReset();
    callToolSpy.mockImplementation((surface, name, args, options) =>
      directDispatch(surface, name, args, options)
    );

    const boot2 = await bootPairedPrime({
      baseDir,
      conv,
      slotId,
      browserId,
      reuseSessionId: boot1.sessionId,
      inputId,
      messageId,
      source,
      reAckExistingInput: true,
      reuseProof: boot1.proof,
      reuseProtectedSnapshot: boot1.protectedSnapshot
    });

    // 1. Exact replay with identical (browserId, source, agentCommandId, conversationId, callId, args)
    //    -> MUST return exact HTTP 409 { error: 'call_outcome_unknown', callId } and 0 executions!
    const exactReplay = await httpJson(
      `${boot2.base}/mcp-bridge/call`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        agentCommandId: inputId,
        callId,
        surface: 'core',
        name: 'apply_patch',
        arguments: patchArgs,
        source
      },
      boot2.gHeaders
    );
    expect(exactReplay.status).toBe(409);
    expect(exactReplay.body).toEqual({ error: 'call_outcome_unknown', callId });
    expect(callToolSpy).toHaveBeenCalledTimes(0);

    // Persisted ledger converted admitted entry to terminal 409 call_outcome_unknown record.
    const postRestartDisk = JSON.parse(await fs.readFile(ledgerPath, 'utf8')) as {
      calls: Array<{ callId: string; state: string; response?: { status: number; body?: unknown } }>;
    };
    expect(postRestartDisk.calls.find((c) => c.callId === callId)).toMatchObject({
      callId,
      state: 'completed',
      response: { status: 409, body: { error: 'call_outcome_unknown', callId } }
    });

    // 2. Mutated args on the SAME callId -> HTTP 409 { error: 'call_id_conflict', executed: false } (0 executions).
    const mutatedReplay = await httpJson(
      `${boot2.base}/mcp-bridge/call`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        agentCommandId: inputId,
        callId,
        surface: 'core',
        name: 'apply_patch',
        arguments: {
          patch: '*** Begin Patch\n*** Add File: /ws/d3-mutated.txt\n+mutated args\n*** End Patch'
        },
        source
      },
      boot2.gHeaders
    );
    expect(mutatedReplay.status).toBe(409);
    expect(mutatedReplay.body).toEqual({ error: 'call_id_conflict', executed: false });
    expect(callToolSpy).toHaveBeenCalledTimes(0);
  });

  it('D4: blocks cross-conversation mutating replay after rebindSession(convA -> convB) + cold restart with 409 call_outcome_unknown (0 executions)', async () => {
    const { dir: baseDir, directDispatch, callToolSpy } = await setupBridgeWorkspace('gf-az-d4-rebind-');

    const convA = 'aaaa1111-1111-4111-8111-111111111111';
    const convB = 'bbbb2222-2222-4222-8222-222222222222';
    const slotId = 'slot-azd444444444';
    const callId = 'az-d4-cross-conv-mutate-001';
    const patchArgs = {
      patch: '*** Begin Patch\n*** Add File: /ws/d4-cross-conv.txt\n+must not replay across rebind\n*** End Patch'
    };

    // Crash after durable admission on convA.
    callToolSpy.mockImplementationOnce(async () => {
      throw new Error('simulated_crash_on_convA');
    });
    const bootA = await bootPairedPrime({ baseDir, conv: convA, slotId });
    const attemptA = await httpJson(
      `${bootA.base}/mcp-bridge/call`,
      'POST',
      {
        conversationId: convA,
        provider: 'gemini',
        agentCommandId: bootA.inputId,
        callId,
        surface: 'core',
        name: 'apply_patch',
        arguments: patchArgs,
        source: bootA.source
      },
      bootA.gHeaders
    );
    expect(attemptA.status).toBe(503);
    expect(callToolSpy).toHaveBeenCalledTimes(1);

    // Rebind the SAME durable session from convA -> convB, then cold-restart bridge & store.
    const rebound = await rebindSession(bootA.sessionId, convA, convB);
    expect(rebound).toBe(true);
    await flushSessions();
    await flushDurable();
    await shutdownBridge();
    resetBridgeForTests();
    resetSessionStoreForTests();
    initSessionStore(baseDir);

    callToolSpy.mockReset();
    callToolSpy.mockImplementation((surface, name, args, options) =>
      directDispatch(surface, name, args, options)
    );

    const bootB = await bootPairedPrime({
      baseDir,
      conv: convB,
      slotId,
      reuseSessionId: bootA.sessionId
    });

    // Cross-conversation replay on convB with identical callId + args -> MUST fail closed with 409 call_outcome_unknown and 0 executions!
    const crossReplay = await httpJson(
      `${bootB.base}/mcp-bridge/call`,
      'POST',
      {
        conversationId: convB,
        provider: 'gemini',
        agentCommandId: bootB.inputId,
        callId,
        surface: 'core',
        name: 'apply_patch',
        arguments: patchArgs,
        source: bootB.source
      },
      bootB.gHeaders
    );
    expect(crossReplay.status).toBe(409);
    expect(crossReplay.body).toEqual({ error: 'call_outcome_unknown', callId });
    expect(callToolSpy).toHaveBeenCalledTimes(0);

    // Cross-conversation replay on convB with mutated args -> 409 call_id_conflict and 0 executions!
    const crossMutated = await httpJson(
      `${bootB.base}/mcp-bridge/call`,
      'POST',
      {
        conversationId: convB,
        provider: 'gemini',
        agentCommandId: bootB.inputId,
        callId,
        surface: 'core',
        name: 'apply_patch',
        arguments: {
          patch: '*** Begin Patch\n*** Add File: /ws/d4-other.txt\n+mutated\n*** End Patch'
        },
        source: bootB.source
      },
      bootB.gHeaders
    );
    expect(crossMutated.status).toBe(409);
    expect(crossMutated.body).toEqual({ error: 'call_id_conflict', executed: false });
    expect(callToolSpy).toHaveBeenCalledTimes(0);
  });
});

// ============================================================================
// SUITE E — Isolated Upgrade & Rollback Rehearsal (`v1 ↔ v2 ↔ v1`, Defect #2)
// ============================================================================

describe('Suite E: Isolated upgrade (v1 -> v2) and rollback + mutate + re-upgrade (v2 -> v1 -> v2, Defect #2)', () => {
  let dir: string | null = null;

  afterEach(async () => {
    await terminateSearchWorkerForTests().catch(() => undefined);
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('E1 (Upgrade v1 -> v2): opens Wave 7 v1 fixture (meta without __inlineJournalMessages/__eventsSize, legacy messages.json, inline events.jsonl messages, v1 search.txt) preserving 100% messages, summary, and search hits', async () => {
    dir = await initTempRuntime('gf-az-e1-upgrade-');
    const sessionId = '2026-12-01-a1b2c3d4';
    const convId = 'conv-v1-upgrade-0001';
    const sDir = path.join(sessionsRoot(), sessionId);
    await fs.mkdir(sDir, { recursive: true });

    const t0 = Date.now() - 120_000;
    const legacyJsonToken = 'v1_legacy_messages_json_token_alpha99';
    const inlineJournalToken = 'v1_inline_journal_token_beta77';

    // 1. Legacy v1 events.jsonl with inline user_message & assistant_message (not in messages.json) + tool_call.
    const journalEvents: SessionEvent[] = [
      {
        seq: 1,
        time: t0,
        source: 'app',
        kind: 'session_start',
        conversationId: convId,
        title: 'Wave 7 Legacy V1 Session'
      },
      {
        seq: 2,
        time: t0 + 10,
        source: 'extension',
        kind: 'turn_start',
        turnId: 'turn-v1-1'
      },
      {
        seq: 3,
        time: t0 + 20,
        source: 'extension',
        kind: 'user_message',
        turnId: 'turn-v1-1',
        conversationId: convId,
        message: stored(`legacy inline question mentioning ${inlineJournalToken}`)
      },
      {
        seq: 4,
        time: t0 + 30,
        source: 'extension',
        kind: 'assistant_message',
        turnId: 'turn-v1-1',
        state: 'final',
        final: true,
        message: stored('legacy inline assistant reply preserved on upgrade')
      },
      {
        seq: 5,
        time: t0 + 40,
        source: 'extension',
        kind: 'turn_end',
        turnId: 'turn-v1-1',
        outcome: 'completed'
      }
    ];
    await fs.writeFile(
      path.join(sDir, 'events.jsonl'),
      journalEvents.map((ev) => `${JSON.stringify(ev)}\n`).join(''),
      'utf8'
    );

    // 2. Legacy v1 messages.json canonical map (NO messages/ shard directory yet!).
    const legacyCanonicalMessages = {
      'user_message\u0000u-v1-map-1': {
        seq: 6,
        origin: 6,
        time: t0 + 50,
        source: 'extension',
        kind: 'user_message',
        messageId: 'u-v1-map-1',
        conversationId: convId,
        message: stored(`legacy messages.json prompt with ${legacyJsonToken}`)
      },
      'assistant_message\u0000a-v1-map-1': {
        seq: 7,
        origin: 7,
        time: t0 + 60,
        source: 'extension',
        kind: 'assistant_message',
        messageId: 'a-v1-map-1',
        state: 'final',
        final: true,
        message: stored('legacy messages.json final answer preserved on upgrade')
      }
    };
    await fs.writeFile(path.join(sDir, 'messages.json'), JSON.stringify(legacyCanonicalMessages, null, 2), 'utf8');

    // 3. Wave 7 (917dcd9) v1 meta.json — explicitly WITHOUT __inlineJournalMessages and WITHOUT __eventsSize.
    const v1Meta: Record<string, unknown> = {
      id: sessionId,
      title: 'Wave 7 Legacy V1 Session',
      titleSource: 'manual',
      provider: 'gemini',
      conversationId: convId,
      chatIds: [convId],
      startedAt: t0,
      updatedAt: t0 + 60,
      endedAt: null,
      events: 7,
      timelineTurns: {},
      nativeQuestion: null,
      requestTurns: {},
      userMessages: 2,
      toolCalls: 0,
      lastToolCallAt: null,
      lastToolActivity: null,
      lastAssistantFinalAt: t0 + 60,
      lastAnswerLine: 'legacy messages.json final answer preserved on upgrade',
      approvalWaitingAt: null,
      lastTurnEndAt: t0 + 40,
      lastFinishReportAt: null,
      processExitNonzero: 0,
      toolRejected: 0,
      toolInternalErrors: 0,
      errors: 0,
      estimatedTokens: 64,
      contextTokens: 64,
      lastHandoffId: null,
      lastHandoffAt: null,
      lastCommittedResumeHandoffId: null,
      lastTurnOutcome: 'completed',
      activeTurnId: null,
      finishTurn: null,
      agents: [],
      origin: null,
      __historySeq: 7,
      __canonicalProjection: 1,
      __tokenEstimate: 2
    };
    expect('__inlineJournalMessages' in v1Meta).toBe(false);
    expect('__eventsSize' in v1Meta).toBe(false);
    await fs.writeFile(path.join(sDir, 'meta.json'), JSON.stringify(v1Meta, null, 2), 'utf8');

    // 4. Legacy v1 search.txt header (`1:...` instead of `2:...`).
    await fs.writeFile(
      sessionSearchIndexPath(sessionId),
      `1:${t0 + 60}:7\nstale v1 truncated search text\n`,
      'utf8'
    );

    // Cold open on current v2 store.ts & search.ts.
    resetSessionStoreForTests();
    resetSessionSearchForTests();
    initSessionStore(dir);

    const summary = await getSession(sessionId);
    expect(summary).not.toBeNull();
    expect(summary!.title).toBe('Wave 7 Legacy V1 Session');
    expect(summary!.conversationId).toBe(convId);
    expect(summary!.userMessages).toBe(2);

    const allEvents = await readEvents(sessionId);
    const messagesOnly = await readEvents(sessionId, { kinds: ['user_message', 'assistant_message'] });
    expect(messagesOnly).toHaveLength(4);
    expect(messagesOnly.some((e) => e.kind === 'user_message' && e.message.text.includes(inlineJournalToken))).toBe(true);
    expect(messagesOnly.some((e) => e.kind === 'assistant_message' && e.message.text.includes('legacy inline assistant reply'))).toBe(true);
    expect(messagesOnly.some((e) => e.kind === 'user_message' && e.message.text.includes(legacyJsonToken))).toBe(true);
    expect(messagesOnly.some((e) => e.kind === 'assistant_message' && e.message.text.includes('legacy messages.json final answer'))).toBe(true);
    expect(allEvents.length).toBeGreaterThanOrEqual(7);

    // Search rebuilds v1 search.txt -> v2 and finds BOTH legacy messages.json & inline events.jsonl tokens!
    await searchSessions('warm_v1_upgrade_indexer');
    await searchIndexingSettled();

    const hitInline = await searchSessions(inlineJournalToken);
    expect(hitInline.results.map((r) => r.id)).toContain(sessionId);
    const hitLegacyJson = await searchSessions(legacyJsonToken);
    expect(hitLegacyJson.results.map((r) => r.id)).toContain(sessionId);

    const upgradedSearchTxt = await fs.readFile(sessionSearchIndexPath(sessionId), 'utf8');
    expect(upgradedSearchTxt.startsWith('2:')).toBe(true);
  });

  it('E2 (Rollback + Mutate + Re-Upgrade v2 -> v1 -> v2, Defect #2): detects stale __inlineJournalMessages:0 / __eventsSize when v1 rollback appends inline user_message, losing 0 messages', async () => {
    dir = await initTempRuntime('gf-az-e2-rollback-');
    const convId = 'conv-v2-rollback-0001';
    const session = await createSession({
      conversationId: convId,
      provider: 'gemini',
      title: 'V2 Rollback Rehearsal'
    });
    const t0 = Date.now() - 30_000;

    // 1. Write normal v2 session data (canonical shards in messages/*.json + turn boundaries in events.jsonl).
    await appendEvent(session.id, {
      kind: 'turn_start',
      source: 'extension',
      time: t0,
      turnId: 'turn-v2-1'
    });
    await upsertMessageEvent(session.id, {
      kind: 'user_message',
      source: 'extension',
      time: t0 + 1,
      turnId: 'turn-v2-1',
      messageId: 'u-v2-shard-1',
      conversationId: convId,
      message: stored('original v2 sharded user message')
    });
    await upsertMessageEvent(session.id, {
      kind: 'assistant_message',
      source: 'extension',
      time: t0 + 2,
      turnId: 'turn-v2-1',
      messageId: 'a-v2-shard-1',
      state: 'final',
      final: true,
      message: stored('original v2 sharded assistant answer')
    });
    await appendEvent(session.id, {
      kind: 'turn_end',
      source: 'extension',
      time: t0 + 3,
      turnId: 'turn-v2-1',
      outcome: 'completed'
    });
    await flushSessions();

    const sDir = path.join(sessionsRoot(), session.id);
    const metaPath = path.join(sDir, 'meta.json');
    const eventsPath = path.join(sDir, 'events.jsonl');

    // Confirm v2 persisted __inlineJournalMessages: 0 and exact __eventsSize matching events.jsonl!
    const v2MetaBefore = JSON.parse(await fs.readFile(metaPath, 'utf8')) as Record<string, any>;
    const v2EventsSizeBefore = (await fs.stat(eventsPath)).size;
    expect(v2MetaBefore.__inlineJournalMessages).toBe(0);
    expect(v2MetaBefore.__eventsSize).toBe(v2EventsSizeBefore);
    const prevHistorySeq = Number(v2MetaBefore.__historySeq);
    expect(prevHistorySeq).toBeGreaterThanOrEqual(4);

    // Close v2 store completely (simulating rollback to Wave 7 / 917dcd9 binary).
    resetSessionStoreForTests();
    resetSessionSearchForTests();

    // 2. Simulate 917dcd9 v1 rollback writer:
    //    Appends a new inline user_message directly to events.jsonl (no shard in messages/)
    //    and rewrites meta.json preserving the unknown v2 fields (__inlineJournalMessages: 0
    //    and STALE __eventsSize) while advancing __historySeq, events, userMessages, updatedAt!
    const rollbackSeq = prevHistorySeq + 1;
    const rollbackSentinel = 'v1_rollback_inline_user_message_sentinel_007';
    const rollbackInlineEvent: SessionEvent = {
      seq: rollbackSeq,
      time: t0 + 500,
      source: 'extension',
      kind: 'user_message',
      conversationId: convId,
      message: stored(`message written during v1 rollback: ${rollbackSentinel}`)
    };
    await fs.appendFile(eventsPath, `${JSON.stringify(rollbackInlineEvent)}\n`, 'utf8');
    const eventsSizeAfterRollback = (await fs.stat(eventsPath)).size;
    expect(eventsSizeAfterRollback).toBeGreaterThan(v2EventsSizeBefore);

    const rollbackMeta = {
      ...v2MetaBefore,
      updatedAt: t0 + 500,
      events: Number(v2MetaBefore.events) + 1,
      userMessages: Number(v2MetaBefore.userMessages) + 1,
      __historySeq: rollbackSeq,
      // Explicitly stale v2 hints preserved verbatim by a v1 writer unaware of them:
      __inlineJournalMessages: 0,
      __eventsSize: v2EventsSizeBefore
    };
    await fs.writeFile(metaPath, JSON.stringify(rollbackMeta, null, 2), 'utf8');
    // Touch meta.json mtime slightly ahead of events.jsonl so mtime alone cannot disqualify the fast-path.
    const futureSec = (Date.now() + 2_000) / 1000;
    await fs.utimes(metaPath, futureSec, futureSec);

    // 3. Re-upgrade: open on current v2 store.ts!
    initSessionStore(dir);

    // Cold canonical-only readEvents MUST NOT trust stale __inlineJournalMessages: 0 and MUST include the rollback inline message!
    const coldMessages = await readEvents(session.id, { kinds: ['user_message', 'assistant_message'] });
    expect(coldMessages).toHaveLength(3);
    expect(coldMessages.some((e) => e.kind === 'user_message' && e.message.text.includes(rollbackSentinel))).toBe(true);
    expect(coldMessages.some((e) => e.kind === 'user_message' && e.messageId === 'u-v2-shard-1')).toBe(true);
    expect(coldMessages.some((e) => e.kind === 'assistant_message' && e.messageId === 'a-v2-shard-1')).toBe(true);

    // Cold getSession reflects all 3 messages (2 user messages) accurately.
    const summaryAfterReupgrade = await getSession(session.id);
    expect(summaryAfterReupgrade).not.toBeNull();
    expect(summaryAfterReupgrade!.userMessages).toBe(2);

    // Open live (ensureOpen -> readDurableSnapshot -> Defect #2 size check invalidates inlineJournalMessages: false)
    // and verify live canonical-only readEvents STILL returns the rollback-written inline message!
    await renameSession(session.id, 'Re-Upgraded After Rollback');
    const liveMessages = await readEvents(session.id, { kinds: ['user_message', 'assistant_message'] });
    expect(liveMessages).toHaveLength(3);
    expect(liveMessages.some((e) => e.kind === 'user_message' && e.message.text.includes(rollbackSentinel))).toBe(true);

    // Search indexing on re-upgraded v2 also surfaces the rollback-written inline message!
    await searchSessions('warm_rollback_search');
    await searchIndexingSettled();
    const searchHit = await searchSessions(rollbackSentinel);
    expect(searchHit.results.map((r) => r.id)).toContain(session.id);
  });
});
