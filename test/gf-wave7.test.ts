/**
 * Comprehensive Wave 7 Verification, Fair Micro-Benchmarks & Adversarial Regression Suite:
 *  1. Event-driven `agents` `wait_ms` & Gemini Prime zero-poll auto-wait (`src/main/agents.ts`, `src/main/mcp/tools-core.ts`)
 *  2. Gemini 52s `resultReceipt`/`revivalReceipt` (300s limit), `reportGeminiMcpDiag` 60× rate-key dedupe & Goal Tool Guard (`extension/content.js`)
 *  3. Gemini Native Temporary Chat controls & anti-spoofing (`extension/chatgpt-dom.js`)
 *  4. Gemini `... Reconnecting` silence recovery & Gemini-specific log wording (`src/main/bridge.ts`)
 *  5. Zero-burn AGY local Plan & low-cost Gemini Goal Judge + >=80% 5h auto-offload (`src/main/goal.ts`)
 *  6. ChatGPT `SHELL_TURN` DOM `.markdown` fallback, fail-closed audit boundaries & `generating()` / `stopControls()` (`extension/fiber.js`, `extension/chatgpt-dom.js`)
 *  7. Live Composer 5h/7d Usage UI, Rotate Prime quota badges & zero-`innerHTML` gate (`src/renderer/*`)
 *  8. Single-sync `writeSummary` durability, crash recovery, corrupt-primary isolation & latency benchmark (`src/main/session/store.ts`)
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

const electronMocks = vi.hoisted(() => ({
  getPath: vi.fn((_name: string) => ''),
  getAppPath: vi.fn(() => process.cwd()),
  ipcHandlers: new Map<string, (event: unknown, payload: unknown) => Promise<any>>()
}));

const wakeBrowserMocks = vi.hoisted(() => ({
  urls: [] as string[]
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
    handle: (name: string, handler: (event: unknown, payload: unknown) => Promise<any>) => {
      electronMocks.ipcHandlers.set(name, handler);
    },
    removeHandler: (name: string) => {
      electronMocks.ipcHandlers.delete(name);
    }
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

vi.mock('../src/main/browser-startup.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/browser-startup.js')>();
  return {
    ...actual,
    wakeBrowserUrl: vi.fn(async (url: string) => {
      wakeBrowserMocks.urls.push(url);
      return true;
    })
  };
});

vi.mock('../src/main/extension-path.js', () => ({
  extensionDir: () => process.cwd(),
  shippedExtensionBuild: () => null,
  extensionUpdateOffer: () => null,
  prepareExtensionUpdate: () => null,
  splitGeminiExtensionBuild: () => null
}));

vi.mock('../src/renderer/workspace-terminal.js', () => ({
  createWorkspaceTerminal: () => ({
    update: vi.fn(),
    show: vi.fn(),
    hide: vi.fn(),
    newTab: vi.fn(() => null),
    tabs: vi.fn(() => []),
    selectTab: vi.fn(),
    closeTab: vi.fn()
  })
}));

vi.mock('../src/renderer/pet.js', () => ({
  initPet: () => Object.assign(() => {}, { toggle: () => {}, isVisible: () => false })
}));

import { defaultConfig, getConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initSecretsPath } from '../src/main/secrets.js';
import { flushDurable, initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import {
  appendEvent,
  createSession,
  flushSessions,
  getSession,
  initSessionStore,
  resetSessionStoreForTests,
  sessionsRoot
} from '../src/main/session/store.js';
import { recordToolCall, resetRecorderForTests } from '../src/main/session/recorder.js';
import {
  configureInputDelivery,
  enqueueInput,
  listInputs,
  resetInputForTests
} from '../src/main/session/input.js';
import {
  observeGeminiUsage,
  resetGeminiUsageForTests
} from '../src/main/session/usage.js';
import {
  bindConversation,
  finishAgent,
  onSwarmPersistNow,
  pauseSwarmForDisable,
  resetAgentsForTests,
  spawn as spawnAgents,
  waitForCallerWorkerEvent
} from '../src/main/agents.js';
import { observeGeminiModels, resetGeminiModelsForTests } from '../src/main/gemini-models.js';
import { mainGeminiBrowserOwner } from '../src/main/gemini-main-browser-owner.js';
import { resetAgyForTests, setAgySpawnerForTests, terminateAllAgyRuns } from '../src/main/agy.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { localBridgeHeaders, publishBridgeMcpEndpoint } from '../src/main/mcp/bridge-endpoint.js';
import { emptyEvidence } from '../src/main/mcp/call-context.js';
import { observeRequestCorrelation } from '../src/main/session/correlation.js';
import { getLog } from '../src/main/logger.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
import {
  CHAT_SILENCE_MS,
  DEFAULT_PORTS,
  bridgePort,
  resetBridgeForTests,
  shutdownBridge,
  startBridge,
  sweepStaleSwarm
} from '../src/main/bridge.js';
import { resetBlockedChatsForTests } from '../src/main/session/blocked-chats.js';
import {
  acceptGoalReplyNow,
  goalViewFor,
  resetGoalStateForTests,
  resolveTemporaryPlannerProvider,
  restoreGoalSendIntentsNow,
  setGoalObjectiveNow,
  setGoalSwitchNow,
  startGoalDraft
} from '../src/main/goal.js';
import { DEFAULT_CAPABILITIES, type Config } from '../src/shared/types.js';
import type { ToolContext } from '../src/main/mcp/tools.js';

(DEFAULT_PORTS as unknown as number[]).splice(0, DEFAULT_PORTS.length, 0);

const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const chatgptDomSource = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
const contentSource = readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
const fiberSource = readFileSync(new URL('../extension/fiber.js', import.meta.url), 'utf8');

const FAKE_GOAL_AGY_SCRIPT = `
const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('1.5.25\\n');
  process.exit(0);
}
if (args[0] === 'models') {
  process.stdout.write('gemini-4-neon-high\\tGemini 4 Neon (High)\\n');
  process.exit(0);
}
if (args[0] === 'usage') {
  process.stdout.write('Gemini Models\\tFive Hour Limit Remaining\\t90%\\t2026-12-09T00:00:00Z\\n');
  process.exit(0);
}
const modeIdx = args.indexOf('--mode');
const cliMode = modeIdx >= 0 ? args[modeIdx + 1] : 'plan';
const convId = '11112222-3333-4444-8555-666677778888';
process.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId, init: { permission_mode: 'request-review', model: 'gemini-4-neon-high' } }) + '\\n');
const replyPayload = JSON.stringify({ action: 'continue', reply: 'AGY_PLAN_JUDGE_OK mode=' + cliMode });
process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: '\`\`\`json\\n' + replyPayload + '\\n\`\`\`', usage: { input_tokens: 40, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 0, total_tokens: 65 } } }) + '\\n');
process.exit(0);
`;

function sliceSource(src: string, startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  if (start < 0) throw new Error(`Missing start marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  if (end < 0) throw new Error(`Missing end marker: ${endMarker}`);
  return src.slice(start, end);
}

function patchVisibleLayout(win: any): void {
  Object.defineProperty(win.HTMLElement.prototype, 'getClientRects', {
    configurable: true,
    value() {
      return this.hidden || this.style?.display === 'none' ? [] : [{ width: 140, height: 24 }];
    }
  });
  Object.defineProperty(win.HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value() {
      return this.hidden || this.style?.display === 'none'
        ? { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, bottom: 0, right: 0 }
        : { x: 10, y: 10, width: 140, height: 24, top: 10, left: 10, bottom: 34, right: 150 };
    }
  });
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
            // SSE response fallback
            const dataLine = text.split(/\r?\n/).find((l) => l.startsWith('data: '));
            if (dataLine) {
              try {
                parsed = JSON.parse(dataLine.slice(6));
              } catch {
                parsed = null;
              }
            }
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

const noopDeliveryHooks = {
  applyAutomation: async () => undefined,
  changed: () => undefined
};

async function initTempRuntime(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  electronMocks.getPath.mockImplementation(() => dir);
  electronMocks.getAppPath.mockImplementation(() => process.cwd());
  initConfigPath(dir);
  initSecretsPath(dir);
  initDurableStore(dir);
  initSessionStore(dir);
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
  wakeBrowserMocks.urls.length = 0;
  await terminateAllAgyRuns().catch(() => undefined);
  setAgySpawnerForTests(null);
  resetAgyForTests();
  resetGoalStateForTests();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await flushDurable().catch(() => undefined);
  resetGeminiUsageForTests();
  resetInputForTests();
  configureInputDelivery(noopDeliveryHooks);
  onSwarmPersistNow(null);
  resetAgentsForTests();
  resetRecorderForTests();
  resetGeminiModelsForTests();
  resetBlockedChatsForTests();
  await flushSessions().catch(() => undefined);
  resetSessionStoreForTests();
  resetDurableForTests();
  if (dir) await removeTempDir(dir);
}

async function enrollGeminiSlot(dir: string, slotId = 'pro', tier: 'pro' | 'ultra' = 'pro'): Promise<{
  browserId: string;
  proof: string;
  port: number;
}> {
  const profileMeta = tier === 'ultra'
    ? { directory: 'gemini-ultra-chrome-profile', marker: '.cos-gemini-ultra-profile.json', owner: 'cos-gemini-ultra-v1' }
    : { directory: 'gemini-staging-chrome-profile', marker: '.cos-staging-profile.json', owner: 'cos-gemini-smoke-v1' };
  const profileDir = path.join(dir, slotId, profileMeta.directory);
  await fs.mkdir(profileDir, { recursive: true });
  await fs.writeFile(
    path.join(profileDir, profileMeta.marker),
    JSON.stringify({ owner: profileMeta.owner, profile: profileDir }),
    'utf8'
  );
  const browserId = randomUUID().replace(/-/g, '');
  const port = bridgePort() || 28765;
  const proof = mainGeminiBrowserOwner.enrollAfterNativeApproval({
    approved: true,
    profilePath: profileDir,
    extensionOrigin: EXTENSION_ORIGIN,
    browserId,
    bridgePort: port,
    tier,
    slotId,
    label: `${tier.toUpperCase()} Account`
  })!;
  expect(proof).toBeTruthy();
  mainGeminiBrowserOwner.selectSlot(slotId);
  return { browserId, proof, port };
}

// ============================================================================
// DOMAIN 1: Event-driven `agents` `wait_ms` & Gemini Prime Zero-Poll Auto-Wait
// ============================================================================

describe('Wave 7 Domain 1: Event-driven agents wait_ms & Gemini Prime zero-poll auto-wait', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    if (endpoint) {
      publishBridgeMcpEndpoint(null);
      await endpoint.stop().catch(() => undefined);
      endpoint = null;
    }
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('measures reactive wakeup latency (<50ms vs 10,000ms Start-Sleep), cleans up on abort/swarm-end, and supports single-call MCP wait_ms + Gemini auto-wait', async () => {
    dir = await initTempRuntime('gf-w7-d1-');
    const rootDir = path.join(dir, 'repo');
    await fs.mkdir(rootDir, { recursive: true });

    // 1A. Fair micro-benchmark: event-driven waitForCallerWorkerEvent vs 10,000ms Start-Sleep
    const primeConv = '11111111-2222-4333-8444-aaaaaaaaaaaa';
    const workerConv = '11111111-2222-4333-8444-bbbbbbbbbbbb';
    const spawned = spawnAgents({
      caller: { conversationId: primeConv },
      workers: [{ label: 'BenchWorker', task: 'Verify reactive wakeup' }]
    });
    const workerId = spawned.created[0]!.id;
    bindConversation(workerId, workerConv, spawned.runId);

    let finishTriggeredAt = 0;
    const waitPromise = waitForCallerWorkerEvent({ conversationId: primeConv, runId: spawned.runId }, 10_000);
    setTimeout(() => {
      finishTriggeredAt = performance.now();
      finishAgent({ conversationId: workerConv, runId: spawned.runId }, 'BENCH_DONE');
    }, 25);

    const waitRes = await waitPromise;
    const reactiveWakeupMs = performance.now() - finishTriggeredAt;
    const baselineSleepMs = 10_000;
    const speedupRatio = baselineSleepMs / Math.max(reactiveWakeupMs, 0.01);
    console.info(
      `[Wave 7 Benchmark D1] waitForCallerWorkerEvent reactive wakeup=${reactiveWakeupMs.toFixed(2)}ms ` +
      `(totalWait=${waitRes.waitedMs}ms, reason=${waitRes.reason}) vs ${baselineSleepMs}ms Start-Sleep => ${Math.round(speedupRatio)}x faster`
    );
    expect(['pending', 'state_change']).toContain(waitRes.reason);
    expect(reactiveWakeupMs).toBeLessThan(50);

    // 1B. Abort & swarm-end cleanup across repeated cycles (no timer/listener leaks)
    resetAgentsForTests();
    const abortPrime = '22222222-2222-4333-8444-aaaaaaaaaaaa';
    const abortWorker = '22222222-2222-4333-8444-bbbbbbbbbbbb';
    const s2 = spawnAgents({
      caller: { conversationId: abortPrime },
      workers: [{ label: 'AbortWorker', task: 'Stay active' }]
    });
    bindConversation(s2.created[0]!.id, abortWorker, s2.runId);

    const preAborted = new AbortController();
    preAborted.abort();
    expect(await waitForCallerWorkerEvent({ conversationId: abortPrime, runId: s2.runId }, 5_000, preAborted.signal))
      .toEqual({ waitedMs: 0, reason: 'aborted' });

    for (let i = 0; i < 20; i++) {
      const ac = new AbortController();
      const p = waitForCallerWorkerEvent({ conversationId: abortPrime, runId: s2.runId }, 60_000, ac.signal);
      queueMicrotask(() => ac.abort());
      const res = await p;
      expect(res.reason).toBe('aborted');
    }

    const endWait = waitForCallerWorkerEvent({ conversationId: abortPrime, runId: s2.runId }, 30_000);
    setTimeout(() => {
      pauseSwarmForDisable('test_end');
    }, 10);
    const endRes = await endWait;
    expect(['state_change', 'idle']).toContain(endRes.reason);
    expect(endRes.waitedMs).toBeLessThan(1_000);

    // 1C. Real MCP endpoint: `superRefine` rejects `wait_ms` on `action: 'finish'`, accepts on `status`/`spawn`/`message`,
    //     collapses polling into 1 call, and Gemini Prime bare `status` auto-waits while ChatGPT stays instant (0ms).
    resetAgentsForTests();
    onSwarmPersistNow(async () => undefined);
    const ctx: ToolContext = {
      roots: [{ name: 'repo', path: rootDir }],
      caps: { ...DEFAULT_CAPABILITIES, read: true, browse: true, metadata: true, search: true, create: true, edit: true, command: true },
      readOnly: false,
      agentTools: true,
      sessionTools: true
    };
    endpoint = await startMcpServer(() => ctx);
    publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication);

    const callCore = async (toolArgs: Record<string, unknown>, reqId: string) => {
      const res = await httpJson(
        endpoint!.urls.core,
        'POST',
        {
          jsonrpc: '2.0',
          id: reqId,
          method: 'tools/call',
          params: { name: 'agents', arguments: toolArgs }
        },
        { ...localBridgeHeaders(), 'x-request-id': `${reqId}/call` }
      );
      return res.body?.result ?? res.body;
    };

    // Reject wait_ms on action === 'finish' via superRefine
    const invalidFinish = await callCore({ action: 'finish', result: 'Done', wait_ms: 5000 }, 'req-finish-wait');
    expect(invalidFinish.isError === true || invalidFinish.error !== undefined).toBe(true);
    expect(JSON.stringify(invalidFinish)).toContain('wait_ms is not valid with action=finish');

    // Gemini Prime session: spawn + bare `status` auto-waits (no wait_ms) and returns worker report in 1 call!
    const gemPrimeConv = '33333333-4444-4555-8666-777777777777';
    const gemWorkerConv = '33333333-4444-4555-8666-888888888888';
    const gemSession = await createSession({ conversationId: gemPrimeConv, provider: 'gemini', title: 'Gemini Prime Wait Test' });
    const sGem = spawnAgents({
      caller: { conversationId: gemPrimeConv },
      workers: [{ label: 'GemWorker', task: 'Run check' }]
    });
    bindConversation(sGem.created[0]!.id, gemWorkerConv, sGem.runId);

    const gemStatusReq = 'wfr_gem_autowait_1';
    observeRequestCorrelation({
      requestId: gemStatusReq,
      conversationId: gemPrimeConv,
      sessionId: gemSession.id,
      messageId: 'm-gem-status-1',
      tool: 'agents',
      observedAt: Date.now()
    });
    const autoWaitStart = performance.now();
    setTimeout(() => {
      finishAgent({ conversationId: gemWorkerConv, runId: sGem.runId }, 'RESULT: GEM_WORKER_REPORT_SINGLE_CALL');
    }, 60);
    const gemStatusRes = await callCore({ action: 'status', run_id: sGem.runId }, gemStatusReq);
    const gemStatusElapsed = performance.now() - autoWaitStart;
    expect(gemStatusElapsed).toBeGreaterThanOrEqual(45);
    expect(gemStatusElapsed).toBeLessThan(1_500);
    const gemStatusText = (gemStatusRes.content ?? []).map((c: any) => c.text).join('\n');
    expect(gemStatusText).toContain('sleeping');
    expect(gemStatusText).toContain('GEM_WORKER_REPORT_SINGLE_CALL');

    // ChatGPT Prime session: bare `status` WITHOUT `wait_ms` stays instant (0ms auto-wait),
    // while explicit `wait_ms: 5000` waits reactively until worker finishes!
    const gptPrimeConv = '44444444-4444-4555-8666-777777777777';
    const gptWorkerConv = '44444444-4444-4555-8666-888888888888';
    const gptSession = await createSession({ conversationId: gptPrimeConv, provider: 'chatgpt', title: 'ChatGPT Prime Instant Test' });
    const sGpt = spawnAgents({
      caller: { conversationId: gptPrimeConv },
      workers: [{ label: 'GptWorker', task: 'Stay active' }]
    });
    bindConversation(sGpt.created[0]!.id, gptWorkerConv, sGpt.runId);

    const gptInstantReq = 'wfr_gpt_instant_1';
    observeRequestCorrelation({
      requestId: gptInstantReq,
      conversationId: gptPrimeConv,
      sessionId: gptSession.id,
      messageId: 'm-gpt-instant-1',
      tool: 'agents',
      observedAt: Date.now()
    });
    const instantStart = performance.now();
    const gptInstantRes = await callCore({ action: 'status', run_id: sGpt.runId }, gptInstantReq);
    const instantElapsed = performance.now() - instantStart;
    expect(instantElapsed).toBeLessThan(150);
    expect(JSON.stringify(gptInstantRes)).toContain('active');

    const gptWaitReq = 'wfr_gpt_wait_1';
    observeRequestCorrelation({
      requestId: gptWaitReq,
      conversationId: gptPrimeConv,
      sessionId: gptSession.id,
      messageId: 'm-gpt-wait-1',
      tool: 'agents',
      observedAt: Date.now()
    });
    setTimeout(() => {
      finishAgent({ conversationId: gptWorkerConv, runId: sGpt.runId }, 'RESULT: GPT_EXPLICIT_WAIT_REPORT');
    }, 45);
    const explicitStart = performance.now();
    const gptWaitRes = await callCore({ action: 'status', run_id: sGpt.runId, wait_ms: 5_000 }, gptWaitReq);
    const explicitElapsed = performance.now() - explicitStart;
    expect(explicitElapsed).toBeGreaterThanOrEqual(35);
    expect(explicitElapsed).toBeLessThan(1_500);
    const gptWaitText = (gptWaitRes.content ?? []).map((c: any) => c.text).join('\n');
    expect(gptWaitText).toContain('GPT_EXPLICIT_WAIT_REPORT');
  });
});

// ============================================================================
// DOMAIN 2: Gemini 52s/300s Reproof, 60× Diag Rate-Key Dedupe & Goal Tool Guard
// ============================================================================

describe('Wave 7 Domain 2: Gemini 52s/300s reproof, 60× diag dedupe & Goal tool guard', () => {
  let dom: JSDOM | null = null;

  afterEach(() => {
    dom?.window.close();
    dom = null;
  });

  function startGeminiContentPage(
    convId: string,
    markup: string,
    options: {
      goalOn?: boolean;
      goalDraftReplies?: Array<Record<string, unknown>>;
    } = {}
  ) {
    dom?.window.close();
    dom = new JSDOM(
      `<!doctype html><title>Gemini</title><nav><a aria-label="Google Account: Wave7" href="#account"></a></nav><main>${markup}</main>`,
      { url: `https://gemini.google.com/app/${convId}`, runScripts: 'outside-only', pretendToBeVisual: true }
    );
    const win = dom.window as any;
    patchVisibleLayout(win);
    const sent: any[] = [];
    const bridgeCalls: any[] = [];
    const goalDrafts: any[] = [];
    let hook: any;
    win.postMessage = (data: unknown, targetOrigin: string) =>
      queueMicrotask(() => {
        win.dispatchEvent(new win.MessageEvent('message', { data, source: win, origin: targetOrigin === '*' ? win.location.origin : targetOrigin }));
      });
    win.CLF_TEST_HOOK = (value: unknown) => { hook = value; };
    win.setInterval = () => 0;
    win.chrome = {
      runtime: {
        id: 'gf-wave7-test',
        getManifest: () => ({ name: 'GemForge (test)' }),
        onMessage: { addListener() {}, removeListener() {} },
        sendMessage: async (message: any) => {
          sent.push(message);
          if (message.type === 'status') {
            return {
              connected: true,
              paired: true,
              pending: 0,
              goal: options.goalOn
                ? { enabled: true, hasKey: true, own: false, mode: 'goal', objective: 'Finish task', afterTurn: true }
                : undefined
            };
          }
          if (message.type === 'activity') {
            return {
              ok: true,
              data: {
                entries: [],
                stream: [],
                pendingTools: 0,
                goal: options.goalOn
                  ? { enabled: true, hasKey: true, own: false, mode: 'goal', objective: 'Finish task', afterTurn: true }
                  : null
              }
            };
          }
          if (message.type === 'correlate') return { ok: true, data: { conversationId: convId, confirmed: [] } };
          if (message.type === 'mcp_bridge_tools') {
            const tools = [
              { name: 'agents', inputSchema: { type: 'object' } },
              { name: 'read', inputSchema: { type: 'object' } }
            ];
            return {
              ok: true,
              status: 200,
              data: {
                surfaces: [{ surface: 'core', tools }],
                tools: tools.map((tool) => ({ surface: 'core', tool }))
              }
            };
          }
          if (message.type === 'gemini_mcp_result_intent') {
            return { ok: true, authorized: true };
          }
          if (message.type === 'mcp_bridge_call') {
            bridgeCalls.push(message);
            return { ok: true, status: 200, data: { ok: true, content: [{ type: 'text', text: 'ok' }] } };
          }
          if (message.type === 'goal_draft') {
            goalDrafts.push(message);
            return options.goalDraftReplies?.shift() ?? { ok: true, draft: { stage: 'ready', text: 'Continue' } };
          }
          if (message.type === 'events' || message.type === 'page_note') return { ok: true };
          return { ok: true, pending: 0, durable: true };
        }
      },
      storage: { local: { get: async () => ({}) } }
    };
    win.eval(chatgptDomSource);
    win.eval(contentSource);
    return { win, hook: () => hook, sent, bridgeCalls, goalDrafts };
  }

  it('reproves resultReceipt at 52s (dispatches cos-mcp), expires at 301s, and verifies revivalReceipt 52s vs 301s window', async () => {
    const conv = '7a7a7a7a7a7a7a7a';
    const resultText = '```cos-mcp-result\n{"ok":true}\n```';

    // 52s resultReceipt -> succeeds and dispatches cos-mcp block
    const okFixture = startGeminiContentPage(
      conv,
      `<user-query><div class="query-text">Initial</div></user-query>
       <model-response><message-content>Prev</message-content></model-response>
       <user-query><div class="query-text"></div></user-query>
       <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>`
    );
    okFixture.win.document.querySelectorAll('user-query .query-text')[1].textContent = resultText;
    await vi.waitFor(() => expect(okFixture.hook()).toBeTruthy());
    okFixture.hook().observe();
    const okRows = okFixture.win.CLF_DOM.messages();
    expect(okFixture.hook().armGeminiNativeMcpTurnForTest(conv, 'cmd-w7-52s', okRows[2].id)).toBe(true);
    okFixture.hook().setGeminiResultReceiptForTest({
      at: Date.now() - 52_000,
      text: resultText,
      priorAssistantId: okRows[1].id
    });
    const remountOk = okFixture.win.document.createElement('user-query');
    remountOk.innerHTML = '<div class="query-text"></div>';
    remountOk.querySelector('.query-text').textContent = resultText;
    okFixture.win.document.querySelectorAll('user-query')[1].replaceWith(remountOk);
    const finalOk = okFixture.win.document.createElement('model-response');
    finalOk.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
    finalOk.querySelector('code').textContent = JSON.stringify({
      cos_mcp: true,
      surface: 'core',
      name: 'read',
      arguments: { paths: ['README.md'] }
    });
    okFixture.win.document.querySelector('main').append(finalOk);
    await vi.waitFor(() => expect(okFixture.bridgeCalls.length).toBeGreaterThanOrEqual(1), { timeout: 3000 });
    expect(okFixture.bridgeCalls[0].name).toBe('read');
    okFixture.win.__CLF_CONTENT_RECORDER__?.stop();

    // 301s resultReceipt -> expires cleanly, 0 bridge calls
    const expFixture = startGeminiContentPage(
      conv,
      `<user-query><div class="query-text">Initial</div></user-query>
       <model-response><message-content>Prev</message-content></model-response>
       <user-query><div class="query-text"></div></user-query>
       <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>`
    );
    expFixture.win.document.querySelectorAll('user-query .query-text')[1].textContent = resultText;
    await vi.waitFor(() => expect(expFixture.hook()).toBeTruthy());
    expFixture.hook().observe();
    const expRows = expFixture.win.CLF_DOM.messages();
    expect(expFixture.hook().armGeminiNativeMcpTurnForTest(conv, 'cmd-w7-301s', expRows[2].id)).toBe(true);
    expFixture.hook().setGeminiResultReceiptForTest({
      at: Date.now() - 301_000,
      text: resultText,
      priorAssistantId: expRows[1].id
    });
    const remountExp = expFixture.win.document.createElement('user-query');
    remountExp.innerHTML = '<div class="query-text"></div>';
    remountExp.querySelector('.query-text').textContent = resultText;
    expFixture.win.document.querySelectorAll('user-query')[1].replaceWith(remountExp);
    const finalExp = expFixture.win.document.createElement('model-response');
    finalExp.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
    finalExp.querySelector('code').textContent = JSON.stringify({
      cos_mcp: true,
      surface: 'core',
      name: 'read',
      arguments: { paths: ['README.md'] }
    });
    expFixture.win.document.querySelector('main').append(finalExp);
    await new Promise((r) => setTimeout(r, 900));
    expect(expFixture.bridgeCalls).toHaveLength(0);
    expFixture.win.__CLF_CONTENT_RECORDER__?.stop();

    // Direct execution of real `reproveGeminiRevivalUserRemount` sliced from `extension/content.js`
    const revivalFnSrc = sliceSource(
      contentSource,
      'function reproveGeminiRevivalUserRemount(proof, rows)',
      'function reproveGeminiOpeningUserRemount(proof, rows)'
    );
    const sandbox: any = {
      epoch: 7,
      conversationId: conv,
      agent: 'worker-1',
      agentCommandId: 'cmd-rev',
      CLF_DOM: { conversationId: () => conv },
      sendText: (s: string) => String(s || '').trim(),
      Date
    };
    vm.runInNewContext(`${revivalFnSrc}; globalThis.reprove = reproveGeminiRevivalUserRemount;`, sandbox);
    const fakeRows = [
      { role: 'assistant', id: 'a-prev', text: 'Done', node: { isConnected: true } },
      { role: 'user', id: 'u-remount', text: 'Wake up worker', node: { isConnected: true } }
    ];
    const proof52 = {
      epoch: 7,
      conversationId: conv,
      commandId: 'cmd-rev',
      userMessageId: 'u-old',
      revivalReceipt: { at: Date.now() - 52_000, text: 'Wake up worker', priorAssistantId: 'a-prev' }
    };
    expect(sandbox.reprove(proof52, fakeRows)).toBe(true);
    expect(proof52.userMessageId).toBe('u-remount');

    const proof301 = {
      epoch: 7,
      conversationId: conv,
      commandId: 'cmd-rev',
      userMessageId: 'u-old',
      revivalReceipt: { at: Date.now() - 301_000, text: 'Wake up worker', priorAssistantId: 'a-prev' }
    };
    expect(sandbox.reprove(proof301, fakeRows)).toBe(false);
  });

  it('benchmarks reportGeminiMcpDiag rate-key dedupe: 60 consecutive 1s ticks with changing res_exp_600s..659s => 1 emission vs 60 (60x reduction)', () => {
    const diagSrc = sliceSource(
      contentSource,
      'const geminiMcpDiagSent = new Map();',
      'function describeGeminiReproofReason(proof, rows)'
    );
    let now = 1_700_000_000_000;
    const emitted: any[] = [];
    const ctx: any = {
      alive: true,
      TEST_MODE: false,
      isGeminiProvider: () => true,
      conversationId: 'conv-diag-bench',
      CLF_DOM: { conversationId: () => 'conv-diag-bench' },
      Date: { now: () => now },
      ask: async (msg: any) => {
        emitted.push(msg);
        return { ok: true };
      }
    };
    vm.runInNewContext(`${diagSrc}; globalThis.reportDiag = reportGeminiMcpDiag;`, ctx);

    for (let sec = 0; sec < 60; sec++) {
      now = 1_700_000_000_000 + sec * 1_000;
      ctx.reportDiag('no-candidate', `arm=armed role=prime rows=8 uIdx=-1 rWhy=res_exp_${600 + sec}s blk=1`);
    }
    const reductionRatio = 60 / emitted.length;
    console.info(
      `[Wave 7 Benchmark D2] reportGeminiMcpDiag over 60×1s ticks (res_exp_600s..659s): ` +
      `${emitted.length} emission vs 60 baseline (${reductionRatio}x I/O reduction)`
    );
    expect(emitted).toHaveLength(1);
    expect(emitted[0].detail).toContain('res_exp_600s');

    // At t = 60s (window elapsed), exactly 1 new emission is allowed
    now = 1_700_000_000_000 + 60_000;
    ctx.reportDiag('no-candidate', 'arm=armed role=prime rows=8 uIdx=-1 rWhy=res_exp_660s blk=1');
    expect(emitted).toHaveLength(2);
  });

  it('geminiTurnCarriesMcpToolRequest blocks Goal draft on cos-mcp tool turns while allowing plain final answers on Gemini Prime', async () => {
    // 1. Direct behavior check of real `geminiTurnCarriesMcpToolRequest` sliced from extension/content.js
    const guardSrc = sliceSource(
      contentSource,
      'function geminiTurnCarriesMcpToolRequest(ended, observedText = \'\')',
      '/**\n   * A turn just ended.'
    );
    const hasSignalSrc = sliceSource(
      contentSource,
      'function assistantHasMcpSignal(row)',
      'async function dispatchGeminiNativeMcpIfSettled()'
    );
    const parseFencesSrc = sliceSource(
      contentSource,
      'function parseGeminiMcpFences(text)',
      'function hasGeminiMcpMarker(text)'
    );
    const hasMarkerSrc = sliceSource(
      contentSource,
      'function hasGeminiMcpMarker(text)',
      'function parseGeminiMcpCall(block)'
    );

    const buildGuardEnv = (assistantText: string, arenaActive = false) => {
      const env: any = {
        GEMINI_MCP_MAX_CALLS: 4,
        isGeminiProvider: () => true,
        geminiNativeMcpTurn: null,
        geminiNativeFinalCandidate: () => null,
        CLF_DOM: {
          geminiArenaState: () => ({ active: arenaActive }),
          messagesIn: () => [{ role: 'assistant', text: assistantText, node: null }],
          messages: () => [{ role: 'assistant', text: assistantText, node: null }],
          mcpCodeBlocks: () => []
        }
      };
      vm.runInNewContext(
        `${hasMarkerSrc}\n${parseFencesSrc}\n${hasSignalSrc}\n${guardSrc}\nglobalThis.check = geminiTurnCarriesMcpToolRequest;`,
        env
      );
      return env;
    };

    const mcpToolText = '```json\n{"cos_mcp":true,"surface":"core","name":"read","arguments":{"paths":["README.md"]}}\n```';
    const plainFinalText = 'All tasks completed cleanly. Build exit 0, tests 42/42 passed.';

    expect(buildGuardEnv(mcpToolText).check({}, mcpToolText)).toBe(true);
    expect(buildGuardEnv(plainFinalText, true).check({}, plainFinalText)).toBe(true);
    expect(buildGuardEnv(plainFinalText, false).check({}, plainFinalText)).toBe(false);

    // 2. End-to-end inside content.js: noteGoalTurn skips cos-mcp turn and requests goal_draft on plain final answer
    const conv = '8b8b8b8b8b8b8b8b';
    const fx = startGeminiContentPage(
      conv,
      `<user-query><div class="query-text">Implement feature</div></user-query>
       <model-response id="resp-mcp"><message-content><pre><code class="language-json">{"cos_mcp":true,"surface":"core","name":"read","arguments":{"paths":["README.md"]}}</code></pre></message-content></model-response>
       <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>`,
      { goalOn: true }
    );
    await vi.waitFor(() => expect(fx.hook()).toBeTruthy());
    await fx.hook().pullActivity();
    fx.hook().observe();

    // Tool-request turn must NEVER trigger goal_draft
    const mcpTurnEl = fx.win.document.getElementById('resp-mcp');
    const mcpTurnObj = fx.win.CLF_DOM.turns().at(-1);
    fx.hook().noteGoalTurn(mcpTurnObj, 'completed', 'turn-mcp-1');
    await new Promise((r) => setTimeout(r, 300));
    expect(fx.goalDrafts).toHaveLength(0);

    // Replace with plain final answer -> noteGoalTurn enters watchGoalTurn -> triggers goal_draft
    const plainResp = fx.win.document.createElement('model-response');
    plainResp.id = 'resp-final';
    plainResp.innerHTML = '<message-content><p>All steps are complete and verified.</p></message-content>';
    mcpTurnEl.replaceWith(plainResp);
    fx.hook().observe();
    const plainTurnObj = fx.win.CLF_DOM.turns().at(-1);
    fx.hook().noteGoalTurn(plainTurnObj, 'completed', 'turn-final-2');
    await vi.waitFor(() => expect(fx.goalDrafts.length).toBeGreaterThanOrEqual(1), { timeout: 12_000 });
    fx.win.__CLF_CONTENT_RECORDER__?.stop();
  }, 15_000);
});

// ============================================================================
// DOMAIN 3: Gemini Native Temporary Chat (`extension/chatgpt-dom.js`)
// ============================================================================

describe('Wave 7 Domain 3: Gemini Native Temporary Chat controls & anti-spoofing', () => {
  let dom: JSDOM | null = null;

  afterEach(() => {
    dom?.window.close();
    dom = null;
  });

  function loadGeminiTempDom(bodyHtml: string) {
    dom?.window.close();
    dom = new JSDOM(`<!doctype html><html><head><title>Gemini</title></head><body>${bodyHtml}</body></html>`, {
      url: 'https://gemini.google.com/app?temporary-chat=true&cos-input=99999999-1111-4222-8333-444444444444',
      runScripts: 'outside-only',
      pretendToBeVisual: true
    });
    const win = dom.window as any;
    patchVisibleLayout(win);
    win.eval(chatgptDomSource);
    return { win, CLF_DOM: win.CLF_DOM };
  }

  it('clicks VI "Cuộc trò chuyện tạm thời", "Trò chuyện tạm thời" mat-list-item, and does not toggle an unrelated sidebar', () => {
    // 1. "Cuộc trò chuyện tạm thời" button
    const case1 = loadGeminiTempDom(
      `<nav><button id="vi-btn" aria-label="Cuộc trò chuyện tạm thời" aria-pressed="false">Cuộc trò chuyện tạm thời</button></nav>
       <main><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea></main>`
    );
    let c1Clicks = 0;
    const btn1 = case1.win.document.getElementById('vi-btn')!;
    btn1.addEventListener('click', () => {
      c1Clicks += 1;
      btn1.setAttribute('aria-pressed', 'true');
    });
    expect(case1.CLF_DOM.temporaryChatReady()).toBe(false);
    expect(() => case1.CLF_DOM.confirmTemporaryChatIntroduction({ownedHelper: true})).not.toThrow();
    expect(c1Clicks).toBe(1);
    expect(case1.CLF_DOM.temporaryChatReady()).toBe(true);

    // 2. "Trò chuyện tạm thời" mat-list-item
    const case2 = loadGeminiTempDom(
      `<aside><mat-list-item id="vi-short" role="menuitem" aria-selected="false">Trò chuyện tạm thời</mat-list-item></aside>
       <main><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea></main>`
    );
    let c2Clicks = 0;
    const item2 = case2.win.document.getElementById('vi-short')!;
    item2.addEventListener('click', () => {
      c2Clicks += 1;
      item2.setAttribute('aria-selected', 'true');
    });
    expect(case2.CLF_DOM.temporaryChatReady()).toBe(false);
    expect(() => case2.CLF_DOM.confirmTemporaryChatIntroduction({ownedHelper: true})).not.toThrow();
    expect(c2Clicks).toBe(1);
    expect(case2.CLF_DOM.temporaryChatReady()).toBe(true);

    // 3. Missing native control: do not toggle a sidebar
    const case3 = loadGeminiTempDom(
      `<header><button id="nav-toggle" data-test-id="side-nav-menu-button" aria-label="Main menu"></button></header>
       <main><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea></main>`
    );
    let navClicks = 0;
    case3.win.document.getElementById('nav-toggle')!.addEventListener('click', () => {
      navClicks += 1;
    });
    expect(() => case3.CLF_DOM.confirmTemporaryChatIntroduction({ownedHelper: true})).not.toThrow();
    expect(navClicks).toBe(0);

    // 4. Anti-spoofing: text/buttons inside <user-query>, <model-response>, .markdown are NEVER trusted or clicked
    const spoofed = loadGeminiTempDom(
      `<main>
         <user-query>
           <button id="spoof-u" aria-pressed="true">Trò chuyện tạm thời</button>
           <h1>Cuộc trò chuyện tạm thời</h1>
         </user-query>
         <model-response>
           <div class="markdown">
             <button id="spoof-m" aria-pressed="true">Temporary chat</button>
             <p>Temporary chats won't appear in Recent Chats</p>
           </div>
         </model-response>
       </main>`
    );
    let spoofClicks = 0;
    spoofed.win.document.getElementById('spoof-u')!.addEventListener('click', () => { spoofClicks += 1; });
    spoofed.win.document.getElementById('spoof-m')!.addEventListener('click', () => { spoofClicks += 1; });
    expect(spoofed.CLF_DOM.temporaryChatReady()).toBe(false);
    spoofed.CLF_DOM.confirmTemporaryChatIntroduction({ownedHelper: true});
    expect(spoofClicks).toBe(0);
    expect(spoofed.CLF_DOM.temporaryChatReady()).toBe(false);
  });
});

// ============================================================================
// DOMAIN 4: Gemini `... Reconnecting` Silence Recovery (`src/main/bridge.ts`)
// ============================================================================

describe('Wave 7 Domain 4: Gemini ... Reconnecting silence recovery', () => {
  let dir: string | null = null;

  afterEach(async () => {
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('accepts Gemini sessions with toolCalls > 0 or active geminiPrimeLease on cos-mcp-result continuation turns, and omits ChatGPT code-mode wording', async () => {
    dir = await initTempRuntime('gf-w7-d4-');
    mainGeminiBrowserOwner.revoke();
    resetBridgeForTests();
    await startBridge();
    const port = bridgePort();
    const base = `http://127.0.0.1:${port}`;
    const enrolled = await enrollGeminiSlot(dir, 'pro', 'pro');

    const baseHeaders = {
      origin: EXTENSION_ORIGIN,
      'x-extension-host': 'browser',
      'x-extension-version': APP_VERSION,
      'x-extension-protocol': String(BRIDGE_PROTOCOL),
      'x-extension-browser': enrolled.browserId
    };
    const hello = await httpJson(`${base}/hello`, 'GET', undefined, baseHeaders);
    expect(hello.status).toBe(200);
    const pairRes = await httpJson(`${base}/pair`, 'POST', { nonce: hello.body.pairNonce }, baseHeaders);
    expect(pairRes.status).toBe(200);
    const bridgeToken = pairRes.body.token as string;

    const headers = {
      ...baseHeaders,
      authorization: `Bearer ${bridgeToken}`,
      'x-extension-gemini-proof': enrolled.proof
    };

    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'loop' }
    });

    // Case 1: Gemini session with toolCalls > 0 from Turn 1 goes silent during Turn 2 (authentic cos-mcp-result continuation)
    const convWithTools = '1234567890abcdef';
    const sessionWithTools = await createSession({ conversationId: convWithTools, provider: 'gemini', title: 'Gemini Reconnecting Tools' });
    await recordToolCall({
      tool: 'read',
      args: { paths: ['README.md'] },
      content: [{ type: 'text', text: 'ok' }],
      outcome: 'ok',
      durationMs: 5,
      startedAt: Date.now() - 10_000,
      conversationId: convWithTools,
      sessionId: sessionWithTools.id,
      evidence: emptyEvidence()
    });
    expect((await getSession(sessionWithTools.id))?.toolCalls).toBeGreaterThan(0);
    await setGoalSwitchNow(convWithTools, 'loop', true, true);

    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);

    // Phase 0.3 / AT-03: mint a real current-generation Gemini Prime lease via /input/claim + /input/ack
    // before recording the active cos-mcp-result continuation turn (historical MCP calls alone never grant recovery).
    const toolsLeaseInputId = randomUUID();
    const toolsLeaseSource = { tab: 70, documentId: 'doc-w7-tools-prime', navigationEpoch: 0 };
    const toolsLeaseOwner = `${toolsLeaseSource.tab}:${toolsLeaseSource.documentId}:0`;
    await enqueueInput({
      id: toolsLeaseInputId,
      sessionId: sessionWithTools.id,
      provider: 'gemini',
      text: 'Prime prompt for tools continuation',
      mode: 'auto',
      dueAt: t0 - 2_000,
      model: null,
      reasoningEffort: null
    });
    expect((await httpJson(
      `${base}/input/claim`,
      'POST',
      { id: toolsLeaseInputId, owner: toolsLeaseOwner, conversationId: convWithTools, requiresAuthorization: true, provider: 'gemini', source: toolsLeaseSource },
      headers
    )).status).toBe(200);
    expect((await httpJson(
      `${base}/input/claim`,
      'POST',
      { id: toolsLeaseInputId, owner: toolsLeaseOwner, conversationId: convWithTools, authorize: true },
      headers
    )).body).toEqual({ ok: true });
    expect((await httpJson(
      `${base}/input/ack`,
      'POST',
      { id: toolsLeaseInputId, owner: toolsLeaseOwner, conversationId: convWithTools, messageId: 'u-tools-lease-0', provider: 'gemini', source: { ...toolsLeaseSource, navigationEpoch: 1 } },
      headers
    )).body).toMatchObject({ ok: true, geminiPrime: true });

    const ev1 = await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convWithTools,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: 'u-mcp-res-1', text: '```cos-mcp-result\n{"ok":true}\n```', authoredNow: true, mcpResult: true, time: t0 - 100 },
          { kind: 'turn_start', turnId: 'turn-2-reconnecting', time: t0 },
          { kind: 'assistant_message', messageId: 'm-reconn', turnId: 'turn-2-reconnecting', time: t0 + 100, text: '... Reconnecting', state: 'streaming', activeNow: true, reconnecting: true }
        ]
      },
      headers
    );
    expect(ev1.status).toBe(200);

    // Case 2: Gemini session with toolCalls === 0 and an active geminiPrimeLease (normal slow thinking, NO reconnecting stall) -> NOT silence-repaired!
    const convWithLease = 'a1b2c3d4e5f60708';
    const leaseInputId = randomUUID();
    const claimSource = { tab: 71, documentId: 'doc-w7-prime', navigationEpoch: 0 };
    const owner = `${claimSource.tab}:${claimSource.documentId}:0`;
    await enqueueInput({
      id: leaseInputId,
      sessionId: null,
      provider: 'gemini',
      text: 'Prime prompt',
      mode: 'auto',
      dueAt: t0,
      model: null,
      reasoningEffort: null
    });
    const claimed = await httpJson(
      `${base}/input/claim`,
      'POST',
      { id: leaseInputId, owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source: claimSource },
      headers
    );
    expect(claimed.status).toBe(200);
    expect((await httpJson(
      `${base}/input/claim`,
      'POST',
      { id: leaseInputId, owner, conversationId: null, authorize: true },
      headers
    )).body).toEqual({ ok: true });
    const acked = await httpJson(
      `${base}/input/ack`,
      'POST',
      { id: leaseInputId, owner, conversationId: convWithLease, messageId: 'u-lease-1', provider: 'gemini', source: { ...claimSource, navigationEpoch: 1 } },
      headers
    );
    expect(acked.status).toBe(200);
    expect(acked.body).toMatchObject({ ok: true, geminiPrime: true });
    await setGoalSwitchNow(convWithLease, 'loop', true, true);
    const evLease = await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convWithLease,
        provider: 'gemini',
        events: [
          { kind: 'turn_start', turnId: 'turn-lease-thinking', time: t0 },
          { kind: 'assistant_message', messageId: 'm-lease-thinking', turnId: 'turn-lease-thinking', time: t0 + 100, text: 'Analyzing workspace files...', state: 'streaming', activeNow: true }
        ]
      },
      headers
    );
    expect(evLease.status).toBe(200);

    // Case 3: Gemini session with toolCalls === 0 and NO active geminiPrimeLease -> rejected with Gemini-specific wording (no ChatGPT code mode copy!)
    const convNoTools = 'fedcba0987654321';
    await createSession({ conversationId: convNoTools, provider: 'gemini', title: 'Gemini Plain Silence' });
    await setGoalSwitchNow(convNoTools, 'loop', true, true);

    const ev2 = await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convNoTools,
        provider: 'gemini',
        events: [
          { kind: 'turn_start', turnId: 'turn-plain-1', time: t0 },
          { kind: 'assistant_message', messageId: 'm-plain', turnId: 'turn-plain-1', time: t0 + 100, text: 'Plain text', state: 'streaming', activeNow: true }
        ]
      },
      headers
    );
    expect(ev2.status).toBe(200);

    // Advance system clock past silence window so both sweepStaleSwarm and GET /status share the same clock
    const afterSilence = t0 + Math.max(CHAT_SILENCE_MS, 15 * 60_000) + 5_000;
    vi.setSystemTime(afterSilence);
    await sweepStaleSwarm(afterSilence);

    // Audit P1 #4 regression: ordinary ChatGPT browser MUST NOT steal Gemini silence repairs while a dedicated Gemini profile is enrolled
    const ordinaryHeaders = {
      origin: EXTENSION_ORIGIN,
      'x-extension-host': 'browser',
      'x-extension-version': APP_VERSION,
      'x-extension-protocol': String(BRIDGE_PROTOCOL),
      'x-extension-browser': randomUUID().replace(/-/g, ''),
      authorization: `Bearer ${bridgeToken}`
    };
    const ordinaryStatus = await httpJson(`${base}/status`, 'GET', undefined, ordinaryHeaders);
    expect((ordinaryStatus.body?.repairs ?? []).filter((r: any) => r.conversationId === convWithTools || r.conversationId === convWithLease)).toHaveLength(0);

    // Dedicated Gemini browser receives silence repair ONLY for authentic cos-mcp-result continuation (convWithTools),
    // NEVER for convWithLease (toolCalls === 0 and no reconnecting stall) or convNoTools!
    const status1 = await httpJson(`${base}/status`, 'GET', undefined, headers);
    const repairs = status1.body?.repairs ?? [];
    const rTools = repairs.find((r: any) => r.conversationId === convWithTools);
    const rLease = repairs.find((r: any) => r.conversationId === convWithLease);
    const rPlain = repairs.find((r: any) => r.conversationId === convNoTools);
    expect(rTools).toMatchObject({ conversationId: convWithTools, reason: 'silence', provider: 'gemini' });
    expect(rLease).toBeUndefined();
    expect(rPlain).toBeUndefined();

    // Case 1b: A subsequent manual user-typed question in convWithTools (no mcpResult, no turn tool calls, no reconnecting stall)
    // MUST NOT inherit Turn 1's toolCalls and MUST NOT get silence-repaired!
    const evManual = await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convWithTools,
        provider: 'gemini',
        events: [
          { kind: 'turn_end', turnId: 'turn-2-reconnecting', outcome: 'completed', time: afterSilence + 100 },
          { kind: 'user_message', messageId: 'u-manual-3', text: 'Explain how promises work in JavaScript.', authoredNow: true, time: afterSilence + 200 },
          { kind: 'turn_start', turnId: 'turn-3-manual', time: afterSilence + 300 },
          { kind: 'assistant_message', messageId: 'm-manual-3', turnId: 'turn-3-manual', time: afterSilence + 400, text: 'Working through the explanation...', state: 'streaming', activeNow: true }
        ]
      },
      headers
    );
    expect(evManual.status).toBe(200);
    const afterManualSilence = afterSilence + 400 + Math.max(CHAT_SILENCE_MS, 15 * 60_000) + 5_000;
    vi.setSystemTime(afterManualSilence);
    await sweepStaleSwarm(afterManualSilence);
    const statusAfterManual = await httpJson(`${base}/status`, 'GET', undefined, headers);
    const rManual = (statusAfterManual.body?.repairs ?? []).find((r: any) => r.conversationId === convWithTools);
    expect(rManual).toBeUndefined();

    const silenceLogs = getLog().filter((entry) => entry.message.includes(`silence recovery for ${convNoTools}`));
    expect(silenceLogs.some((entry) => entry.message.includes('has no tool call recorded for this Gemini chat'))).toBe(true);
    expect(silenceLogs.some((entry) => entry.message.includes("ChatGPT's code mode"))).toBe(false);
  });
});

// ============================================================================
// DOMAIN 5: Zero-Burn & Low-Cost Goal Judge (`src/main/goal.ts`)
// ============================================================================

describe('Wave 7 Domain 5: Zero-burn AGY local Plan & low-cost Gemini Goal Judge', () => {
  let dir: string | null = null;
  let fakeAgyBin: string | null = null;
  const savedAgyBin = process.env.GF_AGY_BIN;

  beforeEach(async () => {
    dir = await initTempRuntime('gf-w7-d5-');
    // This fixture skips bridge startup. Restore the real intent store in the empty test directory.
    expect(await restoreGoalSendIntentsNow()).toMatchObject({ status: 'absent_empty', healthy: true });
    mainGeminiBrowserOwner.revoke();
    const workspaceDir = path.join(dir, 'workspace');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({
      ...getConfig(),
      roots: [{ name: 'workspace', path: workspaceDir }]
    });
    fakeAgyBin = path.join(dir, 'fake-goal-agy.cjs');
    await fs.writeFile(fakeAgyBin, FAKE_GOAL_AGY_SCRIPT, 'utf8');
    process.env.GF_AGY_BIN = fakeAgyBin;
    setAgySpawnerForTests((command, args, options) =>
      spawn(process.execPath, [command, ...args], { ...options, shell: false })
    );
  });

  afterEach(async () => {
    mainGeminiBrowserOwner.revoke();
    if (savedAgyBin === undefined) delete process.env.GF_AGY_BIN;
    else process.env.GF_AGY_BIN = savedAgyBin;
    await teardownTempRuntime(dir);
    dir = null;
    fakeAgyBin = null;
  });

  async function seedGoalConversation(convId: string, provider: 'gemini' | 'chatgpt') {
    const session = await createSession({ conversationId: convId, provider, title: `Goal ${provider}` });
    await appendEvent(session.id, {
      time: Date.now() - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-1',
      messageId: 'u-1',
      message: { text: 'Run checks and report.', chars: 22, truncated: false }
    });
    await appendEvent(session.id, {
      time: Date.now() - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-1',
      messageId: 'a-1',
      final: true,
      message: { text: 'Initial step finished, continuing.', chars: 34, truncated: false }
    });
    await setGoalObjectiveNow(convId, 'Finish all verification steps cleanly.');
    await setGoalSwitchNow(convId, 'goal', true, true);
    await acceptGoalReplyNow({ conversationId: convId, sessionId: session.id, replyId: 'a-1', turnId: 't-1', eventSeq: 2, blocked: false });
    return session;
  }

  it('uses local admitAgyTurn({ mode: "plan" }) with 0 browser helper inputs when ui.goalTemporaryProvider === "agy"', async () => {
    await saveConfig({
      ...getConfig(),
      ui: { ...getConfig().ui, agyEnabled: true, goalTemporaryProvider: 'agy' },
      goal: { ...getConfig().goal, enabled: true, backend: 'chatgpt', loopBackend: 'chatgpt' }
    });
    expect(resolveTemporaryPlannerProvider('gemini')).toBe('agy');

    const convId = '55555555-1111-4222-8333-444444444444';
    const session = await seedGoalConversation(convId, 'gemini');
    startGoalDraft({ conversationId: convId, sessionId: session.id, turnId: 't-1' });

    await vi.waitFor(() => {
      const view = goalViewFor(convId);
      expect(view?.stage).toBe('ready');
    }, { timeout: 6_000 });
    expect(goalViewFor(convId)?.reply).toContain('AGY_PLAN_JUDGE_OK mode=plan');
    expect((await listInputs()).filter((i) => i.lifetime === 'temporary-planner')).toHaveLength(0);
  });

  it('resolves gemini-fast with low effort (not high) when ui.goalTemporaryProvider === "gemini"', async () => {
    await enrollGeminiSlot(dir!, 'pro', 'pro');
    expect(observeGeminiModels(
      {
        ok: true,
        state: 'open',
        modes: [{ modeId: 'mode-hydrogen', label: '4 Hydrogen', enabled: true, efforts: ['low', 'medium', 'high'] }]
      },
      { slotId: 'pro', accountTier: 'pro', passive: true }
    )).toBe(true);
    await saveConfig({
      ...getConfig(),
      ui: { ...getConfig().ui, agyEnabled: false, goalTemporaryProvider: 'gemini' },
      goal: { ...getConfig().goal, enabled: true, backend: 'chatgpt', loopBackend: 'chatgpt' }
    });

    const convId = '66666666-1111-4222-8333-444444444444';
    const session = await seedGoalConversation(convId, 'chatgpt');
    startGoalDraft({ conversationId: convId, sessionId: session.id, turnId: 't-1' });

    await vi.waitFor(async () => {
      const tempInputs = (await listInputs()).filter((i) => i.lifetime === 'temporary-planner');
      expect(tempInputs.length).toBe(1);
    }, { timeout: 4_000 });
    const temp = (await listInputs()).find((i) => i.lifetime === 'temporary-planner')!;
    expect(temp.provider).toBe('gemini');
    expect(temp.model).toBe('hydrogen');
    expect(temp.reasoningEffort).toBe('low');
    expect(temp.reasoningEffort).not.toBe('high');
  });

  it('does NOT silently offload ui.goalTemporaryProvider === "prime" on Gemini to AGY when goalAgyHighQuotaOffload is not opted in', async () => {
    await enrollGeminiSlot(dir!, 'pro', 'pro');
    await observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: Date.now(),
        windows: [
          { kind: 'five_hour', usedPercent: 84, resetAt: Date.now() + 3_600_000, resetLabel: 'in 1h' },
          { kind: 'weekly', usedPercent: 30, resetAt: Date.now() + 3 * 86_400_000, resetLabel: 'in 3d' }
        ]
      },
      { slotId: 'pro', accountLabel: 'PRO Account' }
    );
    await saveConfig({
      ...getConfig(),
      ui: { ...getConfig().ui, agyEnabled: true, goalTemporaryProvider: 'prime' },
      goal: { ...getConfig().goal, enabled: true, backend: 'chatgpt', loopBackend: 'chatgpt' }
    });

    const convNoOptIn = '77777777-0000-4222-8333-444444444444';
    const sessionNoOptIn = await seedGoalConversation(convNoOptIn, 'gemini');
    startGoalDraft({ conversationId: convNoOptIn, sessionId: sessionNoOptIn.id, turnId: 't-1' });

    await vi.waitFor(async () => expect((await listInputs()).filter((i) => i.lifetime === 'temporary-planner')).toHaveLength(1), { timeout: 4_000 });
    expect((await listInputs()).find((i) => i.lifetime === 'temporary-planner')!.provider).toBe('gemini');
    expect(goalViewFor(convNoOptIn)?.reply ?? '').not.toContain('AGY_PLAN_JUDGE_OK');
  });

  it('auto-offloads ui.goalTemporaryProvider === "prime" on Gemini to AGY when goalAgyHighQuotaOffload is opted in and 5h usedPercent >= 80, and falls back cleanly when AGY is unavailable', async () => {
    await enrollGeminiSlot(dir!, 'pro', 'pro');
    await observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: Date.now(),
        windows: [
          { kind: 'five_hour', usedPercent: 84, resetAt: Date.now() + 3_600_000, resetLabel: 'in 1h' },
          { kind: 'weekly', usedPercent: 30, resetAt: Date.now() + 3 * 86_400_000, resetLabel: 'in 3d' }
        ]
      },
      { slotId: 'pro', accountLabel: 'PRO Account' }
    );
    await saveConfig({
      ...getConfig(),
      ui: { ...getConfig().ui, agyEnabled: true, goalTemporaryProvider: 'prime', goalAgyHighQuotaOffload: true },
      goal: { ...getConfig().goal, enabled: true, backend: 'chatgpt', loopBackend: 'chatgpt' }
    });

    // 1. Explicit opt-in goalAgyHighQuotaOffload: true + AGY ready + Gemini 5h >= 80% -> auto-offload to local AGY Plan (0 browser helper inputs)
    const convOffload = '77777777-1111-4222-8333-444444444444';
    const sessionOffload = await seedGoalConversation(convOffload, 'gemini');
    startGoalDraft({ conversationId: convOffload, sessionId: sessionOffload.id, turnId: 't-1' });

    await vi.waitFor(() => expect(goalViewFor(convOffload)?.stage).toBe('ready'), { timeout: 6_000 });
    expect(goalViewFor(convOffload)?.reply).toContain('AGY_PLAN_JUDGE_OK mode=plan');
    expect((await listInputs()).filter((i) => i.lifetime === 'temporary-planner')).toHaveLength(0);

    // 2. AGY unavailable -> falls back cleanly to Gemini browser Temporary Chat helper
    resetAgyForTests();
    process.env.GF_AGY_BIN = path.join(dir!, 'nonexistent-agy-binary.exe');
    const convFallback = '88888888-1111-4222-8333-444444444444';
    const sessionFallback = await seedGoalConversation(convFallback, 'gemini');
    startGoalDraft({ conversationId: convFallback, sessionId: sessionFallback.id, turnId: 't-1' });

    await vi.waitFor(async () => expect((await listInputs()).filter((i) => i.lifetime === 'temporary-planner')).toHaveLength(1), { timeout: 4_000 });
    expect((await listInputs()).find((i) => i.lifetime === 'temporary-planner')!.provider).toBe('gemini');
  });
});

// ============================================================================
// DOMAIN 6: ChatGPT SHELL_TURN DOM Fallback & generating() / stopControls()
// ============================================================================

describe('Wave 7 Domain 6: ChatGPT SHELL_TURN DOM .markdown fallback & generating()/stopControls()', () => {
  const THREAD = 'f0f00007-1111-4111-8111-111111111111';
  let dom: JSDOM | null = null;

  afterEach(() => {
    dom?.window.close();
    dom = null;
  });

  async function runFiberScan(bodyHtml: string, wireFiber?: (doc: Document) => void) {
    dom?.window.close();
    dom = new JSDOM(`<!doctype html><html><body>${bodyHtml}</body></html>`, {
      url: `https://chatgpt.com/c/${THREAD}`,
      runScripts: 'outside-only',
      pretendToBeVisual: true
    });
    const win = dom.window as any;
    patchVisibleLayout(win);
    win.postMessage = (data: any) =>
      queueMicrotask(() =>
        win.dispatchEvent(new win.MessageEvent('message', { data, source: win, origin: win.location.origin }))
      );
    if (wireFiber) {
      wireFiber(win.document);
    } else {
      for (const el of win.document.querySelectorAll('[data-turn-key]')) {
        (el as any).__reactFiber$w7 = { memoizedProps: {}, return: null };
      }
    }
    win.eval(chatgptDomSource);
    win.eval(fiberSource);
    const reply = await new Promise<any>((resolve, reject) => {
      const nonce = `w7-fiber-${Math.random()}`;
      const timer = setTimeout(() => reject(new Error('fiber scan timeout')), 3000);
      const onMsg = (ev: MessageEvent) => {
        if (ev.data?.source === 'clf-fiber-reply' && ev.data?.nonce === nonce) {
          clearTimeout(timer);
          win.removeEventListener('message', onMsg);
          resolve(ev.data);
        }
      };
      win.addEventListener('message', onMsg);
      win.postMessage({ source: 'clf-fiber-ask', nonce }, win.location.origin);
    });
    return { win, reply };
  }

  it('synthesizes 1 assistant message when Fiber has 0 assistant items, sets endMessageId only when shell proves complete, skips transport failures, avoids duplicates, and enforces fail-closed audit boundaries', async () => {
    // 1. Idle shell section with shell === null (Fiber yields 0 assistant items and no shell status) -> synthesizes 1 assistant message, NEVER fabricates endMessageId
    const idleScan = await runFiberScan(
      `<div data-app-shell-main-surface>
         <article id="t1" data-turn-key="turn-dom-1">
           <div data-message-author-role="user"><div class="markdown">User prompt text</div></div>
           <div data-message-author-role="assistant" data-message-id="asst-dom-1">
             <div class="markdown"><p>Synthesized assistant prose.</p></div>
           </div>
         </article>
       </div>
       <form data-chatgpt-composer>
         <div id="prompt-textarea" contenteditable="true" role="textbox"></div>
       </form>`
    );
    expect(idleScan.reply.turns).toHaveLength(1);
    const idleAsst = idleScan.reply.turns[0].messages.filter((m: any) => m.role === 'assistant');
    expect(idleAsst).toHaveLength(1);
    expect(idleAsst[0].rawText).toContain('Synthesized assistant prose.');
    expect(idleAsst[0].rawText).not.toContain('User prompt text');
    expect(idleScan.reply.turns[0].endMessageId).toBeNull();

    // 2. Generating (stop button visible) -> synthesizes assistant message, OMITS endMessageId
    const busyScan = await runFiberScan(
      `<div data-app-shell-main-surface>
         <article id="t2" data-turn-key="turn-dom-2">
           <div data-message-author-role="assistant"><div class="markdown"><p>Still streaming...</p></div></div>
         </article>
       </div>
       <form data-chatgpt-composer>
         <div id="prompt-textarea" contenteditable="true" role="textbox"></div>
         <button aria-label="Stop streaming" type="button">Stop</button>
       </form>`
    );
    expect(busyScan.reply.turns).toHaveLength(1);
    expect(busyScan.reply.turns[0].messages).toHaveLength(1);
    expect(busyScan.reply.turns[0].endMessageId).toBeNull();

    // 3. Transport failure text -> skipped cleanly (0 turns)
    const errScan = await runFiberScan(
      `<div data-app-shell-main-surface>
         <article id="t3" data-turn-key="turn-dom-3">
           <div data-message-author-role="assistant"><div class="markdown"><p>Something went wrong.</p></div></div>
         </article>
       </div>`
    );
    expect(errScan.reply.turns).toHaveLength(0);

    // 4. Fiber ALREADY supplies assistant item -> ZERO duplicate assistant messages
    const validEntry = {
      id: 'turn-fiber-dup',
      turnKey: 'turn-fiber-dup',
      conversationId: THREAD,
      turn: {
        id: 'turn-fiber-dup',
        status: 'complete',
        items: [
          { type: 'user-message', messageId: 'u-dup', message: 'Hi' },
          { type: 'assistant-message', messageId: 'a-dup', phase: 'final_answer', completed: true, content: 'Fiber answer' }
        ]
      }
    };
    const noDupScan = await runFiberScan(
      `<div data-app-shell-main-surface>
         <article id="t4" data-turn-key="turn-fiber-dup">
           <div data-message-author-role="user">Hi</div>
           <div data-message-author-role="assistant" data-message-id="a-dup"><div class="markdown"><p>Fiber answer</p></div></div>
         </article>
       </div>`,
      (doc) => {
        const el = doc.getElementById('t4') as any;
        const parentFiber = { memoizedProps: { entries: [validEntry] }, return: null };
        const entryFiber = { memoizedProps: { entry: validEntry }, return: parentFiber };
        el.__reactFiber$w7 = { memoizedProps: {}, return: entryFiber };
      }
    );
    expect(noDupScan.reply.turns).toHaveLength(1);
    expect(noDupScan.reply.turns[0].messages.filter((m: any) => m.role === 'assistant')).toHaveLength(1);
    expect(noDupScan.reply.turns[0].endMessageId).toBe('a-dup');

    // 5. Audit P1 #2 regressions:
    //    (a) keyMismatch shell entry MUST fail closed (0 turns, no DOM fallback)
    const mismatchScan = await runFiberScan(
      `<div data-app-shell-main-surface>
         <article id="t5" data-turn-key="wrong-key-xyz">
           <div data-message-author-role="assistant"><div class="markdown"><p>Stale text</p></div></div>
         </article>
       </div>`,
      (doc) => {
        const el = doc.getElementById('t5') as any;
        const entryFiber = { memoizedProps: { entry: validEntry }, return: null };
        el.__reactFiber$w7 = { memoizedProps: {}, return: entryFiber };
      }
    );
    expect(mismatchScan.reply.turns).toHaveLength(0);

    //    (b) User text in [data-turn="user"] / [data-testid="user-message"] & tool/details rows NEVER misread as assistant
    const userAndToolOnly = await runFiberScan(
      `<div data-app-shell-main-surface>
         <article id="t6" data-turn-key="turn-user-only">
           <div data-turn="user"><div class="markdown"><p>User markdown inside data-turn=user</p></div></div>
           <div data-testid="user-message"><div class="markdown"><p>User markdown inside testid</p></div></div>
           <details><div class="markdown"><p>Collapsed reasoning</p></div></details>
           <span class="tool-message"><div class="markdown"><p>Tool output</p></div></span>
         </article>
       </div>`
    );
    expect(userAndToolOnly.reply.turns).toHaveLength(0);

    //    (c) In-progress shell (status !== 'complete') without stop button does NOT set endMessageId or promote synthetic dom-shell id to stable:true
    const inProgressEntry = {
      id: 'turn-inprog',
      turnKey: 'turn-inprog',
      conversationId: THREAD,
      turn: {
        id: 'turn-inprog',
        status: 'in_progress',
        items: [{ type: 'user-message', messageId: 'u-inprog', message: 'Go' }]
      }
    };
    const inProgScan = await runFiberScan(
      `<div data-app-shell-main-surface>
         <article id="t7" data-turn-key="turn-inprog">
           <div data-message-author-role="user">Go</div>
           <div class="markdown"><p>Partial answer</p></div>
         </article>
       </div>`,
      (doc) => {
        const el = doc.getElementById('t7') as any;
        const parentFiber = { memoizedProps: { entries: [inProgressEntry] }, return: null };
        const entryFiber = { memoizedProps: { entry: inProgressEntry }, return: parentFiber };
        el.__reactFiber$w7 = { memoizedProps: {}, return: entryFiber };
      }
    );
    expect(inProgScan.reply.turns).toHaveLength(1);
    expect(inProgScan.reply.turns[0].endMessageId).toBeNull();
    const synthMsg = inProgScan.reply.turns[0].messages.find((m: any) => m.role === 'assistant');
    expect(synthMsg?.stable).toBe(false);

    //    (d) Completed shell with synthetic dom-shell fallback (no data-message-id) sets endMessageId when idle, but keeps stable: false
    const completeNoAsstEntry = {
      id: 'turn-comp-synth',
      turnKey: 'turn-comp-synth',
      conversationId: THREAD,
      turn: {
        id: 'turn-comp-synth',
        status: 'complete',
        items: [{ type: 'user-message', messageId: 'u-cs', message: 'Go' }]
      }
    };
    const compSynthScan = await runFiberScan(
      `<div data-app-shell-main-surface>
         <article id="t8" data-turn-key="turn-comp-synth">
           <div data-message-author-role="user">Go</div>
           <div class="markdown"><p>Completed fallback prose</p></div>
         </article>
       </div>`,
      (doc) => {
        const el = doc.getElementById('t8') as any;
        const parentFiber = { memoizedProps: { entries: [completeNoAsstEntry] }, return: null };
        const entryFiber = { memoizedProps: { entry: completeNoAsstEntry }, return: parentFiber };
        el.__reactFiber$w7 = { memoizedProps: {}, return: entryFiber };
      }
    );
    expect(compSynthScan.reply.turns).toHaveLength(1);
    expect(compSynthScan.reply.turns[0].endMessageId).toBe('dom-shell:turn-comp-synth:assistant');
    const compSynthMsg = compSynthScan.reply.turns[0].messages.find((m: any) => m.role === 'assistant');
    expect(compSynthMsg?.stable).toBe(false);
  });

  it('detects <rect> stop square in TRAILING + EN Stop / VI Dừng while excluding EN & VI dictation/voice controls', () => {
    const checkGenerating = (buttonsHtml: string): boolean => {
      dom?.window.close();
      dom = new JSDOM(
        `<!doctype html><html><body>
          <form data-chatgpt-composer>
            <div id="prompt-textarea" contenteditable="true" role="textbox"></div>
            <div data-testid="composer-trailing-actions">${buttonsHtml}</div>
          </form>
        </body></html>`,
        { url: `https://chatgpt.com/c/${THREAD}`, runScripts: 'outside-only', pretendToBeVisual: true }
      );
      const win = dom.window as any;
      patchVisibleLayout(win);
      win.eval(chatgptDomSource);
      return Boolean(win.CLF_DOM.generating());
    };

    // Positive: <rect> square in TRAILING, English Stop, Vietnamese Dừng
    expect(checkGenerating('<button type="button" aria-label="Arrêter"><svg viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="2"></rect></svg></button>')).toBe(true);
    expect(checkGenerating('<button type="button" aria-label="Stop response"></button>')).toBe(true);
    expect(checkGenerating('<button type="button" aria-label="Dừng tạo phản hồi"></button>')).toBe(true);

    // Negative: EN dictation/voice + Audit P1 #3 VI dictation/voice exclusions
    expect(checkGenerating('<button type="button" aria-label="Stop dictation"></button>')).toBe(false);
    expect(checkGenerating('<button type="button" aria-label="Stop Voice"></button>')).toBe(false);
    expect(checkGenerating('<button type="button" aria-label="Dừng đọc chính tả"></button>')).toBe(false);
    expect(checkGenerating('<button type="button" aria-label="Dừng giọng nói"></button>')).toBe(false);
    expect(checkGenerating('<button type="button" aria-label="Dừng thoại"></button>')).toBe(false);
    expect(checkGenerating('<button type="button" aria-label="Dừng ghi âm"></button>')).toBe(false);
  });
});

// ============================================================================
// DOMAIN 7: Live Composer 5h/7d Usage UI (`src/renderer/*`)
// ============================================================================

describe('Wave 7 Domain 7: Live Composer 5h/7d Usage UI & zero innerHTML gate', () => {
  let dom: JSDOM | null = null;

  afterEach(() => {
    dom?.window.close();
    dom = null;
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('renders PRO · 100% 5h · 86% wk in Rotate Prime, ChatGPT compact quota, #geminiComposerQuotaStatus >=80% warn, refresh getUsage(true), and zero innerHTML', async () => {
    const html = readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
    dom = new JSDOM(html, { url: 'https://local.test/' });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);

    const getUsageCalls: boolean[] = [];
    const now = Date.now();
    const initialLimits = [
      {
        model: 'Gemini PRO (Work)',
        scope: 'gemini' as const,
        remaining: null,
        remainingPercent: 100,
        usedPercent: 0,
        resetAt: now + 4 * 3_600_000,
        resetLabel: 'in 4h',
        windowSeconds: 18_000,
        slotId: 'slot-pro-1',
        accountLabel: 'Work',
        tier: 'pro' as const,
        observedAt: now
      },
      {
        model: 'Gemini PRO (Work)',
        scope: 'gemini' as const,
        remaining: null,
        remainingPercent: 86,
        usedPercent: 14,
        resetAt: now + 5 * 86_400_000,
        resetLabel: 'in 5d',
        windowSeconds: 604_800,
        slotId: 'slot-pro-1',
        accountLabel: 'Work',
        tier: 'pro' as const,
        observedAt: now
      },
      {
        model: 'gpt-6-thinking',
        scope: 'model' as const,
        remaining: 42,
        remainingPercent: 75,
        resetAt: now + 3 * 3_600_000,
        windowSeconds: 10_800,
        observedAt: now
      }
    ];

    Object.assign(dom.window, {
      api: {
        getUsage: vi.fn(async (fresh?: boolean) => {
          getUsageCalls.push(Boolean(fresh));
          return {
            ok: true as const,
            data: {
              contextTokenCap: 256_000,
              tokens: 0,
              models: [],
              days: [],
              projects: [],
              sessions: 0,
              messages: { through: now, days: [] },
              limits: initialLimits
            }
          };
        }),
        getGeminiModels: vi.fn(async () => ({ ok: true as const, data: { state: 'ready', models: [], requestedAt: now, observedAt: now } })),
        requestGeminiModels: vi.fn(async () => ({ ok: true as const, data: { state: 'ready', models: [], requestedAt: now, observedAt: now } })),
        onGeminiModelsChanged: vi.fn(() => () => undefined)
      }
    });

    const geminiModels = await import('../src/renderer/gemini-models.js');
    const agyUi = await import('../src/renderer/agy-ui.js');

    geminiModels.initGeminiModels();
    geminiModels.setGeminiActiveSlot('slot-pro-1', 'pro');
    geminiModels.syncGeminiUsageLimits(initialLimits);

    // 1. paintRotatePrimeMenu renders `PRO · 100% 5h · 86% wk` on Gemini row & ChatGPT compact quota
    const onRotate = vi.fn();
    agyUi.paintRotatePrimeMenu(
      {
        id: 'sess-w7-rotate',
        conversationId: 'conv-w7-rotate',
        provider: 'gemini',
        title: 'Wave 7 Rotate',
        createdAt: now,
        updatedAt: now
      } as any,
      { config: { ...defaultConfig(), ui: { ...defaultConfig().ui, agyEnabled: false } } as Config, bridge: { present: true } } as any,
      null,
      [{ id: 'slot-pro-1', label: 'Work', tier: 'pro', valid: true, active: true }],
      false,
      onRotate
    );
    const rotateButtons = [...dom.window.document.querySelectorAll('#rotatePrimeOptions button')];
    const geminiRow = rotateButtons.find((b) => b.textContent?.includes('Work'));
    expect(geminiRow?.textContent).toContain('PRO · 100% 5h · 86% wk');
    const gptRow = rotateButtons.find((b) => b.textContent?.includes('ChatGPT Web'));
    expect(gptRow?.textContent).toContain('75% 3h');

    // 2. #geminiComposerQuotaStatus inside #geminiModelMenu renders live quota & >=80% warning
    const quotaEl = dom.window.document.getElementById('geminiComposerQuotaStatus')!;
    expect(quotaEl.hidden).toBe(false);
    expect(quotaEl.classList.contains('is-quota-warn')).toBe(false);
    expect(quotaEl.textContent).toContain('100% left');

    geminiModels.syncGeminiUsageLimits([
      {
        ...initialLimits[0]!,
        usedPercent: 85,
        remainingPercent: 15
      },
      initialLimits[1]!
    ]);
    expect(quotaEl.classList.contains('is-quota-warn')).toBe(true);
    expect(quotaEl.textContent).toContain('⚠');
    expect(quotaEl.textContent).toContain('85% used');

    // 3. Clicking #refreshComposerGeminiModels triggers getUsage(true)
    getUsageCalls.length = 0;
    dom.window.document.getElementById('refreshComposerGeminiModels')!.click();
    await vi.waitFor(() => expect(getUsageCalls).toContain(true));

    // 4. Verify chat.ts wires #refreshRotatePrime -> refreshRotatePrimeData(true) -> refreshGeminiUsageSummary(true) -> getUsage(true)
    const chatSource = readFileSync(new URL('../src/renderer/chat.ts', import.meta.url), 'utf8');
    expect(chatSource).toContain("document.getElementById('refreshRotatePrime')?.addEventListener('click'");
    expect(chatSource).toContain('refreshRotatePrimeData(true)');
    expect(chatSource).toContain('tasks.push(refreshGeminiUsageSummary(refreshAgy))');
    expect(chatSource).toContain('onGeminiUsageChange(() => paintGeminiComposerControls())');

    // 5. Security gate: ZERO innerHTML / outerHTML / insertAdjacentHTML across Wave 7 quota/rotate renderer modules
    //    (and chat.ts/main.ts Wave 7 quota additions never touch innerHTML)
    const rendererFiles = [
      '../src/renderer/agy-ui.ts',
      '../src/renderer/gemini-models.ts'
    ];
    for (const rel of rendererFiles) {
      const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
      expect(src, `${rel} must not use unsafe HTML assignment`).not.toMatch(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\s*[=(]/);
    }
  });
});

// ============================================================================
// DOMAIN 8: Single-Sync `writeSummary` Durability, Audit P1 #1 & Latency Bench
// ============================================================================

describe('Wave 7 Domain 8: Single-sync writeSummary durability, crash recovery & latency benchmark', () => {
  let dir: string | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('maintains valid meta.json + meta.backup.json across steady-state flushes, recovers from corrupt primary, isolates corrupt disk meta while open, and benchmarks cold vs steady-state', async () => {
    dir = await initTempRuntime('gf-w7-d8-');
    const session = await createSession({ conversationId: '99999999-aaaa-4bbb-8ccc-dddddddddddd', provider: 'gemini', title: 'WriteSummary Durability' });
    const sessionFolder = path.join(sessionsRoot(), session.id);
    const metaPath = path.join(sessionFolder, 'meta.json');
    const backupPath = path.join(sessionFolder, 'meta.backup.json');

    // Cold write #1 (creates meta.json) + Cold write #2 (establishes initial durable meta.backup.json checkpoint)
    const coldStart = performance.now();
    await appendEvent(session.id, {
      time: Date.now(),
      source: 'extension',
      kind: 'user_message',
      turnId: 't-cold-1',
      messageId: 'u-cold-1',
      message: { text: 'Cold flush 1', chars: 12, truncated: false }
    });
    await flushSessions();
    await appendEvent(session.id, {
      time: Date.now() + 1,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-cold-1',
      messageId: 'a-cold-1',
      final: true,
      message: { text: 'Cold flush 2 establishes durable backup', chars: 38, truncated: false }
    });
    await flushSessions();
    const coldBackupFlushMs = (performance.now() - coldStart) / 2;

    const initialMeta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
    const initialBackup = JSON.parse(await fs.readFile(backupPath, 'utf8'));
    expect(initialMeta.id).toBe(session.id);
    expect(initialBackup.id).toBe(session.id);
    expect(initialMeta.updatedAt).toBeGreaterThan(0);

    // Steady-state single-sync flushes (12 iterations)
    const iterations = 12;
    const steadyStart = performance.now();
    for (let i = 0; i < iterations; i++) {
      await appendEvent(session.id, {
        time: Date.now() + 10 + i,
        source: 'extension',
        kind: 'user_message',
        turnId: `t-steady-${i}`,
        messageId: `u-steady-${i}`,
        message: { text: `Steady message #${i}`, chars: 18, truncated: false }
      });
      await flushSessions();
    }
    const steadyTotalMs = performance.now() - steadyStart;
    const steadyPerFlushMs = steadyTotalMs / iterations;
    console.info(
      `[Wave 7 Benchmark D8] writeSummary coldAvg=${coldBackupFlushMs.toFixed(2)}ms/flush, ` +
      `steadyState=${steadyPerFlushMs.toFixed(2)}ms/flush (${iterations} flushes in ${steadyTotalMs.toFixed(1)}ms)`
    );

    // Both meta.json and meta.backup.json remain valid JSON with accurate session id
    const latestMeta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
    const latestBackup = JSON.parse(await fs.readFile(backupPath, 'utf8'));
    expect(latestMeta.id).toBe(session.id);
    expect(latestBackup.id).toBe(session.id);

    // Audit P1 #1 regression: corrupt meta.json on disk while session is open in memory ->
    // next flush MUST write the validated in-memory checkpoint to meta.backup.json, NEVER copying corrupt disk bytes!
    await fs.writeFile(metaPath, '{CORRUPT_DISK_PRIMARY_BYTES', 'utf8');
    await appendEvent(session.id, {
      time: Date.now() + 500,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-after-corrupt',
      messageId: 'a-after-corrupt',
      final: true,
      message: { text: 'Survived corrupt primary while open', chars: 35, truncated: false }
    });
    await flushSessions();

    const postCorruptMeta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
    const postCorruptBackup = JSON.parse(await fs.readFile(backupPath, 'utf8'));
    expect(postCorruptMeta.id).toBe(session.id);
    expect(postCorruptBackup.id).toBe(session.id);

    // Full crash recovery: corrupt meta.json on disk, evict in-memory store, and reload from meta.backup.json
    await fs.writeFile(metaPath, '{TRUNCATED_ON_CRASH', 'utf8');
    resetSessionStoreForTests();
    const recovered = await getSession(session.id);
    expect(recovered).not.toBeNull();
    expect(recovered?.id).toBe(session.id);
    expect(recovered?.title).toBe('WriteSummary Durability');
  });
});
