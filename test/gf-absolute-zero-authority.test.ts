/**
 * PROJECT ABSOLUTE ZERO — Adversarial Authority, Multi-Account Isolation,
 * Exact Worker Completion, Quota Refresh Integrity & Truthful Usage Intelligence Suite.
 *
 * Covers ALL Section II requirements (P1-01..P2-05) and Section III-A against real production modules:
 *   1. P1-01: Exact Goal Send Authority (`src/main/goal.ts`, `src/main/bridge.ts`, `extension/content.js`, `extension/background.js`)
 *   2. P1-02: Fail-Closed Recovery Attribution (`src/main/bridge.ts`, `src/main/session/store.ts`)
 *   3. P1-03: End-to-End Multi-Account Isolation (`Slot A` vs `Slot B`) (`src/main/bridge.ts`, `src/main/session/input.ts`)
 *   4. P2-04: Exact Worker Completion (`workerFinishedTurnId`) (`src/main/bridge.ts`, `extension/content.js`)
 *   5. P2-05 + Section III-A: Quota Refresh Integrity & Truthful Usage Intelligence
 *      (`src/renderer/gemini-models.ts`, `src/main/session/usage.ts`, `src/main/bridge.ts`,
 *       `src/main/usage-tool.ts`, `extension/chatgpt-dom.js`)
 */
import { randomUUID } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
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
import { flushDurable, initDurableStore, readDurable, resetDurableForTests } from '../src/main/durable.js';
import {
  appendEvent,
  createSession,
  deliveredQuestionInWorkingChat,
  flushSessions,
  getSession,
  initSessionStore,
  observeSessionModel,
  readUserMessageForTurn,
  resetSessionStoreForTests,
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
  continuationForSession,
  openLocalHistoryResumeNow,
  resetContinuationsForTests
} from '../src/main/session/continuation.js';
import {
  requestCorrelation,
  resetCorrelationRegistryForTests
} from '../src/main/session/correlation.js';
import {
  currentProviderLimits,
  currentUsageLimits,
  GEMINI_USAGE_STALE_MS,
  observeGeminiUsage,
  observeUsage,
  pendingGeminiUsageRequest,
  reportedGeminiUsageLimits,
  requestGeminiUsageRefresh,
  resetGeminiUsageForTests,
  usageOverview
} from '../src/main/session/usage.js';
import { usageReport } from '../src/main/usage-tool.js';
import {
  bindConversation,
  onSwarmPersistNow,
  resetAgentsForTests,
  sleepSilentWorkers,
  spawn as spawnAgents,
  swarmRunning,
  WORKER_SILENCE_MS
} from '../src/main/agents.js';
import { resetGeminiModelsForTests } from '../src/main/gemini-models.js';
import { mainGeminiBrowserOwner } from '../src/main/gemini-main-browser-owner.js';
import { resetChromeProfileLookupCacheForTest } from '../src/main/gemini-chrome-profiles.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { publishBridgeMcpEndpoint } from '../src/main/mcp/bridge-endpoint.js';
import { emptyEvidence, resetReleasedCallsForTests } from '../src/main/mcp/call-context.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
import {
  CHAT_SILENCE_MS,
  DEFAULT_PORTS,
  DELIBERATE_SILENCE_MS,
  bridgePort,
  compactSession,
  queueResume,
  resetBridgeForTests,
  revokeGeminiEnrollment,
  sessionControlsFor,
  setBrowserOpener,
  shutdownBridge,
  startBridge,
  stopSessionTurn,
  sweepStaleSwarm
} from '../src/main/bridge.js';
import { resetBlockedChatsForTests, setChatBlocked } from '../src/main/session/blocked-chats.js';
import {
  acceptGoalReplyNow,
  goalDraftOwner,
  goalObjectiveFor,
  goalPendingReplyFor,
  goalSwitchFor,
  goalViewFor,
  resetGoalStateForTests,
  setGoalObjectiveNow,
  setGoalSwitchNow,
  startGoalDraft,
  type GoalDraftSource
} from '../src/main/goal.js';
import { applyTurnIdentity, type TurnIdentity } from '../src/shared/chronology.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';
import type { ToolContext } from '../src/main/mcp/tools.js';
import type { ModelUsage } from '../src/shared/usage.js';

(DEFAULT_PORTS as unknown as number[]).splice(0, DEFAULT_PORTS.length, 0);

const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const SLOT_A = 'slot-proalpha0001';
const SLOT_B = 'slot-probeta00002';
const SLOT_C = 'slot-progamma0003';
const SLOT_D = 'slot-prodelta0004';
const SLOT_STALE = 'slot-prostale0005';
const SLOT_EDU = 'slot-edutest00001';

const chatgptDomSource = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
const contentSource = readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
const fiberSource = readFileSync(new URL('../extension/fiber.js', import.meta.url), 'utf8');
const backgroundSource = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');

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
    multiAgent: {
      ...defaultConfig().multiAgent,
      enabled: true,
      allowUnattributedCalls: false,
      autoWorktrees: false,
      recoverAgentTabs: true
    }
  });
  return dir;
}

async function teardownTempRuntime(dir: string | null): Promise<void> {
  vi.useRealTimers();
  vi.restoreAllMocks();
  wakeBrowserMocks.urls.length = 0;
  resetGoalStateForTests();
  resetContinuationsForTests();
  await new Promise((resolve) => setTimeout(resolve, 15));
  await flushDurable().catch(() => undefined);
  resetGeminiUsageForTests();
  observeUsage([], Date.now());
  resetInputForTests();
  configureInputDelivery(noopDeliveryHooks);
  onSwarmPersistNow(null);
  resetAgentsForTests();
  resetRecorderForTests();
  resetCorrelationRegistryForTests();
  resetGeminiModelsForTests();
  resetBlockedChatsForTests();
  resetReleasedCallsForTests();
  resetChromeProfileLookupCacheForTest();
  await flushSessions().catch(() => undefined);
  resetSessionStoreForTests();
  resetDurableForTests();
  if (dir) await removeTempDir(dir);
}

interface EnrolledSlot {
  slotId: string;
  browserId: string;
  proof: string;
  port: number;
  tier: 'pro' | 'ultra' | 'education';
}

async function enrollGeminiSlot(
  dir: string,
  slotId: string,
  tier: 'pro' | 'ultra' = 'pro',
  label?: string,
  select = true
): Promise<EnrolledSlot> {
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
  return { slotId, browserId, proof, port, tier };
}

async function enrollEducationChromeSlot(
  dir: string,
  slotId: string,
  label = 'Student Edu',
  select = false
): Promise<{ slot: EnrolledSlot; restoreEnv: () => void }> {
  const fakeEnvRoot = path.join(dir, `env-${slotId}`);
  const prevLocalAppData = process.env.LOCALAPPDATA;
  const prevHome = process.env.HOME;
  const prevXdg = process.env.XDG_CONFIG_HOME;

  let chromeRoot: string;
  if (process.platform === 'win32') {
    process.env.LOCALAPPDATA = fakeEnvRoot;
    chromeRoot = path.join(fakeEnvRoot, 'Google', 'Chrome', 'User Data');
  } else if (process.platform === 'darwin') {
    process.env.HOME = fakeEnvRoot;
    chromeRoot = path.join(fakeEnvRoot, 'Library', 'Application Support', 'Google', 'Chrome');
  } else {
    process.env.XDG_CONFIG_HOME = fakeEnvRoot;
    chromeRoot = path.join(fakeEnvRoot, 'google-chrome');
  }
  const profileDir = path.join(chromeRoot, 'Profile 1');
  await fs.mkdir(profileDir, { recursive: true });
  await fs.writeFile(
    path.join(chromeRoot, 'Local State'),
    JSON.stringify({
      profile: {
        info_cache: {
          'Profile 1': { user_name: `${slotId}@edu.example` }
        }
      }
    }),
    'utf8'
  );
  resetChromeProfileLookupCacheForTest();
  const browserId = randomUUID().replace(/-/g, '');
  const port = bridgePort() || 28765;
  const proof = mainGeminiBrowserOwner.enrollAfterNativeApproval({
    approved: true,
    profilePath: profileDir,
    extensionOrigin: EXTENSION_ORIGIN,
    browserId,
    bridgePort: port,
    tier: 'education',
    slotId,
    label
  })!;
  expect(proof).toBeTruthy();
  if (select) mainGeminiBrowserOwner.selectSlot(slotId);
  return {
    slot: { slotId, browserId, proof, port, tier: 'education' },
    restoreEnv: () => {
      if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocalAppData;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
      resetChromeProfileLookupCacheForTest();
    }
  };
}

async function startPairedBridge(dir: string, slotId = SLOT_A, tier: 'pro' | 'ultra' = 'pro') {
  mainGeminiBrowserOwner.revoke();
  resetBridgeForTests();
  setBrowserOpener(async () => undefined);
  const listeningPort = await startBridge();
  expect(listeningPort).toBeGreaterThan(0);
  const base = `http://127.0.0.1:${listeningPort}`;
  const slot = await enrollGeminiSlot(dir, slotId, tier, `${tier.toUpperCase()} Primary`, true);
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
  const unauthedHeaders = (browserId = randomUUID().replace(/-/g, '')) => ({
    origin: EXTENSION_ORIGIN,
    'x-extension-host': 'browser',
    'x-extension-version': APP_VERSION,
    'x-extension-protocol': String(BRIDGE_PROTOCOL),
    'x-extension-browser': browserId,
    authorization: `Bearer ${bridgeToken}`
  });
  return { base, bridgeToken, slot, headers: headersFor(slot), headersFor, unauthedHeaders };
}

async function seedTemplateGoalDraft(
  convId: string,
  clientId: string,
  assistantText: string,
  options: {
    deferStart?: boolean;
    slotId?: string | null;
    turnId?: string;
    source?: GoalDraftSource;
  } = {}
) {
  const turnId = options.turnId ?? 't-goal-az-1';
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
    ...(options.source ? { source: options.source } : {}),
    deferStart: options.deferStart
  });
  return { session, draft, turnId };
}

async function deliverDirectGeminiInput(
  base: string,
  headers: Record<string, string>,
  sessionId: string | null,
  convId: string,
  source: { tab: number; documentId: string; navigationEpoch: number },
  text = 'Direct Gemini prompt',
  messageId = `u-direct-${randomUUID().slice(0, 8)}`
) {
  const inputId = randomUUID();
  const owner = `${source.tab}:${source.documentId}:0`;
  await enqueueInput({
    id: inputId,
    sessionId,
    provider: 'gemini',
    text,
    mode: 'auto',
    dueAt: Date.now(),
    model: null,
    reasoningEffort: null
  });
  const claimRes = await httpJson(
    `${base}/input/claim`,
    'POST',
    {
      id: inputId,
      owner,
      conversationId: sessionId ? convId : null,
      requiresAuthorization: true,
      provider: 'gemini',
      source
    },
    headers
  );
  expect(claimRes.status).toBe(200);
  expect(claimRes.body.input?.id).toBe(inputId);
  const authRes = await httpJson(
    `${base}/input/claim`,
    'POST',
    { id: inputId, owner, conversationId: sessionId ? convId : null, authorize: true },
    headers
  );
  expect(authRes.body).toEqual({ ok: true });
  const ackSource = sessionId ? source : { ...source, navigationEpoch: source.navigationEpoch + 1 };
  const ackRes = await httpJson(
    `${base}/input/ack`,
    'POST',
    {
      id: inputId,
      owner,
      conversationId: convId,
      messageId,
      provider: 'gemini',
      source: ackSource
    },
    headers
  );
  expect(ackRes.status).toBe(200);
  const deliveredRow = (await listInputs()).find((r) => r.id === inputId)!;
  return { inputId, owner, ackRes, ackSource, deliveredRow };
}

// ============================================================================
// 1. P1-01 — Exact Goal Send Authority (End-to-End)
// ============================================================================

