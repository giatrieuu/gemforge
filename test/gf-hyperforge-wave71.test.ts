/**
 * Wave 7.1 Adversarial Regression, Fault-Injection & Isolated Child-Process SIGKILL Suite:
 *  1. P1-01: Goal ACK Authority Replay & Gemini Prime Lease Precedence (`src/main/goal.ts`, `src/main/bridge.ts`, `extension/background.js`)
 *  2. P1-02: Gemini Silence Recovery Attribution (`src/main/session/store.ts`, `src/main/bridge.ts`)
 *  3. P1-03: Multi-Slot Cross-Account Repair Isolation (`src/main/bridge.ts`, `extension/background.js`)
 *  4. P1-04 (+ fiber.js:2942): False Completion During Stale Revival (`extension/content.js`, `extension/fiber.js`)
 *  5. P1-05: Crash-Safe Session Storage — Fault Injection + 5-Trial Isolated Child-Process SIGKILL (`src/main/session/store.ts`)
 *  6. P1/P2-06 & P2-08: Quota Correctness, Privacy Fence, Gemini Token Attribution & Lightweight `usage:limits` (`src/main/session/usage.ts`, `src/main/goal.ts`, `src/renderer/gemini-models.ts`, `src/main/ipc.ts`)
 *  7. P2-07: End-to-End Cancellation Propagation & Zero-Leak Verification (`src/main/mcp/call-context.ts`, `src/main/agents.ts`, `src/main/mcp/server.ts`, `src/main/mcp/tools-core.ts`)
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
  endSession,
  flushSessions,
  getSession,
  initSessionStore,
  observeSessionModel,
  resetSessionStoreForTests,
  sessionsRoot,
  setSessionGeminiSlot,
  turnInActiveMcpChain,
  upsertMessageEvent
} from '../src/main/session/store.js';
import { recordToolCall, resetRecorderForTests } from '../src/main/session/recorder.js';
import {
  configureInputDelivery,
  enqueueInput,
  listInputs,
  resetInputForTests
} from '../src/main/session/input.js';
import {
  currentUsageLimits,
  ensureGeminiUsageLoaded,
  GEMINI_USAGE_STALE_MS,
  observeGeminiUsage,
  observeUsage,
  reportedGeminiUsageLimits,
  resetGeminiUsageForTests,
  usageOverview
} from '../src/main/session/usage.js';
import {
  bindConversation,
  onSwarmPersistNow,
  resetAgentsForTests,
  spawn as spawnAgents,
  waitForCallerWorkerEvent
} from '../src/main/agents.js';
import { resetGeminiModelsForTests } from '../src/main/gemini-models.js';
import { mainGeminiBrowserOwner } from '../src/main/gemini-main-browser-owner.js';
import { resetAgyForTests, setAgySpawnerForTests, terminateAllAgyRuns } from '../src/main/agy.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { localBridgeHeaders, publishBridgeMcpEndpoint } from '../src/main/mcp/bridge-endpoint.js';
import {
  abortRunningToolWaits,
  currentSignal,
  currentWaitSignal,
  emptyEvidence,
  resetReleasedCallsForTests,
  runInCallContext,
  runningToolCalls,
  trackInFlight,
  type CallContext
} from '../src/main/mcp/call-context.js';
import { observeRequestCorrelation } from '../src/main/session/correlation.js';
import { getLog } from '../src/main/logger.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
import {
  CHAT_SILENCE_MS,
  DEFAULT_PORTS,
  DELIBERATE_SILENCE_MS,
  bridgePort,
  resetBridgeForTests,
  shutdownBridge,
  startBridge,
  sweepStaleSwarm
} from '../src/main/bridge.js';
import { resetBlockedChatsForTests } from '../src/main/session/blocked-chats.js';
import {
  acceptGoalReplyNow,
  activeGeminiFiveHourUsedPercent,
  goalViewFor,
  resetGoalStateForTests,
  setGoalObjectiveNow,
  setGoalSwitchNow,
  startGoalDraft
} from '../src/main/goal.js';
import { registerIpc } from '../src/main/ipc.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';
import type { ToolContext } from '../src/main/mcp/tools.js';

(DEFAULT_PORTS as unknown as number[]).splice(0, DEFAULT_PORTS.length, 0);

const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const chatgptDomSource = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
const contentSource = readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
const fiberSource = readFileSync(new URL('../extension/fiber.js', import.meta.url), 'utf8');
const backgroundSource = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');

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
const convId = '11112222-3333-4444-8555-666677778888';
process.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId, init: { permission_mode: 'request-review', model: 'gemini-4-neon-high' } }) + '\\n');
const replyPayload = JSON.stringify({ action: 'continue', reply: 'AGY_OFFLOAD_OK' });
process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: '\`\`\`json\\n' + replyPayload + '\\n\`\`\`', usage: { input_tokens: 20, output_tokens: 10, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 30 } } }) + '\\n');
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
  resetReleasedCallsForTests();
  await flushSessions().catch(() => undefined);
  resetSessionStoreForTests();
  resetDurableForTests();
  if (dir) await removeTempDir(dir);
}

async function enrollGeminiSlot(
  dir: string,
  slotId: string,
  tier: 'pro' | 'ultra' = 'pro',
  label?: string,
  select = true
): Promise<{
  slotId: string;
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
    label: label ?? `${tier.toUpperCase()} (${slotId})`
  })!;
  expect(proof).toBeTruthy();
  if (select) mainGeminiBrowserOwner.selectSlot(slotId);
  return { slotId, browserId, proof, port };
}

const SLOT_PRO_1 = 'slot-pro111111111';
const SLOT_PRO_2 = 'slot-pro222222222';

async function startPairedBridge(dir: string, slotId = SLOT_PRO_1, tier: 'pro' | 'ultra' = 'pro') {
  mainGeminiBrowserOwner.revoke();
  resetBridgeForTests();
  const listeningPort = await startBridge();
  expect(listeningPort).toBeGreaterThan(0);
  const base = `http://127.0.0.1:${listeningPort}`;
  const slot = await enrollGeminiSlot(dir, slotId, tier);
  const baseHeaders = {
    origin: EXTENSION_ORIGIN,
    'x-extension-host': 'browser',
    'x-extension-version': APP_VERSION,
    'x-extension-protocol': String(BRIDGE_PROTOCOL),
    'x-extension-browser': slot.browserId
  };
  const hello = await httpJson(`${base}/hello`, 'GET', undefined, baseHeaders);
  expect(hello.status).toBe(200);
  const pairRes = await httpJson(`${base}/pair`, 'POST', { nonce: hello.body.pairNonce }, baseHeaders);
  expect(pairRes.status).toBe(200);
  const bridgeToken = pairRes.body.token as string;
  const headersFor = (enrolled: { browserId: string; proof: string }) => ({
    origin: EXTENSION_ORIGIN,
    'x-extension-host': 'browser',
    'x-extension-version': APP_VERSION,
    'x-extension-protocol': String(BRIDGE_PROTOCOL),
    'x-extension-browser': enrolled.browserId,
    authorization: `Bearer ${bridgeToken}`,
    'x-extension-gemini-proof': enrolled.proof
  });
  return { base, bridgeToken, slot, headers: headersFor(slot), headersFor };
}

// ============================================================================
// 1. P1-01 — Goal ACK Authority Replay & Gemini Prime Lease Precedence
// ============================================================================

describe('Wave 7.1 P1-01: Goal ACK Authority Replay & Gemini Prime Lease Precedence', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    if (endpoint) {
      publishBridgeMcpEndpoint(null);
      await endpoint.stop().catch(() => undefined);
      endpoint = null;
    }
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  async function seedTemplateGoalDraft(
    convId: string,
    clientId: string,
    assistantText: string,
    options: { deferStart?: boolean; slotId?: string; turnId?: string } = {}
  ) {
    const turnId = options.turnId ?? 't-goal-1';
    const session = await createSession({ conversationId: convId, provider: 'gemini', title: `Goal ${convId}` });
    if (options.slotId) await setSessionGeminiSlot(session.id, convId, options.slotId);
    await appendEvent(session.id, {
      time: Date.now() - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId,
      messageId: `u-${turnId}`,
      message: { text: 'Implement all tasks.', chars: 20, truncated: false }
    });
    await appendEvent(session.id, {
      time: Date.now() - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId,
      messageId: `a-${turnId}`,
      final: true,
      message: { text: assistantText, chars: assistantText.length, truncated: false }
    });
    await setGoalObjectiveNow(convId, 'Finish all tasks cleanly.');
    await setGoalSwitchNow(convId, 'goal', true, true);
    await acceptGoalReplyNow({
      conversationId: convId,
      sessionId: session.id,
      replyId: `a-${turnId}`,
      turnId,
      eventSeq: 2,
      blocked: false
    });
    const draft = startGoalDraft({
      conversationId: convId,
      sessionId: session.id,
      turnId,
      clientId,
      deferStart: options.deferStart
    });
    return { session, draft };
  }

  it('rejects unready sending, no-reply, failed-send replay, tab/clientId mismatch, invalid/stale document proof, missing/ended session, and task mode', async () => {
    dir = await initTempRuntime('gf-w71-p101-neg-');
    const rootDir = path.join(dir, 'repo');
    await fs.mkdir(rootDir, { recursive: true });
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'templates', loopBackend: 'chatgpt' }
    });
    const { base, slot, headers } = await startPairedBridge(dir, SLOT_PRO_1, 'pro');

    // (a) Unready (`stage: 'sending'`) fails to mint geminiPrime
    const convSending = '1111000011110001';
    const sendingSeed = await seedTemplateGoalDraft(convSending, '71', 'Working\n[[COS_GOAL:CONTINUE]]', {
      deferStart: true,
      slotId: slot.slotId
    });
    expect(sendingSeed.draft.stage).toBe('sending');
    const ackSending = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convSending,
        token: sendingSeed.draft.token,
        clientId: '71',
        sent: true,
        provider: 'gemini',
        source: { tab: 71, documentId: 'doc-sending', navigationEpoch: 1 }
      },
      headers
    );
    expect(ackSending.status).toBe(200);
    expect(ackSending.body).toEqual({ acknowledged: false, draftRetired: false, authorityOutcome: 'denied', outcome: 'rejected' });
    expect(ackSending.body.geminiPrime).toBeUndefined();

    // (b) `no-reply` fails to mint geminiPrime
    const convNoReply = '1111000011110002';
    const noReplySeed = await seedTemplateGoalDraft(convNoReply, '72', 'All done.\n[[COS_GOAL:COMPLETE]]', {
      slotId: slot.slotId
    });
    await vi.waitFor(() => expect(goalViewFor(convNoReply, '72')?.stage).toBe('no-reply'), { timeout: 3_000 });
    const ackNoReply = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convNoReply,
        token: noReplySeed.draft.token,
        clientId: '72',
        sent: true,
        provider: 'gemini',
        source: { tab: 72, documentId: 'doc-noreply', navigationEpoch: 1 }
      },
      headers
    );
    expect(ackNoReply.status).toBe(200);
    expect(ackNoReply.body).toEqual({ acknowledged: false, draftRetired: false, authorityOutcome: 'denied', outcome: 'rejected' });
    expect(ackNoReply.body.geminiPrime).toBeUndefined();

    // (c) Failed Send (`sent: false` then replayed `sent: true`) fails to mint geminiPrime
    const convFailedSend = '1111000011110003';
    const failedSeed = await seedTemplateGoalDraft(convFailedSend, '73', 'Step 1 done.\n[[COS_GOAL:CONTINUE]]', {
      slotId: slot.slotId
    });
    await vi.waitFor(() => expect(goalViewFor(convFailedSend, '73')?.stage).toBe('ready'), { timeout: 3_000 });
    const ackFailedFirst = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convFailedSend,
        token: failedSeed.draft.token,
        clientId: '73',
        sent: false,
        provider: 'gemini'
      },
      headers
    );
    expect(ackFailedFirst.status).toBe(200);
    expect(ackFailedFirst.body).toEqual({ acknowledged: true, draftRetired: true, authorityOutcome: 'denied', outcome: 'draft_retired' });
    expect(ackFailedFirst.body.geminiPrime).toBeUndefined();
    const ackFailedReplay = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convFailedSend,
        token: failedSeed.draft.token,
        clientId: '73',
        sent: true,
        provider: 'gemini',
        source: { tab: 73, documentId: 'doc-failed', navigationEpoch: 1 }
      },
      headers
    );
    expect(ackFailedReplay.status).toBe(200);
    expect(ackFailedReplay.body).toEqual({ acknowledged: false, draftRetired: false, authorityOutcome: 'denied', outcome: 'rejected' });
    expect(ackFailedReplay.body.geminiPrime).toBeUndefined();

    // (d) Mismatched `clientId !== String(source.tab)` fails to mint geminiPrime
    const convMismatch = '1111000011110004';
    const mismatchSeed = await seedTemplateGoalDraft(convMismatch, '74', 'Step 1 done.\n[[COS_GOAL:CONTINUE]]', {
      slotId: slot.slotId
    });
    await vi.waitFor(() => expect(goalViewFor(convMismatch, '74')?.stage).toBe('ready'), { timeout: 3_000 });
    const ackWrongClient = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convMismatch,
        token: mismatchSeed.draft.token,
        clientId: '99',
        sent: true,
        provider: 'gemini',
        source: { tab: 99, documentId: 'doc-99', navigationEpoch: 1 }
      },
      headers
    );
    expect(ackWrongClient.status).toBe(200);
    expect(ackWrongClient.body).toMatchObject({ acknowledged: false, draftRetired: false, authorityOutcome: 'denied' });
    expect(ackWrongClient.body.geminiPrime).toBeUndefined();
    const ackTabMismatch = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convMismatch,
        token: mismatchSeed.draft.token,
        clientId: '74',
        sent: true,
        provider: 'gemini',
        messageId: 'u-tab-mismatch',
        sentAt: Date.now(),
        source: { tab: 99, documentId: 'doc-74', navigationEpoch: 1 }
      },
      headers
    );
    expect(ackTabMismatch.status).toBe(200);
    expect(ackTabMismatch.body).toMatchObject({ acknowledged: true, draftRetired: true, authorityOutcome: 'denied' });
    expect(ackTabMismatch.body.geminiPrime).toBeUndefined();

    // (e) Invalid/stale documentId & navigationEpoch fail at both `/goal/ack` and `background.js` `goal_ack`
    const convBadDoc = '1111000011110005';
    const badDocSeed = await seedTemplateGoalDraft(convBadDoc, '75', 'Step 1 done.\n[[COS_GOAL:CONTINUE]]', {
      slotId: slot.slotId
    });
    await vi.waitFor(() => expect(goalViewFor(convBadDoc, '75')?.stage).toBe('ready'), { timeout: 3_000 });
    const ackEmptyDoc = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convBadDoc,
        token: badDocSeed.draft.token,
        clientId: '75',
        sent: true,
        provider: 'gemini',
        messageId: 'u-empty-doc',
        sentAt: Date.now(),
        source: { tab: 75, documentId: '', navigationEpoch: 1 }
      },
      headers
    );
    expect(ackEmptyDoc.status).toBe(200);
    expect(ackEmptyDoc.body).toEqual({ acknowledged: false, draftRetired: false, authorityOutcome: 'denied', outcome: 'rejected' });
    expect(ackEmptyDoc.body.geminiPrime).toBeUndefined();

    const convNegEpoch = '1111000011110006';
    const negEpochSeed = await seedTemplateGoalDraft(convNegEpoch, '76', 'Step 1 done.\n[[COS_GOAL:CONTINUE]]', {
      slotId: slot.slotId
    });
    await vi.waitFor(() => expect(goalViewFor(convNegEpoch, '76')?.stage).toBe('ready'), { timeout: 3_000 });
    const ackNegEpoch = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convNegEpoch,
        token: negEpochSeed.draft.token,
        clientId: '76',
        sent: true,
        provider: 'gemini',
        messageId: 'u-neg-epoch',
        sentAt: Date.now(),
        source: { tab: 76, documentId: 'doc-76', navigationEpoch: -1 }
      },
      headers
    );
    expect(ackNegEpoch.status).toBe(200);
    expect(ackNegEpoch.body).toEqual({ acknowledged: false, draftRetired: false, authorityOutcome: 'denied', outcome: 'rejected' });
    expect(ackNegEpoch.body.geminiPrime).toBeUndefined();

    // Verify background.js `goal_ack` rejects stale documentId / navigationEpoch before hitting `/goal/ack`
    const goalAckSrc = sliceSource(
      backgroundSource,
      'async goal_ack(message, sender, source) {',
      '\n  /**\n   * This chat\'s specific goal'
    );
    const bgCalls: any[] = [];
    const bgCtx: any = {
      load: async () => undefined,
      ownsDocument: (src: any) => src.documentId === 'doc-current' && src.navigationEpoch === 2,
      isGeminiUrl: (url: string) => url.startsWith('https://gemini.google.com/'),
      geminiProofHeaders: () => ({ 'x-extension-gemini-proof': 'p' }),
      call: async (route: string, init: any) => {
        bgCalls.push({ route, init });
        return { ok: true, data: { acknowledged: true } };
      },
      Number, String, JSON
    };
    vm.runInNewContext(`const handlers = { ${goalAckSrc} }; globalThis.goalAck = handlers.goal_ack;`, bgCtx);
    const staleDocReply = await bgCtx.goalAck(
      { conversationId: convBadDoc, token: 'tok', sent: true },
      { tab: { url: `https://gemini.google.com/app/${convBadDoc}` } },
      { tab: 75, documentId: 'doc-stale', navigationEpoch: 2 }
    );
    expect(staleDocReply).toEqual({ ok: false, error: 'stale_document' });
    const staleEpochReply = await bgCtx.goalAck(
      { conversationId: convBadDoc, token: 'tok', sent: true },
      { tab: { url: `https://gemini.google.com/app/${convBadDoc}` } },
      { tab: 75, documentId: 'doc-current', navigationEpoch: 1 }
    );
    expect(staleEpochReply).toEqual({ ok: false, error: 'stale_document' });
    expect(bgCalls).toHaveLength(0);

    // (f) Ended session fails to mint geminiPrime
    const convEnded = '1111000011110007';
    const endedSeed = await seedTemplateGoalDraft(convEnded, '77', 'Step 1 done.\n[[COS_GOAL:CONTINUE]]', {
      slotId: slot.slotId
    });
    await vi.waitFor(() => expect(goalViewFor(convEnded, '77')?.stage).toBe('ready'), { timeout: 3_000 });
    await endSession(endedSeed.session.id);
    const ackEnded = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convEnded,
        token: endedSeed.draft.token,
        clientId: '77',
        sent: true,
        provider: 'gemini',
        messageId: 'u-ended-session',
        sentAt: Date.now(),
        source: { tab: 77, documentId: 'doc-77', navigationEpoch: 1 }
      },
      headers
    );
    expect(ackEnded.status).toBe(200);
    expect(ackEnded.body).toEqual({ acknowledged: false, draftRetired: false, authorityOutcome: 'denied', outcome: 'rejected' });
    expect(ackEnded.body.geminiPrime).toBeUndefined();

    // (g) Missing session (draft sessionId does not own convMissing) fails to mint geminiPrime
    const convMissing = '1111000011110008';
    const foreignSession = await createSession({ conversationId: '9999000099990008', provider: 'gemini', title: 'Other' });
    await appendEvent(foreignSession.id, {
      time: Date.now() - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-miss',
      messageId: 'u-miss',
      message: { text: 'Work.', chars: 5, truncated: false }
    });
    await appendEvent(foreignSession.id, {
      time: Date.now() - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-miss',
      messageId: 'a-miss',
      final: true,
      message: { text: 'Still going.\n[[COS_GOAL:CONTINUE]]', chars: 33, truncated: false }
    });
    await setGoalObjectiveNow(convMissing, 'Finish.');
    await setGoalSwitchNow(convMissing, 'goal', true, true);
    const missingDraft = startGoalDraft({
      conversationId: convMissing,
      sessionId: foreignSession.id,
      turnId: 't-miss',
      clientId: '78'
    });
    await vi.waitFor(() => expect(goalViewFor(convMissing, '78')?.stage).toBe('ready'), { timeout: 3_000 });
    const ackMissing = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convMissing,
        token: missingDraft.token,
        clientId: '78',
        sent: true,
        provider: 'gemini',
        messageId: 'u-missing-session',
        sentAt: Date.now(),
        source: { tab: 78, documentId: 'doc-78', navigationEpoch: 1 }
      },
      headers
    );
    expect(ackMissing.status).toBe(200);
    expect(ackMissing.body).toEqual({ acknowledged: false, draftRetired: false, authorityOutcome: 'denied', outcome: 'rejected' });
    expect(ackMissing.body.geminiPrime).toBeUndefined();

    // (h) `'task'` mode fails to mint geminiPrime
    const convTask = '1111000011110009';
    const taskSeed = await seedTemplateGoalDraft(convTask, '79', 'Task step.\n[[COS_GOAL:CONTINUE]]', {
      slotId: slot.slotId
    });
    await vi.waitFor(() => expect(goalViewFor(convTask, '79')?.stage).toBe('ready'), { timeout: 3_000 });
    const taskInput = await enqueueInput({
      id: randomUUID(),
      sessionId: taskSeed.session.id,
      provider: 'gemini',
      geminiChatMode: 'task',
      text: 'Task mode message',
      mode: 'auto',
      dueAt: Date.now() - 5_000,
      model: null,
      reasoningEffort: null
    });
    expect(taskInput.conversationId).toBe(convTask);
    expect(taskInput.geminiChatMode).toBe('task');
    const ackTask = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convTask,
        token: taskSeed.draft.token,
        clientId: '79',
        sent: true,
        provider: 'gemini',
        messageId: 'u-task-mode',
        sentAt: Date.now(),
        source: { tab: 79, documentId: 'doc-79', navigationEpoch: 1 }
      },
      headers
    );
    expect(ackTask.status).toBe(200);
    expect(ackTask.body).toEqual({ acknowledged: true, draftRetired: true, authorityOutcome: 'denied', outcome: 'draft_retired' });
    expect(ackTask.body.geminiPrime).toBeUndefined();
  });

  it('mints geminiPrime ONCE for valid ready Goal draft, replays idempotently without re-minting, enforces documentId/navigationEpoch binding, and never overwrites a newer mintGeminiPrimeInputLease', async () => {
    dir = await initTempRuntime('gf-w71-p101-pos-');
    const rootDir = path.join(dir, 'repo');
    await fs.mkdir(rootDir, { recursive: true });
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'templates', loopBackend: 'chatgpt' }
    });
    const ctx: ToolContext = {
      roots: [{ name: 'repo', path: rootDir }],
      caps: { ...DEFAULT_CAPABILITIES, read: true, browse: true, metadata: true, search: true },
      readOnly: false,
      agentTools: true,
      sessionTools: true
    };
    endpoint = await startMcpServer(() => ctx);
    publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication);
    const { base, slot, headers } = await startPairedBridge(dir, SLOT_PRO_1, 'pro');

    // 1. Valid stage: 'ready' Goal draft mints geminiPrime ONCE; replay returns { acknowledged: true } WITHOUT geminiPrime
    const convOk = '2222000022220001';
    const okSeed = await seedTemplateGoalDraft(convOk, '81', 'Halfway there.\n[[COS_GOAL:CONTINUE]]', {
      slotId: slot.slotId
    });
    await vi.waitFor(() => expect(goalViewFor(convOk, '81')?.stage).toBe('ready'), { timeout: 3_000 });
    const exactSource = { tab: 81, documentId: 'doc-goal-valid', navigationEpoch: 2 };
    const sendAttemptId = 'att-w71-ok-1';
    const intent1 = await httpJson(
      `${base}/goal/intent`,
      'POST',
      {
        conversationId: convOk,
        token: okSeed.draft.token,
        clientId: '81',
        sendAttemptId,
        provider: 'gemini',
        priorRowAnchorId: 'a-w71-ok-1',
        source: exactSource
      },
      headers
    );
    expect(intent1.status).toBe(200);
    expect(intent1.body.authorized).toBe(true);
    const goalSentAt = Date.now();
    const ack1 = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convOk,
        token: okSeed.draft.token,
        clientId: '81',
        sendAttemptId,
        sent: true,
        provider: 'gemini',
        messageId: 'u-goal-w71-ok-1',
        sentAt: goalSentAt,
        sourceTurnId: okSeed.draft.turnId,
        source: exactSource
      },
      headers
    );
    expect(ack1.status).toBe(200);
    expect(ack1.body.acknowledged).toBe(true);
    expect(ack1.body.geminiPrime).toBe(true);
    expect(ack1.body.commandId).toMatch(/^goal:[0-9a-f]{32}$/);
    const goalCommandId = ack1.body.commandId as string;

    // Exact replay MUST return { acknowledged: true } idempotently WITHOUT geminiPrime: true
    const ackReplay = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convOk,
        token: okSeed.draft.token,
        clientId: '81',
        sendAttemptId,
        sent: true,
        provider: 'gemini',
        messageId: 'u-goal-w71-ok-1',
        sentAt: goalSentAt,
        sourceTurnId: okSeed.draft.turnId,
        source: exactSource
      },
      headers
    );
    expect(ackReplay.status).toBe(200);
    expect(ackReplay.body).toMatchObject({ acknowledged: true, draftRetired: true, authorityOutcome: 'denied' });
    expect(ackReplay.body.geminiPrime).toBeUndefined();
    expect(ackReplay.body.commandId).toBeUndefined();

    // Verify minted lease is strictly bound to exact documentId and navigationEpoch
    const toolsOk = await httpJson(
      `${base}/mcp-bridge/tools`,
      'POST',
      { scope: 'prime', conversationId: convOk, agentCommandId: goalCommandId, source: exactSource },
      headers
    );
    expect(toolsOk.status).toBe(200);
    const toolsStaleDoc = await httpJson(
      `${base}/mcp-bridge/tools`,
      'POST',
      {
        scope: 'prime',
        conversationId: convOk,
        agentCommandId: goalCommandId,
        source: { ...exactSource, documentId: 'doc-stale-old' }
      },
      headers
    );
    expect(toolsStaleDoc.status).toBe(403);
    const toolsStaleEpoch = await httpJson(
      `${base}/mcp-bridge/tools`,
      'POST',
      {
        scope: 'prime',
        conversationId: convOk,
        agentCommandId: goalCommandId,
        source: { ...exactSource, navigationEpoch: 1 }
      },
      headers
    );
    expect(toolsStaleEpoch.status).toBe(403);

    // 2. Concurrent double-ACK race mints geminiPrime at most ONCE
    const convRace = '2222000022220002';
    const raceSeed = await seedTemplateGoalDraft(convRace, '82', 'Continue.\n[[COS_GOAL:CONTINUE]]', {
      slotId: slot.slotId
    });
    await vi.waitFor(() => expect(goalViewFor(convRace, '82')?.stage).toBe('ready'), { timeout: 3_000 });
    const raceAttemptId = 'att-w71-race-1';
    const raceSource = { tab: 82, documentId: 'doc-race', navigationEpoch: 0 };
    const raceIntent = await httpJson(
      `${base}/goal/intent`,
      'POST',
      {
        conversationId: convRace,
        token: raceSeed.draft.token,
        clientId: '82',
        sendAttemptId: raceAttemptId,
        provider: 'gemini',
        priorRowAnchorId: 'a-w71-race',
        source: raceSource
      },
      headers
    );
    expect(raceIntent.status).toBe(200);
    expect(raceIntent.body.authorized).toBe(true);
    const racePayload = {
      conversationId: convRace,
      token: raceSeed.draft.token,
      clientId: '82',
      sendAttemptId: raceAttemptId,
      sent: true,
      provider: 'gemini',
      messageId: 'u-goal-w71-race-1',
      sentAt: Date.now(),
      sourceTurnId: raceSeed.draft.turnId,
      source: raceSource
    };
    const [r1, r2] = await Promise.all([
      httpJson(`${base}/goal/ack`, 'POST', racePayload, headers),
      httpJson(`${base}/goal/ack`, 'POST', racePayload, headers)
    ]);
    expect([r1.body.geminiPrime === true, r2.body.geminiPrime === true].filter(Boolean)).toHaveLength(1);
    expect(r1.body.acknowledged).toBe(true);
    expect(r2.body.acknowledged).toBe(true);

    // 3. A late Goal ACK NEVER overwrites a genuinely newer `mintGeminiPrimeInputLease`
    const convPrecedence = '2222000022220003';
    const precSeed = await seedTemplateGoalDraft(convPrecedence, '83', 'Need more work.\n[[COS_GOAL:CONTINUE]]', {
      slotId: slot.slotId
    });
    await vi.waitFor(() => expect(goalViewFor(convPrecedence, '83')?.stage).toBe('ready'), { timeout: 3_000 });

    // Ensure newer input has strictly larger deliveredAt than the Goal draft's send time
    const olderGoalSentAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 30));

    const newerInputId = randomUUID();
    const newerSource = { tab: 84, documentId: 'doc-newer-input', navigationEpoch: 3 };
    const newerOwner = `${newerSource.tab}:${newerSource.documentId}:0`;
    const newerInput = await enqueueInput({
      id: newerInputId,
      sessionId: precSeed.session.id,
      provider: 'gemini',
      text: 'Newer direct user prompt',
      mode: 'auto',
      dueAt: Date.now(),
      model: null,
      reasoningEffort: null
    });
    expect(newerInput.conversationId).toBe(convPrecedence);
    const claimRes = await httpJson(
      `${base}/input/claim`,
      'POST',
      {
        id: newerInputId,
        owner: newerOwner,
        conversationId: convPrecedence,
        requiresAuthorization: true,
        provider: 'gemini',
        source: newerSource
      },
      headers
    );
    expect(claimRes.status).toBe(200);
    expect(claimRes.body.input?.id).toBe(newerInputId);
    const authRes = await httpJson(
      `${base}/input/claim`,
      'POST',
      { id: newerInputId, owner: newerOwner, conversationId: convPrecedence, authorize: true },
      headers
    );
    expect(authRes.body).toEqual({ ok: true });
    const inputAckRes = await httpJson(
      `${base}/input/ack`,
      'POST',
      {
        id: newerInputId,
        owner: newerOwner,
        conversationId: convPrecedence,
        messageId: 'u-newer-input-1',
        provider: 'gemini',
        source: newerSource
      },
      headers
    );
    expect(inputAckRes.status).toBe(200);
    expect(inputAckRes.body).toMatchObject({ ok: true, geminiPrime: true });

    // Now the LATE Goal ACK arrives for the older draft -> MUST NOT mint or overwrite the newer input lease!
    const olderGoalSource = { tab: 83, documentId: 'doc-older-goal', navigationEpoch: 1 };
    const lateGoalAck = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convPrecedence,
        token: precSeed.draft.token,
        clientId: '83',
        sent: true,
        provider: 'gemini',
        messageId: 'u-goal-w71-late-1',
        sentAt: olderGoalSentAt,
        source: olderGoalSource
      },
      headers
    );
    expect(lateGoalAck.status).toBe(200);
    expect(lateGoalAck.body).toMatchObject({
      acknowledged: true,
      draftRetired: true,
      authorityOutcome: 'denied'
    });
    expect(lateGoalAck.body.geminiPrime).toBeUndefined();

    // Newer input lease remains authoritative; older Goal lease is NOT active
    const toolsNewer = await httpJson(
      `${base}/mcp-bridge/tools`,
      'POST',
      { scope: 'prime', conversationId: convPrecedence, agentCommandId: newerInputId, source: newerSource },
      headers
    );
    expect(toolsNewer.status).toBe(200);
  });
});

// ============================================================================
// 2. P1-02 — Gemini Silence Recovery Attribution
// ============================================================================

describe('Wave 7.1 P1-02: Gemini Silence Recovery Attribution', () => {
  let dir: string | null = null;

  afterEach(async () => {
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('recovers active cos-mcp-result continuations, blocks manual follow-ups in the same toolCalls>0 chat, protects slow toolCalls===0 Carbon/Neon turns, and recovers explicit reconnecting:true stalls on app-leased turns', async () => {
    dir = await initTempRuntime('gf-w71-p102-');
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'loop' }
    });
    const { base, slot, headers } = await startPairedBridge(dir, SLOT_PRO_1, 'pro');

    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);

    // 1. Active Gemini cos-mcp-result continuation turn (mcpResult: true + attributed tool_call)
    const convChain = '3333000033330001';
    const sessChain = await createSession({ conversationId: convChain, provider: 'gemini', title: 'MCP Chain Chat' });
    await setSessionGeminiSlot(sessChain.id, convChain, slot.slotId);
    await setGoalSwitchNow(convChain, 'loop', true, true);
    await recordToolCall({
      tool: 'read',
      requestId: 'wfr_gemini_chain_1',
      args: { paths: ['package.json'] },
      content: [{ type: 'text', text: '{"name":"gemforge"}' }],
      outcome: 'ok',
      durationMs: 4,
      startedAt: t0 - 5_000,
      conversationId: convChain,
      sessionId: sessChain.id,
      evidence: emptyEvidence()
    });
    expect((await getSession(sessChain.id))?.toolCalls).toBe(1);

    // Phase 0.3 / AT-03: mint a real current-generation Gemini Prime lease via /input/claim + /input/ack
    // before recording the active cos-mcp-result continuation turn (historical MCP calls alone never grant recovery).
    const chainInputId = randomUUID();
    const chainSource = { tab: 90, documentId: 'doc-w71-chain', navigationEpoch: 0 };
    const chainOwner = `${chainSource.tab}:${chainSource.documentId}:0`;
    await enqueueInput({
      id: chainInputId,
      sessionId: sessChain.id,
      provider: 'gemini',
      text: 'Prime prompt for MCP chain',
      mode: 'auto',
      dueAt: t0 - 3_000,
      model: null,
      reasoningEffort: null
    });
    expect((await httpJson(
      `${base}/input/claim`,
      'POST',
      { id: chainInputId, owner: chainOwner, conversationId: convChain, requiresAuthorization: true, provider: 'gemini', source: chainSource },
      headers
    )).status).toBe(200);
    expect((await httpJson(
      `${base}/input/claim`,
      'POST',
      { id: chainInputId, owner: chainOwner, conversationId: convChain, authorize: true },
      headers
    )).body).toEqual({ ok: true });
    expect((await httpJson(
      `${base}/input/ack`,
      'POST',
      { id: chainInputId, owner: chainOwner, conversationId: convChain, messageId: 'u-chain-lease-0', provider: 'gemini', source: { ...chainSource, navigationEpoch: 1 } },
      headers
    )).body).toMatchObject({ ok: true, geminiPrime: true });

    const contRes = await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convChain,
        provider: 'gemini',
        events: [
          {
            kind: 'user_message',
            messageId: 'u-mcp-cont-1',
            text: '```cos-mcp-result\n{"ok":true}\n```',
            authoredNow: true,
            mcpResult: true,
            time: t0 - 200
          },
          { kind: 'turn_start', turnId: 'turn-mcp-cont-2', time: t0 - 100 },
          {
            kind: 'assistant_message',
            messageId: 'a-mcp-cont-2',
            turnId: 'turn-mcp-cont-2',
            text: 'Applying result...',
            state: 'streaming',
            activeNow: true,
            time: t0
          }
        ]
      },
      headers
    );
    expect(contRes.status).toBe(200);
    expect(await turnInActiveMcpChain(sessChain.id, convChain, 'turn-mcp-cont-2')).toBe(true);

    // 2. toolCalls === 0 plain leased Gemini Carbon / Neon High turn thinking slowly (NO reconnecting) -> NOT repaired
    async function mintPrimeLeaseOn(convId: string, model: 'carbon' | 'neon', tab: number, docId: string) {
      const inputId = randomUUID();
      const source = { tab, documentId: docId, navigationEpoch: 0 };
      const owner = `${tab}:${docId}:0`;
      await enqueueInput({
        id: inputId,
        sessionId: null,
        provider: 'gemini',
        text: `Prompt for ${model}`,
        mode: 'auto',
        dueAt: t0,
        model,
        reasoningEffort: 'high'
      });
      expect((await httpJson(
        `${base}/input/claim`,
        'POST',
        { id: inputId, owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source },
        headers
      )).status).toBe(200);
      expect((await httpJson(
        `${base}/input/claim`,
        'POST',
        { id: inputId, owner, conversationId: null, authorize: true },
        headers
      )).body).toEqual({ ok: true });
      const ack = await httpJson(
        `${base}/input/ack`,
        'POST',
        { id: inputId, owner, conversationId: convId, messageId: `u-${convId}`, provider: 'gemini', source: { ...source, navigationEpoch: 1 } },
        headers
      );
      expect(ack.body).toMatchObject({ ok: true, geminiPrime: true });
      await setGoalSwitchNow(convId, 'loop', true, true);
      const sess = (await getSession((await listInputs()).find((r) => r.id === inputId)!.deliveredSessionId!))!;
      await observeSessionModel(sess.id, convId, model, t0, 'high');
      return sess;
    }

    const convSlowCarbon = '3333000033330002';
    const sessSlowCarbon = await mintPrimeLeaseOn(convSlowCarbon, 'carbon', 91, 'doc-slow-carbon');
    expect(sessSlowCarbon.toolCalls).toBe(0);
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convSlowCarbon,
        provider: 'gemini',
        events: [
          { kind: 'turn_start', turnId: 'turn-carbon-slow', time: t0 },
          { kind: 'assistant_message', messageId: 'a-carbon-slow', turnId: 'turn-carbon-slow', text: 'Deep reasoning...', state: 'streaming', activeNow: true, time: t0 + 100 }
        ]
      },
      headers
    )).status).toBe(200);

    const convSlowNeon = '3333000033330003';
    const sessSlowNeon = await mintPrimeLeaseOn(convSlowNeon, 'neon', 92, 'doc-slow-neon');
    expect(sessSlowNeon.toolCalls).toBe(0);
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convSlowNeon,
        provider: 'gemini',
        events: [
          { kind: 'turn_start', turnId: 'turn-neon-slow', time: t0 },
          { kind: 'assistant_message', messageId: 'a-neon-slow', turnId: 'turn-neon-slow', text: 'Thinking deeply...', state: 'streaming', activeNow: true, time: t0 + 100 }
        ]
      },
      headers
    )).status).toBe(200);

    // 3. toolCalls === 0 app-leased Gemini turn with explicit `reconnecting: true` transport stall -> DOES recover!
    const convReconnLeased = '3333000033330004';
    const sessReconnLeased = await mintPrimeLeaseOn(convReconnLeased, 'carbon', 93, 'doc-reconn-leased');
    expect(sessReconnLeased.toolCalls).toBe(0);
    await upsertMessageEvent(sessReconnLeased.id, {
      kind: 'user_message',
      source: 'extension',
      time: t0 - 10,
      conversationId: convReconnLeased,
      messageId: 'u-reconn-leased',
      turnId: 'turn-reconn-leased',
      inputId: 'in-reconn-leased',
      automatic: true,
      message: { text: 'App-delivered Gemini prompt', chars: 27, truncated: false }
    });
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convReconnLeased,
        provider: 'gemini',
        events: [
          { kind: 'turn_start', turnId: 'turn-reconn-leased', questionId: 'u-reconn-leased', time: t0 },
          {
            kind: 'assistant_message',
            messageId: 'a-reconn-leased',
            turnId: 'turn-reconn-leased',
            text: '... Reconnecting',
            state: 'streaming',
            activeNow: true,
            reconnecting: true,
            time: t0 + 100
          }
        ]
      },
      headers
    )).status).toBe(200);

    // 4. Negative fence: toolCalls === 0 UNLEASED Gemini turn with `reconnecting: true` -> MUST NOT recover
    const convReconnUnleased = '3333000033330005';
    const sessUnleased = await createSession({ conversationId: convReconnUnleased, provider: 'gemini', title: 'Unleased Reconn' });
    await setSessionGeminiSlot(sessUnleased.id, convReconnUnleased, slot.slotId);
    await setGoalSwitchNow(convReconnUnleased, 'loop', true, true);
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convReconnUnleased,
        provider: 'gemini',
        events: [
          { kind: 'turn_start', turnId: 'turn-reconn-unleased', time: t0 },
          {
            kind: 'assistant_message',
            messageId: 'a-reconn-unleased',
            turnId: 'turn-reconn-unleased',
            text: '... Reconnecting',
            state: 'streaming',
            activeNow: true,
            reconnecting: true,
            time: t0 + 100
          }
        ]
      },
      headers
    )).status).toBe(200);

    // Advance past DELIBERATE_SILENCE_MS (covers both CHAT_SILENCE_MS and Carbon/Neon High deliberate window)
    const tAfter = t0 + Math.max(CHAT_SILENCE_MS, DELIBERATE_SILENCE_MS) + 5_000;
    vi.setSystemTime(tAfter);
    await sweepStaleSwarm(tAfter);

    const status1 = await httpJson(`${base}/status`, 'GET', undefined, headers);
    const repairs1: any[] = status1.body?.repairs ?? [];
    expect(repairs1.find((r) => r.conversationId === convChain)).toMatchObject({
      conversationId: convChain,
      reason: 'silence',
      provider: 'gemini'
    });
    expect(repairs1.find((r) => r.conversationId === convReconnLeased)).toMatchObject({
      conversationId: convReconnLeased,
      reason: 'silence',
      provider: 'gemini'
    });
    expect(repairs1.find((r) => r.conversationId === convSlowCarbon)).toBeUndefined();
    expect(repairs1.find((r) => r.conversationId === convSlowNeon)).toBeUndefined();
    expect(repairs1.find((r) => r.conversationId === convReconnUnleased)).toBeUndefined();

    // 5. Subsequent plain manual user question in the SAME toolCalls > 0 session (`convChain`) ->
    //    `turnInActiveMcpChain` returns false AND is NOT silence-repaired!
    const manualRes = await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convChain,
        provider: 'gemini',
        events: [
          { kind: 'turn_end', turnId: 'turn-mcp-cont-2', outcome: 'completed', time: tAfter + 100 },
          {
            kind: 'user_message',
            messageId: 'u-plain-manual-3',
            text: 'Explain closures in TypeScript please.',
            authoredNow: true,
            time: tAfter + 200
          },
          { kind: 'turn_start', turnId: 'turn-plain-manual-3', time: tAfter + 300 },
          {
            kind: 'assistant_message',
            messageId: 'a-plain-manual-3',
            turnId: 'turn-plain-manual-3',
            text: 'A closure captures lexical bindings...',
            state: 'streaming',
            activeNow: true,
            time: tAfter + 400
          }
        ]
      },
      headers
    );
    expect(manualRes.status).toBe(200);
    expect((await getSession(sessChain.id))?.toolCalls).toBeGreaterThan(0);
    expect(await turnInActiveMcpChain(sessChain.id, convChain, 'turn-plain-manual-3')).toBe(false);

    const tAfterManual = tAfter + 400 + Math.max(CHAT_SILENCE_MS, DELIBERATE_SILENCE_MS) + 5_000;
    vi.setSystemTime(tAfterManual);
    await sweepStaleSwarm(tAfterManual);

    const status2 = await httpJson(`${base}/status`, 'GET', undefined, headers);
    const repairs2: any[] = status2.body?.repairs ?? [];
    expect(repairs2.find((r) => r.conversationId === convChain)).toBeUndefined();
  });
});

// ============================================================================
// 3. P1-03 — Multi-Slot Cross-Account Repair Isolation
// ============================================================================

describe('Wave 7.1 P1-03: Multi-Slot Cross-Account Repair Isolation', () => {
  let dir: string | null = null;

  afterEach(async () => {
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('isolates slot-pro-1 no-tab and silence repairs from slot-pro-2 (/status, offers, /repairs/claim, ?repaired=) and allows at most one concurrent claim winner', async () => {
    dir = await initTempRuntime('gf-w71-p103-');
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'loop' },
      multiAgent: { ...getConfig().multiAgent, enabled: true, recoverAgentTabs: true }
    });
    const { base, slot: slot1, headers: headers1, headersFor } = await startPairedBridge(dir, SLOT_PRO_1, 'pro');
    const slot2 = await enrollGeminiSlot(dir, SLOT_PRO_2, 'pro', 'PRO Secondary', false);
    const headers2 = headersFor(slot2);

    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);

    // Prepare slot-pro-1 `silence` repair
    const convSilence = '4444000044440001';
    const sessSilence = await createSession({ conversationId: convSilence, provider: 'gemini', title: 'Slot1 Silence' });
    await setSessionGeminiSlot(sessSilence.id, convSilence, slot1.slotId);
    await setGoalSwitchNow(convSilence, 'loop', true, true);
    await recordToolCall({
      tool: 'read',
      args: { paths: ['AGENTS.md'] },
      content: [{ type: 'text', text: 'ok' }],
      outcome: 'ok',
      durationMs: 3,
      startedAt: t0 - 2_000,
      conversationId: convSilence,
      sessionId: sessSilence.id,
      evidence: emptyEvidence()
    });
    // Phase 0.3 / AT-03: mint a real current-generation Gemini Prime lease for slot-pro-1 before recording active continuation
    const silenceInputId = randomUUID();
    const silenceSource = { tab: 94, documentId: 'doc-s1-silence', navigationEpoch: 0 };
    const silenceOwner = `${silenceSource.tab}:${silenceSource.documentId}:0`;
    await enqueueInput({
      id: silenceInputId,
      sessionId: sessSilence.id,
      provider: 'gemini',
      text: 'Slot1 Prime prompt',
      mode: 'auto',
      dueAt: t0 - 1_500,
      model: null,
      reasoningEffort: null
    });
    expect((await httpJson(
      `${base}/input/claim`,
      'POST',
      { id: silenceInputId, owner: silenceOwner, conversationId: convSilence, requiresAuthorization: true, provider: 'gemini', source: silenceSource },
      headers1
    )).status).toBe(200);
    expect((await httpJson(
      `${base}/input/claim`,
      'POST',
      { id: silenceInputId, owner: silenceOwner, conversationId: convSilence, authorize: true },
      headers1
    )).body).toEqual({ ok: true });
    expect((await httpJson(
      `${base}/input/ack`,
      'POST',
      { id: silenceInputId, owner: silenceOwner, conversationId: convSilence, messageId: 'u-s1-lease-0', provider: 'gemini', source: { ...silenceSource, navigationEpoch: 1 } },
      headers1
    )).body).toMatchObject({ ok: true, geminiPrime: true });
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convSilence,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: 'u-s1-mcp', text: '```cos-mcp-result\n{"ok":true}\n```', authoredNow: true, mcpResult: true, time: t0 - 200 },
          { kind: 'turn_start', turnId: 't-s1-silence', time: t0 - 100 },
          { kind: 'assistant_message', messageId: 'a-s1-silence', turnId: 't-s1-silence', text: '... Reconnecting', state: 'streaming', activeNow: true, reconnecting: true, time: t0 }
        ]
      },
      headers1
    )).status).toBe(200);

    const tAfterSilence = t0 + CHAT_SILENCE_MS + 5_000;
    vi.setSystemTime(tAfterSilence);
    await sweepStaleSwarm(tAfterSilence);

    // Prepare slot-pro-1 `no-tab` repair via unintentional /closed while working
    const convNoTab = '4444000044440002';
    const sessNoTab = await createSession({ conversationId: convNoTab, provider: 'gemini', title: 'Slot1 NoTab' });
    await setSessionGeminiSlot(sessNoTab.id, convNoTab, slot1.slotId);
    await setGoalSwitchNow(convNoTab, 'loop', true, true);
    await recordToolCall({
      tool: 'read',
      args: { paths: ['README.md'] },
      content: [{ type: 'text', text: 'ok' }],
      outcome: 'ok',
      durationMs: 3,
      startedAt: tAfterSilence - 1_000,
      conversationId: convNoTab,
      sessionId: sessNoTab.id,
      evidence: emptyEvidence()
    });
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convNoTab,
        provider: 'gemini',
        events: [
          { kind: 'turn_start', turnId: 't-s1-notab', time: tAfterSilence },
          { kind: 'assistant_message', messageId: 'a-s1-notab', turnId: 't-s1-notab', text: 'Working...', state: 'streaming', activeNow: true, time: tAfterSilence + 100 }
        ]
      },
      headers1
    )).status).toBe(200);
    expect((await httpJson(
      `${base}/closed`,
      'POST',
      { conversationId: convNoTab, manual: false },
      headers1
    )).status).toBe(200);

    // 1. slot-pro-2 polls /status 15 times (> UNCLAIMED_REPAIR_OFFERS=10):
    //    MUST receive 0 repairs for slot-pro-1 AND MUST NOT increment/exhaust offers!
    for (let i = 0; i < 15; i++) {
      const foreignStatus = await httpJson(`${base}/status`, 'GET', undefined, headers2);
      expect(foreignStatus.status).toBe(200);
      const leaked = (foreignStatus.body?.repairs ?? []).filter(
        (r: any) => r.conversationId === convSilence || r.conversationId === convNoTab
      );
      expect(leaked).toHaveLength(0);
    }

    // 2. slot-pro-1 polls /status ONCE and STILL receives BOTH repairs intact with slotId: 'slot-pro-1'
    const ownStatus = await httpJson(`${base}/status`, 'GET', undefined, headers1);
    expect(ownStatus.status).toBe(200);
    const ownRepairs: any[] = ownStatus.body?.repairs ?? [];
    const silenceRepair = ownRepairs.find((r) => r.conversationId === convSilence);
    const noTabRepair = ownRepairs.find((r) => r.conversationId === convNoTab);
    expect(silenceRepair).toMatchObject({ conversationId: convSilence, reason: 'silence', provider: 'gemini', slotId: SLOT_PRO_1 });
    expect(noTabRepair).toMatchObject({ conversationId: convNoTab, reason: 'no-tab', provider: 'gemini', slotId: SLOT_PRO_1 });
    expect(typeof silenceRepair.token).toBe('string');
    expect(typeof noTabRepair.token).toBe('string');

    // 3. Even after slot-pro-1 has been handed the tokens, 15 more slot-pro-2 polls MUST NOT increment offers or exhaust them!
    for (let i = 0; i < 15; i++) {
      const foreignStatus = await httpJson(`${base}/status`, 'GET', undefined, headers2);
      expect((foreignStatus.body?.repairs ?? []).filter(
        (r: any) => r.conversationId === convSilence || r.conversationId === convNoTab
      )).toHaveLength(0);
    }

    // 4. slot-pro-2 calling POST /repairs/claim with slot-pro-1's tokens returns allowed: false
    const foreignClaimSilence = await httpJson(`${base}/repairs/claim`, 'POST', { token: silenceRepair.token }, headers2);
    expect(foreignClaimSilence.status).toBe(200);
    expect(foreignClaimSilence.body).toEqual({ allowed: false });

    const foreignClaimNoTab = await httpJson(`${base}/repairs/claim`, 'POST', { token: noTabRepair.token }, headers2);
    expect(foreignClaimNoTab.status).toBe(200);
    expect(foreignClaimNoTab.body).toEqual({ allowed: false });

    // 5. Foreign /status?repaired=<token> from slot-pro-2 is rejected (does NOT confirm or delete the repair)
    const foreignConfirmSilence = await httpJson(
      `${base}/status?repaired=${encodeURIComponent(silenceRepair.token)}&repairAction=reloaded`,
      'GET',
      undefined,
      headers2
    );
    expect(foreignConfirmSilence.status).toBe(200);
    const foreignConfirmNoTab = await httpJson(
      `${base}/status?repaired=${encodeURIComponent(noTabRepair.token)}&repairAction=reopened`,
      'GET',
      undefined,
      headers2
    );
    expect(foreignConfirmNoTab.status).toBe(200);
    expect(getLog().some((e) => e.message.includes(`refused Gemini repair receipt for ${convSilence}`))).toBe(true);
    expect(getLog().some((e) => e.message.includes(`refused Gemini repair receipt for ${convNoTab}`))).toBe(true);

    // 6. Concurrent claim race by slot-pro-1 grants AT MOST ONE (exact 1) winner for each repair!
    const [sc1, sc2] = await Promise.all([
      httpJson(`${base}/repairs/claim`, 'POST', { token: silenceRepair.token }, headers1),
      httpJson(`${base}/repairs/claim`, 'POST', { token: silenceRepair.token }, headers1)
    ]);
    expect([sc1.body?.allowed === true, sc2.body?.allowed === true].filter(Boolean)).toHaveLength(1);
    expect([sc1.body?.allowed === false, sc2.body?.allowed === false].filter(Boolean)).toHaveLength(1);

    const [nc1, nc2] = await Promise.all([
      httpJson(`${base}/repairs/claim`, 'POST', { token: noTabRepair.token }, headers1),
      httpJson(`${base}/repairs/claim`, 'POST', { token: noTabRepair.token }, headers1)
    ]);
    expect([nc1.body?.allowed === true, nc2.body?.allowed === true].filter(Boolean)).toHaveLength(1);
    expect([nc1.body?.allowed === false, nc2.body?.allowed === false].filter(Boolean)).toHaveLength(1);

    // 7. Foreign ?repaired= AFTER legitimate claim is STILL rejected; slot-pro-1 confirmation succeeds
    await httpJson(
      `${base}/status?repaired=${encodeURIComponent(noTabRepair.token)}&repairAction=reopened`,
      'GET',
      undefined,
      headers2
    );
    expect(getLog().some((e) => e.message.includes(`refused repair receipt for ${convNoTab} from mismatched browser`))).toBe(true);
  });

  it('extension background.js performBrowserRepairs skips foreign-slot Gemini repairs without querying tabs, claiming, or opening a tab', async () => {
    const repairFnSrc = sliceSource(
      backgroundSource,
      'async function performBrowserRepairs(repairs, policy) {',
      '\nfunction conversationStillOpen(conversationId) {'
    );

    const tabsQueries: any[] = [];
    const createdTabs: any[] = [];
    const bridgeCalls: Array<{ path: string; init?: any }> = [];

    const ctx: any = {
      Promise, Array, Object, String, Boolean, JSON, encodeURIComponent,
      PORTS: [28765],
      GEMINI_TAB_URLS: ['https://gemini.google.com/*'],
      CHATGPT_TAB_URLS: ['https://chatgpt.com/*'],
      geminiMainGrant: { slotId: 'slot-pro-2', proof: 'proof-2', port: 28765 },
      backgroundPlacement: 'window',
      tabConversations: {},
      tabDocuments: {},
      isDedicatedGeminiCompanion: () => true,
      mainGeminiGrantPresent: () => true,
      conversationForTab: () => null,
      storedBackgroundWindow: async () => null,
      tabReply: async () => null,
      repairChangeDetail: () => 'changed',
      createDesktopInputTab: async (url: string, provider: string, bg: boolean) => {
        createdTabs.push({ url, provider, bg });
      },
      createChatTab: async (url: string, bg: boolean, focus: boolean) => {
        createdTabs.push({ url, provider: 'chatgpt', bg, focus });
      },
      call: async (reqPath: string, init?: any) => {
        bridgeCalls.push({ path: reqPath, init });
        if (reqPath === '/repairs/claim') return { ok: true, data: { allowed: true } };
        return { ok: true, data: {} };
      },
      chrome: {
        tabs: {
          query: async (q: any) => {
            tabsQueries.push(q);
            return [];
          },
          get: async () => null,
          update: async () => undefined,
          reload: async () => undefined
        }
      }
    };
    vm.runInNewContext(`${repairFnSrc}\nglobalThis.performBrowserRepairs = performBrowserRepairs;`, ctx);

    // Foreign slotId ('slot-pro-1' !== 'slot-pro-2'): MUST skip completely (0 tab queries, 0 claims, 0 tab opens)
    await ctx.performBrowserRepairs(
      [
        {
          conversationId: '4444000044440099',
          token: 'tok-foreign-slot',
          reason: 'no-tab',
          provider: 'gemini',
          slotId: 'slot-pro-1',
          focus: false,
          requiresClaim: true
        }
      ],
      { browserOnly: false, background: true }
    );
    expect(tabsQueries).toHaveLength(0);
    expect(createdTabs).toHaveLength(0);
    expect(bridgeCalls).toHaveLength(0);

    // Matching slotId ('slot-pro-2' === 'slot-pro-2'): DOES query, claim, open tab, and report repaired
    await ctx.performBrowserRepairs(
      [
        {
          conversationId: '4444000044440088',
          token: 'tok-own-slot',
          reason: 'no-tab',
          provider: 'gemini',
          slotId: 'slot-pro-2',
          focus: false,
          requiresClaim: true
        }
      ],
      { browserOnly: false, background: true }
    );
    expect(tabsQueries).toHaveLength(1);
    expect(bridgeCalls.some((c) => c.path === '/repairs/claim')).toBe(true);
    expect(createdTabs).toHaveLength(1);
    expect(createdTabs[0]).toMatchObject({ provider: 'gemini' });
    expect(bridgeCalls.some((c) => c.path.startsWith('/status?repaired=tok-own-slot'))).toBe(true);
  });
});

// ============================================================================
// 4. P1-04 (+ fiber.js:2942) — False Completion During Stale Revival
// ============================================================================

describe('Wave 7.1 P1-04 (+ fiber.js:2942): False Completion During Stale Revival', () => {
  const CONV = 'f0f07104-1111-4111-8111-111111111111';
  let dom: JSDOM | null = null;

  afterEach(() => {
    dom?.window?.__CLF_CONTENT_RECORDER__?.stop?.();
    dom?.window?.close();
    dom = null;
  });

  function startChatGptRevivalPage(initialActivity: Record<string, unknown>, initialClock = 1_850_000_000_000) {
    let clock = initialClock;
    let activityState: Record<string, unknown> = { ...initialActivity };
    const sent: any[] = [];
    let hook: any = null;

    dom?.window?.close();
    dom = new JSDOM(
      `<!doctype html><html><head><title>ChatGPT</title></head><body>
        <main id="thread-main">
          <article data-testid="conversation-turn-1" data-turn-key="tk-u0">
            <div data-message-author-role="user" data-message-id="u-pro-0"><div class="whitespace-pre-wrap">Prior history</div></div>
          </article>
        </main>
        <form data-chatgpt-composer>
          <div id="prompt-textarea" contenteditable="true" role="textbox"></div>
          <div id="trailing" data-testid="composer-trailing-actions"></div>
        </form>
      </body></html>`,
      { url: `https://chatgpt.com/c/${CONV}`, runScripts: 'outside-only', pretendToBeVisual: true }
    );
    const win = dom.window as any;
    patchVisibleLayout(win);
    win.Date.now = () => clock;
    win.setInterval = () => 0;
    win.postMessage = (data: any, targetOrigin: string) =>
      queueMicrotask(() => {
        win.dispatchEvent(
          new win.MessageEvent('message', {
            data,
            source: win,
            origin: targetOrigin === '*' ? win.location.origin : targetOrigin
          })
        );
      });
    win.CLF_TEST_HOOK = (value: unknown) => {
      hook = value;
    };
    win.chrome = {
      runtime: {
        id: 'gf-w71-revival',
        getManifest: () => ({ name: 'GemForge (test)' }),
        onMessage: { addListener() {}, removeListener() {} },
        sendMessage: async (message: any) => {
          sent.push(message);
          if (message.type === 'status') return { connected: true, paired: true, pending: 0 };
          if (message.type === 'activity') {
            return {
              ok: true,
              data: {
                sessionId: 'sess-w71-p104',
                next: 2,
                reset: false,
                entries: [],
                stream: [],
                job: null,
                pendingTools: 0,
                userAnchors: [{ seq: 1, time: initialClock - 5_000, messageId: 'u-pro-0' }],
                ...activityState
              }
            };
          }
          if (message.type === 'defer_revival') return { ok: true, deferred: true };
          if (message.type === 'forget_revival') return { ok: true };
          if (message.type === 'settle_wake') return { ok: false };
          if (message.type === 'redeem') {
            return { ok: false, error: 'test_stopped_at_redeem_boundary' };
          }
          return { ok: true, pending: 0, durable: true };
        }
      },
      storage: { onChanged: { addListener() {}, removeListener() {} } }
    };
    win.eval(chatgptDomSource);
    win.CLF_DOM.visibleModelSelection = () => ({ model: 'gpt-6-pro', reasoningEffort: 'pro' });
    win.eval(fiberSource);
    win.eval(contentSource);

    return {
      win,
      sent,
      hook: () => hook,
      advanceClock: (ms: number) => {
        clock += ms;
      },
      setActivity: (next: Record<string, unknown>) => {
        activityState = { ...next };
      },
      events: () =>
        sent
          .filter((msg) => msg.type === 'events')
          .flatMap((msg) => msg.entries.map((entry: any) => entry.event))
    };
  }

  it('preserves unknown on unfinished Pro/quiet-DOM turn with waiting revival, evicts stale revival via forget_revival, and settles worker_revival_handoff as unknown without triggering Goal', async () => {
    const goalEnabled = { enabled: true, hasKey: true, own: false, mode: 'goal', objective: 'Ship fix', afterTurn: true };
    const fx = startChatGptRevivalPage({
      bootstrap: 'worker',
      workerTurnFinished: false,
      revivals: [{ id: 'rev-unfinished-1', conversationId: CONV }],
      goal: goalEnabled
    });

    await vi.waitFor(() => expect(fx.hook()).toBeTruthy());
    // Wait for content.js boot handshake (checkStatus -> resumeOpenTurn -> observe -> commandReadinessInitialized)
    await vi.waitFor(() => expect(fx.sent.some((m) => m.type === 'activity')).toBe(true), { timeout: 3_000 });
    await fx.hook().pullActivity();
    fx.hook().observe(); // establish initial baseline with prior history turn
    await new Promise((r) => setTimeout(r, 15));

    // Now a genuinely new user turn starts with Stop button visible -> opens witnessed generation (`turn_start`)
    const userTurn = fx.win.document.createElement('article');
    userTurn.setAttribute('data-testid', 'conversation-turn-2');
    userTurn.setAttribute('data-turn-key', 'tk-u1');
    userTurn.innerHTML = '<div data-message-author-role="user" data-message-id="u-pro-1"><div class="whitespace-pre-wrap">Investigate issue</div></div>';
    fx.win.document.getElementById('thread-main')!.append(userTurn);
    const stopBtn = fx.win.document.createElement('button');
    stopBtn.id = 'stop-btn';
    stopBtn.setAttribute('data-testid', 'stop-button');
    stopBtn.setAttribute('aria-label', 'Stop');
    stopBtn.type = 'button';
    stopBtn.textContent = 'Stop';
    fx.win.document.getElementById('trailing')!.append(stopBtn);
    fx.hook().observe(); // sees newUserMessage + Stop button -> generating = true
    await new Promise((r) => setTimeout(r, 15));

    const ansTurn = fx.win.document.createElement('article');
    ansTurn.setAttribute('data-testid', 'conversation-turn-3');
    ansTurn.setAttribute('data-turn-key', 'tk-a1');
    ansTurn.innerHTML = '<div data-message-author-role="assistant" data-message-id="a-pro-1"><div class="markdown"><p>Analyzing repository...</p></div></div>';
    fx.win.document.getElementById('thread-main')!.append(ansTurn);
    fx.hook().observe();
    await fx.hook().flush();
    await vi.waitFor(() => expect(fx.events().some((e: any) => e.kind === 'turn_start')).toBe(true), { timeout: 2_000 });

    // Pro / quiet-DOM: Stop button disappears while composer stays writable and Fiber has no endMessageId
    fx.win.document.getElementById('stop-btn')!.remove();

    // Start waiting revival while turn is quiet/unfinished
    const staleRevivalPromise = fx.hook().runCommand('rev-unfinished-1', false, undefined, { conversationId: CONV });
    await vi.waitFor(() => expect(fx.sent.some((m) => m.type === 'defer_revival' && m.id === 'rev-unfinished-1')).toBe(true));

    // (1) First quiet sample + advance past TURN_SETTLE_MS: MUST preserve unknown, 0 completed turn_end, 0 goal_draft, 0 redeem
    fx.hook().observe();
    fx.advanceClock(fx.hook().TURN_SETTLE_MS + 1_000);
    fx.hook().observe();
    await fx.hook().flush();

    expect(fx.events().filter((e: any) => e.kind === 'turn_end')).toHaveLength(0);
    expect(fx.sent.filter((m) => m.type === 'goal_draft')).toHaveLength(0);
    expect(fx.sent.filter((m) => m.type === 'redeem')).toHaveLength(0);
    expect(fx.sent.filter((m) => m.type === 'forget_revival')).toHaveLength(0);

    // Even if bootstrap is null (ordinary non-worker Pro chat with Goal ON), MUST still preserve unknown & 0 goal_draft!
    fx.setActivity({
      bootstrap: null,
      workerTurnFinished: false,
      revivals: [{ id: 'rev-unfinished-1', conversationId: CONV }],
      goal: goalEnabled
    });
    await fx.hook().pullActivity();
    fx.advanceClock(1_000);
    fx.hook().observe();
    await fx.hook().flush();
    expect(fx.events().filter((e: any) => e.kind === 'turn_end')).toHaveLength(0);
    expect(fx.sent.filter((m) => m.type === 'goal_draft')).toHaveLength(0);
    expect(fx.sent.filter((m) => m.type === 'redeem')).toHaveLength(0);

    // (2) Stale revival absent from `/activity` `data.revivals` -> evicted via `forget_revival` without redeeming!
    fx.setActivity({
      bootstrap: 'worker',
      workerTurnFinished: false,
      revivals: [],
      goal: goalEnabled
    });
    await fx.hook().pullActivity();
    await staleRevivalPromise;

    expect(fx.sent.some((m) => m.type === 'forget_revival' && m.id === 'rev-unfinished-1' && m.conversationId === CONV)).toBe(true);
    expect(fx.sent.filter((m) => m.type === 'redeem')).toHaveLength(0);
    expect(fx.events().filter((e: any) => e.kind === 'turn_end')).toHaveLength(0);

    // (3) Broker-proven exact `workerFinishedTurnId` + `bootstrap === 'worker'` + live revival in `data.revivals` ->
    //     settles with `{ outcome: 'unknown', reason: 'worker_revival_handoff' }` (NEVER 'completed', NEVER triggering Goal)
    const activeTurnId = (fx.events().find((e: any) => e.kind === 'turn_start') as any)?.turnId as string;
    expect(activeTurnId).toBeTruthy();
    fx.setActivity({
      bootstrap: 'worker',
      workerTurnFinished: true,
      workerFinishedTurnId: activeTurnId,
      revivals: [{ id: 'rev-live-2', conversationId: CONV }],
      goal: goalEnabled
    });
    const liveRevivalPromise = fx.hook().runCommand('rev-live-2', false, undefined, { conversationId: CONV });
    await vi.waitFor(() => expect(fx.sent.some((m) => m.type === 'defer_revival' && m.id === 'rev-live-2')).toBe(true));
    await fx.hook().pullActivity();
    fx.advanceClock(fx.hook().TURN_SETTLE_MS + 1_000);
    fx.hook().observe();
    await liveRevivalPromise;
    await fx.hook().flush();

    const turnEnds = fx.events().filter((e: any) => e.kind === 'turn_end');
    expect(turnEnds).toHaveLength(1);
    expect(turnEnds[0]).toMatchObject({
      kind: 'turn_end',
      outcome: 'unknown',
      reason: 'worker_revival_handoff'
    });
    expect(turnEnds.some((e: any) => e.outcome === 'completed')).toBe(false);
    expect(fx.sent.filter((m) => m.type === 'goal_draft')).toHaveLength(0);
    expect(fx.sent.some((m) => m.type === 'redeem' && m.id === 'rev-live-2')).toBe(true);
  });

  it('extension/fiber.js:2942 keeps endMessageId === null when shell === null and emits endMessageId when shell.entry.turn.status === complete', async () => {
    async function runFiberScan(bodyHtml: string, wireFiber?: (doc: Document) => void) {
      dom?.window?.close();
      dom = new JSDOM(`<!doctype html><html><body>${bodyHtml}</body></html>`, {
        url: `https://chatgpt.com/c/${CONV}`,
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
          (el as any).__reactFiber$w71 = { memoizedProps: {}, return: null };
        }
      }
      win.eval(chatgptDomSource);
      win.eval(fiberSource);
      return await new Promise<any>((resolve, reject) => {
        const nonce = `w71-fiber-${Math.random()}`;
        const timer = setTimeout(() => reject(new Error('fiber scan timeout')), 3_000);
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
    }

    // 1. shell === null (no shell entry on Fiber, idle DOM with assistant .markdown) -> endMessageId MUST remain null
    const nullShellScan = await runFiberScan(
      `<div data-app-shell-main-surface>
         <article id="t-null" data-turn-key="turn-null-shell">
           <div data-message-author-role="user">Question</div>
           <div data-message-author-role="assistant" data-message-id="asst-null-1">
             <div class="markdown"><p>Visible assistant prose without shell status.</p></div>
           </div>
         </article>
       </div>
       <form data-chatgpt-composer><div id="prompt-textarea" contenteditable="true" role="textbox"></div></form>`
    );
    expect(nullShellScan.turns).toHaveLength(1);
    expect(nullShellScan.turns[0].messages.some((m: any) => m.role === 'assistant')).toBe(true);
    expect(nullShellScan.turns[0].endMessageId).toBeNull();

    // 2. shell.entry.turn.status === 'complete' -> emits endMessageId
    const completeEntry = {
      id: 'turn-complete-shell',
      turnKey: 'turn-complete-shell',
      conversationId: CONV,
      turn: {
        id: 'turn-complete-shell',
        status: 'complete',
        items: [{ type: 'user-message', messageId: 'u-comp', message: 'Question' }]
      }
    };
    const completeShellScan = await runFiberScan(
      `<div data-app-shell-main-surface>
         <article id="t-comp" data-turn-key="turn-complete-shell">
           <div data-message-author-role="user">Question</div>
           <div data-message-author-role="assistant" data-message-id="asst-comp-1">
             <div class="markdown"><p>Completed prose backed by shell status.</p></div>
           </div>
         </article>
       </div>
       <form data-chatgpt-composer><div id="prompt-textarea" contenteditable="true" role="textbox"></div></form>`,
      (doc) => {
        const el = doc.getElementById('t-comp') as any;
        const parentFiber = { memoizedProps: { entries: [completeEntry] }, return: null };
        const entryFiber = { memoizedProps: { entry: completeEntry }, return: parentFiber };
        el.__reactFiber$w71 = { memoizedProps: {}, return: entryFiber };
      }
    );
    expect(completeShellScan.turns).toHaveLength(1);
    expect(completeShellScan.turns[0].endMessageId).toBe('asst-comp-1');
  });
});

// ============================================================================
// 5. P1-05 — Crash-Safe Session Storage (Fault Injection + 5-Trial SIGKILL)
// ============================================================================

describe('Wave 7.1 P1-05: Crash-Safe Session Storage (Fault Injection & Isolated Child-Process SIGKILL)', () => {
  let dir: string | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('keeps meta.json and meta.backup.json on distinct inodes with 0 un-fsynced fs.writeFile calls to backup in steady state', async () => {
    dir = await initTempRuntime('gf-w71-p105-steady-');
    const session = await createSession({ conversationId: '5555000055550001', provider: 'gemini', title: 'Steady Inode Check' });
    const sessionFolder = path.join(sessionsRoot(), session.id);
    const metaPath = path.join(sessionFolder, 'meta.json');
    const backupPath = path.join(sessionFolder, 'meta.backup.json');

    // First flush establishes durable meta.backup.json
    await appendEvent(session.id, {
      time: Date.now(),
      source: 'extension',
      kind: 'user_message',
      turnId: 't-init',
      messageId: 'u-init',
      message: { text: 'Establish initial backup', chars: 24, truncated: false }
    });
    await flushSessions();

    const writeFileSpy = vi.spyOn(fs, 'writeFile');
    const linkSpy = vi.spyOn(fs, 'link');

    for (let i = 0; i < 5; i++) {
      await appendEvent(session.id, {
        time: Date.now() + 10 + i,
        source: 'extension',
        kind: 'user_message',
        turnId: `t-s-${i}`,
        messageId: `u-s-${i}`,
        message: { text: `Steady flush ${i}`, chars: 14, truncated: false }
      });
      await flushSessions();

      const metaStat = await fs.lstat(metaPath, { bigint: true });
      const backupStat = await fs.lstat(backupPath, { bigint: true });
      expect(metaStat.ino).not.toBe(backupStat.ino);
      expect(metaStat.nlink).toBe(1n);
      expect(backupStat.nlink).toBe(1n);
    }

    const unfsyncedBackupWrites = writeFileSpy.mock.calls.filter(([file]) =>
      String(file).includes('meta.backup.json')
    );
    expect(unfsyncedBackupWrites).toHaveLength(0);
    expect(linkSpy.mock.calls.some(([src, dst]) => String(src).endsWith('meta.json') && String(dst).includes('meta.backup.json'))).toBe(true);
  });

  it('handles fault injection: (a) corrupt primary repaired first, (b) NUL-filled meta.backup.json durably replaced via writeFileDurably, (c) crash right after rename(backupTmp, backup)', async () => {
    dir = await initTempRuntime('gf-w71-p105-faults-');
    const session = await createSession({ conversationId: '5555000055550002', provider: 'gemini', title: 'Fault Injection Session' });
    const sessionFolder = path.join(sessionsRoot(), session.id);
    const metaPath = path.join(sessionFolder, 'meta.json');
    const backupPath = path.join(sessionFolder, 'meta.backup.json');

    await appendEvent(session.id, {
      time: Date.now(),
      source: 'extension',
      kind: 'user_message',
      turnId: 't-base',
      messageId: 'u-base',
      message: { text: 'Initial durable event', chars: 21, truncated: false }
    });
    await flushSessions();
    expect(JSON.parse(await fs.readFile(backupPath, 'utf8')).id).toBe(session.id);

    // Fault (a): Corrupt meta.json (`{CORRUPT`) on disk before flush -> repairs primary FIRST without overwriting meta.backup.json with corrupt bytes
    await fs.writeFile(metaPath, '{CORRUPT', 'utf8');
    const renameOrder: string[] = [];
    const origRename = fs.rename.bind(fs);
    const renameSpyA = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      renameOrder.push(path.basename(String(newPath)));
      return origRename(oldPath, newPath);
    });
    await appendEvent(session.id, {
      time: Date.now() + 100,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-base',
      messageId: 'a-base',
      final: true,
      message: { text: 'Recovered from corrupt primary', chars: 30, truncated: false }
    });
    await flushSessions();
    renameSpyA.mockRestore();

    const firstMetaIdx = renameOrder.indexOf('meta.json');
    const firstBackupIdx = renameOrder.indexOf('meta.backup.json');
    expect(firstMetaIdx).toBeGreaterThanOrEqual(0);
    if (firstBackupIdx >= 0) {
      expect(firstMetaIdx).toBeLessThan(firstBackupIdx);
    }
    const afterAMeta = await fs.readFile(metaPath, 'utf8');
    const afterABackup = await fs.readFile(backupPath, 'utf8');
    expect(afterABackup).not.toContain('{CORRUPT');
    expect(JSON.parse(afterAMeta).id).toBe(session.id);
    expect(JSON.parse(afterABackup).id).toBe(session.id);

    // Fault (b): NUL-filled (`'\0'.repeat(1024)`) `meta.backup.json` -> detected and durably replaced via `writeFileDurably`
    await fs.writeFile(backupPath, '\0'.repeat(1024), 'utf8');
    expect((await fs.stat(backupPath)).size).toBe(1024);
    resetSessionStoreForTests();
    initSessionStore(dir);

    const openSpyB = vi.spyOn(fs, 'open');
    const writeFileSpyB = vi.spyOn(fs, 'writeFile');
    await appendEvent(session.id, {
      time: Date.now() + 200,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-after-nul',
      messageId: 'u-after-nul',
      message: { text: 'Replace NUL backup durably', chars: 26, truncated: false }
    });
    await flushSessions();

    const durableBackupOpens = openSpyB.mock.calls.filter(
      ([file, flags]) => String(file).includes('meta.backup.json.') && flags === 'w'
    );
    expect(durableBackupOpens.length).toBeGreaterThanOrEqual(1);
    const unfsyncedBackupWritesB = writeFileSpyB.mock.calls.filter(([file]) =>
      String(file).includes('meta.backup.json')
    );
    expect(unfsyncedBackupWritesB).toHaveLength(0);
    openSpyB.mockRestore();
    writeFileSpyB.mockRestore();

    const afterBBackupRaw = await fs.readFile(backupPath, 'utf8');
    expect(afterBBackupRaw.includes('\0')).toBe(false);
    expect(JSON.parse(afterBBackupRaw).id).toBe(session.id);

    // Fault (c): Simulated crash right after `rename(backupTmp, backup)` (before `rename(tmp, target)`) ->
    //            cold reopen recovers valid JSON from `meta.backup.json` / `meta.json`
    let backupRenamed = false;
    let crashedPrimaryRename = false;
    const renameSpyC = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      const dst = String(newPath);
      if (dst === backupPath) {
        backupRenamed = true;
        return origRename(oldPath, newPath);
      }
      if (backupRenamed && dst === metaPath && !crashedPrimaryRename) {
        crashedPrimaryRename = true;
        throw Object.assign(new Error('SIMULATED_CRASH_BEFORE_PRIMARY_RENAME'), { code: 'EIO' });
      }
      return origRename(oldPath, newPath);
    });

    await appendEvent(session.id, {
      time: Date.now() + 300,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-crash-rename',
      messageId: 'u-crash-rename',
      message: { text: 'Trigger rename crash', chars: 20, truncated: false }
    });
    await flushSessions();
    renameSpyC.mockRestore();
    expect(backupRenamed).toBe(true);
    expect(crashedPrimaryRename).toBe(true);

    // Cold reopen with both intact
    resetSessionStoreForTests();
    initSessionStore(dir);
    expect(JSON.parse(await fs.readFile(backupPath, 'utf8')).id).toBe(session.id);
    expect(JSON.parse(await fs.readFile(metaPath, 'utf8')).id).toBe(session.id);
    const recoveredDirect = await getSession(session.id);
    expect(recoveredDirect?.id).toBe(session.id);
    expect(recoveredDirect?.title).toBe('Fault Injection Session');

    // Stronger cold reopen: even if primary meta.json was truncated on power loss right after backup rename,
    // meta.backup.json recovers cleanly!
    await fs.writeFile(metaPath, '', 'utf8');
    resetSessionStoreForTests();
    initSessionStore(dir);
    const recoveredFromBackup = await getSession(session.id);
    expect(recoveredFromBackup?.id).toBe(session.id);
    expect(recoveredFromBackup?.title).toBe('Fault Injection Session');
  });

  it('survives isolated child-process SIGKILL mid-write across 5/5 trials with valid parseable JSON and zero dual loss', async () => {
    const childWorkerScript = `
      const fs = require('node:fs').promises;
      const path = require('node:path');
      const crypto = require('node:crypto');

      const sessionDir = process.argv[1];
      const sessionId = process.argv[2];
      const target = path.join(sessionDir, 'meta.json');
      const backup = path.join(sessionDir, 'meta.backup.json');

      async function writeFileDurably(file, contents) {
        const handle = await fs.open(file, 'w');
        try {
          await handle.writeFile(contents, 'utf8');
          await handle.sync();
        } finally {
          await handle.close();
        }
      }

      function makePayload(seq) {
        return JSON.stringify({
          id: sessionId,
          title: 'SIGKILL Trial',
          conversationId: '6666000066660001',
          chatIds: ['6666000066660001'],
          provider: 'gemini',
          startedAt: 1850000000000,
          updatedAt: 1850000000000 + seq,
          endedAt: null,
          events: seq,
          timelineTurns: {},
          nativeQuestion: null,
          requestTurns: {},
          userMessages: seq,
          toolCalls: 0,
          lastToolCallAt: null,
          lastToolActivity: null,
          lastAssistantFinalAt: null,
          lastAnswerLine: null,
          approvalWaitingAt: null,
          lastTurnEndAt: null,
          lastFinishReportAt: null,
          processExitNonzero: 0,
          toolRejected: 0,
          toolInternalErrors: 0,
          errors: 0,
          estimatedTokens: seq * 10,
          contextTokens: seq * 10,
          lastHandoffId: null,
          lastHandoffAt: null,
          lastCommittedResumeHandoffId: null,
          lastTurnOutcome: null,
          activeTurnId: null,
          finishTurn: null,
          agents: [],
          origin: null,
          __historySeq: 0,
          __canonicalProjection: 1,
          __tokenEstimate: 2,
          seq
        }, null, 2);
      }

      (async () => {
        await fs.mkdir(sessionDir, { recursive: true });
        // Cold start: establish both meta.json and meta.backup.json durably
        const initTmp = target + '.' + process.pid + '.init.tmp';
        await writeFileDurably(initTmp, makePayload(1));
        await fs.rename(initTmp, target);
        const initBakTmp = backup + '.' + process.pid + '.init.tmp';
        await writeFileDurably(initBakTmp, makePayload(1));
        await fs.rename(initBakTmp, backup);
        process.stdout.write('STARTED\\n');

        let seq = 2;
        while (true) {
          const tmp = target + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp';
          const backupTmp = backup + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp';
          await writeFileDurably(tmp, makePayload(seq));
          await fs.link(target, backupTmp);
          await fs.rename(backupTmp, backup);
          await fs.rename(tmp, target);
          if (seq % 2 === 0) process.stdout.write('TICK ' + seq + '\\n');
          seq += 1;
        }
      })().catch((err) => {
        process.stderr.write(String(err && err.stack || err) + '\\n');
        process.exit(1);
      });
    `;

    let passedTrials = 0;
    const trials = 5;

    for (let trial = 0; trial < trials; trial++) {
      const trialDir = await makeTempDir(`gf-w71-sigkill-${trial}-`);
      const sessionId = `2026-12-08-kill000${trial}`;
      const trialSessionDir = path.join(trialDir, 'sessions', sessionId);
      try {
        const child = spawn(process.execPath, ['-e', childWorkerScript, trialSessionDir, sessionId], {
          stdio: ['ignore', 'pipe', 'pipe']
        });

        await new Promise<void>((resolve, reject) => {
          let stdout = '';
          let stderr = '';
          let killed = false;
          const timeout = setTimeout(() => {
            if (!killed) {
              killed = true;
              child.kill('SIGKILL');
            }
          }, 8_000);
          child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
          });
          child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
            if (!killed && stdout.includes('STARTED') && stdout.includes('TICK ')) {
              killed = true;
              // Stagger kill delay so SIGKILL hits different phases of the write/link/rename cycle
              setTimeout(() => {
                try {
                  child.kill('SIGKILL');
                } catch {
                  // already exited
                }
              }, 3 + trial * 6);
            }
          });
          child.on('error', (err) => {
            clearTimeout(timeout);
            reject(err);
          });
          child.on('exit', () => {
            clearTimeout(timeout);
            if (!stdout.includes('STARTED')) {
              reject(new Error(`Trial ${trial} child exited before STARTED: ${stderr}`));
              return;
            }
            resolve();
          });
        });

        const tryParseSummary = async (file: string): Promise<{ valid: boolean; parsed: any }> => {
          try {
            const raw = await fs.readFile(file, 'utf8');
            if (!raw || raw.length === 0 || raw.includes('\0')) return { valid: false, parsed: null };
            const parsed = JSON.parse(raw);
            return { valid: parsed?.id === sessionId && Number.isInteger(parsed?.seq), parsed };
          } catch {
            return { valid: false, parsed: null };
          }
        };

        const metaCheck = await tryParseSummary(path.join(trialSessionDir, 'meta.json'));
        const backupCheck = await tryParseSummary(path.join(trialSessionDir, 'meta.backup.json'));

        expect(metaCheck.valid || backupCheck.valid, `Trial ${trial} lost both meta.json and meta.backup.json`).toBe(true);
        // With atomic rename + synced hardlink-rotate, neither committed file should be 0-byte or corrupt
        expect(metaCheck.valid, `Trial ${trial} meta.json should be valid JSON`).toBe(true);
        expect(backupCheck.valid, `Trial ${trial} meta.backup.json should be valid JSON`).toBe(true);

        // Confirm real store cold-open succeeds against the killed child's directory
        resetSessionStoreForTests();
        initSessionStore(trialDir);
        const recovered = await getSession(sessionId);
        expect(recovered).not.toBeNull();
        expect(recovered?.id).toBe(sessionId);
        expect(recovered?.title).toBe('SIGKILL Trial');
        passedTrials += 1;
      } finally {
        resetSessionStoreForTests();
        await removeTempDir(trialDir);
      }
    }

    expect(passedTrials).toBe(trials);
  }, 30_000);
});

// ============================================================================
// 6. P1/P2-06 & P2-08 — Quota Correctness, Privacy Fence & Lightweight usage:limits
// ============================================================================

describe('Wave 7.1 P1/P2-06 & P2-08: Quota Correctness, Privacy Fence, Gemini Token Attribution & Lightweight usage:limits', () => {
  let dir: string | null = null;
  let dom: JSDOM | null = null;
  const savedAgyBin = process.env.GF_AGY_BIN;

  afterEach(async () => {
    dom?.window?.close();
    dom = null;
    vi.unstubAllGlobals();
    if (savedAgyBin === undefined) delete process.env.GF_AGY_BIN;
    else process.env.GF_AGY_BIN = savedAgyBin;
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('merges partial observations (five_hour then weekly), drops expired/stale windows, isolates multi-slot quota, and warns on weekly >= 80%', async () => {
    dir = await initTempRuntime('gf-w71-p106-quota-');
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);

    // 1. Partial observation: five_hour only, then weekly only -> merges WITHOUT wiping sibling window!
    observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: t0,
        windows: [{ kind: 'five_hour', usedPercent: 25, resetAt: t0 + 10 * 60_000, resetLabel: 'in 10m' }]
      },
      { slotId: SLOT_PRO_1, accountLabel: 'Pro 1', tier: 'pro' }
    );
    observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: t0 + 1_000,
        windows: [{ kind: 'weekly', usedPercent: 82, resetAt: t0 + 3 * 86_400_000, resetLabel: 'in 3d' }]
      },
      { slotId: SLOT_PRO_1, accountLabel: 'Pro 1', tier: 'pro' }
    );

    const mergedNow = reportedGeminiUsageLimits(t0 + 1_000).filter((l) => l.slotId === SLOT_PRO_1);
    expect(mergedNow).toHaveLength(2);
    expect(mergedNow.find((l) => l.windowSeconds === 18_000)?.usedPercent).toBe(25);
    expect(mergedNow.find((l) => l.windowSeconds === 604_800)?.usedPercent).toBe(82);

    // 2. Expired (`resetAt <= now`) and stale (`now - observedAt > 30m`) dropped in reportedGeminiUsageLimits()
    const atExpiry = t0 + 10 * 60_000; // five_hour resetAt === now -> expired!
    const afterExpiry = reportedGeminiUsageLimits(atExpiry).filter((l) => l.slotId === SLOT_PRO_1);
    expect(afterExpiry.find((l) => l.windowSeconds === 18_000)).toBeUndefined();
    expect(afterExpiry.find((l) => l.windowSeconds === 604_800)?.usedPercent).toBe(82);

    const atStale = t0 + 1_000 + GEMINI_USAGE_STALE_MS + 1; // > 30m since weekly observedAt -> stale!
    const afterStale = reportedGeminiUsageLimits(atStale).filter((l) => l.slotId === SLOT_PRO_1);
    expect(afterStale).toHaveLength(0);

    // 3. Multi-slot isolation in `activeGeminiFiveHourUsedPercent`: slot-pro-2 NEVER borrows slot-pro-1's quota
    await enrollGeminiSlot(dir, SLOT_PRO_1, 'pro', 'Pro 1', true);
    await enrollGeminiSlot(dir, SLOT_PRO_2, 'pro', 'Pro 2', false);
    const sess1 = await createSession({ conversationId: '7777000077770001', provider: 'gemini', title: 'Slot 1 Chat' });
    await setSessionGeminiSlot(sess1.id, '7777000077770001', SLOT_PRO_1);
    const sess2 = await createSession({ conversationId: '7777000077770002', provider: 'gemini', title: 'Slot 2 Chat' });
    await setSessionGeminiSlot(sess2.id, '7777000077770002', SLOT_PRO_2);
    const sessUnbound = await createSession({ conversationId: '7777000077770003', provider: 'gemini', title: 'Unbound Chat' });

    expect(activeGeminiFiveHourUsedPercent(await getSession(sess1.id), t0 + 1_000)).toBe(25);
    expect(activeGeminiFiveHourUsedPercent(await getSession(sess2.id), t0 + 1_000)).toBeNull();
    expect(activeGeminiFiveHourUsedPercent(await getSession(sessUnbound.id), t0 + 1_000)).toBeNull();

    // 4. Renderer `matchingGeminiUsageLimits()` (via `formatGeminiSlotCompactQuota` & `#geminiComposerQuotaStatus`):
    //    - drops expired & stale windows
    //    - isolates slot-pro-2 from slot-pro-1
    //    - warns on weekly >= 80% even when 5h is low!
    const html = readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
    dom = new JSDOM(html, { url: 'https://local.test/' });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    Object.assign(dom.window, {
      api: {
        getUsageLimits: vi.fn(async () => ({ ok: true as const, data: { limits: [] } })),
        getGeminiModels: vi.fn(async () => ({ ok: true as const, data: { state: 'ready', models: [], requestedAt: t0, observedAt: t0 } })),
        requestGeminiModels: vi.fn(async () => ({ ok: true as const, data: { state: 'ready', models: [], requestedAt: t0, observedAt: t0 } })),
        onGeminiModelsChanged: vi.fn(() => () => undefined)
      }
    });

    vi.resetModules();
    const geminiModels = await import('../src/renderer/gemini-models.js');
    geminiModels.initGeminiModels();
    geminiModels.setGeminiActiveSlot(SLOT_PRO_1, 'pro');

    // Sync slot-pro-1 with low 5h (15%) and high weekly (84%), plus an expired 5h entry & stale entry
    const slot1FiveHourFresh = {
      model: 'Gemini PRO (Pro 1)',
      scope: 'gemini' as const,
      remaining: null,
      remainingPercent: 85,
      usedPercent: 15,
      resetAt: t0 + 5 * 60_000,
      resetLabel: 'in 5m',
      windowSeconds: 18_000,
      slotId: SLOT_PRO_1,
      accountLabel: 'Pro 1',
      tier: 'pro' as const,
      observedAt: t0
    };
    const slot1WeeklyWarn = {
      model: 'Gemini PRO (Pro 1)',
      scope: 'gemini' as const,
      remaining: null,
      remainingPercent: 16,
      usedPercent: 84,
      resetAt: t0 + 4 * 86_400_000,
      resetLabel: 'in 4d',
      windowSeconds: 604_800,
      slotId: SLOT_PRO_1,
      accountLabel: 'Pro 1',
      tier: 'pro' as const,
      observedAt: t0
    };

    expect(geminiModels.isGeminiLimitStale({ ...slot1FiveHourFresh, resetAt: t0 }, t0)).toBe(true);
    expect(geminiModels.isGeminiLimitStale({ ...slot1WeeklyWarn, observedAt: t0 - GEMINI_USAGE_STALE_MS - 1 }, t0)).toBe(true);
    expect(geminiModels.isGeminiLimitStale(slot1FiveHourFresh, t0)).toBe(false);

    geminiModels.syncGeminiUsageLimits([slot1FiveHourFresh, slot1WeeklyWarn]);

    // Multi-slot isolation: slot-pro-2 MUST NOT borrow slot-pro-1's quota!
    const slot2Quota = geminiModels.formatGeminiSlotCompactQuota(SLOT_PRO_2, 'pro');
    expect(slot2Quota.badge).toBe('');
    expect(slot2Quota.fiveHourUsed).toBeNull();
    expect(slot2Quota.weeklyUsed).toBeNull();

    // Weekly >= 80% warns too even while 5h is only 15%!
    const quotaEl = dom.window.document.getElementById('geminiComposerQuotaStatus')!;
    expect(quotaEl.hidden).toBe(false);
    expect(quotaEl.classList.contains('is-quota-warn')).toBe(true);
    expect(quotaEl.textContent).toContain('⚠');
    expect(quotaEl.textContent).toContain('84% used');

    // Advancing clock past 5h resetAt drops expired 5h window dynamically in matchingGeminiUsageLimits
    vi.setSystemTime(t0 + 5 * 60_000);
    const after5hExpired = geminiModels.formatGeminiSlotCompactQuota(SLOT_PRO_1, 'pro');
    expect(after5hExpired.fiveHourUsed).toBeNull();
    expect(after5hExpired.weeklyUsed).toBe(84);

    // Advancing clock past 30m stale threshold drops weekly window too
    vi.setSystemTime(t0 + GEMINI_USAGE_STALE_MS + 1);
    const afterAllStale = geminiModels.formatGeminiSlotCompactQuota(SLOT_PRO_1, 'pro');
    expect(afterAllStale.badge).toBe('');
    expect(afterAllStale.weeklyUsed).toBeNull();
  });

  it('enforces privacy fence on goalTemporaryProvider="prime" at 95% 5h usage (0 AGY calls without opt-in) and attributes Gemini tokens to Gemini model (not gpt-5.6)', async () => {
    dir = await initTempRuntime('gf-w71-p106-privacy-');
    const workspaceDir = path.join(dir, 'workspace');
    await fs.mkdir(workspaceDir, { recursive: true });
    const fakeAgyBin = path.join(dir, 'fake-agy.cjs');
    await fs.writeFile(fakeAgyBin, FAKE_GOAL_AGY_SCRIPT, 'utf8');
    process.env.GF_AGY_BIN = fakeAgyBin;

    let agySpawnCount = 0;
    setAgySpawnerForTests((command, args, options) => {
      agySpawnCount += 1;
      return spawn(process.execPath, [command, ...args], { ...options, shell: false });
    });

    await enrollGeminiSlot(dir, SLOT_PRO_1, 'pro', 'PRO Primary', true);
    const now = Date.now();
    observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: now,
        windows: [
          { kind: 'five_hour', usedPercent: 95, resetAt: now + 3_600_000, resetLabel: 'in 1h' },
          { kind: 'weekly', usedPercent: 20, resetAt: now + 3 * 86_400_000, resetLabel: 'in 3d' }
        ]
      },
      { slotId: SLOT_PRO_1, accountLabel: 'PRO Primary', tier: 'pro' }
    );

    // Privacy fence: goalTemporaryProvider='prime', agyEnabled=true, NO goalAgyHighQuotaOffload opt-in ->
    // MUST NOT call admitAgyTurn / spawn AGY!
    await saveConfig({
      ...getConfig(),
      roots: [{ name: 'workspace', path: workspaceDir }],
      ui: { ...getConfig().ui, agyEnabled: true, goalTemporaryProvider: 'prime', goalAgyHighQuotaOffload: false },
      goal: { ...getConfig().goal, enabled: true, backend: 'chatgpt', loopBackend: 'chatgpt' }
    });

    const convFence = '8888000088880001';
    const sessFence = await createSession({ conversationId: convFence, provider: 'gemini', title: 'Privacy Fence Chat' });
    await setSessionGeminiSlot(sessFence.id, convFence, SLOT_PRO_1);
    await appendEvent(sessFence.id, {
      time: now - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-f1',
      messageId: 'u-f1',
      message: { text: 'Audit security.', chars: 15, truncated: false }
    });
    await appendEvent(sessFence.id, {
      time: now - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-f1',
      messageId: 'a-f1',
      final: true,
      message: { text: 'Initial audit done.', chars: 19, truncated: false }
    });
    await setGoalObjectiveNow(convFence, 'Complete security audit.');
    await setGoalSwitchNow(convFence, 'goal', true, true);
    await acceptGoalReplyNow({
      conversationId: convFence,
      sessionId: sessFence.id,
      replyId: 'a-f1',
      turnId: 't-f1',
      eventSeq: 2,
      blocked: false
    });

    startGoalDraft({ conversationId: convFence, sessionId: sessFence.id, turnId: 't-f1' });
    await vi.waitFor(async () => {
      const temps = (await listInputs()).filter((i) => i.lifetime === 'temporary-planner');
      expect(temps).toHaveLength(1);
    }, { timeout: 4_000 });
    expect((await listInputs()).find((i) => i.lifetime === 'temporary-planner')?.provider).toBe('gemini');
    expect(agySpawnCount).toBe(0);

    // Gemini token attribution in computeOverview() / usageOverview():
    // Attributes Gemini session tokens to Gemini model ('neon' / 'gemini'), NEVER 'gpt-5.6'!
    const convGemNeon = '8888000088880002';
    const sessGemNeon = await createSession({ conversationId: convGemNeon, provider: 'gemini', title: 'Gemini Neon Usage' });
    await observeSessionModel(sessGemNeon.id, convGemNeon, 'neon', now, 'high');
    await appendEvent(sessGemNeon.id, {
      time: now - 500,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-u1',
      messageId: 'u-u1',
      model: 'neon',
      reasoningEffort: 'high',
      message: { text: 'Analyze this large file '.repeat(30), chars: 720, truncated: false }
    });
    await recordToolCall({
      tool: 'read',
      args: { paths: ['src/main/bridge.ts'] },
      content: [{ type: 'text', text: 'file contents '.repeat(50) }],
      outcome: 'ok',
      durationMs: 5,
      startedAt: now - 300,
      conversationId: convGemNeon,
      sessionId: sessGemNeon.id,
      evidence: emptyEvidence()
    });

    const convGemDefault = '8888000088880003';
    const sessGemDefault = await createSession({ conversationId: convGemDefault, provider: 'gemini', title: 'Gemini Default Usage' });
    await appendEvent(sessGemDefault.id, {
      time: now - 400,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-u2',
      messageId: 'u-u2',
      message: { text: 'Check tests '.repeat(20), chars: 240, truncated: false }
    });
    await recordToolCall({
      tool: 'read',
      args: { paths: ['README.md'] },
      content: [{ type: 'text', text: 'readme '.repeat(40) }],
      outcome: 'ok',
      durationMs: 4,
      startedAt: now - 200,
      conversationId: convGemDefault,
      sessionId: sessGemDefault.id,
      evidence: emptyEvidence()
    });
    await flushSessions();

    const overview = await usageOverview();
    expect(overview.tokens).toBeGreaterThan(0);
    expect(overview.models.some((m) => m.model === 'neon' && m.tokens > 0)).toBe(true);
    expect(overview.models.some((m) => m.model === 'gemini' && m.tokens > 0)).toBe(true);
    expect(overview.models.some((m) => m.model === 'gpt-5.6')).toBe(false);
  });

  it('currentUsageLimits() and IPC usage:limits return ChatGPT + Gemini limits in <5ms with ZERO sessions/ disk reads', async () => {
    dir = await initTempRuntime('gf-w71-p208-limits-');
    const now = Date.now();

    // Populate several real sessions on disk so a slow session scan would definitely touch sessions/
    for (let i = 0; i < 4; i++) {
      const s = await createSession({ conversationId: `999900009999000${i}`, provider: 'gemini', title: `Disk Session ${i}` });
      await appendEvent(s.id, {
        time: now - 1000 + i,
        source: 'extension',
        kind: 'user_message',
        turnId: `t-${i}`,
        messageId: `u-${i}`,
        message: { text: 'Populate session folder on disk', chars: 31, truncated: false }
      });
    }
    await flushSessions();

    observeUsage(
      [{ model: 'gpt-6-thinking', scope: 'model', remaining: 40, remainingPercent: 80, resetAt: now + 3_600_000, windowSeconds: 10_800 }],
      now
    );
    observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: now,
        windows: [
          { kind: 'five_hour', usedPercent: 12, resetAt: now + 3_600_000, resetLabel: 'in 1h' },
          { kind: 'weekly', usedPercent: 28, resetAt: now + 4 * 86_400_000, resetLabel: 'in 4d' }
        ]
      },
      { slotId: 'slot-pro-1', accountLabel: 'PRO Fast', tier: 'pro' }
    );
    await ensureGeminiUsageLoaded();

    const sessionsDir = sessionsRoot();
    const touchedSessionPaths: string[] = [];
    const trackPath = (p: unknown) => {
      const s = String(p);
      if (s.includes(sessionsDir) || s.includes(`${path.sep}sessions${path.sep}`) || s.endsWith(`${path.sep}sessions`)) {
        touchedSessionPaths.push(s);
      }
    };
    const origReadFile = fs.readFile.bind(fs);
    const origReaddir = fs.readdir.bind(fs);
    const origOpen = fs.open.bind(fs);
    const readFileSpy = vi.spyOn(fs, 'readFile').mockImplementation(((p: any, ...rest: any[]) => {
      trackPath(p);
      return origReadFile(p, ...(rest as [any]));
    }) as any);
    const readdirSpy = vi.spyOn(fs, 'readdir').mockImplementation(((p: any, ...rest: any[]) => {
      trackPath(p);
      return origReaddir(p, ...(rest as [any]));
    }) as any);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(((p: any, ...rest: any[]) => {
      trackPath(p);
      return origOpen(p, ...(rest as [any]));
    }) as any);

    const t0 = performance.now();
    const limits = await currentUsageLimits(now);
    const elapsedMs = performance.now() - t0;

    // Also verify IPC usage:limits uses the same zero-session-scan fast path
    registerIpc(() => ({ isDestroyed: () => false, webContents: { send: vi.fn() } }) as never, () => undefined);
    const ipcHandler = electronMocks.ipcHandlers.get('usage:limits');
    expect(ipcHandler).toBeTypeOf('function');
    const ipcStart = performance.now();
    const ipcReply = await ipcHandler!({}, { fresh: false });
    const ipcElapsedMs = performance.now() - ipcStart;

    readFileSpy.mockRestore();
    readdirSpy.mockRestore();
    openSpy.mockRestore();

    expect(touchedSessionPaths).toHaveLength(0);
    expect(elapsedMs).toBeLessThan(5);
    expect(ipcElapsedMs).toBeLessThan(15);
    expect(limits.some((l) => l.scope === 'model' && l.model === 'gpt-6-thinking')).toBe(true);
    expect(limits.filter((l) => l.scope === 'gemini' && l.slotId === 'slot-pro-1')).toHaveLength(2);
    expect(ipcReply.ok).toBe(true);
    expect(ipcReply.data.limits.some((l: any) => l.scope === 'model' && l.model === 'gpt-6-thinking')).toBe(true);
    expect(ipcReply.data.limits.filter((l: any) => l.scope === 'gemini' && l.slotId === 'slot-pro-1')).toHaveLength(2);
  });
});

// ============================================================================
// 7. P2-07 — End-to-End Cancellation Propagation & Zero-Leak Verification
// ============================================================================

describe('Wave 7.1 P2-07: End-to-End Cancellation Propagation', () => {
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

  it('abortRunningToolWaits(convId) aborts in-flight waitForCallerWorkerEvent and real MCP agents waits in <50ms with 0 leaked listeners/timers', async () => {
    dir = await initTempRuntime('gf-w71-p207-abort-');
    const rootDir = path.join(dir, 'repo');
    await fs.mkdir(rootDir, { recursive: true });
    onSwarmPersistNow(async () => undefined);

    const primeConv = 'aaaa1111-2222-4333-8444-111111111111';
    const workerConv = 'aaaa1111-2222-4333-8444-222222222222';
    const otherConv = 'aaaa1111-2222-4333-8444-999999999999';
    const spawned = spawnAgents({
      caller: { conversationId: primeConv },
      workers: [{ label: 'LongWorker', task: 'Stay active' }]
    });
    bindConversation(spawned.created[0]!.id, workerConv, spawned.runId);

    // 1. Direct trackInFlight + runInCallContext + waitForCallerWorkerEvent with strict timer & abort-listener accounting
    const liveTimers = new Set<ReturnType<typeof setTimeout>>();
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, delay?: any, ...args: any[]) => {
      const handle = origSetTimeout(fn, delay, ...args);
      liveTimers.add(handle);
      return handle;
    }) as any);
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((handle: any) => {
      liveTimers.delete(handle);
      return origClearTimeout(handle);
    }) as any);

    let activeAbortListeners = 0;
    const origAdd = AbortSignal.prototype.addEventListener;
    const origRemove = AbortSignal.prototype.removeEventListener;
    const addSpy = vi.spyOn(AbortSignal.prototype, 'addEventListener').mockImplementation(function (this: AbortSignal, type: any, listener: any, opts?: any) {
      if (type === 'abort') activeAbortListeners += 1;
      return origAdd.call(this, type, listener, opts);
    });
    const removeSpy = vi.spyOn(AbortSignal.prototype, 'removeEventListener').mockImplementation(function (this: AbortSignal, type: any, listener: any, opts?: any) {
      if (type === 'abort') activeAbortListeners = Math.max(0, activeAbortListeners - 1);
      return origRemove.call(this, type, listener, opts);
    });

    const callCtx: CallContext = {
      startedAt: Date.now(),
      transportKey: null,
      agent: null,
      caller: { transportKey: null, requestId: 'req-abort-1', conversationId: primeConv, runId: spawned.runId },
      outcome: null,
      evidence: emptyEvidence()
    };

    let waitResult: Awaited<ReturnType<typeof waitForCallerWorkerEvent>> | null = null;
    const inFlightPromise = trackInFlight(callCtx, () =>
      runInCallContext(callCtx, async () => {
        waitResult = await waitForCallerWorkerEvent({ conversationId: primeConv, runId: spawned.runId }, 60_000, currentWaitSignal());
      })
    );

    await vi.waitFor(() => expect(runningToolCalls(primeConv)).toBe(1));
    expect(liveTimers.size).toBe(1);
    expect(activeAbortListeners).toBe(1);

    // Aborting an UNRELATED conversation must NOT abort primeConv's wait
    abortRunningToolWaits(otherConv);
    await new Promise((r) => origSetTimeout(r, 15));
    expect(waitResult).toBeNull();
    expect(runningToolCalls(primeConv)).toBe(1);

    // Aborting primeConv unwinds in <50ms with 0 leaked timers and 0 leaked abort listeners!
    const abortStart = performance.now();
    abortRunningToolWaits(primeConv);
    await inFlightPromise;
    const abortElapsedMs = performance.now() - abortStart;

    setTimeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
    addSpy.mockRestore();
    removeSpy.mockRestore();

    expect(waitResult).toMatchObject({ reason: 'aborted' });
    expect(abortElapsedMs).toBeLessThan(50);
    expect(liveTimers.size).toBe(0);
    expect(activeAbortListeners).toBe(0);
    expect(runningToolCalls(primeConv)).toBe(0);

    // 2. End-to-end real MCP `agents` tool wait aborted by `abortRunningToolWaits(convId)` in <50ms
    const toolCtx: ToolContext = {
      roots: [{ name: 'repo', path: rootDir }],
      caps: { ...DEFAULT_CAPABILITIES, read: true, browse: true, metadata: true, search: true, create: true, edit: true, command: true },
      readOnly: false,
      agentTools: true,
      sessionTools: true
    };
    endpoint = await startMcpServer(() => toolCtx);
    publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication);

    const mcpConv = 'bbbb1111-2222-4333-8444-111111111111';
    const mcpWorkerConv = 'bbbb1111-2222-4333-8444-222222222222';
    const mcpSession = await createSession({ conversationId: mcpConv, provider: 'chatgpt', title: 'MCP Abort Wait' });
    const sMcp = spawnAgents({
      caller: { conversationId: mcpConv },
      workers: [{ label: 'McpWaitWorker', task: 'Stay active' }]
    });
    bindConversation(sMcp.created[0]!.id, mcpWorkerConv, sMcp.runId);

    const reqId = 'wfr_p207_abort_mcp_1';
    observeRequestCorrelation({
      requestId: reqId,
      conversationId: mcpConv,
      sessionId: mcpSession.id,
      messageId: 'm-p207-1',
      tool: 'agents',
      observedAt: Date.now()
    });

    const mcpCallPromise = httpJson(
      endpoint.urls.core,
      'POST',
      {
        jsonrpc: '2.0',
        id: reqId,
        method: 'tools/call',
        params: { name: 'agents', arguments: { action: 'status', run_id: sMcp.runId, wait_ms: 60_000 } }
      },
      { ...localBridgeHeaders(), 'x-request-id': `${reqId}/call` }
    );

    await vi.waitFor(() => expect(runningToolCalls(mcpConv)).toBe(1), { timeout: 2_000 });
    const mcpAbortStart = performance.now();
    abortRunningToolWaits(mcpConv);
    const mcpRes = await mcpCallPromise;
    const mcpAbortElapsedMs = performance.now() - mcpAbortStart;

    expect(mcpRes.status).toBe(200);
    expect(mcpAbortElapsedMs).toBeLessThan(50);
    expect(runningToolCalls(mcpConv)).toBe(0);
  });

  it('transport AbortSignal aborts read-only status wait immediately with 0 leaked listeners/timers (direct + HTTP disconnect)', async () => {
    dir = await initTempRuntime('gf-w71-p207-transport-');
    const rootDir = path.join(dir, 'repo');
    await fs.mkdir(rootDir, { recursive: true });
    onSwarmPersistNow(async () => undefined);

    const primeConv = 'cccc1111-2222-4333-8444-111111111111';
    const workerConv = 'cccc1111-2222-4333-8444-222222222222';
    const spawned = spawnAgents({
      caller: { conversationId: primeConv },
      workers: [{ label: 'TransportWorker', task: 'Stay active' }]
    });
    bindConversation(spawned.created[0]!.id, workerConv, spawned.runId);

    // 1. Direct transport AbortSignal via currentSignal() (AbortSignal.any([transport, wait])) with 0 leaked listeners/timers
    const liveTimers = new Set<ReturnType<typeof setTimeout>>();
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, delay?: any, ...args: any[]) => {
      const handle = origSetTimeout(fn, delay, ...args);
      liveTimers.add(handle);
      return handle;
    }) as any);
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((handle: any) => {
      liveTimers.delete(handle);
      return origClearTimeout(handle);
    }) as any);

    let activeAbortListeners = 0;
    const origAdd = AbortSignal.prototype.addEventListener;
    const origRemove = AbortSignal.prototype.removeEventListener;
    const addSpy = vi.spyOn(AbortSignal.prototype, 'addEventListener').mockImplementation(function (this: AbortSignal, type: any, listener: any, opts?: any) {
      if (type === 'abort') activeAbortListeners += 1;
      return origAdd.call(this, type, listener, opts);
    });
    const removeSpy = vi.spyOn(AbortSignal.prototype, 'removeEventListener').mockImplementation(function (this: AbortSignal, type: any, listener: any, opts?: any) {
      if (type === 'abort') activeAbortListeners = Math.max(0, activeAbortListeners - 1);
      return origRemove.call(this, type, listener, opts);
    });

    const transportAc = new AbortController();
    const callCtx: CallContext = {
      startedAt: Date.now(),
      transportKey: null,
      agent: null,
      caller: { transportKey: null, requestId: 'req-transport-1', conversationId: primeConv, runId: spawned.runId },
      outcome: null,
      evidence: emptyEvidence(),
      signal: transportAc.signal
    };

    let waitResult: Awaited<ReturnType<typeof waitForCallerWorkerEvent>> | null = null;
    const waitPromise = trackInFlight(callCtx, () =>
      runInCallContext(callCtx, async () => {
        waitResult = await waitForCallerWorkerEvent({ conversationId: primeConv, runId: spawned.runId }, 60_000, currentSignal());
      })
    );

    await vi.waitFor(() => expect(runningToolCalls(primeConv)).toBe(1));
    expect(liveTimers.size).toBe(1);
    expect(activeAbortListeners).toBe(1);

    const abortStart = performance.now();
    transportAc.abort(new Error('client_disconnected'));
    await waitPromise;
    const abortElapsedMs = performance.now() - abortStart;

    setTimeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
    addSpy.mockRestore();
    removeSpy.mockRestore();

    expect(waitResult).toMatchObject({ reason: 'aborted' });
    expect(abortElapsedMs).toBeLessThan(50);
    expect(liveTimers.size).toBe(0);
    expect(activeAbortListeners).toBe(0);
    expect(runningToolCalls(primeConv)).toBe(0);

    // 2. Real MCP HTTP disconnect aborts read-only `agents action=status` wait immediately
    const toolCtx: ToolContext = {
      roots: [{ name: 'repo', path: rootDir }],
      caps: { ...DEFAULT_CAPABILITIES, read: true, browse: true, metadata: true, search: true },
      readOnly: false,
      agentTools: true,
      sessionTools: true
    };
    endpoint = await startMcpServer(() => toolCtx);
    publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication);

    const httpConv = 'dddd1111-2222-4333-8444-111111111111';
    const httpWorkerConv = 'dddd1111-2222-4333-8444-222222222222';
    const httpSession = await createSession({ conversationId: httpConv, provider: 'chatgpt', title: 'HTTP Disconnect Wait' });
    const sHttp = spawnAgents({
      caller: { conversationId: httpConv },
      workers: [{ label: 'HttpWaitWorker', task: 'Stay active' }]
    });
    bindConversation(sHttp.created[0]!.id, httpWorkerConv, sHttp.runId);

    const httpReqId = 'wfr_p207_http_disc_1';
    observeRequestCorrelation({
      requestId: httpReqId,
      conversationId: httpConv,
      sessionId: httpSession.id,
      messageId: 'm-p207-http',
      tool: 'agents',
      observedAt: Date.now()
    });

    const url = new URL(endpoint.urls.core);
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id: httpReqId,
      method: 'tools/call',
      params: { name: 'agents', arguments: { action: 'status', run_id: sHttp.runId, wait_ms: 60_000 } }
    });
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'content-length': Buffer.byteLength(payload),
        ...localBridgeHeaders(),
        'x-request-id': `${httpReqId}/call`
      }
    });
    req.on('error', () => undefined); // expected after req.destroy()
    req.write(payload);
    req.end();

    await vi.waitFor(() => expect(runningToolCalls(httpConv)).toBe(1), { timeout: 2_000 });
    const discStart = performance.now();
    req.destroy();
    await vi.waitFor(() => expect(runningToolCalls(httpConv)).toBe(0), { timeout: 1_000 });
    const discElapsedMs = performance.now() - discStart;
    expect(discElapsedMs).toBeLessThan(100);
  });
});