describe('P1-01: Exact Goal Send Authority (End-to-End)', () => {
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

  async function mountMcp(rootDir: string): Promise<void> {
    await fs.mkdir(rootDir, { recursive: true });
    const ctx: ToolContext = {
      roots: [{ name: 'repo', path: rootDir }],
      caps: { ...DEFAULT_CAPABILITIES, read: true, browse: true, metadata: true, search: true },
      readOnly: false,
      agentTools: true,
      sessionTools: true
    };
    endpoint = await startMcpServer(() => ctx);
    publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication);
  }

  it('bare { sent: true, provider: gemini, source } without valid messageId/sentAt NEVER mints geminiPrime and NEVER stamps/overwrites geminiSlotId', async () => {
    dir = await initTempRuntime('gf-az-p101-bare-');
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'templates', loopBackend: 'chatgpt' }
    });
    const { base, slot: slotA, headers } = await startPairedBridge(dir, SLOT_A, 'pro');

    // (a) Unbound Gemini session: bare { sent: true, provider: 'gemini', source } MUST NOT mint or stamp geminiSlotId
    const convBare = 'a101000000000001';
    const bareSeed = await seedTemplateGoalDraft(convBare, '41', 'Step 1.\n[[COS_GOAL:CONTINUE]]', { slotId: null });
    await vi.waitFor(() => expect(goalViewFor(convBare, '41')?.stage).toBe('ready'), { timeout: 3_000 });
    expect((await getSession(bareSeed.session.id))?.geminiSlotId).toBeUndefined();

    const bareAck = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convBare,
        token: bareSeed.draft.token,
        clientId: '41',
        sent: true,
        provider: 'gemini',
        source: { tab: 41, documentId: 'doc-bare-41', navigationEpoch: 1 }
      },
      headers
    );
    expect(bareAck.status).toBe(200);
    expect(bareAck.body).toEqual({ acknowledged: false, draftRetired: false, authorityOutcome: 'denied', outcome: 'rejected' });
    expect(bareAck.body.geminiPrime).toBeUndefined();
    expect(bareAck.body.commandId).toBeUndefined();
    expect((await getSession(bareSeed.session.id))?.geminiSlotId).toBeUndefined();
    expect((await getSession(bareSeed.session.id))?.geminiConversationSlots?.[convBare]).toBeUndefined();

    // (b) Missing sentAt only, missing messageId only, whitespace messageId, and out-of-window sentAt
    const badProofs: Array<{ suffix: string; extra: Record<string, unknown>; expectedAck: boolean }> = [
      { suffix: '02', extra: { messageId: 'u-no-sentat' }, expectedAck: false },
      { suffix: '03', extra: { sentAt: Date.now() }, expectedAck: false },
      { suffix: '04', extra: { messageId: '   ', sentAt: Date.now() }, expectedAck: false },
      { suffix: '05', extra: { messageId: 'u-zero-ts', sentAt: 0 }, expectedAck: false },
      { suffix: '06', extra: { messageId: 'u-future-ts', sentAt: Date.now() + 180_000 }, expectedAck: false }
    ];
    for (const [idx, item] of badProofs.entries()) {
      const conv = `a1010000000000${item.suffix}`;
      const tab = 42 + idx;
      const seed = await seedTemplateGoalDraft(conv, String(tab), 'Keep working.\n[[COS_GOAL:CONTINUE]]', { slotId: null });
      await vi.waitFor(() => expect(goalViewFor(conv, String(tab))?.stage).toBe('ready'), { timeout: 3_000 });
      const res = await httpJson(
        `${base}/goal/ack`,
        'POST',
        {
          conversationId: conv,
          token: seed.draft.token,
          clientId: String(tab),
          sent: true,
          provider: 'gemini',
          source: { tab, documentId: `doc-bad-${tab}`, navigationEpoch: 1 },
          ...item.extra
        },
        headers
      );
      expect(res.status).toBe(200);
      expect(res.body).toEqual(
        item.expectedAck
          ? { acknowledged: true, draftRetired: true, authorityOutcome: 'denied', outcome: 'draft_retired' }
          : { acknowledged: false, draftRetired: false, authorityOutcome: 'denied', outcome: 'rejected' }
      );
      expect(res.body.geminiPrime).toBeUndefined();
      expect((await getSession(seed.session.id))?.geminiSlotId).toBeUndefined();
    }

    // (c) Already-bound Gemini session: bare ACK leaves existing geminiSlotId intact without minting
    const convBound = 'a101000000000009';
    const boundSeed = await seedTemplateGoalDraft(convBound, '50', 'Step 2.\n[[COS_GOAL:CONTINUE]]', { slotId: slotA.slotId });
    await vi.waitFor(() => expect(goalViewFor(convBound, '50')?.stage).toBe('ready'), { timeout: 3_000 });
    const boundBareAck = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convBound,
        token: boundSeed.draft.token,
        clientId: '50',
        sent: true,
        provider: 'gemini',
        source: { tab: 50, documentId: 'doc-bound-50', navigationEpoch: 1 }
      },
      headers
    );
    expect(boundBareAck.status).toBe(200);
    expect(boundBareAck.body).toEqual({ acknowledged: false, draftRetired: false, authorityOutcome: 'denied', outcome: 'rejected' });
    expect(boundBareAck.body.geminiPrime).toBeUndefined();
    expect((await getSession(boundSeed.session.id))?.geminiSlotId).toBe(slotA.slotId);
    expect((await getSession(boundSeed.session.id))?.geminiConversationSlots?.[convBound]).toBe(slotA.slotId);
  });

  it('unauthorized, wrong-slot (Slot B), revoked, blocked, and worker callers NEVER retire draft, latch primeLeaseConsumed, or discharge goalReplies — and legitimate Slot A still mints afterwards', async () => {
    dir = await initTempRuntime('gf-az-p101-auth-');
    await mountMcp(path.join(dir, 'repo'));
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'templates', loopBackend: 'chatgpt' }
    });
    const { base, slot: slotA, headers: headersA, headersFor, unauthedHeaders } = await startPairedBridge(dir, SLOT_A, 'pro');
    const slotB = await enrollGeminiSlot(dir, SLOT_B, 'pro', 'PRO Beta', false);
    const headersB = headersFor(slotB);
    const slotC = await enrollGeminiSlot(dir, SLOT_C, 'pro', 'PRO Gamma Revoked', false);
    const headersCRevoked = headersFor(slotC);
    await revokeGeminiEnrollment(slotC.slotId);

    const convA = 'a101000000000011';
    const boundSource: GoalDraftSource = {
      tab: 81,
      documentId: 'doc-owner-81',
      navigationEpoch: 2,
      browserId: slotA.browserId,
      slotId: slotA.slotId
    };
    const seedA = await seedTemplateGoalDraft(convA, '81', 'Proceeding.\n[[COS_GOAL:CONTINUE]]', {
      slotId: slotA.slotId,
      turnId: 't-owner-1',
      source: boundSource
    });
    await vi.waitFor(() => expect(goalViewFor(convA, '81')?.stage).toBe('ready'), { timeout: 3_000 });
    expect(goalPendingReplyFor(convA)?.turnId).toBe('t-owner-1');
    expect(goalDraftOwner(convA)?.acknowledged).toBe(false);

    const attackBody = {
      conversationId: convA,
      token: seedA.draft.token,
      clientId: '81',
      sent: true,
      provider: 'gemini',
      messageId: 'u-spoof-1',
      sentAt: Date.now(),
      sourceTurnId: 't-owner-1',
      source: { tab: 81, documentId: 'doc-owner-81', navigationEpoch: 2 }
    };

    // 1. Unauthorized caller (no Gemini proof)
    const unauthedRes = await httpJson(`${base}/goal/ack`, 'POST', attackBody, unauthedHeaders());
    expect(unauthedRes.status).toBe(403);
    expect(unauthedRes.body.acknowledged).toBe(false);
    expect(unauthedRes.body.geminiPrime).toBeUndefined();

    // 2. Wrong-slot caller (Slot B)
    const slotBRes = await httpJson(`${base}/goal/ack`, 'POST', attackBody, headersB);
    expect(slotBRes.status).toBe(403);
    expect(slotBRes.body).toMatchObject({ acknowledged: false, error: 'gemini_slot_mismatch' });

    // 3. Revoked slot caller (Slot C stale proof)
    const revokedRes = await httpJson(`${base}/goal/ack`, 'POST', attackBody, headersCRevoked);
    expect(revokedRes.status).toBe(403);
    expect(revokedRes.body).toMatchObject({ acknowledged: false, error: 'gemini_main_browser_not_enrolled' });

    // 4. Blocked chat caller
    setChatBlocked(convA, true);
    const blockedRes = await httpJson(`${base}/goal/ack`, 'POST', attackBody, headersA);
    expect(blockedRes.status).toBe(409);
    expect(blockedRes.body).toMatchObject({ acknowledged: false, error: 'chat_blocked' });
    setChatBlocked(convA, false);

    // Verify ALL 4 attacks left the draft unretired, primeLeaseConsumed unlatched, and goalReplies pending!
    expect(goalDraftOwner(convA)).toMatchObject({
      token: seedA.draft.token,
      stage: 'ready',
      acknowledged: false
    });
    expect(goalViewFor(convA, '81')?.stage).toBe('ready');
    expect(goalPendingReplyFor(convA)?.turnId).toBe('t-owner-1');

    // Legitimate owner (Slot A) STILL succeeds in arming send-intent, ACKing & minting geminiPrime!
    const legitAttemptId = 'att-legit-owner-1';
    const legitIntent = await httpJson(
      `${base}/goal/intent`,
      'POST',
      {
        conversationId: convA,
        token: seedA.draft.token,
        clientId: '81',
        sendAttemptId: legitAttemptId,
        provider: 'gemini',
        priorRowAnchorId: 'a-owner-1',
        source: { tab: 81, documentId: 'doc-owner-81', navigationEpoch: 2 }
      },
      headersA
    );
    expect(legitIntent.status).toBe(200);
    expect(legitIntent.body.authorized).toBe(true);
    const legitRes = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        ...attackBody,
        sendAttemptId: legitAttemptId,
        messageId: 'u-legit-owner-1',
        sentAt: Date.now()
      },
      headersA
    );
    expect(legitRes.status).toBe(200);
    expect(legitRes.body.acknowledged).toBe(true);
    expect(legitRes.body.geminiPrime).toBe(true);
    expect(legitRes.body.commandId).toMatch(/^goal:[0-9a-f]{32}$/);

    const toolsCheck = await httpJson(
      `${base}/mcp-bridge/tools`,
      'POST',
      {
        scope: 'prime',
        conversationId: convA,
        agentCommandId: legitRes.body.commandId,
        source: { tab: 81, documentId: 'doc-owner-81', navigationEpoch: 2 }
      },
      headersA
    );
    expect(toolsCheck.status).toBe(200);

    // 5. Worker conversation caller rejected with 409 goal_worker_chat before touching any draft
    const primeConv = 'a101000000000012';
    const workerConv = 'a101000000000013';
    const spawned = spawnAgents({
      workers: [{ task: 'Worker audit', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }],
      caller: { conversationId: primeConv }
    });
    expect(bindConversation(spawned.created[0]!.id, workerConv, spawned.runId)).toBe(true);
    const workerSeed = await seedTemplateGoalDraft(workerConv, '82', 'Continue.\n[[COS_GOAL:CONTINUE]]', { slotId: slotA.slotId });
    await vi.waitFor(() => expect(goalViewFor(workerConv, '82')?.stage).toBe('ready'), { timeout: 3_000 });
    const workerAck = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: workerConv,
        token: workerSeed.draft.token,
        clientId: '82',
        sent: true,
        provider: 'gemini',
        messageId: 'u-worker-goal',
        sentAt: Date.now(),
        source: { tab: 82, documentId: 'doc-w-82', navigationEpoch: 0 }
      },
      headersA
    );
    expect(workerAck.status).toBe(409);
    expect(workerAck.body).toMatchObject({ acknowledged: false, error: 'goal_worker_chat' });
    expect(goalDraftOwner(workerConv)?.acknowledged).toBe(false);
    expect(goalPendingReplyFor(workerConv)).toBeTruthy();
  });

  it('rejects bound GoalDraftSource mismatch (reloaded documentId, changed navigationEpoch, wrong browserId, wrong sourceTurnId)', async () => {
    dir = await initTempRuntime('gf-az-p101-source-');
    await mountMcp(path.join(dir, 'repo'));
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'templates', loopBackend: 'chatgpt' }
    });
    const { base, slot: slotA, headers: headersA, headersFor } = await startPairedBridge(dir, SLOT_A, 'pro');
    const slotB = await enrollGeminiSlot(dir, SLOT_B, 'pro', 'PRO Beta', false);
    const headersB = headersFor(slotB);

    // (a) documentId changed after reload
    const convDoc = 'a101000000000021';
    const docSeed = await seedTemplateGoalDraft(convDoc, '61', 'Next.\n[[COS_GOAL:CONTINUE]]', {
      slotId: slotA.slotId,
      turnId: 't-doc-1',
      source: { tab: 61, documentId: 'doc-orig-61', navigationEpoch: 2, browserId: slotA.browserId, slotId: slotA.slotId }
    });
    await vi.waitFor(() => expect(goalViewFor(convDoc, '61')?.stage).toBe('ready'), { timeout: 3_000 });
    // Mismatched GoalDraftSource on /goal/draft also rejected with 409 goal_owned_elsewhere
    const hijackDraft = await httpJson(
      `${base}/goal/draft`,
      'POST',
      {
        conversationId: convDoc,
        turnId: 't-doc-1',
        clientId: '61',
        provider: 'gemini',
        source: { tab: 61, documentId: 'doc-reloaded-61', navigationEpoch: 2 }
      },
      headersA
    );
    expect(hijackDraft.status).toBe(409);
    expect(hijackDraft.body.error).toBe('goal_owned_elsewhere');

    const ackDocMismatch = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convDoc,
        token: docSeed.draft.token,
        clientId: '61',
        sent: true,
        provider: 'gemini',
        messageId: 'u-doc-mismatch',
        sentAt: Date.now(),
        sourceTurnId: 't-doc-1',
        source: { tab: 61, documentId: 'doc-reloaded-61', navigationEpoch: 2 }
      },
      headersA
    );
    expect(ackDocMismatch.status).toBe(200);
    expect(ackDocMismatch.body).toMatchObject({ acknowledged: true, draftRetired: true, authorityOutcome: 'denied' });
    expect(ackDocMismatch.body.geminiPrime).toBeUndefined();

    // (b) navigationEpoch changed
    const convEpoch = 'a101000000000022';
    const epochSeed = await seedTemplateGoalDraft(convEpoch, '62', 'Next.\n[[COS_GOAL:CONTINUE]]', {
      slotId: slotA.slotId,
      turnId: 't-epoch-1',
      source: { tab: 62, documentId: 'doc-epoch-62', navigationEpoch: 2, browserId: slotA.browserId, slotId: slotA.slotId }
    });
    await vi.waitFor(() => expect(goalViewFor(convEpoch, '62')?.stage).toBe('ready'), { timeout: 3_000 });
    const ackEpochMismatch = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convEpoch,
        token: epochSeed.draft.token,
        clientId: '62',
        sent: true,
        provider: 'gemini',
        messageId: 'u-epoch-mismatch',
        sentAt: Date.now(),
        sourceTurnId: 't-epoch-1',
        source: { tab: 62, documentId: 'doc-epoch-62', navigationEpoch: 3 }
      },
      headersA
    );
    expect(ackEpochMismatch.status).toBe(200);
    expect(ackEpochMismatch.body).toMatchObject({ acknowledged: true, draftRetired: true, authorityOutcome: 'denied' });
    expect(ackEpochMismatch.body.geminiPrime).toBeUndefined();

    // (c) wrong browserId (even on an unbound session whose draft.source pins slotA.browserId)
    const convBrowser = 'a101000000000023';
    const browserSeed = await seedTemplateGoalDraft(convBrowser, '63', 'Next.\n[[COS_GOAL:CONTINUE]]', {
      slotId: null,
      turnId: 't-browser-1',
      source: { tab: 63, documentId: 'doc-browser-63', navigationEpoch: 1, browserId: slotA.browserId, slotId: null }
    });
    await vi.waitFor(() => expect(goalViewFor(convBrowser, '63')?.stage).toBe('ready'), { timeout: 3_000 });
    const ackWrongBrowser = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convBrowser,
        token: browserSeed.draft.token,
        clientId: '63',
        sent: true,
        provider: 'gemini',
        messageId: 'u-wrong-browser',
        sentAt: Date.now(),
        sourceTurnId: 't-browser-1',
        source: { tab: 63, documentId: 'doc-browser-63', navigationEpoch: 1 }
      },
      headersB
    );
    expect(ackWrongBrowser.status).toBe(403);
    expect(ackWrongBrowser.body).toMatchObject({ acknowledged: false, error: 'gemini_slot_mismatch' });
    expect(goalDraftOwner(convBrowser)?.acknowledged).toBe(false);

    // (d) wrong sourceTurnId
    const convTurn = 'a101000000000024';
    const turnSeed = await seedTemplateGoalDraft(convTurn, '64', 'Next.\n[[COS_GOAL:CONTINUE]]', {
      slotId: slotA.slotId,
      turnId: 't-expected-turn',
      source: { tab: 64, documentId: 'doc-turn-64', navigationEpoch: 1, browserId: slotA.browserId, slotId: slotA.slotId }
    });
    await vi.waitFor(() => expect(goalViewFor(convTurn, '64')?.stage).toBe('ready'), { timeout: 3_000 });
    const ackWrongTurn = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convTurn,
        token: turnSeed.draft.token,
        clientId: '64',
        sent: true,
        provider: 'gemini',
        messageId: 'u-wrong-turn',
        sentAt: Date.now(),
        sourceTurnId: 't-different-turn',
        source: { tab: 64, documentId: 'doc-turn-64', navigationEpoch: 1 }
      },
      headersA
    );
    expect(ackWrongTurn.status).toBe(200);
    expect(ackWrongTurn.body).toMatchObject({ acknowledged: true, draftRetired: true, authorityOutcome: 'denied' });
    expect(ackWrongTurn.body.geminiPrime).toBeUndefined();
  });

  it('uses actual sentAt (NOT pre-send draft.settledAt) for lease precedence against a concurrent/earlier input lease', async () => {
    dir = await initTempRuntime('gf-az-p101-prec-');
    await mountMcp(path.join(dir, 'repo'));
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'templates', loopBackend: 'chatgpt' }
    });
    const { base, slot: slotA, headers: headersA } = await startPairedBridge(dir, SLOT_A, 'pro');

    // Direction A: Goal settles at T1, direct input delivered at T2 > T1, Goal ACTUALLY sent at sentAt = T3 > T2.
    // Because actual sentAt (T3) > input.deliveredAt (T2), Goal MUST supersede the earlier input lease
    // (even though pre-send draft.settledAt T1 < T2!).
    const convGoalNewer = 'a101000000000031';
    const seedA = await seedTemplateGoalDraft(convGoalNewer, '71', 'Next step.\n[[COS_GOAL:CONTINUE]]', {
      slotId: slotA.slotId,
      turnId: 't-prec-a'
    });
    await vi.waitFor(() => expect(goalViewFor(convGoalNewer, '71')?.stage).toBe('ready'), { timeout: 3_000 });
    // draft.settledAt is now frozen at T1
    await new Promise((r) => setTimeout(r, 30));

    // Direct input delivered at T2 > T1
    const inputSourceA = { tab: 72, documentId: 'doc-inp-a', navigationEpoch: 1 };
    const earlierInput = await deliverDirectGeminiInput(base, headersA, seedA.session.id, convGoalNewer, inputSourceA, 'Earlier input');
    expect(earlierInput.ackRes.body).toMatchObject({ ok: true, geminiPrime: true });
    const inputDeliveredAt = earlierInput.deliveredRow.deliveredAt!;
    await new Promise((r) => setTimeout(r, 30));

    // Goal actually armed and sent at T3 > T2
    const goalSourceA = { tab: 71, documentId: 'doc-goal-a', navigationEpoch: 2 };
    const goalAttemptA = 'att-goal-newer-t3';
    const goalIntentA = await httpJson(
      `${base}/goal/intent`,
      'POST',
      {
        conversationId: convGoalNewer,
        token: seedA.draft.token,
        clientId: '71',
        sendAttemptId: goalAttemptA,
        provider: 'gemini',
        priorRowAnchorId: 'a-prec-a',
        source: goalSourceA
      },
      headersA
    );
    expect(goalIntentA.status).toBe(200);
    expect(goalIntentA.body.authorized).toBe(true);
    const goalSentAt = Date.now();
    expect(goalSentAt).toBeGreaterThan(inputDeliveredAt);
    const goalAckA = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convGoalNewer,
        token: seedA.draft.token,
        clientId: '71',
        sendAttemptId: goalAttemptA,
        sent: true,
        provider: 'gemini',
        messageId: 'u-goal-newer-t3',
        sentAt: goalSentAt,
        sourceTurnId: 't-prec-a',
        source: goalSourceA
      },
      headersA
    );
    expect(goalAckA.status).toBe(200);
    expect(goalAckA.body.acknowledged).toBe(true);
    expect(goalAckA.body.geminiPrime).toBe(true);
    expect(goalAckA.body.commandId).toMatch(/^goal:[0-9a-f]{32}$/);

    // New Goal lease is authorized; superseded input lease is revoked (403)
    expect((await httpJson(
      `${base}/mcp-bridge/tools`,
      'POST',
      { scope: 'prime', conversationId: convGoalNewer, agentCommandId: goalAckA.body.commandId, source: goalSourceA },
      headersA
    )).status).toBe(200);
    expect((await httpJson(
      `${base}/mcp-bridge/tools`,
      'POST',
      { scope: 'prime', conversationId: convGoalNewer, agentCommandId: earlierInput.inputId, source: inputSourceA },
      headersA
    )).status).toBe(403);

    // Direction B: Goal sent at sentAt = T1, then direct input delivered at T2 > T1, then late Goal ACK arrives at T3 > T2.
    // Because sentAt (T1) < input.deliveredAt (T2), late Goal ACK MUST NOT supersede the newer input lease!
    const convInputNewer = 'a101000000000032';
    const seedB = await seedTemplateGoalDraft(convInputNewer, '73', 'Next step.\n[[COS_GOAL:CONTINUE]]', {
      slotId: slotA.slotId,
      turnId: 't-prec-b'
    });
    await vi.waitFor(() => expect(goalViewFor(convInputNewer, '73')?.stage).toBe('ready'), { timeout: 3_000 });
    const olderGoalSentAt = Date.now();
    await new Promise((r) => setTimeout(r, 30));

    const inputSourceB = { tab: 74, documentId: 'doc-inp-b', navigationEpoch: 1 };
    const newerInput = await deliverDirectGeminiInput(base, headersA, seedB.session.id, convInputNewer, inputSourceB, 'Newer input');
    expect(newerInput.ackRes.body).toMatchObject({ ok: true, geminiPrime: true });
    expect(newerInput.deliveredRow.deliveredAt!).toBeGreaterThan(olderGoalSentAt);

    const lateGoalAck = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convInputNewer,
        token: seedB.draft.token,
        clientId: '73',
        sent: true,
        provider: 'gemini',
        messageId: 'u-goal-older-t1',
        sentAt: olderGoalSentAt,
        sourceTurnId: 't-prec-b',
        source: { tab: 73, documentId: 'doc-goal-b', navigationEpoch: 1 }
      },
      headersA
    );
    expect(lateGoalAck.status).toBe(200);
    expect(lateGoalAck.body).toMatchObject({ acknowledged: true, draftRetired: true, authorityOutcome: 'denied' });
    expect(lateGoalAck.body.geminiPrime).toBeUndefined();
    expect((await httpJson(
      `${base}/mcp-bridge/tools`,
      'POST',
      { scope: 'prime', conversationId: convInputNewer, agentCommandId: newerInput.inputId, source: inputSourceB },
      headersA
    )).status).toBe(200);
  });

  it('rejected lease mint NEVER overwrites existing valid geminiSlotId, and revoking slot mid-flight during /goal/ack, mintGeminiPrimeInputLease, or mintGeminiPrimeResumeLease NEVER mints a lease with slotId: null', async () => {
    dir = await initTempRuntime('gf-az-p101-revoke-');
    await mountMcp(path.join(dir, 'repo'));
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'templates', loopBackend: 'chatgpt' }
    });
    const { base, slot: initialSlotA, headers: initialHeadersA, headersFor } = await startPairedBridge(dir, SLOT_A, 'pro');

    // (a) Mid-flight revocation during /goal/ack (revoked after initial auth passes, before post-await mint)
    const convGoalRev = 'a101000000000041';
    const goalSeed = await seedTemplateGoalDraft(convGoalRev, '85', 'Keep going.\n[[COS_GOAL:CONTINUE]]', {
      slotId: initialSlotA.slotId,
      turnId: 't-rev-goal'
    });
    await vi.waitFor(() => expect(goalViewFor(convGoalRev, '85')?.stage).toBe('ready'), { timeout: 3_000 });

    const origAuthSlot = mainGeminiBrowserOwner.authenticatedSlot.bind(mainGeminiBrowserOwner);
    let goalAuthCalls = 0;
    const goalSpy = vi.spyOn(mainGeminiBrowserOwner, 'authenticatedSlot').mockImplementation((evidence, now) => {
      const res = origAuthSlot(evidence, now);
      goalAuthCalls += 1;
      // After initial /goal/ack auth succeeds (call #1), revoke slot mid-flight before post-await mint check!
      if (goalAuthCalls === 1 && res?.slotId === initialSlotA.slotId) {
        mainGeminiBrowserOwner.revoke(initialSlotA.slotId);
      }
      return res;
    });
    const goalSource = { tab: 85, documentId: 'doc-rev-goal', navigationEpoch: 1 };
    const goalRevAck = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convGoalRev,
        token: goalSeed.draft.token,
        clientId: '85',
        sent: true,
        provider: 'gemini',
        messageId: 'u-rev-goal-1',
        sentAt: Date.now(),
        sourceTurnId: 't-rev-goal',
        source: goalSource
      },
      initialHeadersA
    );
    goalSpy.mockRestore();
    expect(goalRevAck.status).toBe(200);
    expect(goalRevAck.body.geminiPrime).toBeUndefined();
    expect(goalRevAck.body.commandId).toBeUndefined();
    // Even if slot is re-enrolled later, NO lease with slotId: null was ever minted!
    const reSlotA1 = await enrollGeminiSlot(dir, SLOT_A, 'pro', 'PRO Re-enrolled 1', true);
    const reHeadersA1 = headersFor(reSlotA1);
    expect((await getSession(goalSeed.session.id))?.geminiSlotId).toBe(SLOT_A);

    // (b) Mid-flight revocation during mintGeminiPrimeInputLease (/input/ack)
    const convInputRev = 'a101000000000042';
    const sessInputRev = await createSession({ conversationId: convInputRev, provider: 'gemini', title: 'Input Revoke' });
    await setSessionGeminiSlot(sessInputRev.id, convInputRev, reSlotA1.slotId);
    const inputId = randomUUID();
    const inputSource = { tab: 86, documentId: 'doc-rev-inp', navigationEpoch: 1 };
    const inputOwner = `${inputSource.tab}:${inputSource.documentId}:0`;
    await enqueueInput({
      id: inputId,
      sessionId: sessInputRev.id,
      provider: 'gemini',
      text: 'Mid-flight revoke input',
      mode: 'auto',
      dueAt: Date.now(),
      model: null,
      reasoningEffort: null
    });
    expect((await httpJson(
      `${base}/input/claim`,
      'POST',
      { id: inputId, owner: inputOwner, conversationId: convInputRev, requiresAuthorization: true, provider: 'gemini', source: inputSource },
      reHeadersA1
    )).body.input?.id).toBe(inputId);
    expect((await httpJson(
      `${base}/input/claim`,
      'POST',
      { id: inputId, owner: inputOwner, conversationId: convInputRev, authorize: true },
      reHeadersA1
    )).body).toEqual({ ok: true });

    let inputAuthCalls = 0;
    const inputSpy = vi.spyOn(mainGeminiBrowserOwner, 'authenticatedSlot').mockImplementation((evidence, now) => {
      const res = origAuthSlot(evidence, now);
      inputAuthCalls += 1;
      // Call #1 is geminiInputRowPermitted; revoke before mintGeminiPrimeInputLease's post-await re-check!
      if (inputAuthCalls === 1 && res?.slotId === reSlotA1.slotId) {
        mainGeminiBrowserOwner.revoke(reSlotA1.slotId);
      }
      return res;
    });
    const inputRevAck = await httpJson(
      `${base}/input/ack`,
      'POST',
      {
        id: inputId,
        owner: inputOwner,
        conversationId: convInputRev,
        messageId: 'u-rev-inp-1',
        provider: 'gemini',
        source: inputSource
      },
      reHeadersA1
    );
    inputSpy.mockRestore();
    expect(inputRevAck.status).toBe(200);
    expect(inputRevAck.body).toEqual({ ok: true });
    expect(inputRevAck.body.geminiPrime).toBeUndefined();

    // Re-enroll and verify NO slotId:null lease was minted for inputId
    const reSlotA2 = await enrollGeminiSlot(dir, SLOT_A, 'pro', 'PRO Re-enrolled 2', true);
    const reHeadersA2 = headersFor(reSlotA2);
    expect((await httpJson(
      `${base}/mcp-bridge/tools`,
      'POST',
      { scope: 'prime', conversationId: convInputRev, agentCommandId: inputId, source: inputSource },
      reHeadersA2
    )).status).toBe(403);

    // (c) Mid-flight revocation during mintGeminiPrimeResumeLease (/commands/ack for Gemini resume)
    const convResSrc = 'a101000000000043';
    const convResDst = 'a101000000000044';
    const sessRes = await createSession({ conversationId: convResSrc, provider: 'gemini', title: 'Resume Revoke' });
    await setSessionGeminiSlot(sessRes.id, convResSrc, reSlotA2.slotId);
    await appendEvent(sessRes.id, {
      time: Date.now() - 5_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-res-1',
      messageId: 'u-res-1',
      message: { text: 'Original user brief for local-history compact.', chars: 46, truncated: false }
    });
    await appendEvent(sessRes.id, {
      time: Date.now() - 3_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-res-1',
      messageId: 'a-res-1',
      final: true,
      message: { text: 'Completed analysis and ready for compact.', chars: 41, truncated: false }
    });
    await compactSession(sessRes.id);
    const cont = continuationForSession(sessRes.id);
    expect(cont).toBeTruthy();

    // Poll /status as Slot A to get queued resume command id
    const st = await httpJson(`${base}/status`, 'GET', undefined, reHeadersA2);
    const resumeCmdId = (st.body.placement?.id ?? (st.body.commandIds ?? []).at(-1)) as string;
    expect(resumeCmdId).toBeTruthy();
    const resumeSource0 = { tab: 87, documentId: 'doc-rev-res', navigationEpoch: 0 };
    const resumeClient = 'client-rev-res-87';
    const redeemRes = await httpJson(
      `${base}/commands/redeem`,
      'POST',
      { id: resumeCmdId, client: resumeClient, provider: 'gemini', source: resumeSource0 },
      reHeadersA2
    );
    expect(redeemRes.status).toBe(200);

    // Advance destinationSend to dispatched-unresolved via /compact
    expect((await httpJson(
      `${base}/compact`,
      'POST',
      {
        token: cont!.token,
        commandId: resumeCmdId,
        client: resumeClient,
        provider: 'gemini',
        source: resumeSource0,
        destinationAttempt: true
      },
      reHeadersA2
    )).status).toBe(200);
    expect((await httpJson(
      `${base}/compact`,
      'POST',
      {
        token: cont!.token,
        commandId: resumeCmdId,
        client: resumeClient,
        provider: 'gemini',
        source: resumeSource0,
        destinationDispatch: true
      },
      reHeadersA2
    )).status).toBe(200);

    // Now post /commands/ack (status: 'sent', provider: 'gemini') while revoking Slot A right after initial checks!
    const resumeSource1 = { ...resumeSource0, navigationEpoch: 1 };
    let resumeAuthCalls = 0;
    const resumeSpy = vi.spyOn(mainGeminiBrowserOwner, 'authenticatedSlot').mockImplementation((evidence, now) => {
      const res = origAuthSlot(evidence, now);
      resumeAuthCalls += 1;
      // Initial sync checks in /commands/ack call authenticatedSlot twice (lines 11709 & 11711) before awaiting
      // commitContinuationResult; revoke right AFTER call #2 returns so the post-await re-checks inside
      // /commands/ack (line 11961) & mintGeminiPrimeResumeLease (line 1260) observe the revoked slot!
      if (resumeAuthCalls === 2 && res?.slotId === reSlotA2.slotId) {
        queueMicrotask(() => mainGeminiBrowserOwner.revoke(reSlotA2.slotId));
      }
      return res;
    });
    const resumeAck = await httpJson(
      `${base}/commands/ack`,
      'POST',
      {
        id: resumeCmdId,
        client: resumeClient,
        status: 'sent',
        conversationId: convResDst,
        provider: 'gemini',
        source: resumeSource1
      },
      reHeadersA2
    );
    resumeSpy.mockRestore();
    expect(resumeAck.status).toBe(200);
    expect(resumeAck.body.geminiPrime).toBeUndefined();

    // Re-enroll Slot A and verify NO Prime lease was minted for convResDst!
    const reSlotA3 = await enrollGeminiSlot(dir, SLOT_A, 'pro', 'PRO Re-enrolled 3', true);
    const reHeadersA3 = headersFor(reSlotA3);
    expect((await httpJson(
      `${base}/mcp-bridge/tools`,
      'POST',
      { scope: 'prime', conversationId: convResDst, agentCommandId: resumeCmdId, source: resumeSource1 },
      reHeadersA3
    )).status).toBe(403);
  });

  it('extension/content.js fails closed when !sentGoalUser?.id (never sends sent: true) and extension/background.js rejects goal_ack with stale_conversation when tabConversations[tab] !== conversationId', async () => {
    // 1. Real extension/content.js maybeSendGoalReply() execution in VM
    const maybeSendSrc = sliceSource(
      contentSource,
      '  async function maybeSendGoalReply() {',
      '\n  /** How long to wait for ChatGPT to actually stop'
    );

    async function runContentGoalSend(observedUser: { id?: string } | null) {
      const asks: any[] = [];
      let armedPrime = false;
      const targetConv = 'a101000000000051';
      const draft = {
        token: 'goal-tok-1',
        conversationId: targetConv,
        turnId: 't-source-1',
        stage: 'ready',
        reply: 'Continue with step 2.'
      };
      const ctx: any = {
        Promise, Date, Math, String, Number, Boolean, Object, Array, JSON,
        crypto: { randomUUID: () => 'attempt-uuid-1' },
        RUN_ID: 'run-test',
        GOAL_TYPING_WINDOW_MS: 120_000,
        conversationId: targetConv,
        since: 0,
        epoch: 1,
        alive: true,
        turnProgressRevision: 1,
        goalDraft: draft,
        goalBusy: false,
        goalConfig: { enabled: true, hasKey: true, afterTurn: true },
        goalTurnId: null,
        goalTicketId: null,
        goalTypingSince: 0,
        goalRetryWaitMs: 0,
        pendingTools: 0,
        nativeBusy: false,
        job: null,
        agent: null,
        geminiMcpRole: null,
        agentCommandId: null,
        geminiNativeMcpTurn: { primeReceipt: null },
        geminiMcpArmState: null,
        isGeminiProvider: () => true,
        goalWasSpent: () => false,
        rememberGoalSpent: () => undefined,
        goalUsable: () => true,
        goalSourceGenerating: () => false,
        setGoalPhase: () => undefined,
        t: (_k: string, fallback: string) => fallback,
        sleep: async () => undefined,
        sendText: (s: string) => s,
        maybeReassertGeminiModelBeforeSend: async () => undefined,
        rememberUserSend: () => undefined,
        matchesSubmittedBootstrap: () => true,
        matchesSubmittedUser: () => true,
        clearGeminiPrimeArmTimer: () => undefined,
        armGeminiNativeMcpTurn: () => {
          armedPrime = true;
          return true;
        },
        reproveGeminiPrimeUserRemount: () => false,
        scheduleCommittedGeminiPrimeArmReproof: () => undefined,
        reportGeminiMcpDiag: () => undefined,
        deferGoalDraftForWork: async () => undefined,
        renderControl: () => undefined,
        injectStage: () => undefined,
        CLF_DOM: {
          conversationId: () => targetConv,
          generating: () => false,
          composerText: () => '',
          messages: () => [{ role: 'user', id: 'u-prev-0', text: 'Earlier', node: { isConnected: true } }],
          insertPrompt: () => true,
          captureComposerDraft: () => ({ current: () => true, dispose: () => undefined })
        },
        ask: async (msg: any) => {
          asks.push(msg);
          if (msg.type === 'activity') {
            return {
              ok: true,
              data: {
                pendingTools: 0,
                job: null,
                goal: {
                  enabled: true,
                  hasKey: true,
                  blocked: false,
                  queuePending: false,
                  slotWait: false,
                  draft
                }
              }
            };
          }
          if (msg.type === 'goal_ack' && msg.sent === true) {
            return { ok: true, data: { acknowledged: true, geminiPrime: true, commandId: 'goal:' + 'a'.repeat(32) } };
          }
          return { ok: true, data: { acknowledged: true } };
        },
        sendSubmittedText: async (_current: any, _allowAuto: any, beforeSend: any, onGeminiUser: any) => {
          const ok = await beforeSend(() => true);
          if (!ok) return false;
          if (observedUser !== null && typeof onGeminiUser === 'function') {
            onGeminiUser(observedUser, targetConv);
          }
          return true;
        }
      };
      vm.runInNewContext(`${maybeSendSrc}\nglobalThis.maybeSendGoalReply = maybeSendGoalReply;`, ctx);
      await ctx.maybeSendGoalReply();
      return { asks, armedPrime };
    }

    // (a) !sentGoalUser (null) -> fails closed, sends bare goal_ack WITHOUT sent: true and NEVER arms Prime!
    const missingUser = await runContentGoalSend(null);
    const ackMissing = missingUser.asks.find((m) => m.type === 'goal_ack');
    expect(ackMissing).toEqual({ type: 'goal_ack', conversationId: 'a101000000000051', token: 'goal-tok-1' });
    expect(ackMissing.sent).toBeUndefined();
    expect(ackMissing.provider).toBeUndefined();
    expect(ackMissing.messageId).toBeUndefined();
    expect(missingUser.armedPrime).toBe(false);

    // (b) empty sentGoalUser.id -> still fails closed!
    const emptyUser = await runContentGoalSend({ id: '' });
    const ackEmpty = emptyUser.asks.find((m) => m.type === 'goal_ack');
    expect(ackEmpty.sent).toBeUndefined();
    expect(emptyUser.armedPrime).toBe(false);

    // (c) valid sentGoalUser.id -> sends full proof and arms Gemini Prime!
    const validUser = await runContentGoalSend({ id: 'u-gemini-real-99' });
    const ackValid = validUser.asks.find((m) => m.type === 'goal_ack');
    expect(ackValid).toMatchObject({
      type: 'goal_ack',
      conversationId: 'a101000000000051',
      token: 'goal-tok-1',
      sent: true,
      provider: 'gemini',
      messageId: 'u-gemini-real-99',
      sourceTurnId: 't-source-1',
      sendAttemptId: 'attempt-uuid-1'
    });
    expect(typeof ackValid.sentAt).toBe('number');
    expect(validUser.armedPrime).toBe(true);

    // 2. Real extension/background.js handlers.goal_ack execution in VM
    const goalAckSrc = sliceSource(
      backgroundSource,
      '  async goal_ack(message, sender, source) {',
      '\n  /**\n   * This chat\'s specific goal'
    );
    const bgCalls: Array<{ route: string; init: any }> = [];
    const tabConversations: Record<string, string> = { '75': 'a101000000000099' };
    const bgCtx: any = {
      load: async () => undefined,
      ownsDocument: () => true,
      isGeminiUrl: (url: string) => typeof url === 'string' && url.startsWith('https://gemini.google.com/'),
      cleanConversationId: (value: unknown) =>
        typeof value === 'string' && /^[0-9a-z-]{8,64}$/i.test(value.trim()) ? value.trim() : null,
      tabConversations,
      geminiProofHeaders: () => ({ 'x-extension-gemini-proof': 'proof-bg' }),
      call: async (route: string, init: any) => {
        bgCalls.push({ route, init });
        return { ok: true, data: { acknowledged: true } };
      },
      Number, String, JSON
    };
    vm.runInNewContext(`const handlers = {\n${goalAckSrc}\n};\nglobalThis.goalAck = handlers.goal_ack;`, bgCtx);

    // Stale conversation (tab 75 points to ...0099, message claims ...0051) -> stale_conversation, zero bridge calls
    const staleConvReply = await bgCtx.goalAck(
      {
        conversationId: 'a101000000000051',
        token: 'goal-tok-1',
        sent: true,
        messageId: 'u-1',
        sentAt: Date.now()
      },
      { tab: { url: 'https://gemini.google.com/app/a101000000000051' } },
      { tab: 75, documentId: 'doc-75', navigationEpoch: 1 }
    );
    expect(staleConvReply).toEqual({ ok: false, error: 'stale_conversation' });
    expect(bgCalls).toHaveLength(0);

    // Unregistered tab 76 -> stale_conversation, zero bridge calls
    const missingTabReply = await bgCtx.goalAck(
      {
        conversationId: 'a101000000000051',
        token: 'goal-tok-1',
        sent: true,
        messageId: 'u-1',
        sentAt: Date.now()
      },
      { tab: { url: 'https://gemini.google.com/app/a101000000000051' } },
      { tab: 76, documentId: 'doc-76', navigationEpoch: 1 }
    );
    expect(missingTabReply).toEqual({ ok: false, error: 'stale_conversation' });
    expect(bgCalls).toHaveLength(0);

    // Exact matching tabConversations['75'] === 'a101000000000099' -> forwards complete receipt to /goal/ack
    const sentAt = Date.now();
    const okBgReply = await bgCtx.goalAck(
      {
        conversationId: 'a101000000000099',
        token: 'goal-tok-2',
        sent: true,
        reply: 'Step 2',
        messageId: 'u-exact-99',
        sourceTurnId: 't-99',
        sendAttemptId: 'att-99',
        sentAt
      },
      { tab: { url: 'https://gemini.google.com/app/a101000000000099' } },
      { tab: 75, documentId: 'doc-75', navigationEpoch: 2 }
    );
    expect(okBgReply).toEqual({ ok: true, data: { acknowledged: true } });
    expect(bgCalls).toHaveLength(1);
    const forwarded = JSON.parse(bgCalls[0]!.init.body);
    expect(forwarded).toMatchObject({
      conversationId: 'a101000000000099',
      token: 'goal-tok-2',
      sent: true,
      provider: 'gemini',
      messageId: 'u-exact-99',
      sourceTurnId: 't-99',
      sendAttemptId: 'att-99',
      sentAt,
      clientId: '75',
      source: { tab: 75, documentId: 'doc-75', navigationEpoch: 2 }
    });
  });
});

// ============================================================================
// 2. P1-02 — Fail-Closed Recovery Attribution
// ============================================================================

describe('P1-02: Fail-Closed Recovery Attribution', () => {
  let dir: string | null = null;

  afterEach(async () => {
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('fails closed on missing/unflushed user_message, wrong conversationId/turnId, manual follow-up in leased Prime, manual turn in active Gemini worker, and revoked Prime slot — while recovering true app-owned turns', async () => {
    dir = await initTempRuntime('gf-az-p102-');
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'loop' }
    });
    const { base, slot: slotA, headers: headersA } = await startPairedBridge(dir, SLOT_A, 'pro');

    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);

    async function mintPrime(convId: string, tab: number, docId: string) {
      const { deliveredRow } = await deliverDirectGeminiInput(
        base,
        headersA,
        null,
        convId,
        { tab, documentId: docId, navigationEpoch: 0 },
        `App prompt for ${convId}`,
        `u-init-${convId}`
      );
      await setGoalSwitchNow(convId, 'loop', true, true);
      const sess = (await getSession(deliveredRow.deliveredSessionId!))!;
      await observeSessionModel(sess.id, convId, 'neon', t0, 'high');
      return sess;
    }

    // 1. Missing/unflushed user_message row for turnId -> MUST fail CLOSED (no silence repair!)
    // Also seed a user_message belonging strictly to a DIFFERENT turnId (without messageId) so we verify turnId isolation too!
    const convMissingUser = 'a102000000000001';
    const sessMissingUser = await mintPrime(convMissingUser, 101, 'doc-miss-101');
    await appendEvent(sessMissingUser.id, {
      kind: 'user_message',
      source: 'extension',
      time: t0 - 500,
      conversationId: convMissingUser,
      turnId: 'turn-earlier-only',
      inputId: 'in-earlier-only',
      automatic: true,
      message: { text: 'Earlier turn app prompt', chars: 23, truncated: false }
    });
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convMissingUser,
        provider: 'gemini',
        events: [
          { kind: 'turn_start', turnId: 'turn-missing-row', time: t0 },
          {
            kind: 'assistant_message',
            messageId: 'a-missing-row',
            turnId: 'turn-missing-row',
            text: '... Reconnecting',
            state: 'streaming',
            activeNow: true,
            reconnecting: true,
            time: t0 + 100
          }
        ]
      },
      headersA
    )).status).toBe(200);
    expect(await readUserMessageForTurn(sessMissingUser.id, convMissingUser, 'turn-missing-row')).toBeNull();

    // 2. user_message belonging to a DIFFERENT conversationId (even with matching turnId!) -> MUST fail CLOSED
    const convWrongConv = 'a102000000000002';
    const sessWrongConv = await mintPrime(convWrongConv, 102, 'doc-wrongconv-102');
    await upsertMessageEvent(sessWrongConv.id, {
      kind: 'user_message',
      source: 'extension',
      time: t0 - 200,
      conversationId: 'aaaa999900001111', // different conversationId!
      messageId: 'u-foreign-conv-msg',
      turnId: 'turn-wrong-conv',
      inputId: 'in-foreign-conv',
      automatic: true,
      message: { text: 'Foreign conversation prompt', chars: 27, truncated: false }
    });
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convWrongConv,
        provider: 'gemini',
        events: [
          { kind: 'turn_start', turnId: 'turn-wrong-conv', questionId: 'u-foreign-conv-msg', time: t0 },
          {
            kind: 'assistant_message',
            messageId: 'a-wrong-conv',
            turnId: 'turn-wrong-conv',
            text: '... Reconnecting',
            state: 'streaming',
            activeNow: true,
            reconnecting: true,
            time: t0 + 100
          }
        ]
      },
      headersA
    )).status).toBe(200);
    expect(await readUserMessageForTurn(sessWrongConv.id, convWrongConv, 'turn-wrong-conv')).toBeNull();

    // 3. Manual user follow-up turn in a previously app-leased Prime chat (with reconnecting: true) -> MUST fail CLOSED
    const convManualPrime = 'a102000000000003';
    await mintPrime(convManualPrime, 103, 'doc-manprime-103');
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convManualPrime,
        provider: 'gemini',
        events: [
          {
            kind: 'user_message',
            messageId: 'u-manual-prime-2',
            text: 'Quick manual question from user.',
            authoredNow: true,
            time: t0 - 50
          },
          { kind: 'turn_start', turnId: 'turn-manual-prime-2', questionId: 'u-manual-prime-2', time: t0 },
          {
            kind: 'assistant_message',
            messageId: 'a-manual-prime-2',
            turnId: 'turn-manual-prime-2',
            text: '... Reconnecting',
            state: 'streaming',
            activeNow: true,
            reconnecting: true,
            time: t0 + 100
          }
        ]
      },
      headersA
    )).status).toBe(200);

    // 4. Manual user turn typed inside an ACTIVE Gemini worker tab -> MUST fail CLOSED!
    const primeForWorker = 'a102000000000004';
    const convWorkerManual = 'a102000000000005';
    const spawned = spawnAgents({
      workers: [{ task: 'Audit module X', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }],
      caller: { conversationId: primeForWorker }
    });
    expect(bindConversation(spawned.created[0]!.id, convWorkerManual, spawned.runId)).toBe(true);
    const sessWorkerManual = await createSession({ conversationId: convWorkerManual, provider: 'gemini', title: 'Gemini Worker' });
    await setSessionGeminiSlot(sessWorkerManual.id, convWorkerManual, slotA.slotId);
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convWorkerManual,
        provider: 'gemini',
        events: [
          {
            kind: 'user_message',
            messageId: 'u-worker-manual-1',
            text: 'Manual human chat inside worker tab, not bootstrap.',
            authoredNow: true,
            time: t0 - 50
          },
          { kind: 'turn_start', turnId: 'turn-worker-manual-1', questionId: 'u-worker-manual-1', time: t0 },
          {
            kind: 'assistant_message',
            messageId: 'a-worker-manual-1',
            turnId: 'turn-worker-manual-1',
            text: '... Reconnecting',
            state: 'streaming',
            activeNow: true,
            reconnecting: true,
            time: t0 + 100
          }
        ]
      },
      headersA
    )).status).toBe(200);

    // 5. Positive case A: App-delivered inputId turn with reconnecting: true on valid Prime lease -> DOES recover!
    const convPosInput = 'a102000000000006';
    const sessPosInput = await mintPrime(convPosInput, 106, 'doc-pos-inp-106');
    await upsertMessageEvent(sessPosInput.id, {
      kind: 'user_message',
      source: 'extension',
      time: t0 - 20,
      conversationId: convPosInput,
      messageId: 'u-pos-input-1',
      turnId: 'turn-pos-input-1',
      inputId: 'in-pos-input-1',
      automatic: true,
      message: { text: 'App-delivered prompt', chars: 20, truncated: false }
    });
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convPosInput,
        provider: 'gemini',
        events: [
          { kind: 'turn_start', turnId: 'turn-pos-input-1', questionId: 'u-pos-input-1', time: t0 },
          {
            kind: 'assistant_message',
            messageId: 'a-pos-input-1',
            turnId: 'turn-pos-input-1',
            text: '... Reconnecting',
            state: 'streaming',
            activeNow: true,
            reconnecting: true,
            time: t0 + 100
          }
        ]
      },
      headersA
    )).status).toBe(200);

    // 6. Positive case B: leased Prime cos-mcp-result continuation with questionId (readUserMessageForTurn sees mcpResult: true) -> DOES recover!
    const convPosMcp = 'a102000000000007';
    const sessPosMcp = await mintPrime(convPosMcp, 107, 'doc-pos-107');
    await setGoalSwitchNow(convPosMcp, 'loop', true, true);
    await recordToolCall({
      tool: 'read',
      requestId: 'req-az-p102-1',
      args: { paths: ['AGENTS.md'] },
      content: [{ type: 'text', text: 'rules' }],
      outcome: 'ok',
      durationMs: 3,
      startedAt: t0 - 3_000,
      conversationId: convPosMcp,
      sessionId: sessPosMcp.id,
      evidence: emptyEvidence()
    });
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convPosMcp,
        provider: 'gemini',
        events: [
          {
            kind: 'user_message',
            messageId: 'u-pos-mcp-cont',
            text: '```cos-mcp-result\n{"ok":true}\n```',
            authoredNow: true,
            mcpResult: true,
            time: t0 - 20
          },
          { kind: 'turn_start', turnId: 'turn-pos-mcp-cont', questionId: 'u-pos-mcp-cont', time: t0 },
          {
            kind: 'assistant_message',
            messageId: 'a-pos-mcp-cont',
            turnId: 'turn-pos-mcp-cont',
            text: 'Continuing after tool result...',
            state: 'streaming',
            activeNow: true,
            time: t0 + 100
          }
        ]
      },
      headersA
    )).status).toBe(200);
    const readBackMcp = await readUserMessageForTurn(sessPosMcp.id, convPosMcp, 'turn-pos-mcp-cont');
    expect(readBackMcp?.mcpResult).toBe(true);
    expect(await turnInActiveMcpChain(sessPosMcp.id, convPosMcp, 'turn-pos-mcp-cont')).toBe(true);

    // Advance past silence window and sweep!
    const tAfter = t0 + Math.max(CHAT_SILENCE_MS, DELIBERATE_SILENCE_MS) + 5_000;
    vi.setSystemTime(tAfter);
    await sweepStaleSwarm(tAfter);

    const status = await httpJson(`${base}/status`, 'GET', undefined, headersA);
    const repairs: any[] = status.body?.repairs ?? [];
    // Negatives: ZERO silence repairs
    expect(repairs.find((r) => r.conversationId === convMissingUser)).toBeUndefined();
    expect(repairs.find((r) => r.conversationId === convWrongConv)).toBeUndefined();
    expect(repairs.find((r) => r.conversationId === convManualPrime)).toBeUndefined();
    expect(repairs.find((r) => r.conversationId === convWorkerManual)).toBeUndefined();
    // Positives: BOTH recovered
    expect(repairs.find((r) => r.conversationId === convPosInput)).toMatchObject({
      conversationId: convPosInput,
      reason: 'silence',
      provider: 'gemini'
    });
    expect(repairs.find((r) => r.conversationId === convPosMcp)).toMatchObject({
      conversationId: convPosMcp,
      reason: 'silence',
      provider: 'gemini'
    });

    // 7. Revoked Prime slot (`revokeGeminiEnrollment` purges `geminiPrimeLeases`) -> MUST return false (no silence repair!)
    const convRevoked = 'a102000000000008';
    const sessRevoked = await mintPrime(convRevoked, 108, 'doc-rev-108');
    await upsertMessageEvent(sessRevoked.id, {
      kind: 'user_message',
      source: 'extension',
      time: tAfter + 50,
      conversationId: convRevoked,
      messageId: 'u-rev-prime-1',
      turnId: 'turn-rev-prime-1',
      inputId: 'in-rev-prime-1',
      automatic: true,
      message: { text: 'App prompt before revoke', chars: 24, truncated: false }
    });
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convRevoked,
        provider: 'gemini',
        events: [
          { kind: 'turn_start', turnId: 'turn-rev-prime-1', questionId: 'u-rev-prime-1', time: tAfter + 100 },
          {
            kind: 'assistant_message',
            messageId: 'a-rev-prime-1',
            turnId: 'turn-rev-prime-1',
            text: '... Reconnecting',
            state: 'streaming',
            activeNow: true,
            reconnecting: true,
            time: tAfter + 200
          }
        ]
      },
      headersA
    )).status).toBe(200);

    // Revoke Slot A BEFORE silence sweep -> purges geminiPrimeLeases!
    await revokeGeminiEnrollment(slotA.slotId);
    const tAfterRevoke = tAfter + 200 + Math.max(CHAT_SILENCE_MS, DELIBERATE_SILENCE_MS) + 5_000;
    vi.setSystemTime(tAfterRevoke);
    await sweepStaleSwarm(tAfterRevoke);

    // Even if a replacement slot is enrolled, convRevoked NEVER earned a silence repair!
    const slotFresh = await enrollGeminiSlot(dir, SLOT_A, 'pro', 'PRO Fresh', true);
    const statusAfterRev = await httpJson(`${base}/status`, 'GET', undefined, {
      origin: EXTENSION_ORIGIN,
      'x-extension-host': 'browser',
      'x-extension-version': APP_VERSION,
      'x-extension-protocol': String(BRIDGE_PROTOCOL),
      'x-extension-browser': slotFresh.browserId,
      authorization: headersA.authorization,
      'x-extension-gemini-proof': slotFresh.proof
    });
    expect((statusAfterRev.body?.repairs ?? []).find((r: any) => r.conversationId === convRevoked)).toBeUndefined();
  });

  it('turnInActiveMcpChain fails closed without questionId on fresh manual turn after cos-mcp-result, and deliveredQuestionInWorkingChat isolates synthetic messageId collisions by conversationId', async () => {
    dir = await initTempRuntime('gf-az-p102-store-');
    const now = Date.now();

    // (a) turnInActiveMcpChain without questionId on a fresh manual turn right after a cos-mcp-result -> FALSE
    const convMcp = 'a102000000000021';
    const sessMcp = await createSession({ conversationId: convMcp, provider: 'gemini', title: 'Chain Fence' });
    await recordToolCall({
      tool: 'read',
      requestId: 'req-chain-fence-1',
      args: { paths: ['package.json'] },
      content: [{ type: 'text', text: '{}' }],
      outcome: 'ok',
      durationMs: 2,
      startedAt: now - 4_000,
      conversationId: convMcp,
      sessionId: sessMcp.id,
      evidence: emptyEvidence()
    });
    await appendEvent(sessMcp.id, {
      time: now - 3_000,
      source: 'extension',
      kind: 'user_message',
      conversationId: convMcp,
      turnId: 'turn-mcp-1',
      messageId: 'u-mcp-res-1',
      mcpResult: true,
      message: { text: '```cos-mcp-result\n{"ok":true}\n```', chars: 33, truncated: false }
    });
    await appendEvent(sessMcp.id, {
      time: now - 2_900,
      source: 'extension',
      kind: 'turn_start',
      turnId: 'turn-mcp-1'
    });
    expect(await turnInActiveMcpChain(sessMcp.id, convMcp, 'turn-mcp-1')).toBe(true);

    // Fresh manual turn right after cos-mcp-result, WITHOUT questionId on timelineTurns (turnId not bound to any questionId)!
    await appendEvent(sessMcp.id, {
      time: now - 1_000,
      source: 'extension',
      kind: 'user_message',
      conversationId: convMcp,
      turnId: 'turn-manual-no-qid',
      message: { text: 'Manual follow-up question right after MCP result', chars: 48, truncated: false }
    });
    expect(await turnInActiveMcpChain(sessMcp.id, convMcp, 'turn-manual-no-qid')).toBe(false);

    // Orphan turn without questionId AND without user_message right after cos-mcp-result -> also FALSE!
    expect(await turnInActiveMcpChain(sessMcp.id, convMcp, 'turn-orphan-no-qid')).toBe(false);

    // (b) deliveredQuestionInWorkingChat with synthetic messageId collision across two conversations in one session
    const convOne = 'a102000000000031';
    const convTwo = 'a102000000000032';
    const convThree = 'a102000000000033';
    const sessCollide = await createSession({ conversationId: convOne, provider: 'gemini', title: 'Synthetic ID Collision' });
    // Conv 1: injected app message with synthetic messageId 'u-0' + attributed MCP call
    await appendEvent(sessCollide.id, {
      time: now - 5_000,
      source: 'extension',
      kind: 'user_message',
      conversationId: convOne,
      turnId: 'turn-c1',
      messageId: 'u-0',
      inputId: 'in-conv-one',
      message: { text: 'Injected prompt in Conv 1', chars: 25, truncated: false }
    });
    await appendEvent(sessCollide.id, {
      time: now - 4_900,
      source: 'extension',
      kind: 'turn_start',
      turnId: 'turn-c1'
    });
    await recordToolCall({
      tool: 'read',
      requestId: 'req-conv-one',
      args: { paths: ['a.ts'] },
      content: [{ type: 'text', text: 'a' }],
      outcome: 'ok',
      durationMs: 2,
      startedAt: now - 4_500,
      conversationId: convOne,
      sessionId: sessCollide.id,
      evidence: emptyEvidence()
    });

    // Conv 2 (same session): attributed MCP call + MANUAL user message colliding on synthetic messageId 'u-0'!
    await appendEvent(sessCollide.id, {
      time: now - 3_000,
      source: 'extension',
      kind: 'session_start',
      conversationId: convTwo,
      title: 'Conv 2'
    });
    await recordToolCall({
      tool: 'read',
      requestId: 'req-conv-two',
      args: { paths: ['b.ts'] },
      content: [{ type: 'text', text: 'b' }],
      outcome: 'ok',
      durationMs: 2,
      startedAt: now - 2_800,
      conversationId: convTwo,
      sessionId: sessCollide.id,
      evidence: emptyEvidence()
    });
    await appendEvent(sessCollide.id, {
      time: now - 2_000,
      source: 'extension',
      kind: 'user_message',
      conversationId: convTwo,
      turnId: 'turn-c2-manual',
      messageId: 'u-0', // SAME synthetic messageId, but MANUAL in convTwo!
      message: { text: 'Manual prompt in Conv 2', chars: 23, truncated: false }
    });
    await appendEvent(sessCollide.id, {
      time: now - 1_900,
      source: 'extension',
      kind: 'turn_start',
      turnId: 'turn-c2-manual'
    });

    // Conv 3 (same session): turn referencing colliding 'u-0' with NO user_message in Conv 3
    await appendEvent(sessCollide.id, {
      time: now - 1_000,
      source: 'extension',
      kind: 'session_start',
      conversationId: convThree,
      title: 'Conv 3'
    });
    await recordToolCall({
      tool: 'read',
      requestId: 'req-conv-three',
      args: { paths: ['c.ts'] },
      content: [{ type: 'text', text: 'c' }],
      outcome: 'ok',
      durationMs: 2,
      startedAt: now - 900,
      conversationId: convThree,
      sessionId: sessCollide.id,
      evidence: emptyEvidence()
    });
    await appendEvent(sessCollide.id, {
      time: now - 800,
      source: 'extension',
      kind: 'turn_start',
      turnId: 'turn-c3-orphan'
    });

    // Conv 1 (true injected owner) -> TRUE
    expect(await deliveredQuestionInWorkingChat(sessCollide.id, convOne, 'turn-c1')).toBe(true);
    // Conv 2 (manual colliding 'u-0') -> FALSE!
    expect(await deliveredQuestionInWorkingChat(sessCollide.id, convTwo, 'turn-c2-manual')).toBe(false);
    // Conv 3 (no user_message in convThree, cannot borrow Conv 1's 'u-0') -> FALSE!
    expect(await deliveredQuestionInWorkingChat(sessCollide.id, convThree, 'turn-c3-orphan')).toBe(false);
  });
});

// ============================================================================
// 3. P1-03 — End-to-End Multi-Account Isolation (Slot A vs Slot B)
// ============================================================================

describe('P1-03: End-to-End Multi-Account Isolation (Slot A vs Slot B)', () => {
  let dir: string | null = null;

  afterEach(async () => {
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('rejects Slot B with ZERO state mutation across /events, /closed, /activity, /activity/detail, /goal/*, /compact, /input/*, /repairs/claim, unbound repair fail-closed, geminiStopPermitted, and maybeStampSessionGeminiSlot', async () => {
    dir = await initTempRuntime('gf-az-p103-iso-');
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'templates', loopBackend: 'chatgpt' },
      multiAgent: { ...getConfig().multiAgent, enabled: true, recoverAgentTabs: true }
    });
    const { base, slot: slotA, headers: headersA, headersFor } = await startPairedBridge(dir, SLOT_A, 'pro');
    const slotB = await enrollGeminiSlot(dir, SLOT_B, 'pro', 'PRO Beta', false);
    const headersB = headersFor(slotB);

    const convA = 'a103000000000001';
    const sessionA = await createSession({ conversationId: convA, provider: 'gemini', title: 'Slot A Prime' });
    await setSessionGeminiSlot(sessionA.id, convA, slotA.slotId);
    await setGoalObjectiveNow(convA, 'Slot A private objective');
    await setGoalSwitchNow(convA, 'goal', true, true);

    // Start an active swarm on Slot A's Prime conversation
    const swarmA = spawnAgents({
      workers: [{ task: 'Slot A worker task', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }],
      caller: { conversationId: convA }
    });
    expect(swarmRunning(swarmA.runId)).toBe(true);

    // Record tool call + active turn + final assistant reply on Slot A so /activity, /activity/detail, /goal/* are live
    await recordToolCall({
      tool: 'read',
      requestId: 'req-slot-a-1',
      args: { paths: ['secret-a.ts'] },
      content: [{ type: 'text', text: 'SECRET_SLOT_A_DATA' }],
      outcome: 'ok',
      durationMs: 5,
      startedAt: Date.now() - 3_000,
      conversationId: convA,
      sessionId: sessionA.id,
      evidence: emptyEvidence()
    });
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convA,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: 'u-a-1', text: 'Slot A prompt', authoredNow: true, time: Date.now() - 2_000 },
          { kind: 'turn_start', turnId: 't-a-1', questionId: 'u-a-1', time: Date.now() - 1_500 },
          { kind: 'assistant_message', messageId: 'a-a-1', turnId: 't-a-1', text: 'Slot A reply.\n[[COS_GOAL:CONTINUE]]', state: 'final', time: Date.now() - 1_000 },
          { kind: 'turn_end', turnId: 't-a-1', outcome: 'completed', time: Date.now() - 900 }
        ]
      },
      headersA
    )).status).toBe(200);

    // Hydrate /activity as Slot A to get valid detailRevision and recorded callId
    const actA0 = await httpJson(`${base}/activity?conversationId=${convA}&since=0`, 'GET', undefined, headersA);
    expect(actA0.status).toBe(200);
    expect(actA0.body.sessionId).toBe(sessionA.id);
    const detailRev = (actA0.body.detailRevision as number) || 1;
    const toolCallId = (actA0.body.entries?.[0]?.callId as string) || 'call-slot-a-secret-1';

    // Seed a ready Goal draft on Slot A
    const draftA = startGoalDraft({
      conversationId: convA,
      sessionId: sessionA.id,
      turnId: 't-a-1',
      clientId: '91',
      source: { tab: 91, documentId: 'doc-a-91', navigationEpoch: 1, browserId: slotA.browserId, slotId: slotA.slotId }
    });
    await vi.waitFor(() => expect(goalViewFor(convA, '91')?.stage).toBe('ready'), { timeout: 3_000 });
    const eventsBefore = (await getSession(sessionA.id))!.events;

    // --- (1) POST /events from Slot B -> 403, ZERO event append, ZERO goal reply, ZERO slot overwrite ---
    const evB = await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convA,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: 'u-b-inject', text: 'Slot B injection', authoredNow: true, time: Date.now() }
        ]
      },
      headersB
    );
    expect(evB.status).toBe(403);
    expect(evB.body.error).toBe('gemini_slot_mismatch');
    expect((await getSession(sessionA.id))!.events).toBe(eventsBefore);
    expect((await getSession(sessionA.id))!.geminiSlotId).toBe(slotA.slotId);
    expect((await getSession(sessionA.id))!.geminiConversationSlots?.[convA]).toBe(slotA.slotId);

    // --- (2) POST /closed from Slot B (manual & non-manual) -> 403, swarm STILL RUNNING, session NOT closed ---
    for (const manual of [true, false]) {
      const closedB = await httpJson(
        `${base}/closed`,
        'POST',
        { conversationId: convA, provider: 'gemini', manual },
        headersB
      );
      expect(closedB.status).toBe(403);
      expect(closedB.body.error).toBe('gemini_slot_mismatch');
    }
    expect(swarmRunning(swarmA.runId)).toBe(true);
    expect((await getSession(sessionA.id))!.endedAt).toBeNull();

    // --- (3) GET /activity & POST /activity/detail from Slot B -> 403, ZERO data leak & ZERO approval/fiber mutation ---
    const actB = await httpJson(
      `${base}/activity?conversationId=${convA}&since=0&approval=1&fiber=bad&generating=0`,
      'GET',
      undefined,
      headersB
    );
    expect(actB.status).toBe(403);
    expect(actB.body.error).toBe('gemini_slot_mismatch');
    expect(actB.body.entries).toBeUndefined();
    expect(actB.body.goal).toBeUndefined();

    const detailB = await httpJson(
      `${base}/activity/detail`,
      'POST',
      { conversationId: convA, callId: toolCallId, detailRevision: detailRev || 1 },
      headersB
    );
    expect(detailB.status).toBe(403);
    expect(detailB.body).toMatchObject({ ok: false, error: 'gemini_slot_mismatch' });
    expect(detailB.body.result).toBeUndefined();
    expect((await getSession(sessionA.id))?.approvalWaitingAt ?? null).toBeNull();

    // --- (4) POST /goal/draft, /goal/objective, /goal/ack from Slot B -> ALL 403, ZERO mutation ---
    const goalDraftB = await httpJson(
      `${base}/goal/draft`,
      'POST',
      { conversationId: convA, turnId: 't-a-1', clientId: '99', provider: 'gemini' },
      headersB
    );
    expect(goalDraftB.status).toBe(403);
    expect(goalDraftB.body.error).toBe('gemini_slot_mismatch');

    const goalObjB = await httpJson(
      `${base}/goal/objective`,
      'POST',
      { conversationId: convA, text: 'HIJACKED OBJECTIVE', mode: 'loop', provider: 'gemini' },
      headersB
    );
    expect(goalObjB.status).toBe(403);
    expect(goalObjB.body.error).toBe('gemini_slot_mismatch');
    expect(goalObjectiveFor(convA)).toBe('Slot A private objective');

    const goalAckB = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convA,
        token: draftA.token,
        clientId: '91',
        sent: true,
        provider: 'gemini',
        messageId: 'u-b-hijack',
        sentAt: Date.now(),
        source: { tab: 91, documentId: 'doc-a-91', navigationEpoch: 1 }
      },
      headersB
    );
    expect(goalAckB.status).toBe(403);
    expect(goalAckB.body).toMatchObject({ acknowledged: false, error: 'gemini_slot_mismatch' });
    expect(goalDraftOwner(convA)?.acknowledged).toBe(false);

    // --- (5) POST /compact from Slot B -> ALL sub-actions rejected (403) with ZERO mutation to Slot A's continuation ---
    await compactSession(sessionA.id);
    const contA = continuationForSession(sessionA.id);
    expect(contA).toBeTruthy();
    const stA = await httpJson(`${base}/status`, 'GET', undefined, headersA);
    const resumeCmdIdA = (stA.body.placement?.id ?? (stA.body.commandIds ?? []).at(-1)) as string;
    expect(resumeCmdIdA).toBeTruthy();

    const compactPayloads: Array<{ name: string; body: Record<string, unknown> }> = [
      { name: 'sourceAttempt', body: { conversationId: convA, token: contA!.token, sourceAttempt: true } },
      { name: 'sourceDispatch', body: { conversationId: convA, token: contA!.token, sourceDispatch: true } },
      { name: 'sourceLost', body: { conversationId: convA, token: contA!.token, sourceLost: true } },
      { name: 'sourceDeferred', body: { conversationId: convA, token: contA!.token, sourceDeferred: true } },
      { name: 'sourceUndelivered', body: { conversationId: convA, token: contA!.token, sourceUndelivered: true } },
      { name: 'sourceMessageId', body: { conversationId: convA, token: contA!.token, sourceMessageId: 'u-b-src' } },
      { name: 'destinationAttempt', body: { token: contA!.token, commandId: resumeCmdIdA, destinationAttempt: true } },
      { name: 'destinationDispatch', body: { token: contA!.token, commandId: resumeCmdIdA, destinationDispatch: true } },
      { name: 'destinationLost', body: { token: contA!.token, commandId: resumeCmdIdA, destinationLost: true } },
      { name: 'destinationMessageId', body: { conversationId: 'a103000000000099', token: contA!.token, destinationMessageId: 'u-b-dst' } },
      { name: 'cancel', body: { conversationId: convA, cancel: true } },
      { name: 'ticket', body: { conversationId: convA, ticket: true } },
      { name: 'summary', body: { conversationId: convA, token: contA!.token, summary: 'Hijacked summary' } },
      { name: 'open', body: { conversationId: convA } }
    ];
    for (const item of compactPayloads) {
      const res = await httpJson(`${base}/compact`, 'POST', item.body, headersB);
      expect([403, 409], `/compact ${item.name} must refuse Slot B with 403/409`).toContain(res.status);
      expect(res.body.error).toBe('gemini_slot_mismatch');
    }
    // Continuation on Slot A stays completely intact!
    expect(continuationForSession(sessionA.id)?.token).toBe(contA!.token);
    expect(continuationForSession(sessionA.id)?.state).toBe(contA!.state);

    // --- (6) POST /input/claim & /input/ack from Slot B + revocation during claim (NEVER falls back to selectedSlot!) ---
    const convInputA = 'a103000000000002';
    const sessInputA = await createSession({ conversationId: convInputA, provider: 'gemini', title: 'Slot A Input' });
    await setSessionGeminiSlot(sessInputA.id, convInputA, slotA.slotId);
    const inputIdA = randomUUID();
    await enqueueInput({
      id: inputIdA,
      sessionId: sessInputA.id,
      provider: 'gemini',
      text: 'Slot A queued input',
      mode: 'auto',
      dueAt: Date.now() - 1_000,
      model: 'neon',
      reasoningEffort: 'high'
    });
    // Slot B cannot claim Slot A's input
    const claimB = await httpJson(
      `${base}/input/claim`,
      'POST',
      {
        id: inputIdA,
        owner: '55:doc-b-55:0',
        conversationId: convInputA,
        requiresAuthorization: true,
        provider: 'gemini',
        source: { tab: 55, documentId: 'doc-b-55', navigationEpoch: 0 }
      },
      headersB
    );
    expect(claimB.status).toBe(200);
    expect(claimB.body.input).toBeNull();
    expect((await listInputs()).find((r) => r.id === inputIdA)?.state).toBe('queued');

    // Slot A claims -> Slot B tries /input/ack using Slot A's owner -> 403, row stays 'browser'
    const ownerA = '56:doc-a-56:0';
    const claimA = await httpJson(
      `${base}/input/claim`,
      'POST',
      {
        id: inputIdA,
        owner: ownerA,
        conversationId: convInputA,
        requiresAuthorization: true,
        provider: 'gemini',
        source: { tab: 56, documentId: 'doc-a-56', navigationEpoch: 0 }
      },
      headersA
    );
    expect(claimA.body.input?.id).toBe(inputIdA);
    const ackB = await httpJson(
      `${base}/input/ack`,
      'POST',
      {
        id: inputIdA,
        owner: ownerA,
        conversationId: convInputA,
        messageId: 'u-b-ack',
        provider: 'gemini',
        source: { tab: 56, documentId: 'doc-a-56', navigationEpoch: 0 }
      },
      headersB
    );
    expect(ackB.status).toBe(403);
    expect(ackB.body.error).toBe('gemini_slot_mismatch');
    expect((await listInputs()).find((r) => r.id === inputIdA)?.state).toBe('browser');

    // Revocation DURING /input/claim (even when Slot B is selectedSlot!) -> MUST return { input: null }!
    const convInputRevA = 'a103000000000012';
    const sessInputRevA = await createSession({ conversationId: convInputRevA, provider: 'gemini', title: 'Slot A Input Revoke' });
    await setSessionGeminiSlot(sessInputRevA.id, convInputRevA, slotA.slotId);
    const inputRevClaimId = randomUUID();
    await enqueueInput({
      id: inputRevClaimId,
      sessionId: sessInputRevA.id,
      provider: 'gemini',
      text: 'Revoke during claim',
      mode: 'auto',
      dueAt: Date.now() - 1_000,
      model: 'neon',
      reasoningEffort: 'high'
    });
    mainGeminiBrowserOwner.selectSlot(slotB.slotId); // selectedSlot is Slot B!
    const origAuth = mainGeminiBrowserOwner.authenticatedSlot.bind(mainGeminiBrowserOwner);
    let claimAuthCount = 0;
    const claimRevSpy = vi.spyOn(mainGeminiBrowserOwner, 'authenticatedSlot').mockImplementation((ev, now) => {
      const res = origAuth(ev, now);
      claimAuthCount += 1;
      if (claimAuthCount === 1 && res?.slotId === slotA.slotId) {
        mainGeminiBrowserOwner.revoke(slotA.slotId);
      }
      return res;
    });
    const revClaimRes = await httpJson(
      `${base}/input/claim`,
      'POST',
      {
        id: inputRevClaimId,
        owner: '57:doc-a-57:0',
        conversationId: convInputRevA,
        requiresAuthorization: true,
        provider: 'gemini',
        source: { tab: 57, documentId: 'doc-a-57', navigationEpoch: 0 }
      },
      headersA
    );
    claimRevSpy.mockRestore();
    expect(revClaimRes.status).toBe(200);
    expect(revClaimRes.body.input).toBeNull();
    expect((await listInputs()).find((r) => r.id === inputRevClaimId)?.state).toBe('queued');

    // Re-enroll Slot A and select it for remaining checks
    const slotA2 = await enrollGeminiSlot(dir, SLOT_A, 'pro', 'PRO Alpha Re', true);
    const headersA2 = headersFor(slotA2);

    // --- (7) POST /repairs/claim: Slot B rejected AND mid-flight revocation before commit NEVER claims! ---
    const convRepA = 'a103000000000003';
    const sessRepA = await createSession({ conversationId: convRepA, provider: 'gemini', title: 'Slot A Repair' });
    await setSessionGeminiSlot(sessRepA.id, convRepA, slotA2.slotId);
    await recordToolCall({
      tool: 'read',
      requestId: 'req-rep-a',
      args: { paths: ['README.md'] },
      content: [{ type: 'text', text: 'ok' }],
      outcome: 'ok',
      durationMs: 2,
      startedAt: Date.now() - 1_000,
      conversationId: convRepA,
      sessionId: sessRepA.id,
      evidence: emptyEvidence()
    });
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convRepA,
        provider: 'gemini',
        events: [
          { kind: 'turn_start', turnId: 't-rep-a', time: Date.now() },
          { kind: 'assistant_message', messageId: 'a-rep-a', turnId: 't-rep-a', text: 'Working', state: 'streaming', activeNow: true, time: Date.now() + 10 }
        ]
      },
      headersA2
    )).status).toBe(200);
    expect((await httpJson(`${base}/closed`, 'POST', { conversationId: convRepA, manual: false }, headersA2)).status).toBe(200);

    const statusRepA = await httpJson(`${base}/status`, 'GET', undefined, headersA2);
    const repairTokenA = (statusRepA.body.repairs ?? []).find((r: any) => r.conversationId === convRepA)?.token as string;
    expect(repairTokenA).toBeTruthy();

    // Slot B cannot claim Slot A's repair
    const repClaimB = await httpJson(`${base}/repairs/claim`, 'POST', { token: repairTokenA }, headersB);
    expect(repClaimB.status).toBe(200);
    expect(repClaimB.body).toEqual({ allowed: false });

    // Revocation before commit in /repairs/claim -> MUST return { allowed: false } and leave repair unclaimed!
    let repAuthCalls = 0;
    const repRevSpy = vi.spyOn(mainGeminiBrowserOwner, 'authenticatedSlot').mockImplementation((ev, now) => {
      const res = origAuth(ev, now);
      repAuthCalls += 1;
      if (repAuthCalls === 1 && res?.slotId === slotA2.slotId) {
        mainGeminiBrowserOwner.revoke(slotA2.slotId);
      }
      return res;
    });
    const repClaimRevoked = await httpJson(`${base}/repairs/claim`, 'POST', { token: repairTokenA }, headersA2);
    repRevSpy.mockRestore();
    expect(repClaimRevoked.status).toBe(200);
    expect(repClaimRevoked.body).toEqual({ allowed: false });

    // Re-enroll Slot A -> repair was NOT claimed by the revoked attempt, so Slot A CAN claim it now!
    const slotA3 = await enrollGeminiSlot(dir, SLOT_A, 'pro', 'PRO Alpha 3', true);
    const headersA3 = headersFor(slotA3);
    const repClaimOk = await httpJson(`${base}/repairs/claim`, 'POST', { token: repairTokenA }, headersA3);
    expect(repClaimOk.status).toBe(200);
    expect(repClaimOk.body).toEqual({ allowed: true });

    // --- (8) geminiStopPermitted: Slot B holding/reporting tab CANNOT bypass Slot A ownership! ---
    const convStopA = 'a103000000000004';
    const sessStopA = await createSession({ conversationId: convStopA, provider: 'gemini', title: 'Slot A Stop' });
    await setSessionGeminiSlot(sessStopA.id, convStopA, slotA3.slotId);
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convStopA,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: 'u-stop-a', text: 'Long run', authoredNow: true, time: Date.now() - 500 },
          { kind: 'turn_start', turnId: 't-stop-a', questionId: 'u-stop-a', time: Date.now() - 400 },
          { kind: 'assistant_message', messageId: 'a-stop-a', turnId: 't-stop-a', text: 'Streaming...', state: 'streaming', activeNow: true, time: Date.now() - 200 }
        ]
      },
      headersA3
    )).status).toBe(200);
    await stopSessionTurn(sessStopA.id, 't-stop-a', { from: 'test' });

    // Slot B reports holding convStopA tab in POST /status -> MUST NOT receive stopTurns for convStopA!
    const statusStopB = await httpJson(
      `${base}/status`,
      'POST',
      { openConversations: [convStopA] },
      headersB
    );
    expect(statusStopB.status).toBe(200);
    expect((statusStopB.body.stopTurns ?? []).filter((s: any) => s.conversationId === convStopA)).toHaveLength(0);

    // Release Slot B's tab claim and report from Slot A -> Slot A DOES receive the stop command!
    await httpJson(`${base}/status`, 'POST', { openConversations: [] }, headersB);
    const statusStopA = await httpJson(
      `${base}/status`,
      'POST',
      { openConversations: [convStopA] },
      headersA3
    );
    const stopForA = (statusStopA.body.stopTurns ?? []).find((s: any) => s.conversationId === convStopA);
    expect(stopForA).toMatchObject({ provider: 'gemini', conversationId: convStopA, turnId: 't-stop-a' });

    // Even knowing stopForA.id, Slot B attempting /commands/redeem gets 409 gemini_main_browser_not_enrolled!
    const redeemStopB = await httpJson(
      `${base}/commands/redeem`,
      'POST',
      {
        id: stopForA.id,
        client: 'client-stop-b',
        provider: 'gemini',
        conversationId: convStopA,
        source: { tab: 99, documentId: 'doc-stop-b', navigationEpoch: 0 }
      },
      headersB
    );
    expect(redeemStopB.status).toBe(409);
    expect(redeemStopB.body.error).toBe('gemini_main_browser_not_enrolled');

    // --- (9) maybeStampSessionGeminiSlot protects BOTH geminiConversationSlots[conv] AND session.geminiSlotId ---
    const convLegacySlot = 'a103000000000005';
    const sessLegacySlot = await createSession({ conversationId: convLegacySlot, provider: 'gemini', title: 'Legacy Slot Only' });
    // Stamp ONLY session.geminiSlotId (conversationId: null -> geminiConversationSlots undefined)
    await setSessionGeminiSlot(sessLegacySlot.id, null, slotA3.slotId);
    const beforeLegacy = await getSession(sessLegacySlot.id);
    expect(beforeLegacy?.geminiSlotId).toBe(slotA3.slotId);
    expect(beforeLegacy?.geminiConversationSlots).toBeUndefined();

    // Foreign valid Slot B hitting /events is rejected and NEVER overwrites session.geminiSlotId or geminiConversationSlots!
    const legacyEvB = await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convLegacySlot,
        provider: 'gemini',
        events: [{ kind: 'user_message', messageId: 'u-leg-b', text: 'Attempt overwrite', authoredNow: true, time: Date.now() }]
      },
      headersB
    );
    expect(legacyEvB.status).toBe(403);
    const afterLegacy = await getSession(sessLegacySlot.id);
    expect(afterLegacy?.geminiSlotId).toBe(slotA3.slotId);
    expect(afterLegacy?.geminiConversationSlots?.[convLegacySlot]).toBeUndefined();
  });

  it('unbound Gemini session (no geminiSlotId yet) fails CLOSED for repair handout (NEVER falls back to selectedSlot())', async () => {
    dir = await initTempRuntime('gf-az-p103-unbound-');
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'loop' },
      multiAgent: { ...getConfig().multiAgent, enabled: true, recoverAgentTabs: true }
    });
    mainGeminiBrowserOwner.revoke();
    resetBridgeForTests();
    const port = await startBridge();
    const base = `http://127.0.0.1:${port}`;
    const bootBrowserId = randomUUID().replace(/-/g, '');
    const bootHeaders = {
      origin: EXTENSION_ORIGIN,
      'x-extension-host': 'browser',
      'x-extension-version': APP_VERSION,
      'x-extension-protocol': String(BRIDGE_PROTOCOL),
      'x-extension-browser': bootBrowserId
    };
    const hello = await httpJson(`${base}/hello`, 'GET', undefined, bootHeaders);
    const pair = await httpJson(`${base}/pair`, 'POST', { nonce: hello.body.pairNonce }, bootHeaders);
    const token = pair.body.token as string;
    const preEnrollHeaders = { ...bootHeaders, authorization: `Bearer ${token}` };

    // Create an UNBOUND Gemini session (no slot enrolled yet, so geminiSlotId stays undefined) and queue a no-tab repair
    const convUnbound = 'a103000000000055';
    const sessUnbound = await createSession({ conversationId: convUnbound, provider: 'gemini', title: 'Unbound Gemini' });
    await recordToolCall({
      tool: 'read',
      requestId: 'req-unbound-1',
      args: { paths: ['AGENTS.md'] },
      content: [{ type: 'text', text: 'ok' }],
      outcome: 'ok',
      durationMs: 2,
      startedAt: Date.now() - 1_000,
      conversationId: convUnbound,
      sessionId: sessUnbound.id,
      evidence: emptyEvidence()
    });
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convUnbound,
        provider: 'gemini',
        events: [
          { kind: 'turn_start', turnId: 't-unbound-1', time: Date.now() },
          { kind: 'assistant_message', messageId: 'a-unbound-1', turnId: 't-unbound-1', text: 'Working...', state: 'streaming', activeNow: true, time: Date.now() + 10 }
        ]
      },
      preEnrollHeaders
    )).status).toBe(200);
    expect((await httpJson(`${base}/closed`, 'POST', { conversationId: convUnbound, manual: false }, preEnrollHeaders)).status).toBe(200);
    expect((await getSession(sessUnbound.id))?.geminiSlotId).toBeUndefined();

    // Now enroll & select Slot A -> mainGeminiBrowserOwner.selectedSlot() === SLOT_A!
    const slotA = await enrollGeminiSlot(dir, SLOT_A, 'pro', 'PRO Alpha', true);
    expect(mainGeminiBrowserOwner.selectedSlot()).toBe(SLOT_A);
    const headersA = {
      origin: EXTENSION_ORIGIN,
      'x-extension-host': 'browser',
      'x-extension-version': APP_VERSION,
      'x-extension-protocol': String(BRIDGE_PROTOCOL),
      'x-extension-browser': slotA.browserId,
      authorization: `Bearer ${token}`,
      'x-extension-gemini-proof': slotA.proof
    };

    // Slot A polls /status -> MUST NOT be handed the unbound Gemini session's repair (fails CLOSED, never falls back to selectedSlot())!
    const statusA = await httpJson(`${base}/status`, 'GET', undefined, headersA);
    expect(statusA.status).toBe(200);
    expect((statusA.body.repairs ?? []).find((r: any) => r.conversationId === convUnbound)).toBeUndefined();
  });
});

// ============================================================================
// 4. P2-04 — Exact Worker Completion (`workerFinishedTurnId`)
// ============================================================================

describe('P2-04: Exact Worker Completion (workerFinishedTurnId)', () => {
  let dir: string | null = null;
  let dom: JSDOM | null = null;

  afterEach(async () => {
    dom?.window?.__CLF_CONTENT_RECORDER__?.stop?.();
    dom?.window?.close();
    dom = null;
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('server /activity returns workerFinishedTurnId: null when !live and returns exact live.activeTurnId when sleptOverTurn === true', async () => {
    dir = await initTempRuntime('gf-az-p204-srv-base-');
    const { base, slot: slotA, headers: headersA } = await startPairedBridge(dir, SLOT_A, 'pro');

    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);

    // (1) !live -> workerFinishedTurnId: null, workerTurnFinished: false
    const convNoLive = 'a204000000000001';
    const noLiveRes = await httpJson(`${base}/activity?conversationId=${convNoLive}&since=0`, 'GET', undefined, headersA);
    expect(noLiveRes.status).toBe(200);
    expect(noLiveRes.body.sessionId).toBeNull();
    expect(noLiveRes.body.workerFinishedTurnId).toBeNull();
    expect(noLiveRes.body.workerTurnFinished).toBe(false);

    // (2) Worker put to sleep over turn-w-1 (sleptOverTurn === true) -> returns exact workerFinishedTurnId === 'turn-w-1'
    const primeConv = 'a204000000000002';
    const workerConv = 'a204000000000003';
    const spawned = spawnAgents({
      workers: [{ task: 'Analyze subsystem', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }],
      caller: { conversationId: primeConv }
    });
    expect(bindConversation(spawned.created[0]!.id, workerConv, spawned.runId)).toBe(true);
    const workerSess = await createSession({ conversationId: workerConv, provider: 'gemini', title: 'Worker P2-04 Base' });
    await setSessionGeminiSlot(workerSess.id, workerConv, slotA.slotId);

    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: workerConv,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: 'u-w-1', text: 'Task 1', authoredNow: true, time: t0 },
          { kind: 'turn_start', turnId: 'turn-w-1', questionId: 'u-w-1', time: t0 + 10 },
          { kind: 'assistant_message', messageId: 'a-w-1', turnId: 'turn-w-1', text: 'Working...', state: 'streaming', activeNow: true, time: t0 + 20 }
        ]
      },
      headersA
    )).status).toBe(200);

    const tSleep = t0 + WORKER_SILENCE_MS + 5_000;
    vi.setSystemTime(tSleep);
    const slept = sleepSilentWorkers(tSleep, spawned.runId);
    expect(slept).toHaveLength(1);

    const sleptAct = await httpJson(`${base}/activity?conversationId=${workerConv}&since=0`, 'GET', undefined, headersA);
    expect(sleptAct.status).toBe(200);
    expect(sleptAct.body.workerFinishedTurnId).toBe('turn-w-1');
    expect(sleptAct.body.workerTurnFinished).toBe(true);
  });

  it('server /activity returns workerFinishedTurnId: null for an active un-released worker turn and when a newer turn starts AFTER sleptWorker.sleptAt (returning turnId only once released or sleptOverTurn)', async () => {
    dir = await initTempRuntime('gf-az-p204-srv-newer-');
    const { base, slot: slotA, headers: headersA } = await startPairedBridge(dir, SLOT_A, 'pro');

    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);

    const primeConv = 'a204000000000012';
    const workerConv = 'a204000000000013';
    const spawned = spawnAgents({
      workers: [{ task: 'Analyze subsystem newer', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }],
      caller: { conversationId: primeConv }
    });
    expect(bindConversation(spawned.created[0]!.id, workerConv, spawned.runId)).toBe(true);
    const workerSess = await createSession({ conversationId: workerConv, provider: 'gemini', title: 'Worker P2-04 Newer' });
    await setSessionGeminiSlot(workerSess.id, workerConv, slotA.slotId);

    // (1) Active worker running turn-w-1 (finishTurn.released === false, NOT slept) -> MUST return null / false!
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: workerConv,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: 'u-w-n1', text: 'Task 1', authoredNow: true, time: t0 },
          { kind: 'turn_start', turnId: 'turn-w-n1', questionId: 'u-w-n1', time: t0 + 10 },
          { kind: 'assistant_message', messageId: 'a-w-n1', turnId: 'turn-w-n1', text: 'Working...', state: 'streaming', activeNow: true, time: t0 + 20 }
        ]
      },
      headersA
    )).status).toBe(200);

    const activeAct = await httpJson(`${base}/activity?conversationId=${workerConv}&since=0`, 'GET', undefined, headersA);
    expect(activeAct.status).toBe(200);
    expect(activeAct.body.workerFinishedTurnId).toBeNull();
    expect(activeAct.body.workerTurnFinished).toBe(false);

    // (2) Sleep worker over turn-w-n1, then start a NEWER turn 'turn-w-n2' AFTER sleptWorker.sleptAt -> MUST return null / false!
    const tSleep = t0 + WORKER_SILENCE_MS + 5_000;
    vi.setSystemTime(tSleep);
    expect(sleepSilentWorkers(tSleep, spawned.runId)).toHaveLength(1);

    const tNewTurn = tSleep + 5_000;
    vi.setSystemTime(tNewTurn);
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: workerConv,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: 'u-w-n2', text: 'Manual follow-up after sleep', authoredNow: true, time: tNewTurn },
          { kind: 'turn_start', turnId: 'turn-w-n2', questionId: 'u-w-n2', time: tNewTurn + 10 },
          { kind: 'assistant_message', messageId: 'a-w-n2', turnId: 'turn-w-n2', text: 'Generating new turn...', state: 'streaming', activeNow: true, time: tNewTurn + 20 }
        ]
      },
      headersA
    )).status).toBe(200);

    const newerAct = await httpJson(`${base}/activity?conversationId=${workerConv}&since=0`, 'GET', undefined, headersA);
    expect(newerAct.status).toBe(200);
    expect(newerAct.body.workerFinishedTurnId).toBeNull();
    expect(newerAct.body.workerTurnFinished).toBe(false);

    // (3) Explicit finishTurn release on 'turn-w-n2' -> returns exact 'turn-w-n2' / true!
    await appendEvent(workerSess.id, {
      time: tNewTurn + 500,
      source: 'app',
      kind: 'progress',
      turnId: 'turn-w-n2',
      progressId: 'finish-release:turn-w-n2',
      finishControl: { state: 'released', conversationId: workerConv },
      message: { text: 'Released', chars: 8, truncated: false }
    });
    const releasedAct = await httpJson(`${base}/activity?conversationId=${workerConv}&since=0`, 'GET', undefined, headersA);
    expect(releasedAct.status).toBe(200);
    expect(releasedAct.body.workerFinishedTurnId).toBe('turn-w-n2');
    expect(releasedAct.body.workerTurnFinished).toBe(true);
  });

  it('extension/content.js maybeSettleStaleTurnForWaitingRevival refuses mismatched workerFinishedTurnId and settles cleanly as unknown/worker_revival_handoff only on exact turnId match', async () => {
    const CONV = 'f0f02004-1111-4111-8111-111111111111';
    let clock = 1_860_000_000_000;
    let activityState: Record<string, unknown> = {
      bootstrap: 'worker',
      workerTurnFinished: true,
      workerFinishedTurnId: 'turn-old-worker',
      revivals: [{ id: 'rev-p204-1', conversationId: CONV }],
      goal: { enabled: true, hasKey: true, own: false, mode: 'goal', objective: 'Complete work', afterTurn: true }
    };
    const sent: any[] = [];
    let hook: any = null;

    dom = new JSDOM(
      `<!doctype html><html><head><title>ChatGPT</title></head><body>
        <main id="thread-main">
          <article data-testid="conversation-turn-1" data-turn-key="tk-u0">
            <div data-message-author-role="user" data-message-id="u-0"><div class="whitespace-pre-wrap">Prior</div></div>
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
        id: 'gf-az-p204',
        getManifest: () => ({ name: 'GemForge (test)' }),
        onMessage: { addListener() {}, removeListener() {} },
        sendMessage: async (message: any) => {
          sent.push(message);
          if (message.type === 'status') return { connected: true, paired: true, pending: 0 };
          if (message.type === 'activity') {
            return {
              ok: true,
              data: {
                sessionId: 'sess-p204',
                next: 2,
                reset: false,
                entries: [],
                stream: [],
                job: null,
                pendingTools: 0,
                userAnchors: [{ seq: 1, time: clock - 5_000, messageId: 'u-0' }],
                ...activityState
              }
            };
          }
          if (message.type === 'defer_revival') return { ok: true, deferred: true };
          if (message.type === 'forget_revival') return { ok: true };
          if (message.type === 'settle_wake') return { ok: false };
          if (message.type === 'redeem') return { ok: false, error: 'stop_at_redeem' };
          return { ok: true, pending: 0, durable: true };
        }
      },
      storage: { onChanged: { addListener() {}, removeListener() {} } }
    };
    win.eval(chatgptDomSource);
    win.CLF_DOM.visibleModelSelection = () => ({ model: 'gpt-6-pro', reasoningEffort: 'pro' });
    win.eval(fiberSource);
    win.eval(contentSource);

    const events = () =>
      sent.filter((m) => m.type === 'events').flatMap((m) => m.entries.map((e: any) => e.event));

    await vi.waitFor(() => expect(hook).toBeTruthy());
    await vi.waitFor(() => expect(sent.some((m) => m.type === 'activity')).toBe(true), { timeout: 3_000 });
    await hook.pullActivity();
    hook.observe();
    await new Promise((r) => setTimeout(r, 15));

    // Start a fresh local manual turn with Stop visible -> generates activeTurnId !== 'turn-old-worker'
    const uTurn = win.document.createElement('article');
    uTurn.setAttribute('data-testid', 'conversation-turn-2');
    uTurn.setAttribute('data-turn-key', 'tk-u-local');
    uTurn.innerHTML = '<div data-message-author-role="user" data-message-id="u-local-manual"><div class="whitespace-pre-wrap">Manual follow-up</div></div>';
    win.document.getElementById('thread-main')!.append(uTurn);
    const stopBtn = win.document.createElement('button');
    stopBtn.id = 'stop-btn';
    stopBtn.setAttribute('data-testid', 'stop-button');
    stopBtn.setAttribute('aria-label', 'Stop');
    stopBtn.type = 'button';
    stopBtn.textContent = 'Stop';
    win.document.getElementById('trailing')!.append(stopBtn);
    hook.observe();
    await new Promise((r) => setTimeout(r, 15));

    const aTurn = win.document.createElement('article');
    aTurn.setAttribute('data-testid', 'conversation-turn-3');
    aTurn.setAttribute('data-turn-key', 'tk-a-local');
    aTurn.innerHTML = '<div data-message-author-role="assistant" data-message-id="a-local-manual"><div class="markdown"><p>Working on manual turn...</p></div></div>';
    win.document.getElementById('thread-main')!.append(aTurn);
    hook.observe();
    await hook.flush();
    await vi.waitFor(() => expect(events().some((e: any) => e.kind === 'turn_start')).toBe(true), { timeout: 2_000 });

    const localTurnId = (events().find((e: any) => e.kind === 'turn_start') as any).turnId as string;
    expect(localTurnId).toBeTruthy();
    expect(localTurnId).not.toBe('turn-old-worker');

    // Quiet DOM: Stop button disappears while local turn has no terminal Fiber end
    win.document.getElementById('stop-btn')!.remove();

    // Queue waiting revival while workerFinishedTurnId === 'turn-old-worker' (MISMATCH!)
    const revivalPromise = hook.runCommand('rev-p204-1', false, undefined, { conversationId: CONV });
    await vi.waitFor(() => expect(sent.some((m) => m.type === 'defer_revival' && m.id === 'rev-p204-1')).toBe(true));
    await hook.pullActivity();
    hook.observe();
    clock += hook.TURN_SETTLE_MS + 1_500;
    hook.observe();
    await hook.flush();

    // MUST NOT terminate the active local turn! Zero turn_end, zero redeem, zero goal_draft!
    expect(events().filter((e: any) => e.kind === 'turn_end')).toHaveLength(0);
    expect(sent.filter((m) => m.type === 'redeem')).toHaveLength(0);
    expect(sent.filter((m) => m.type === 'goal_draft')).toHaveLength(0);

    // Now supply EXACT workerFinishedTurnId === localTurnId -> settles cleanly as unknown/worker_revival_handoff!
    activityState = {
      ...activityState,
      workerTurnFinished: true,
      workerFinishedTurnId: localTurnId
    };
    await hook.pullActivity();
    clock += hook.TURN_SETTLE_MS + 1_000;
    hook.observe();
    await revivalPromise;
    await hook.flush();

    const turnEnds = events().filter((e: any) => e.kind === 'turn_end');
    expect(turnEnds).toHaveLength(1);
    expect(turnEnds[0]).toMatchObject({
      kind: 'turn_end',
      turnId: localTurnId,
      outcome: 'unknown',
      reason: 'worker_revival_handoff'
    });
    expect(sent.some((m) => m.type === 'redeem' && m.id === 'rev-p204-1')).toBe(true);
    expect(sent.filter((m) => m.type === 'goal_draft')).toHaveLength(0);
  });
});

// ============================================================================
// 5. P2-05 + Section III-A — Quota Refresh Integrity & Truthful Usage Intelligence
// ============================================================================

describe('P2-05 + Section III-A: Quota Refresh Integrity & Truthful Usage Intelligence', () => {
  let dir: string | null = null;
  let dom: JSDOM | null = null;
  let restoreEduEnv: (() => void) | null = null;

  afterEach(async () => {
    dom?.window.close();
    dom = null;
    vi.unstubAllGlobals();
    if (restoreEduEnv) {
      restoreEduEnv();
      restoreEduEnv = null;
    }
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('renderer refreshGeminiUsageSummary triggers an independent Slot B IPC call while Slot A fresh refresh is still in-flight (never reuses Slot A promise)', async () => {
    vi.resetModules();
    dom = new JSDOM(readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8'), {
      url: 'https://local.test/'
    });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);

    const calls: Array<{ options: { fresh?: boolean; slotId?: string | null } | undefined; resolve: (val: any) => void }> = [];
    const getUsageLimits = vi.fn((options?: { fresh?: boolean; slotId?: string | null }) => {
      return new Promise<any>((resolve) => {
        calls.push({ options, resolve });
      });
    });

    Object.assign(dom.window, {
      api: {
        getUsageLimits,
        getGeminiModels: async () => ({ ok: true as const, data: { state: 'idle', requestedAt: 0, observedAt: 0, models: [] } }),
        requestGeminiModels: async () => ({ ok: true as const, data: { state: 'idle', requestedAt: 0, observedAt: 0, models: [] } }),
        onGeminiModelsChanged: () => () => undefined
      }
    });

    const { initLanguage } = await import('../src/renderer/i18n.js');
    initLanguage();
    const gm = await import('../src/renderer/gemini-models.js');

    // Start fresh refresh on Slot A (stays in-flight!)
    gm.setGeminiActiveSlot(SLOT_A, 'pro');
    const pA = gm.refreshGeminiUsageSummary(true, SLOT_A);
    const freshCallA = calls.find((c) => c.options?.fresh === true && c.options?.slotId === SLOT_A);
    expect(freshCallA).toBeTruthy();

    // Immediately switch to Slot B while Slot A's fresh refresh is STILL PENDING!
    gm.setGeminiActiveSlot(SLOT_B, 'pro');
    const pB = gm.refreshGeminiUsageSummary(true, SLOT_B);
    expect(pB).not.toBe(pA);

    const freshCallB = calls.find((c) => c.options?.fresh === true && c.options?.slotId === SLOT_B);
    expect(freshCallB).toBeTruthy();

    // Coalescing on SAME slot still returns the exact same fresh promise
    const pBCoalesced = gm.refreshGeminiUsageSummary(true, SLOT_B);
    expect(pBCoalesced).toBe(pB);

    // Resolve out of order (Slot B first, then Slot A) and verify both slots' limits survive!
    const now = Date.now();
    for (const c of calls) {
      if (c.options?.slotId === SLOT_B) {
        c.resolve({
          ok: true,
          data: {
            limits: [
              {
                model: 'Gemini PRO (Beta)',
                scope: 'gemini',
                remaining: null,
                remainingPercent: 70,
                usedPercent: 30,
                resetAt: now + 3_600_000,
                resetLabel: 'Resets in 1h',
                windowSeconds: 18000,
                slotId: SLOT_B,
                accountLabel: 'Beta',
                tier: 'pro',
                observedAt: now
              }
            ]
          }
        });
      }
    }
    await pB;
    for (const c of calls) {
      if (c.options?.slotId !== SLOT_B) {
        c.resolve({
          ok: true,
          data: {
            limits: [
              {
                model: 'Gemini PRO (Alpha)',
                scope: 'gemini',
                remaining: null,
                remainingPercent: 85,
                usedPercent: 15,
                resetAt: now + 3_600_000,
                resetLabel: 'Resets in 2h',
                windowSeconds: 18000,
                slotId: SLOT_A,
                accountLabel: 'Alpha',
                tier: 'pro',
                observedAt: now
              }
            ]
          }
        });
      }
    }
    await pA;

    expect(gm.formatGeminiSlotCompactQuota(SLOT_A, 'pro').fiveHourUsed).toBe(15);
    expect(gm.formatGeminiSlotCompactQuota(SLOT_B, 'pro').fiveHourUsed).toBe(30);
  });

  it('observeGeminiUsage enforces per-window monotonicity, blocks expired overwrite & expired refresh resolution, enforces strict (nonce, slotId, observedAt >= requestedAt, applied) correlation, preserves education tier via POST /gemini/usage, and reports fresh/stale/expired_window/unknown in currentProviderLimits()', async () => {
    dir = await initTempRuntime('gf-az-p205-usage-');
    const { base, slot: slotA, headersFor } = await startPairedBridge(dir, SLOT_A, 'pro');
    const slotB = await enrollGeminiSlot(dir, SLOT_B, 'pro', 'PRO Beta', false);
    const slotStale = await enrollGeminiSlot(dir, SLOT_STALE, 'pro', 'PRO Stale', false);
    const slotC = await enrollGeminiSlot(dir, SLOT_C, 'ultra', 'ULTRA Gamma', false);
    const slotD = await enrollGeminiSlot(dir, SLOT_D, 'pro', 'PRO Delta Unknown', false);
    const edu = await enrollEducationChromeSlot(dir, SLOT_EDU, 'Edu Account', false);
    restoreEduEnv = edu.restoreEnv;

    const baseNow = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(baseNow);

    // 1. Per-window monotonicity: T=200 five_hour + T=150 partial weekly preserves BOTH; T=100 five_hour NEVER overwrites T=200!
    const t200 = baseNow - 100;
    const t150 = baseNow - 150;
    const t100 = baseNow - 200;
    observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: t200,
        windows: [{ kind: 'five_hour', usedPercent: 40, resetAt: baseNow + 3_600_000, resetLabel: 'Resets in 1h' }]
      },
      { slotId: slotA.slotId, accountLabel: 'Alpha', tier: 'pro' }
    );
    observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: t150,
        windows: [{ kind: 'weekly', usedPercent: 22, resetAt: baseNow + 3 * 86_400_000, resetLabel: 'Resets in 3d' }]
      },
      { slotId: slotA.slotId, accountLabel: 'Alpha', tier: 'pro' }
    );
    observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: t100,
        windows: [{ kind: 'five_hour', usedPercent: 99, resetAt: baseNow + 3_600_000, resetLabel: 'Stale 99%' }]
      },
      { slotId: slotA.slotId, accountLabel: 'Alpha', tier: 'pro' }
    );

    const slotALimits = reportedGeminiUsageLimits(baseNow).filter((l) => l.slotId === slotA.slotId);
    expect(slotALimits).toHaveLength(2);
    const fiveA = slotALimits.find((l) => l.windowSeconds === 18000)!;
    const weekA = slotALimits.find((l) => l.windowSeconds === 604800)!;
    expect(fiveA.usedPercent).toBe(40);
    expect(fiveA.observedAt).toBe(t200);
    expect(weekA.usedPercent).toBe(22);
    expect(weekA.observedAt).toBe(t150);

    // 2. Expired window (resetAt <= now) NEVER overwrites active window AND NEVER resolves pending refresh as true!
    const expiredRefresh = requestGeminiUsageRefresh({ slotId: slotA.slotId, timeoutMs: 2_000 });
    const req1 = pendingGeminiUsageRequest(slotA.slotId)!;
    expect(req1).toBeTruthy();

    observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: baseNow + 10,
        windows: [{ kind: 'five_hour', usedPercent: 5, resetAt: baseNow - 5_000, resetLabel: 'Expired' }]
      },
      { slotId: slotA.slotId, accountLabel: 'Alpha', tier: 'pro', nonce: req1.nonce }
    );
    // Active window untouched
    expect(reportedGeminiUsageLimits(baseNow).find((l) => l.slotId === slotA.slotId && l.windowSeconds === 18000)?.usedPercent).toBe(40);
    // Refresh STILL pending (not resolved by expired window!)
    expect(pendingGeminiUsageRequest(slotA.slotId)?.nonce).toBe(req1.nonce);

    // 3. Stale / wrong-nonce / wrong-slot / unscoped-slot / pre-request (observedAt < requestedAt) NEVER resolve refresh!
    const badMetaCases = [
      { label: 'wrong nonce', obsAt: baseNow + 20, slotId: slotA.slotId, nonce: 'wrong-nonce' },
      { label: 'missing nonce', obsAt: baseNow + 20, slotId: slotA.slotId, nonce: null },
      { label: 'wrong slot', obsAt: baseNow + 20, slotId: slotB.slotId, nonce: req1.nonce },
      { label: 'unscoped null slot', obsAt: baseNow + 20, slotId: null, nonce: req1.nonce },
      { label: 'pre-request observedAt', obsAt: baseNow - 50, slotId: slotA.slotId, nonce: req1.nonce }
    ];
    for (const c of badMetaCases) {
      observeGeminiUsage(
        {
          tier: 'pro',
          observedAt: c.obsAt,
          windows: [{ kind: 'five_hour', usedPercent: 41, resetAt: baseNow + 3_600_000 }]
        },
        { slotId: c.slotId, tier: 'pro', nonce: c.nonce }
      );
      expect(pendingGeminiUsageRequest(slotA.slotId)?.nonce, `Refresh must remain pending after ${c.label}`).toBe(req1.nonce);
    }

    // Exact (nonce, slotId, observedAt >= requestedAt, applied active window) DOES resolve true!
    observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: baseNow + 30,
        windows: [{ kind: 'five_hour', usedPercent: 45, resetAt: baseNow + 3_600_000 }]
      },
      { slotId: slotA.slotId, accountLabel: 'Alpha', tier: 'pro', nonce: req1.nonce }
    );
    await expect(expiredRefresh).resolves.toBe(true);
    expect(pendingGeminiUsageRequest(slotA.slotId)).toBeNull();

    // 4. 'education' tier preserved across bridge POST /gemini/usage and usage.ts!
    const eduHeaders = headersFor(edu.slot);
    const eduRes = await httpJson(
      `${base}/gemini/usage`,
      'POST',
      {
        tier: 'education',
        observedAt: baseNow,
        windows: [{ kind: 'five_hour', usedPercent: 17, resetAt: baseNow + 3_600_000, resetLabel: 'Resets in 4h' }]
      },
      eduHeaders
    );
    expect(eduRes.status).toBe(200);
    expect(eduRes.body).toEqual({ ok: true });
    const eduLimit = (await currentUsageLimits(baseNow)).find((l) => l.slotId === SLOT_EDU);
    expect(eduLimit).toMatchObject({
      scope: 'gemini',
      slotId: SLOT_EDU,
      tier: 'education',
      usedPercent: 17,
      remainingPercent: 83
    });
    expect(eduLimit?.model).toContain('EDUCATION');

    // 5. currentProviderLimits() reports fresh, stale, expired_window, and unknown (with usedPercent: null, NEVER 0%)!
    // Slot Stale -> stale (older than GEMINI_USAGE_STALE_MS, non-expired resetAt)
    observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: baseNow - GEMINI_USAGE_STALE_MS - 60_000,
        windows: [{ kind: 'five_hour', usedPercent: 25, resetAt: baseNow + 3_600_000 }]
      },
      { slotId: slotStale.slotId, accountLabel: 'Stale', tier: 'pro' }
    );
    // Slot C -> expired_window (resetAt <= now)
    observeGeminiUsage(
      {
        tier: 'ultra',
        observedAt: baseNow - 5_000,
        windows: [{ kind: 'five_hour', usedPercent: 88, resetAt: baseNow - 1_000 }]
      },
      { slotId: slotC.slotId, accountLabel: 'Gamma', tier: 'ultra' }
    );
    // Slot D -> never observed (unknown)

    const provLimits = await currentProviderLimits(baseNow);
    const obsA = provLimits.find((p) => p.slotId === slotA.slotId && p.windowSeconds === 18000);
    const obsStale = provLimits.find((p) => p.slotId === slotStale.slotId && p.windowSeconds === 18000);
    const obsC = provLimits.find((p) => p.slotId === slotC.slotId && p.windowSeconds === 18000);
    const obsD = provLimits.find((p) => p.slotId === slotD.slotId);
    const obsEdu = provLimits.find((p) => p.slotId === SLOT_EDU);

    expect(obsA).toMatchObject({ source: 'provider_reported', provider: 'gemini', freshness: 'fresh', usedPercent: 45, remainingPercent: 55 });
    expect(obsStale).toMatchObject({ source: 'provider_reported', provider: 'gemini', freshness: 'stale', usedPercent: 25 });
    expect(obsStale!.ageMs!).toBeGreaterThan(GEMINI_USAGE_STALE_MS);
    expect(obsC).toMatchObject({
      source: 'provider_reported',
      provider: 'gemini',
      freshness: 'expired_window',
      usedPercent: null,
      remainingPercent: null
    });
    expect(obsD).toMatchObject({
      source: 'provider_reported',
      provider: 'gemini',
      freshness: 'unknown',
      observedAt: null,
      ageMs: null,
      usedPercent: null,
      remainingPercent: null
    });
    expect(obsEdu).toMatchObject({ source: 'provider_reported', provider: 'gemini', tier: 'education', freshness: 'fresh', usedPercent: 17 });
  });

  it('extension/chatgpt-dom.js returns null (NEVER 0%) for <progress> missing value attribute and unhydrated [role=progressbar][aria-valuenow="0"] without explicit 0% text', () => {
    const loadDom = (bodyHtml: string) => {
      dom?.window.close();
      dom = new JSDOM(`<!doctype html><html><body>${bodyHtml}</body></html>`, {
        url: 'https://gemini.google.com/usage',
        runScripts: 'outside-only',
        pretendToBeVisual: true
      });
      const win = dom.window as any;
      patchVisibleLayout(win);
      win.eval(chatgptDomSource);
      return win.CLF_DOM;
    };

    // (a) <progress> missing value attribute -> MUST return null (NEVER 0%!)
    const domMissingVal = loadDom(`
      <header><h1>Usage limits <span class="tier-badge">PRO</span></h1></header>
      <main>
        <section class="usage-card">
          <h2>Current usage</h2>
          <progress max="100"></progress>
          <span>Resets at 3:00 PM</span>
        </section>
      </main>
    `);
    expect(domMissingVal.geminiUsageSnapshot()).toBeNull();

    // (b) Unhydrated [role="progressbar"][aria-valuenow="0"] WITHOUT explicit 0% text or % aria-valuetext -> MUST return null (NEVER 0%!)
    const domUnhydrated = loadDom(`
      <header><h1>Usage limits <span class="tier-badge">PRO</span></h1></header>
      <main>
        <section class="usage-card">
          <h2>Current usage</h2>
          <div role="progressbar" aria-valuenow="0" aria-valuemax="100"></div>
          <span>Resets at 3:00 PM</span>
        </section>
      </main>
    `);
    expect(domUnhydrated.geminiUsageSnapshot()).toBeNull();

    // (c) Positive control: explicit 0% text alongside progressbar -> validly parses 0%
    const domExplicitZero = loadDom(`
      <header><h1>Usage limits <span class="tier-badge">PRO</span></h1></header>
      <main>
        <section class="usage-card">
          <h2>Current usage</h2>
          <div role="progressbar" aria-valuenow="0" aria-valuemax="100"></div>
          <span>0% used</span>
          <span>Resets at 3:00 PM</span>
        </section>
      </main>
    `);
    const snap = domExplicitZero.geminiUsageSnapshot();
    expect(snap).not.toBeNull();
    expect(snap.windows).toHaveLength(1);
    expect(snap.windows[0]).toMatchObject({ kind: 'five_hour', usedPercent: 0 });
  });

  it('usage-tool.ts partitions scope === gemini into its own Gemini block (never under ChatGPT)', () => {
    const now = Date.UTC(2026, 11, 8, 12, 0, 0);
    const rows: ModelUsage[] = [
      {
        model: 'gpt-6-pro',
        scope: 'model',
        remaining: 25,
        remainingPercent: 50,
        resetAt: now + 3_600_000,
        windowSeconds: 18000,
        observedAt: now - 30_000
      },
      {
        model: 'Codex',
        scope: 'codex',
        remaining: null,
        remainingPercent: 80,
        resetAt: now + 7_200_000,
        windowSeconds: 18000,
        observedAt: now - 30_000
      },
      {
        model: 'Gemini PRO (Alpha)',
        scope: 'gemini',
        remaining: null,
        remainingPercent: 62,
        usedPercent: 38,
        resetAt: now + 3_600_000,
        resetLabel: 'Resets in 1h',
        windowSeconds: 18000,
        slotId: SLOT_A,
        tier: 'pro',
        observedAt: now - 15_000
      },
      {
        model: 'Gemini PRO (Alpha)',
        scope: 'gemini',
        remaining: null,
        remainingPercent: 90,
        usedPercent: 10,
        resetAt: now + 5 * 86_400_000,
        resetLabel: 'Resets in 5d',
        windowSeconds: 604800,
        slotId: SLOT_A,
        tier: 'pro',
        observedAt: now - 15_000
      }
    ];

    const report = usageReport(rows, { enabled: false, readAt: now, codex: null, claude: null }, now);
    const chatgptBlock = report.text.slice(0, report.text.indexOf('Codex ('));
    const geminiBlock = report.text.slice(report.text.indexOf('Gemini (reported by gemini.google.com/usage'));
    expect(chatgptBlock).toContain('gpt-6-pro');
    expect(chatgptBlock).not.toContain('Gemini PRO');
    expect(geminiBlock).toContain('Gemini PRO (Alpha) 5-hour limit: 38% used (62% remaining)');
    expect(geminiBlock).toContain('Gemini PRO (Alpha) weekly limit: 10% used (90% remaining)');
    expect((report.structured.chatgpt as any).limits.every((r: ModelUsage) => r.scope !== 'gemini')).toBe(true);
    expect((report.structured.gemini as any).limits).toHaveLength(2);

    // When ONLY Gemini limits exist, ChatGPT reports "not reported yet" and Gemini renders cleanly
    const geminiOnly = usageReport(rows.filter((r) => r.scope === 'gemini'), { enabled: false, readAt: now, codex: null, claude: null }, now);
    expect(geminiOnly.text).toContain('ChatGPT limits: not reported yet');
    expect(geminiOnly.text).toContain('Gemini (reported by gemini.google.com/usage');
    expect((geminiOnly.structured.chatgpt as any).limits).toHaveLength(0);
    expect((geminiOnly.structured.gemini as any).limits).toHaveLength(2);
  });

  it('usageOverview().intelligence separates providerReported vs localEstimated (local_estimated_replay), computes bySlot/byProviderModel/byRole/windows and all 6 wasteDetectors, preserves CACHE_VERSION === 9, and writes ZERO private text/paths/secrets to usage-cache', async () => {
    dir = await initTempRuntime('gf-az-sec3a-intel-');
    const slotA = await enrollGeminiSlot(dir, SLOT_A, 'pro', 'Alpha Slot', true);
    const slotB = await enrollGeminiSlot(dir, SLOT_B, 'ultra', 'Beta Unknown Usage', false);

    const now = Date.now();
    // Seed a fresh provider-reported Gemini limit for Slot A (Slot B stays unknown!)
    observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: now - 1_000,
        windows: [{ kind: 'five_hour', usedPercent: 20, resetAt: now + 3_600_000 }]
      },
      { slotId: slotA.slotId, accountLabel: 'Alpha Slot', tier: 'pro' }
    );

    const CANARY_SECRET = 'SECRET_CANARY_TOKEN_987654321';
    const CANARY_PROMPT = 'PRIVATE_PROMPT_CANARY_XYZ';
    const CANARY_PATH = 'C:\\Users\\SecretOwner\\super-secret-path.ts';

    // Session 1: Gemini Prime on Slot A exercising:
    //  - repeatedReads (2 identical core.read calls, then edit resets, then 1 fresh read)
    //  - redundantStatusPolls (2 consecutive agents status polls)
    //  - failedRetryLoops (2 consecutive failed exec_command calls)
    //  - abandonedOrNoProgressTurns (1 failed turn_end + 1 completed turn_end)
    //  - oversizedToolPayloads across all 4 buckets (exec_command, read, agents, other)
    //  - highReplaySessions (contextPeakTokens > 150_000 AND replayTokensEst > peak * 8)
    //  - multi-window timestamps (within 5h, 24h, 7d, 30d, and > 30d)
    const convPrime = 'a300000000000001';
    const sessPrime = await createSession({ conversationId: convPrime, provider: 'gemini', title: `Prime ${CANARY_SECRET}` });
    await setSessionGeminiSlot(sessPrime.id, convPrime, slotA.slotId);
    await observeSessionModel(sessPrime.id, convPrime, 'neon', now - 10_000, 'high');

    // Old turn (> 35d ago) to verify 'all' > '30d'
    await appendEvent(sessPrime.id, {
      time: now - 35 * 86_400_000,
      source: 'extension',
      kind: 'user_message',
      conversationId: convPrime,
      messageId: 'u-old-35d',
      model: 'neon',
      reasoningEffort: 'high',
      message: { text: `${CANARY_PROMPT} large seed`, chars: 640_000, truncated: true } // 160,000 tokens -> > 150k peak!
    });

    // 10d ago turn (in 30d, outside 7d)
    await appendEvent(sessPrime.id, {
      time: now - 10 * 86_400_000,
      source: 'extension',
      kind: 'user_message',
      conversationId: convPrime,
      messageId: 'u-10d',
      model: 'neon',
      reasoningEffort: 'high',
      message: { text: '10 day window prompt', chars: 400, truncated: false }
    });

    // 3d ago turn (in 7d, outside 24h)
    await appendEvent(sessPrime.id, {
      time: now - 3 * 86_400_000,
      source: 'extension',
      kind: 'user_message',
      conversationId: convPrime,
      messageId: 'u-3d',
      model: 'neon',
      reasoningEffort: 'high',
      message: { text: '3 day window prompt', chars: 400, truncated: false }
    });

    // 12h ago turn (in 24h, outside 5h)
    await appendEvent(sessPrime.id, {
      time: now - 12 * 3_600_000,
      source: 'extension',
      kind: 'user_message',
      conversationId: convPrime,
      messageId: 'u-12h',
      model: 'neon',
      reasoningEffort: 'high',
      message: { text: '12 hour window prompt', chars: 400, truncated: false }
    });

    // Recent events (within 5h) triggering all waste detectors + > 8x replay ratio!
    const tRecent = now - 60_000;
    const bigPayload = 'X'.repeat(12_000); // > OVERSIZED_TOOL_RESULT_CHARS (10_000)

    const appendTool = async (
      idx: number,
      tool: string,
      argsText: string,
      resultText: string,
      outcome: 'ok' | 'tool_execution_error' = 'ok',
      summaryKind: 'read' | 'edit' | 'run' | 'other' = 'other'
    ) => {
      await appendEvent(sessPrime.id, {
        time: tRecent + idx * 100,
        source: 'mcp',
        kind: 'tool_call',
        call: {
          callId: `tc-prime-${idx}`,
          requestId: `req-prime-${idx}`,
          tool,
          args: { text: argsText, chars: argsText.length, truncated: false },
          result: { text: resultText, chars: resultText.length, truncated: false },
          outcome,
          durationMs: 10,
          conversationId: convPrime,
          attribution: 'request_id',
          attributionMethod: 'request_id',
          model: 'neon',
          reasoningEffort: 'high',
          summary: { title: `${tool} ${idx}`, tone: outcome === 'ok' ? 'good' : 'bad', kind: summaryKind }
        }
      });
    };

    // Waste 1: repeatedReads (call 1 + call 2 identical read, call 3 mutating edit, call 4 read again not repeated)
    const readArgs = JSON.stringify({ paths: [CANARY_PATH] });
    await appendTool(1, 'core.read', readArgs, bigPayload, 'ok', 'read'); // oversized read #1
    await appendTool(2, 'core.read', readArgs, 'repeated read body', 'ok', 'read'); // repeated read #1!
    await appendTool(3, 'core.edit', JSON.stringify({ path: CANARY_PATH, secret: CANARY_SECRET }), 'edited', 'ok', 'edit');
    await appendTool(4, 'core.read', readArgs, 'post-edit fresh read', 'ok', 'read'); // NOT repeated (after edit)

    // Waste 2: redundantStatusPolls (2 consecutive agents status calls)
    await appendTool(5, 'core.agents', JSON.stringify({ action: 'status' }), bigPayload, 'ok', 'other'); // oversized agents #1
    await appendTool(6, 'core.agents', JSON.stringify({ action: 'status' }), 'still running', 'ok', 'other'); // redundant poll #1!

    // Waste 3: failedRetryLoops (2 consecutive failed exec_command calls)
    await appendTool(7, 'exec_command', JSON.stringify({ command: 'npm test' }), bigPayload, 'tool_execution_error', 'run'); // oversized exec #1
    await appendTool(8, 'exec_command', JSON.stringify({ command: 'npm test' }), 'failed again', 'tool_execution_error', 'run'); // retry loop #1!

    // Waste 6 ('other' oversized bucket) + extra requests to guarantee replayRatio > 8
    await appendTool(9, 'core.search', JSON.stringify({ query: CANARY_SECRET }), bigPayload, 'ok', 'other'); // oversized other #1
    await appendTool(10, 'core.search', JSON.stringify({ query: 'check-2' }), 'ok', 'ok', 'other');

    // Waste 4: abandonedOrNoProgressTurns (1 failed turn_end + 1 completed turn_end)
    await appendEvent(sessPrime.id, {
      time: tRecent + 2_000,
      source: 'extension',
      kind: 'turn_end',
      turnId: 't-fail-1',
      outcome: 'failed'
    });
    await appendEvent(sessPrime.id, {
      time: tRecent + 2_500,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-ok-1',
      messageId: 'a-ok-1',
      final: true,
      model: 'neon',
      message: { text: `Done ${CANARY_SECRET}`, chars: 40, truncated: false }
    });
    await appendEvent(sessPrime.id, {
      time: tRecent + 2_600,
      source: 'extension',
      kind: 'turn_end',
      turnId: 't-ok-1',
      outcome: 'completed'
    });

    // Session 2: ChatGPT Worker (`origin.kind === 'worker'`)
    const convWorker = 'a300000000000002';
    const sessWorker = await createSession({
      conversationId: convWorker,
      provider: 'chatgpt',
      title: 'Worker ChatGPT',
      origin: { kind: 'worker', fromSessionId: sessPrime.id, agentId: 'worker-1', task: 'Worker audit' }
    });
    await observeSessionModel(sessWorker.id, convWorker, 'gpt-6-thinking', now - 5_000, 'xhigh');
    await appendEvent(sessWorker.id, {
      time: tRecent + 100,
      source: 'extension',
      kind: 'user_message',
      conversationId: convWorker,
      messageId: 'u-wk-1',
      model: 'gpt-6-thinking',
      reasoningEffort: 'xhigh',
      message: { text: 'Worker prompt', chars: 120, truncated: false }
    });
    await appendEvent(sessWorker.id, {
      time: tRecent + 200,
      source: 'mcp',
      kind: 'tool_call',
      call: {
        callId: 'tc-wk-1',
        requestId: 'req-wk-1',
        tool: 'read',
        args: { text: '{"paths":["x.ts"]}', chars: 19, truncated: false },
        result: { text: 'content', chars: 7, truncated: false },
        outcome: 'ok',
        durationMs: 4,
        conversationId: convWorker,
        attribution: 'request_id',
        attributionMethod: 'request_id',
        model: 'gpt-6-thinking',
        reasoningEffort: 'xhigh',
        summary: { title: 'read x.ts', tone: 'good', kind: 'read' }
      }
    });

    // Session 3: Helper (`origin.kind === 'helper'`)
    const convHelper = 'a300000000000003';
    const sessHelper = await createSession({
      conversationId: convHelper,
      provider: 'chatgpt',
      title: 'Helper ChatGPT',
      origin: { kind: 'helper', fromSessionId: sessPrime.id, kindDetail: 'goal' } as any
    });
    await appendEvent(sessHelper.id, {
      time: tRecent + 300,
      source: 'extension',
      kind: 'user_message',
      conversationId: convHelper,
      messageId: 'u-hlp-1',
      model: 'gpt-6-instant',
      message: { text: 'Decide goal', chars: 60, truncated: false }
    });

    // Session 4: Model-less, slot-less Gemini session (tests unknown counters)
    const convUnknown = 'a300000000000004';
    await createSession({ conversationId: convUnknown, provider: 'gemini', title: 'Unattributed Gemini' });

    const overview = await usageOverview();
    await flushDurable();

    const intel = overview.intelligence!;
    expect(intel).toBeTruthy();

    // Strict separation: providerReported vs localEstimated
    expect(intel.providerReported.every((p) => p.source === 'provider_reported')).toBe(true);
    expect(intel.providerReported.some((p) => p.slotId === slotA.slotId && p.freshness === 'fresh')).toBe(true);
    expect(intel.providerReported.some((p) => p.slotId === slotB.slotId && p.freshness === 'unknown' && p.usedPercent === null)).toBe(true);
    expect(intel.localEstimated.basis).toBe('local_estimated_replay');
    expect(intel.localEstimated.inputTokensEst).toBeGreaterThan(0);
    expect(intel.localEstimated.outputTokensEst).toBeGreaterThan(0);
    expect(intel.localEstimated.contextPeakTokens).toBeGreaterThan(150_000);
    expect(intel.localEstimated.contextReplayTokensEst).toBeGreaterThan(intel.localEstimated.contextPeakTokens * 8);
    expect(intel.localEstimated.toolCalls).toBe(11);
    expect(intel.localEstimated.toolFailures).toBe(2);

    // bySlot
    expect(intel.localEstimated.bySlot.find((s) => s.provider === 'gemini' && s.slotId === slotA.slotId && s.tier === 'pro')).toMatchObject({
      sessions: 1,
      toolCalls: 10
    });
    expect(intel.localEstimated.bySlot.find((s) => s.provider === 'chatgpt')).toBeTruthy();

    // byProviderModel
    expect(intel.localEstimated.byProviderModel.find((m) => m.provider === 'gemini' && m.model === 'neon')).toMatchObject({
      toolCalls: 10,
      failedTurns: 1
    });
    expect(intel.localEstimated.byProviderModel.find((m) => m.provider === 'chatgpt' && m.model === 'gpt-6-thinking')).toMatchObject({
      toolCalls: 1
    });

    // byRole
    expect(intel.localEstimated.byRole.find((r) => r.role === 'prime')).toBeTruthy();
    expect(intel.localEstimated.byRole.find((r) => r.role === 'worker')).toMatchObject({ sessions: 1, toolCalls: 1 });
    expect(intel.localEstimated.byRole.find((r) => r.role === 'helper')).toMatchObject({ sessions: 1 });

    // windows monotonic across 5h < 24h < 7d < 30d < all
    const w = intel.localEstimated.windows;
    expect(w['5h'].requests).toBeGreaterThan(0);
    expect(w['24h'].requests).toBeGreaterThan(w['5h'].requests);
    expect(w['7d'].requests).toBeGreaterThan(w['24h'].requests);
    expect(w['30d'].requests).toBeGreaterThan(w['7d'].requests);
    expect(w.all.requests).toBeGreaterThan(w['30d'].requests);

    // All 6 waste detectors!
    expect(intel.wasteDetectors.repeatedReads.count).toBe(1);
    expect(intel.wasteDetectors.repeatedReads.estimatedChars).toBe('repeated read body'.length);
    expect(intel.wasteDetectors.redundantStatusPolls.count).toBe(1);
    expect(intel.wasteDetectors.failedRetryLoops.count).toBe(1);
    expect(intel.wasteDetectors.abandonedOrNoProgressTurns.count).toBe(1);
    expect(intel.wasteDetectors.highReplaySessions.count).toBe(1);
    expect(intel.wasteDetectors.highReplaySessions.totalReplayTokensEst).toBeGreaterThan(1_200_000);
    expect(intel.wasteDetectors.oversizedToolPayloads.count).toBe(4);
    expect(intel.wasteDetectors.oversizedToolPayloads.estimatedTokens).toBeGreaterThan(0);
    expect(intel.wasteDetectors.oversizedToolPayloads.byTool).toEqual({
      exec_command: 1,
      read: 1,
      agents: 1,
      other: 1
    });

    // Unknown counters
    expect(intel.unknown.sessionsWithoutModelCount).toBeGreaterThanOrEqual(1);
    expect(intel.unknown.sessionsWithoutSlotCount).toBeGreaterThanOrEqual(1);
    expect(intel.unknown.slotsWithoutRecentProviderUsage).toContain(slotB.slotId);
    expect(intel.unknown.slotsWithoutRecentProviderUsage).not.toContain(slotA.slotId);

    // Persisted cache: CACHE_VERSION === 10 AND ZERO private text / paths / secrets!
    const persistedCache = await readDurable<{ version: number; rows: unknown[] }>('usage-cache');
    expect(persistedCache).toBeTruthy();
    expect(persistedCache!.version).toBe(11);
    const cacheText = JSON.stringify(persistedCache);
    expect(cacheText).not.toContain(CANARY_SECRET);
    expect(cacheText).not.toContain(CANARY_PROMPT);
    expect(cacheText).not.toContain('SecretOwner');
    expect(cacheText).not.toContain('super-secret-path.ts');
    expect(cacheText).not.toContain(bigPayload);
  });
});

// ============================================================================
// 6. Agent F Independent Red-Team Regression Guards (Authority, Isolation & Quota)
// ============================================================================

describe('Agent F Independent Red-Team Regression Guards (Authority, Isolation & Quota)', () => {
  let dir: string | null = null;
  let dom: JSDOM | null = null;

  afterEach(async () => {
    dom?.window.close();
    dom = null;
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('F-P1-1: prevents questionId inheritance bypass from completed app-delivered Turn 1 onto Turn 2 both before and after u-manual-2 flushes, updates timelineTurns[turn-2].questionId via applyTurnIdentity, and yields 0 silence repairs', async () => {
    // 1. Direct chronology unit guard: applyTurnIdentity updates timelineTurns['turn-2'].questionId to 'u-manual-2'
    //    when plain manual u-manual-2 (turnId: 'turn-2') flushes AFTER turn_start ('turn-2') initially inherited 'u-app-1'.
    const identity: TurnIdentity = {};
    applyTurnIdentity(identity, {
      seq: 1,
      time: 1_000,
      kind: 'user_message',
      messageId: 'u-app-1',
      turnId: 'turn-1',
      inputId: 'in-app-1'
    });
    applyTurnIdentity(identity, { seq: 2, time: 1_050, kind: 'turn_start', turnId: 'turn-1' });
    applyTurnIdentity(identity, { seq: 3, time: 1_200, kind: 'turn_end', turnId: 'turn-1' });
    applyTurnIdentity(identity, { seq: 4, time: 2_000, kind: 'turn_start', turnId: 'turn-2' });
    expect(identity.timelineTurns?.['turn-1']?.questionId).toBe('u-app-1');
    expect(identity.timelineTurns?.['turn-2']?.questionId).toBe('u-app-1');
    applyTurnIdentity(identity, {
      seq: 5,
      time: 2_050,
      kind: 'user_message',
      messageId: 'u-manual-2',
      turnId: 'turn-2'
    });
    expect(identity.timelineTurns?.['turn-2']?.questionId).toBe('u-manual-2');

    // 2. End-to-end Bridge + SessionStore verification: BOTH before u-manual-2 flushes AND after plain manual u-manual-2 flushes!
    dir = await initTempRuntime('gf-az-rt-fp11-');
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'loop' }
    });
    const { base, headers: headersA } = await startPairedBridge(dir, SLOT_A, 'pro');

    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);

    async function setupTurn1CompletedAndTurn2StartedBeforeFlush(convId: string, tab: number, docId: string) {
      const { deliveredRow } = await deliverDirectGeminiInput(
        base,
        headersA,
        null,
        convId,
        { tab, documentId: docId, navigationEpoch: 0 },
        'Initial lease seed',
        `u-seed-${convId}`
      );
      await setGoalSwitchNow(convId, 'loop', true, true);
      const sess = (await getSession(deliveredRow.deliveredSessionId!))!;
      await observeSessionModel(sess.id, convId, 'neon', t0 - 2_000, 'high');

      // Turn 1: app-delivered u-app-1 (with turnId: 'turn-1', inputId, completed, plus recorded MCP call on Turn 1)
      await upsertMessageEvent(sess.id, {
        kind: 'user_message',
        source: 'extension',
        time: t0 - 1_500,
        conversationId: convId,
        messageId: 'u-app-1',
        turnId: 'turn-1',
        inputId: `in-app-${convId}`,
        automatic: true,
        message: { text: 'App-delivered turn 1 prompt', chars: 27, truncated: false }
      });
      expect((await httpJson(
        `${base}/events`,
        'POST',
        {
          conversationId: convId,
          provider: 'gemini',
          events: [{ kind: 'turn_start', turnId: 'turn-1', time: t0 - 1_400 }]
        },
        headersA
      )).status).toBe(200);
      await recordToolCall({
        tool: 'read',
        requestId: `req-fp11-${convId}`,
        args: { paths: ['AGENTS.md'] },
        content: [{ type: 'text', text: 'rules' }],
        outcome: 'ok',
        durationMs: 3,
        startedAt: t0 - 1_300,
        conversationId: convId,
        sessionId: sess.id,
        evidence: emptyEvidence()
      });
      expect((await httpJson(
        `${base}/events`,
        'POST',
        {
          conversationId: convId,
          provider: 'gemini',
          events: [
            {
              kind: 'assistant_message',
              messageId: 'a-app-1',
              turnId: 'turn-1',
              text: 'Completed turn 1 answer.',
              state: 'final',
              final: true,
              time: t0 - 1_000
            },
            { kind: 'turn_end', turnId: 'turn-1', outcome: 'completed', time: t0 - 900 }
          ]
        },
        headersA
      )).status).toBe(200);

      // Verify Turn 1 owns u-app-1
      expect((await getSession(sess.id))?.timelineTurns?.['turn-1']?.questionId).toBe('u-app-1');
      expect((await readUserMessageForTurn(sess.id, convId, 'turn-1'))?.messageId).toBe('u-app-1');

      // Turn 2 starts with turn_start + reconnecting assistant_message BEFORE u-manual-2 flushes!
      expect((await httpJson(
        `${base}/events`,
        'POST',
        {
          conversationId: convId,
          provider: 'gemini',
          events: [
            { kind: 'turn_start', turnId: 'turn-2', time: t0 },
            {
              kind: 'assistant_message',
              messageId: 'a-manual-2',
              turnId: 'turn-2',
              text: '... Reconnecting',
              state: 'streaming',
              activeNow: true,
              reconnecting: true,
              time: t0 + 100
            }
          ]
        },
        headersA
      )).status).toBe(200);

      // Before u-manual-2 flushes: even though timelineTurns['turn-2'].questionId transiently saw nativeQuestion ('u-app-1'),
      // readUserMessageForTurn MUST NEVER return u-app-1 for turn-2!
      expect((await getSession(sess.id))?.timelineTurns?.['turn-2']?.questionId).toBe('u-app-1');
      const beforeFlushMsg = await readUserMessageForTurn(sess.id, convId, 'turn-2');
      expect(beforeFlushMsg).toBeNull();
      return sess;
    }

    // (a) Before flush case: u-manual-2 never flushes before silence sweep
    const convBeforeFlush = 'af01000000000001';
    const sessBeforeFlush = await setupTurn1CompletedAndTurn2StartedBeforeFlush(convBeforeFlush, 201, 'doc-fp11-201');
    expect(await readUserMessageForTurn(sessBeforeFlush.id, convBeforeFlush, 'turn-2')).toBeNull();

    // (b) After flush case: plain manual u-manual-2 with turnId: 'turn-2' flushes AFTER turn_start ('turn-2')
    const convAfterFlush = 'af01000000000002';
    const sessAfterFlush = await setupTurn1CompletedAndTurn2StartedBeforeFlush(convAfterFlush, 202, 'doc-fp11-202');
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convAfterFlush,
        provider: 'gemini',
        events: [
          {
            kind: 'user_message',
            messageId: 'u-manual-2',
            turnId: 'turn-2',
            text: 'Plain manual follow-up question',
            authoredNow: true,
            time: t0 + 150
          }
        ]
      },
      headersA
    )).status).toBe(200);

    // applyTurnIdentity in the session store updated timelineTurns['turn-2'].questionId to 'u-manual-2'
    expect((await getSession(sessAfterFlush.id))?.timelineTurns?.['turn-2']?.questionId).toBe('u-manual-2');
    const afterFlushMsg = await readUserMessageForTurn(sessAfterFlush.id, convAfterFlush, 'turn-2');
    expect(afterFlushMsg?.messageId).toBe('u-manual-2');
    expect(afterFlushMsg?.messageId).not.toBe('u-app-1');
    expect(afterFlushMsg?.inputId).toBeUndefined();
    expect(afterFlushMsg?.automatic).toBeUndefined();

    // Advance past silence window and sweep: BOTH turn-2 runs MUST get 0 silence repairs!
    const tAfter = t0 + Math.max(CHAT_SILENCE_MS, DELIBERATE_SILENCE_MS) + 5_000;
    vi.setSystemTime(tAfter);
    await sweepStaleSwarm(tAfter);

    const status = await httpJson(`${base}/status`, 'GET', undefined, headersA);
    const repairs: any[] = status.body?.repairs ?? [];
    expect(repairs.filter((r) => r.conversationId === convBeforeFlush)).toHaveLength(0);
    expect(repairs.filter((r) => r.conversationId === convAfterFlush)).toHaveLength(0);
  });

  it('F-P1-2: bootstrapped Gemini worker fails closed on turn_start + reconnecting without flushed user_message after completed Turn 1, and revokeGeminiEnrollment(slotA) immediately revokes worker reconnect eligibility', async () => {
    dir = await initTempRuntime('gf-az-rt-fp12-');
    onSwarmPersistNow(async () => undefined);
    const { base, slot: slotA, headers: headersA, headersFor } = await startPairedBridge(dir, SLOT_A, 'pro');
    // Enroll Slot B too so revoking Slot A proves another valid slot never keeps Slot A's workers eligible!
    const slotB = await enrollGeminiSlot(dir, SLOT_B, 'pro', 'PRO Beta', false);
    const headersB = headersFor(slotB);

    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);

    async function bootstrapGeminiWorker(
      primeConv: string,
      workerConv: string,
      tab: number,
      docId: string,
      clientId: string,
      task: string
    ) {
      await createSession({ conversationId: primeConv, provider: 'gemini', title: `Prime ${primeConv}` });
      const beforeStatus = await httpJson(`${base}/status`, 'GET', undefined, headersA);
      const beforeCmdIds = new Set<string>(beforeStatus.body?.commandIds ?? []);
      const spawned = spawnAgents({
        workers: [{ task, provider: 'gemini', model: 'neon', reasoning_effort: 'high' }],
        caller: { conversationId: primeConv }
      });
      const afterStatus = await httpJson(`${base}/status`, 'GET', undefined, headersA);
      const cmdId = ((afterStatus.body?.commandIds ?? []) as string[]).find((id) => !beforeCmdIds.has(id));
      expect(cmdId).toBeTruthy();

      const source = { tab, documentId: docId, navigationEpoch: 1 };
      const redeemRes = await httpJson(
        `${base}/commands/redeem`,
        'POST',
        { id: cmdId, client: clientId, provider: 'gemini', source, geminiWorkerIntent: true },
        headersA
      );
      expect(redeemRes.status).toBe(200);

      const armRes = await httpJson(
        `${base}/commands/step`,
        'POST',
        { id: cmdId, client: clientId, source, step: 'gemini-worker-send-intent' },
        headersA
      );
      expect(armRes.status).toBe(200);
      expect(armRes.body).toMatchObject({ ok: true, authorized: true });

      const workerSess = await createSession({
        conversationId: workerConv,
        provider: 'gemini',
        title: `Worker ${workerConv}`
      });
      const ackRes = await httpJson(
        `${base}/commands/ack`,
        'POST',
        {
          id: cmdId,
          client: clientId,
          provider: 'gemini',
          status: 'sent',
          conversationId: workerConv,
          source: { ...source, navigationEpoch: source.navigationEpoch + 1 }
        },
        headersA
      );
      expect(ackRes.status).toBe(200);
      expect(ackRes.body).toMatchObject({ committed: true, conversationId: workerConv });
      expect((await getSession(workerSess.id))?.geminiSlotId).toBe(slotA.slotId);
      return { spawned, workerSess };
    }

    // (a) Bootstrapped Gemini worker WITH completed Turn 1 receives Turn 2 turn_start + reconnecting: true
    //     with NO flushed user_message -> MUST fail CLOSED (0 silence repairs)!
    const convWorkerCompleted = 'af02000000000002';
    const { workerSess: sessCompleted } = await bootstrapGeminiWorker(
      'af02000000000001',
      convWorkerCompleted,
      211,
      'doc-w-done',
      'client-w-done',
      'Audit module A'
    );
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convWorkerCompleted,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: 'u-w-done-1', turnId: 'w-done-t1', text: 'Bootstrap turn 1', authoredNow: true, time: t0 - 1_000 },
          { kind: 'turn_start', turnId: 'w-done-t1', time: t0 - 900 },
          { kind: 'assistant_message', messageId: 'a-w-done-1', turnId: 'w-done-t1', text: 'Completed turn 1.', state: 'final', final: true, time: t0 - 500 },
          { kind: 'turn_end', turnId: 'w-done-t1', outcome: 'completed', time: t0 - 400 }
        ]
      },
      headersA
    )).status).toBe(200);
    const completedSummary = await getSession(sessCompleted.id);
    expect(completedSummary?.lastTurnEndAt).toBeTruthy();

    // Turn 2 starts with turn_start + reconnecting: true and NO flushed user_message
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convWorkerCompleted,
        provider: 'gemini',
        events: [
          { kind: 'turn_start', turnId: 'w-done-t2', time: t0 },
          {
            kind: 'assistant_message',
            messageId: 'a-w-done-2',
            turnId: 'w-done-t2',
            text: '... Reconnecting',
            state: 'streaming',
            activeNow: true,
            reconnecting: true,
            time: t0 + 100
          }
        ]
      },
      headersA
    )).status).toBe(200);
    expect(await readUserMessageForTurn(sessCompleted.id, convWorkerCompleted, 'w-done-t2')).toBeNull();

    // Positive control: freshly bootstrapped Gemini worker with ZERO completed turns (initial bootstrap window)
    // receiving turn_start + reconnecting: true with no flushed user_message IS reconnect-eligible!
    const convWorkerInit = 'af02000000000004';
    const { workerSess: sessInit } = await bootstrapGeminiWorker(
      'af02000000000003',
      convWorkerInit,
      212,
      'doc-w-init',
      'client-w-init',
      'Audit module B'
    );
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convWorkerInit,
        provider: 'gemini',
        events: [
          { kind: 'turn_start', turnId: 'w-init-t1', time: t0 },
          {
            kind: 'assistant_message',
            messageId: 'a-w-init-1',
            turnId: 'w-init-t1',
            text: '... Reconnecting',
            state: 'streaming',
            activeNow: true,
            reconnecting: true,
            time: t0 + 100
          }
        ]
      },
      headersA
    )).status).toBe(200);

    // Non-vacuous check on live silence-recovery eligibility (sessionControlsFor -> silenceRecoveryEligible -> geminiTurnAppOwnedForReconnect):
    //  - convWorkerCompleted (after completed Turn 1, NO flushed user_message on Turn 2) -> fails CLOSED (no silence countdown!)
    //  - convWorkerInit (initial bootstrap window, ZERO completed turns) -> IS reconnect-eligible (active silence countdown!)
    const controlsCompleted = await sessionControlsFor(sessCompleted.id);
    expect((controlsCompleted.recovery ?? []).filter((r) => r.kind === 'silence')).toHaveLength(0);
    const controlsInit = await sessionControlsFor(sessInit.id);
    expect((controlsInit.recovery ?? []).some((r) => r.kind === 'silence')).toBe(true);

    // Advance past CHAT_SILENCE_MS (2m, used for reconnecting: true) while STILL inside WORKER_SILENCE_MS (3m)
    // so workers remain 'active' and confirm convWorkerCompleted gets 0 silence repairs!
    const tAfterPartA = t0 + CHAT_SILENCE_MS + 5_000;
    expect(CHAT_SILENCE_MS + 5_000).toBeLessThan(WORKER_SILENCE_MS);
    vi.setSystemTime(tAfterPartA);
    await sweepStaleSwarm(tAfterPartA);

    const statusPartA = await httpJson(`${base}/status`, 'GET', undefined, headersA);
    const repairsPartA: any[] = statusPartA.body?.repairs ?? [];
    expect(repairsPartA.filter((r) => r.conversationId === convWorkerCompleted)).toHaveLength(0);

    // (b) Calling revokeGeminiEnrollment(slotA) immediately revokes worker reconnect eligibility too!
    //     Verify BOTH initial-bootstrap-window worker AND worker with an automatic bootstrap user_message!
    const convWorkerRevInit = 'af02000000000006';
    const { workerSess: sessRevInit } = await bootstrapGeminiWorker(
      'af02000000000005',
      convWorkerRevInit,
      213,
      'doc-w-rev-init',
      'client-w-rev-init',
      'Audit module C'
    );
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convWorkerRevInit,
        provider: 'gemini',
        events: [
          { kind: 'turn_start', turnId: 'w-rev-init-t1', time: tAfterPartA + 50 },
          {
            kind: 'assistant_message',
            messageId: 'a-w-rev-init-1',
            turnId: 'w-rev-init-t1',
            text: '... Reconnecting',
            state: 'streaming',
            activeNow: true,
            reconnecting: true,
            time: tAfterPartA + 100
          }
        ]
      },
      headersA
    )).status).toBe(200);

    const convWorkerRevMsg = 'af02000000000008';
    const { workerSess: sessRevMsg } = await bootstrapGeminiWorker(
      'af02000000000007',
      convWorkerRevMsg,
      214,
      'doc-w-rev-msg',
      'client-w-rev-msg',
      'Audit module D'
    );
    await upsertMessageEvent(sessRevMsg.id, {
      kind: 'user_message',
      source: 'extension',
      time: tAfterPartA + 40,
      conversationId: convWorkerRevMsg,
      messageId: 'u-w-rev-msg-1',
      turnId: 'w-rev-msg-t1',
      inputId: 'in-w-rev-msg-1',
      automatic: true,
      message: { text: 'App-delivered worker message', chars: 28, truncated: false }
    });
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convWorkerRevMsg,
        provider: 'gemini',
        events: [
          { kind: 'turn_start', turnId: 'w-rev-msg-t1', time: tAfterPartA + 50 },
          {
            kind: 'assistant_message',
            messageId: 'a-w-rev-msg-1',
            turnId: 'w-rev-msg-t1',
            text: '... Reconnecting',
            state: 'streaming',
            activeNow: true,
            reconnecting: true,
            time: tAfterPartA + 100
          }
        ]
      },
      headersA
    )).status).toBe(200);

    // BEFORE revokeGeminiEnrollment(slotA): BOTH workers ARE genuinely reconnect-eligible!
    expect(((await sessionControlsFor(sessRevInit.id)).recovery ?? []).some((r) => r.kind === 'silence')).toBe(true);
    expect(((await sessionControlsFor(sessRevMsg.id)).recovery ?? []).some((r) => r.kind === 'silence')).toBe(true);

    // Revoke Slot A BEFORE silence sweep -> IMMEDIATELY revokes worker reconnect eligibility (even while Slot B stays valid)!
    await revokeGeminiEnrollment(slotA.slotId);
    expect(((await sessionControlsFor(sessRevInit.id)).recovery ?? []).filter((r) => r.kind === 'silence')).toHaveLength(0);
    expect(((await sessionControlsFor(sessRevMsg.id)).recovery ?? []).filter((r) => r.kind === 'silence')).toHaveLength(0);

    const tAfterRevoke = tAfterPartA + 100 + CHAT_SILENCE_MS + 5_000;
    vi.setSystemTime(tAfterRevoke);
    await sweepStaleSwarm(tAfterRevoke);

    // Re-enroll Slot A to inspect repairs on both Slot A and Slot B -> ZERO silence repairs for revoked workers!
    const slotAFresh = await enrollGeminiSlot(dir, SLOT_A, 'pro', 'PRO Alpha Fresh', true);
    const statusFreshA = await httpJson(`${base}/status`, 'GET', undefined, headersFor(slotAFresh));
    const statusB = await httpJson(`${base}/status`, 'GET', undefined, headersB);
    const allRepairs = [...(statusFreshA.body?.repairs ?? []), ...(statusB.body?.repairs ?? [])];
    expect(allRepairs.filter((r) => r.conversationId === convWorkerRevInit)).toHaveLength(0);
    expect(allRepairs.filter((r) => r.conversationId === convWorkerRevMsg)).toHaveLength(0);
  });

  it('F-P1-3: locks all 5 Bridge cross-slot surfaces (/settings, /status stalled+chatHeldElsewhere, /conversation-deleted + /correlations, target-less resume /commands/redeem, and /compact forged conversationId)', async () => {
    dir = await initTempRuntime('gf-az-rt-fp13-');
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'templates', loopBackend: 'chatgpt' },
      multiAgent: { ...getConfig().multiAgent, enabled: true, recoverAgentTabs: true },
      compaction: { ...getConfig().compaction, auto: false }
    });
    const { base, slot: slotA, headers: headersA, headersFor } = await startPairedBridge(dir, SLOT_A, 'pro');
    const slotB = await enrollGeminiSlot(dir, SLOT_B, 'pro', 'PRO Beta', false);
    const headersB = headersFor(slotB);

    const convA = 'af03000000000001';
    const sessionA = await createSession({ conversationId: convA, provider: 'gemini', title: 'Slot A Prime F-P1-3' });
    await setSessionGeminiSlot(sessionA.id, convA, slotA.slotId);
    await setGoalObjectiveNow(convA, 'Slot A private Red-Team objective');
    await setGoalSwitchNow(convA, 'goal', true, true);
    await recordToolCall({
      tool: 'read',
      requestId: 'req-fp13-slot-a-1',
      args: { paths: ['AGENTS.md'] },
      content: [{ type: 'text', text: 'rules' }],
      outcome: 'ok',
      durationMs: 3,
      startedAt: Date.now() - 2_000,
      conversationId: convA,
      sessionId: sessionA.id,
      evidence: emptyEvidence()
    });
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convA,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: 'u-fp13-a1', text: 'Slot A live task', authoredNow: true, time: Date.now() - 1_000 },
          { kind: 'turn_start', turnId: 't-fp13-a1', questionId: 'u-fp13-a1', time: Date.now() - 900 },
          { kind: 'assistant_message', messageId: 'a-fp13-a1', turnId: 't-fp13-a1', text: 'Working...', state: 'streaming', activeNow: true, time: Date.now() - 500 }
        ]
      },
      headersA
    )).status).toBe(200);

    // --- Surface 1: Slot B POST /settings ({ conversationId: convA, goal: false }) -> 403, Slot A's Goal stays ON! ---
    const settingsGoalOffB = await httpJson(
      `${base}/settings`,
      'POST',
      { conversationId: convA, goal: false },
      headersB
    );
    expect(settingsGoalOffB.status).toBe(403);
    expect(settingsGoalOffB.body.error).toBe('gemini_slot_mismatch');

    const settingsAfterTurnB = await httpJson(
      `${base}/settings`,
      'POST',
      { conversationId: convA, loopAfterTurn: false },
      headersB
    );
    expect(settingsAfterTurnB.status).toBe(403);
    expect(settingsAfterTurnB.body.error).toBe('gemini_slot_mismatch');
    expect(goalSwitchFor(convA)).toMatchObject({ enabled: true, mode: 'goal', afterTurn: true });

    // --- Surface 2: Slot B POST /status ({ openConversations: [convA], stalledConversations: [convA] }) ---
    //     MUST NOT queue stalled recovery on Slot A AND MUST NOT lock Slot A out via chatHeldElsewhere!
    await stopSessionTurn(sessionA.id, 't-fp13-a1', { from: 'test' });
    const statusStalledB = await httpJson(
      `${base}/status`,
      'POST',
      { openConversations: [convA], stalledConversations: [convA] },
      headersB
    );
    expect(statusStalledB.status).toBe(200);
    expect((statusStalledB.body.stopTurns ?? []).filter((s: any) => s.conversationId === convA)).toHaveLength(0);

    // Slot A checks /status: ZERO stalled recovery queued AND geminiStopPermitted STILL delivers stopTurn to Slot A!
    const statusCheckA = await httpJson(`${base}/status`, 'GET', undefined, headersA);
    expect(statusCheckA.status).toBe(200);
    expect((statusCheckA.body.repairs ?? []).filter((r: any) => r.conversationId === convA)).toHaveLength(0);
    expect((statusCheckA.body.stopTurns ?? []).find((s: any) => s.conversationId === convA)).toMatchObject({
      provider: 'gemini',
      conversationId: convA,
      turnId: 't-fp13-a1'
    });

    // End the active turn, re-report openConversations/stalledConversations from Slot B, and verify Slot A's /input/claim
    // is STILL NOT locked out via chatHeldElsewhere!
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convA,
        provider: 'gemini',
        events: [
          { kind: 'assistant_message', messageId: 'a-fp13-a1', turnId: 't-fp13-a1', text: 'Done.', state: 'final', final: true, time: Date.now() - 200 },
          { kind: 'turn_end', turnId: 't-fp13-a1', outcome: 'completed', time: Date.now() - 100 }
        ]
      },
      headersA
    )).status).toBe(200);
    expect((await httpJson(
      `${base}/status`,
      'POST',
      { openConversations: [convA], stalledConversations: [convA] },
      headersB
    )).status).toBe(200);

    const inputClaimCheckId = randomUUID();
    await enqueueInput({
      id: inputClaimCheckId,
      sessionId: sessionA.id,
      provider: 'gemini',
      text: 'Slot A follow-up while Slot B spoofs openConversations',
      mode: 'auto',
      dueAt: Date.now() - 1_000,
      model: 'neon',
      reasoningEffort: 'high'
    });
    const claimAWhileBSpoofs = await httpJson(
      `${base}/input/claim`,
      'POST',
      {
        id: inputClaimCheckId,
        owner: '61:doc-fp13-a-61:0',
        conversationId: convA,
        requiresAuthorization: true,
        provider: 'gemini',
        source: { tab: 61, documentId: 'doc-fp13-a-61', navigationEpoch: 0 }
      },
      headersA
    );
    expect(claimAWhileBSpoofs.status).toBe(200);
    expect(claimAWhileBSpoofs.body.input?.id).toBe(inputClaimCheckId);

    // Complete delivery of inputClaimCheckId so sessionA can accept a fresh queued input for Surface 3
    expect((await httpJson(
      `${base}/input/claim`,
      'POST',
      { id: inputClaimCheckId, owner: '61:doc-fp13-a-61:0', conversationId: convA, authorize: true },
      headersA
    )).body).toEqual({ ok: true });
    expect((await httpJson(
      `${base}/input/ack`,
      'POST',
      {
        id: inputClaimCheckId,
        owner: '61:doc-fp13-a-61:0',
        conversationId: convA,
        messageId: 'u-fp13-claim-ok',
        provider: 'gemini',
        source: { tab: 61, documentId: 'doc-fp13-a-61', navigationEpoch: 0 }
      },
      headersA
    )).status).toBe(200);

    // --- Surface 3: Slot B POST /conversation-deleted & POST /correlations -> 403, ZERO state mutation! ---
    const inputDelGuardId = randomUUID();
    await enqueueInput({
      id: inputDelGuardId,
      sessionId: sessionA.id,
      provider: 'gemini',
      text: 'Queued input protected from Slot B conversation-deleted',
      mode: 'auto',
      dueAt: Date.now() + 60_000,
      model: 'neon',
      reasoningEffort: 'high'
    });
    const delB = await httpJson(
      `${base}/conversation-deleted`,
      'POST',
      { conversationId: convA },
      headersB
    );
    expect(delB.status).toBe(403);
    expect(delB.body.error).toBe('gemini_slot_mismatch');
    expect((await listInputs()).find((r) => r.id === inputDelGuardId)?.state).toBe('queued');

    const forgedRequestId = 'req-fp13-slotb-forged-001';
    const corrB = await httpJson(
      `${base}/correlations`,
      'POST',
      {
        conversationId: convA,
        provider: 'gemini',
        calls: [{ requestId: forgedRequestId, tool: 'read' }]
      },
      headersB
    );
    expect(corrB.status).toBe(403);
    expect(corrB.body.error).toBe('gemini_slot_mismatch');
    expect(requestCorrelation(forgedRequestId)).toBeNull();

    // --- Surface 4: Target-less Gemini resume command (no explicit targetSlotId, e.g. watchdog re-queue) ---
    //     on Slot A's session -> Slot B /commands/redeem REJECTED, Slot A ALLOWED!
    const contTargetless = await openLocalHistoryResumeNow(sessionA.id, {
      reason: 'manual',
      targetProvider: 'gemini'
    });
    expect(contTargetless).toBeTruthy();
    expect(contTargetless!.targetSlotId ?? null).toBeNull();
    const targetlessCmd = queueResume(sessionA.id, contTargetless!.token, undefined, true);
    expect(targetlessCmd).toBeTruthy();

    // Even when Slot B is selected as the active slot, Slot B MUST NOT see or redeem Slot A's target-less resume!
    mainGeminiBrowserOwner.selectSlot(slotB.slotId);
    const statusBTargetless = await httpJson(`${base}/status`, 'GET', undefined, headersB);
    expect(statusBTargetless.body.commandIds ?? []).not.toContain(targetlessCmd!.id);

    const redeemResumeB = await httpJson(
      `${base}/commands/redeem`,
      'POST',
      {
        id: targetlessCmd!.id,
        client: 'client-resume-b',
        provider: 'gemini',
        source: { tab: 88, documentId: 'doc-resume-b', navigationEpoch: 0 }
      },
      headersB
    );
    expect(redeemResumeB.status).toBe(409);
    expect(redeemResumeB.body.error).toBe('gemini_main_browser_not_enrolled');

    const redeemResumeA = await httpJson(
      `${base}/commands/redeem`,
      'POST',
      {
        id: targetlessCmd!.id,
        client: 'client-resume-a',
        provider: 'gemini',
        source: { tab: 89, documentId: 'doc-resume-a', navigationEpoch: 0 }
      },
      headersA
    );
    expect(redeemResumeA.status).toBe(200);
    expect(redeemResumeA.body.command?.id).toBe(targetlessCmd!.id);

    // --- Surface 5: POST /compact with forged body.conversationId from Slot B -> 403, continuation untouched! ---
    const contBeforeSurface5 = continuationForSession(sessionA.id)!;
    expect(contBeforeSurface5).toBeTruthy();
    const forgedSourceAttemptB = await httpJson(
      `${base}/compact`,
      'POST',
      {
        token: contTargetless!.token,
        sourceAttempt: true,
        conversationId: '0000000000000bad'
      },
      headersB
    );
    expect(forgedSourceAttemptB.status).toBe(403);
    expect(forgedSourceAttemptB.body.error).toBe('gemini_slot_mismatch');

    const forgedSourceDispatchB = await httpJson(
      `${base}/compact`,
      'POST',
      {
        token: contTargetless!.token,
        sourceDispatch: true,
        conversationId: '0000000000000bad'
      },
      headersB
    );
    expect(forgedSourceDispatchB.status).toBe(403);
    expect(forgedSourceDispatchB.body.error).toBe('gemini_slot_mismatch');
    expect(continuationForSession(sessionA.id)).toMatchObject({
      token: contBeforeSurface5.token,
      state: contBeforeSurface5.state,
      sourceSend: contBeforeSurface5.sourceSend
    });

    // Also verify an automatic continuation (while compaction.auto === false) is NEVER cancelled by Slot B's forged conversationId!
    const convAutoA = 'af03000000000002';
    const sessAutoA = await createSession({ conversationId: convAutoA, provider: 'gemini', title: 'Slot A Auto Compact' });
    await setSessionGeminiSlot(sessAutoA.id, convAutoA, slotA.slotId);
    const contAutoA = await openLocalHistoryResumeNow(sessAutoA.id, {
      reason: 'auto_compaction',
      targetProvider: 'gemini',
      automatic: true,
      automaticTrigger: 'compaction'
    });
    expect(contAutoA).toBeTruthy();

    const forgedAutoAttemptB = await httpJson(
      `${base}/compact`,
      'POST',
      {
        token: contAutoA!.token,
        sourceAttempt: true,
        conversationId: '0000000000000bad'
      },
      headersB
    );
    expect(forgedAutoAttemptB.status).toBe(403);
    expect(forgedAutoAttemptB.body.error).toBe('gemini_slot_mismatch');
    expect(continuationForSession(sessAutoA.id)).toMatchObject({
      token: contAutoA!.token,
      state: contAutoA!.state
    });
  });

  it('F-P1-8: extension/chatgpt-dom.js geminiUsageSnapshot maps "0% remaining" and "0% còn lại" paired with aria-valuenow="0" to usedPercent: 100 (remainingPercent: 0), NEVER 0% used', async () => {
    const loadDom = (bodyHtml: string) => {
      dom?.window.close();
      dom = new JSDOM(`<!doctype html><html><body>${bodyHtml}</body></html>`, {
        url: 'https://gemini.google.com/usage',
        runScripts: 'outside-only',
        pretendToBeVisual: true
      });
      const win = dom.window as any;
      patchVisibleLayout(win);
      win.eval(chatgptDomSource);
      return win.CLF_DOM;
    };

    // 1. Card text "5-hour limit — 0% remaining" + "Hạn mức hằng tuần — 0% còn lại" with aria-valuenow="0"
    const domZeroRem = loadDom(`
      <header><h1>Usage limits <span class="tier-badge">PRO</span></h1></header>
      <main>
        <section class="usage-card">
          <h2>5-hour limit — 0% remaining</h2>
          <div role="progressbar" aria-valuenow="0" aria-valuemax="100"></div>
          <span>Resets in 2h</span>
        </section>
        <section class="usage-card">
          <h2>Hạn mức hằng tuần — 0% còn lại</h2>
          <div role="progressbar" aria-valuenow="0" aria-valuemax="100"></div>
          <span>Đặt lại sau 3 ngày</span>
        </section>
      </main>
    `);
    const snap = domZeroRem.geminiUsageSnapshot();
    expect(snap).not.toBeNull();
    expect(snap.windows).toHaveLength(2);

    const fiveHour = snap.windows.find((w: any) => w.kind === 'five_hour');
    const weekly = snap.windows.find((w: any) => w.kind === 'weekly');
    expect(fiveHour).toMatchObject({ kind: 'five_hour', usedPercent: 100 });
    expect(fiveHour.usedPercent).not.toBe(0);
    expect(weekly).toMatchObject({ kind: 'weekly', usedPercent: 100 });
    expect(weekly.usedPercent).not.toBe(0);

    // End-to-end check through observeGeminiUsage + reportedGeminiUsageLimits: usedPercent === 100, remainingPercent === 0!
    dir = await initTempRuntime('gf-az-rt-fp18-');
    const slotA = await enrollGeminiSlot(dir, SLOT_A, 'pro', 'PRO Exhausted', true);
    const now = Date.now();
    observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: now,
        windows: snap.windows.map((w: any) => ({
          kind: w.kind,
          usedPercent: w.usedPercent,
          resetAt: w.resetAt ?? now + 3_600_000,
          resetLabel: w.resetLabel
        }))
      },
      { slotId: slotA.slotId, accountLabel: 'PRO Exhausted', tier: 'pro' }
    );
    const reported = reportedGeminiUsageLimits(now).filter((l) => l.slotId === slotA.slotId);
    expect(reported).toHaveLength(2);
    expect(reported.find((l) => l.windowSeconds === 18000)).toMatchObject({
      usedPercent: 100,
      remainingPercent: 0
    });
    expect(reported.find((l) => l.windowSeconds === 604800)).toMatchObject({
      usedPercent: 100,
      remainingPercent: 0
    });

    // 2. aria-valuetext variant ("0% remaining" / "0% còn lại" on the progressbar itself paired with aria-valuenow="0")
    const domAriaValuetext = loadDom(`
      <header><h1>Usage limits <span class="tier-badge">PRO</span></h1></header>
      <main>
        <section class="usage-card">
          <h2>5-hour limit</h2>
          <div role="progressbar" aria-valuenow="0" aria-valuemax="100" aria-valuetext="0% remaining"></div>
          <span>Resets in 1h</span>
        </section>
        <section class="usage-card">
          <h2>Hạn mức hằng tuần</h2>
          <div role="progressbar" aria-valuenow="0" aria-valuemax="100" aria-valuetext="0% còn lại"></div>
          <span>Đặt lại sau 4 ngày</span>
        </section>
      </main>
    `);
    const snapAria = domAriaValuetext.geminiUsageSnapshot();
    expect(snapAria).not.toBeNull();
    expect(snapAria.windows).toHaveLength(2);
    expect(snapAria.windows.find((w: any) => w.kind === 'five_hour')).toMatchObject({ kind: 'five_hour', usedPercent: 100 });
    expect(snapAria.windows.find((w: any) => w.kind === 'weekly')).toMatchObject({ kind: 'weekly', usedPercent: 100 });
  });
});
