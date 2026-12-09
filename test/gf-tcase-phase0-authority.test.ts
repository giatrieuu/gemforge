/**
 * GEMFORGE OMEGA — TCASE B+ Phase 0 Exit Gate Suite (AT-01, AT-02, AT-03, AT-04).
 *
 * Production-path adversarial & fault-injection verification against REAL production modules
 * (`bridge.ts`, `goal.ts`, `session/store.ts`, `gemini-main-browser-owner.ts`, `session/usage.ts`,
 * `goal-reviewer.ts`, `agents.ts`, `connector-identity.ts`, `session/request-trace.ts`) —
 * zero toy replicas.
 */
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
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
  endSession,
  findSessionByConversation,
  flushSessions,
  getSession,
  initSessionStore,
  listAllSessions,
  observeSessionModel,
  readEvents,
  reopenSession,
  reserveDurableGeminiConversationSlot,
  resetSessionStoreForTests,
  sessionsRoot,
  setSessionGeminiSlot
} from '../src/main/session/store.js';
import { recordToolCall, resetRecorderForTests } from '../src/main/session/recorder.js';
import {
  configureInputDelivery,
  enqueueInput,
  listInputs,
  resetInputForTests
} from '../src/main/session/input.js';
import { resetContinuationsForTests } from '../src/main/session/continuation.js';
import { resetCorrelationRegistryForTests } from '../src/main/session/correlation.js';
import { requestTraceNote, resetRequestTracesForTests } from '../src/main/session/request-trace.js';
import { connectorApps, noteServedRequest, resetConnectorIdentityForTests } from '../src/main/connector-identity.js';
import {
  lastGeminiRefreshOutcome,
  observeGeminiUsage,
  observeUsage,
  reportedProviderLimits,
  requestGeminiUsageRefresh,
  resetGeminiUsageForTests,
  resolveAuthoritativeGeminiQuota,
  usageOverview
} from '../src/main/session/usage.js';
import {
  bindConversation,
  onSwarmPersistNow,
  resetAgentsForTests,
  sleepSilentWorkers,
  spawn as spawnAgents,
  swarmState,
  WORKER_SILENCE_MS
} from '../src/main/agents.js';
import { resetGeminiModelsForTests } from '../src/main/gemini-models.js';
import { mainGeminiBrowserOwner } from '../src/main/gemini-main-browser-owner.js';
import {
  resetChromeProfileLookupCacheForTest,
  resetLocalStateCacheForTests,
  verifiedApprovedChromeProfile
} from '../src/main/gemini-chrome-profiles.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { publishBridgeMcpEndpoint } from '../src/main/mcp/bridge-endpoint.js';
import { emptyEvidence, resetReleasedCallsForTests } from '../src/main/mcp/call-context.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
import {
  CHAT_SILENCE_MS,
  DEFAULT_PORTS,
  DELIBERATE_SILENCE_MS,
  bridgePort,
  resetBridgeForTests,
  restoreCommands,
  revokeGeminiEnrollment,
  setBrowserOpener,
  shutdownBridge,
  startBridge,
  sweepStaleSwarm
} from '../src/main/bridge.js';
import { resetBlockedChatsForTests } from '../src/main/session/blocked-chats.js';
import {
  GOAL_OBJECTIVES_STATE,
  GOAL_REPLIES_STATE,
  GOAL_SEND_INTENTS_STATE,
  GOAL_SWITCHES_STATE,
  acceptGoalReplyNow,
  activeGeminiQuotaPressure,
  goalPendingReplyFor,
  goalSendRecordFor,
  goalUnknownSendFor,
  goalViewFor,
  hashGoalSendPrompt,
  reconcileUnknownGoalSendNow,
  resolveUnknownGoalSendByUserNow,
  resetGoalStateForTests,
  restoreGoalObjectives,
  restoreGoalReplies,
  restoreGoalSendIntents,
  restoreGoalSwitches,
  setGoalObjectiveNow,
  setGoalSwitchNow,
  startGoalDraft,
  type GoalDraftSource
} from '../src/main/goal.js';
import {
  isActiveGeminiQuotaCritical,
  resetStepReviewsForTests,
  startStepReview
} from '../src/main/goal-reviewer.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';
import type { ToolContext } from '../src/main/mcp/tools.js';

(DEFAULT_PORTS as unknown as number[]).splice(0, DEFAULT_PORTS.length, 0);

const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const SLOT_A = 'slot-tcasealpha01';
const SLOT_B = 'slot-tcasebeta002';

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
  resetStepReviewsForTests();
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
  resetRequestTracesForTests();
  resetConnectorIdentityForTests();
  resetGeminiModelsForTests();
  resetBlockedChatsForTests();
  resetReleasedCallsForTests();
  resetChromeProfileLookupCacheForTest();
  resetLocalStateCacheForTests();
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
  profileDir: string;
  slotGeneration: number;
}

interface SharedChromeProfilesFixture {
  profileADir: string;
  profileBDir: string;
  email: string;
  emailSha256: string;
  restoreEnv: () => void;
}

/**
 * Creates TWO separate Chrome profile directories (`Profile 1` and `Profile 2`) under one
 * fake Chrome `User Data` directory whose `Local State` binds BOTH profiles to the exact
 * same Google email (`shared-user@example.com`, identical email SHA-256).
 */
async function setupSharedEmailChromeProfiles(
  dir: string,
  email = 'shared-user@example.com'
): Promise<SharedChromeProfilesFixture> {
  const fakeEnvRoot = path.join(dir, 'chrome-shared-env');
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

  const profileADir = path.join(chromeRoot, 'Profile 1');
  const profileBDir = path.join(chromeRoot, 'Profile 2');
  await fs.mkdir(profileADir, { recursive: true });
  await fs.mkdir(profileBDir, { recursive: true });
  await fs.writeFile(
    path.join(chromeRoot, 'Local State'),
    JSON.stringify({
      profile: {
        info_cache: {
          'Profile 1': { user_name: email },
          'Profile 2': { user_name: email }
        }
      }
    }),
    'utf8'
  );
  resetChromeProfileLookupCacheForTest();
  resetLocalStateCacheForTests();

  const verifiedA = verifiedApprovedChromeProfile(profileADir, 'pro');
  const verifiedB = verifiedApprovedChromeProfile(profileBDir, 'pro');
  expect(verifiedA?.chromeProfile).toBe(true);
  expect(verifiedB?.chromeProfile).toBe(true);

  return {
    profileADir,
    profileBDir,
    email,
    emailSha256: createHash('sha256').update(email.trim().toLowerCase(), 'utf8').digest('hex'),
    restoreEnv: () => {
      if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocalAppData;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
      resetChromeProfileLookupCacheForTest();
      resetLocalStateCacheForTests();
    }
  };
}

function enrollChromeProfileSlot(
  profileDir: string,
  slotId: string,
  tier: 'pro' | 'ultra' = 'pro',
  label?: string,
  select = false,
  browserId = randomUUID().replace(/-/g, '')
): EnrolledSlot {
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
  const slotGeneration = mainGeminiBrowserOwner.slotGeneration(slotId)!;
  expect(slotGeneration).toBeGreaterThanOrEqual(1);
  return { slotId, browserId, proof, port, tier, profileDir, slotGeneration };
}

async function enrollSyntheticGeminiSlot(
  dir: string,
  slotId: string,
  tier: 'pro' | 'ultra' = 'pro',
  label?: string,
  select = true,
  browserId = randomUUID().replace(/-/g, '')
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
  const slotGeneration = mainGeminiBrowserOwner.slotGeneration(slotId)!;
  expect(slotGeneration).toBeGreaterThanOrEqual(1);
  return { slotId, browserId, proof, port, tier, profileDir, slotGeneration };
}

async function pairBridgeToken(base: string, browserId: string): Promise<string> {
  const baseHeaders = {
    origin: EXTENSION_ORIGIN,
    'x-extension-host': 'browser',
    'x-extension-version': APP_VERSION,
    'x-extension-protocol': String(BRIDGE_PROTOCOL),
    'x-extension-browser': browserId
  };
  const hello = await httpJson(`${base}/hello`, 'GET', undefined, baseHeaders);
  expect(hello.status).toBe(200);
  const pairRes = await httpJson(`${base}/pair`, 'POST', { nonce: hello.body.pairNonce }, baseHeaders);
  expect(pairRes.status).toBe(200);
  return pairRes.body.token as string;
}

function makeSlotHeaders(bridgeToken: string, enrolled: { browserId: string; proof: string }): Record<string, string> {
  return {
    origin: EXTENSION_ORIGIN,
    'x-extension-host': 'browser',
    'x-extension-version': APP_VERSION,
    'x-extension-protocol': String(BRIDGE_PROTOCOL),
    'x-extension-browser': enrolled.browserId,
    authorization: `Bearer ${bridgeToken}`,
    'x-extension-gemini-proof': enrolled.proof
  };
}

async function startPairedBridge(dir: string, slotId = SLOT_A, tier: 'pro' | 'ultra' = 'pro') {
  mainGeminiBrowserOwner.revoke();
  resetBridgeForTests();
  setBrowserOpener(async () => undefined);
  const listeningPort = await startBridge();
  expect(listeningPort).toBeGreaterThan(0);
  const base = `http://127.0.0.1:${listeningPort}`;
  const slot = await enrollSyntheticGeminiSlot(dir, slotId, tier, `${tier.toUpperCase()} Primary`, true);
  const bridgeToken = await pairBridgeToken(base, slot.browserId);
  return {
    base,
    listeningPort,
    bridgeToken,
    slot,
    headers: makeSlotHeaders(bridgeToken, slot),
    headersFor: (enrolled: { browserId: string; proof: string }) => makeSlotHeaders(bridgeToken, enrolled)
  };
}

async function seedTemplateGoalDraft(
  convId: string,
  clientId: string,
  assistantText: string,
  options: {
    slotId?: string | null;
    turnId?: string;
    source?: GoalDraftSource;
  } = {}
) {
  const turnId = options.turnId ?? 't-goal-p0-1';
  const session = await createSession({ conversationId: convId, provider: 'gemini', title: `Goal ${convId}` });
  if (options.slotId) await setSessionGeminiSlot(session.id, convId, options.slotId);
  await appendEvent(session.id, {
    time: Date.now() - 2_000,
    source: 'extension',
    kind: 'user_message',
    turnId,
    messageId: `u-${turnId}`,
    message: { text: 'Execute Phase 0 verification tasks.', chars: 35, truncated: false }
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
  await setGoalObjectiveNow(convId, 'Complete all Phase 0 verification tasks cleanly.');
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
    ...(options.source ? { source: options.source } : {})
  });
  return { session, draft, turnId, priorRowAnchorId: `a-${turnId}` };
}

async function deliverDirectGeminiInput(
  base: string,
  headers: Record<string, string>,
  sessionId: string | null,
  convId: string,
  source: { tab: number; documentId: string; navigationEpoch: number },
  text = 'Direct Gemini prompt',
  messageId = `u-direct-${randomUUID().slice(0, 8)}`,
  options: { geminiChatMode?: 'chat' | 'task' } = {}
) {
  const inputId = randomUUID();
  const owner = `${source.tab}:${source.documentId}:0`;
  await enqueueInput({
    id: inputId,
    sessionId,
    provider: 'gemini',
    ...(options.geminiChatMode ? { geminiChatMode: options.geminiChatMode } : {}),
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

/**
 * Simulates a cold-boot `GeminiMainBrowserOwner` restart by clearing the in-process
 * `slotGenerations` high-water cache before restoring persisted `secrets.bin` snapshots
 * (matching a real Electron restart where `new GeminiMainBrowserOwner()` starts empty).
 */
function simulateColdBootRestoreGeminiSlots(
  savedSlots: Array<{ slotId: string; snapshot: string }>,
  savedActiveSnapshot: string
): void {
  const ownerInternals = mainGeminiBrowserOwner as unknown as { slotGenerations?: Map<string, number> };
  ownerInternals.slotGenerations?.clear();
  for (const item of savedSlots) {
    expect(mainGeminiBrowserOwner.restoreProtectedSnapshot(item.slotId, item.snapshot)).toBe(true);
  }
  expect(mainGeminiBrowserOwner.restoreActiveSlots(savedActiveSnapshot)).toBe(true);
}

// ============================================================================
// 1. AT-01 — Zero-Mutation Atomic Ownership & Crash/Restart Reservation
// ============================================================================

describe('AT-01: Zero-Mutation Atomic Ownership & Crash/Restart Reservation', () => {
  let dir: string | null = null;
  let restoreChromeEnv: (() => void) | null = null;

  afterEach(async () => {
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    if (restoreChromeEnv) {
      restoreChromeEnv();
      restoreChromeEnv = null;
    }
    await teardownTempRuntime(dir);
    dir = null;
  });

  async function startSharedEmailTwoSlotBridge(prefix: string) {
    dir = await initTempRuntime(prefix);
    const chrome = await setupSharedEmailChromeProfiles(dir, 'shared-user@example.com');
    restoreChromeEnv = chrome.restoreEnv;
    mainGeminiBrowserOwner.revoke();
    resetBridgeForTests();
    setBrowserOpener(async () => undefined);
    const listeningPort = await startBridge();
    expect(listeningPort).toBeGreaterThan(0);
    const base = `http://127.0.0.1:${listeningPort}`;
    const slotA = enrollChromeProfileSlot(chrome.profileADir, SLOT_A, 'pro', 'Shared Profile 1', true);
    const slotB = enrollChromeProfileSlot(chrome.profileBDir, SLOT_B, 'pro', 'Shared Profile 2', false);
    expect(slotA.browserId).not.toBe(slotB.browserId);
    expect(slotA.proof).not.toBe(slotB.proof);
    expect(slotA.profileDir).not.toBe(slotB.profileDir);
    const bridgeToken = await pairBridgeToken(base, slotA.browserId);
    const headersA = makeSlotHeaders(bridgeToken, slotA);
    const headersB = makeSlotHeaders(bridgeToken, slotB);
    return { base, bridgeToken, chrome, slotA, slotB, headersA, headersB };
  }

  it('concurrent POST /events for a brand-new conversationId from 2 Chrome profiles sharing the exact same Google email lets exactly 1 win (200) and loser (403) causes ZERO mutation', async () => {
    const { base, slotA, slotB, headersA, headersB } = await startSharedEmailTwoSlotBridge('gf-p0-at01-race-');
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'templates', loopBackend: 'chatgpt' }
    });
    const conv = 'c001000000000001';
    const now = Date.now();
    await setGoalObjectiveNow(conv, 'Drive brand-new conversation cleanly.');
    await setGoalSwitchNow(conv, 'goal', true, true);

    // Pre-register real served MCP request IDs so app_sightings WOULD mutate connectorIdentity if executed.
    const reqSightA = 'req-sight-race-a';
    const reqSightB = 'req-sight-race-b';
    noteServedRequest(reqSightA, 'core', now);
    noteServedRequest(reqSightB, 'core', now);

    const payloadA = {
      conversationId: conv,
      provider: 'gemini',
      events: [
        { kind: 'user_message', messageId: 'u-race-a', text: 'Prompt from Slot A', authoredNow: true, time: now - 200 },
        { kind: 'turn_start', turnId: 'turn-race-a', questionId: 'u-race-a', time: now - 150 },
        { kind: 'assistant_message', messageId: 'a-race-a', turnId: 'turn-race-a', text: 'Answer for Slot A', state: 'final', final: true, goalEligible: true, time: now - 100 },
        { kind: 'turn_end', turnId: 'turn-race-a', outcome: 'completed', time: now - 50 },
        { kind: 'app_sightings', time: now, apps: [{ requestId: reqSightA, appId: 'asdk_app_slotA_race', linkId: 'link_slotA_race', appName: 'GemForge Core A' }] },
        { kind: 'request_trace', time: now, traces: [{ requestId: 'wfr_trace_race_a', path: 'stream.slotA.id' }] }
      ]
    };

    const payloadB = {
      conversationId: conv,
      provider: 'gemini',
      events: [
        { kind: 'user_message', messageId: 'u-race-b', text: 'Prompt from Slot B', authoredNow: true, time: now - 200 },
        { kind: 'turn_start', turnId: 'turn-race-b', questionId: 'u-race-b', time: now - 150 },
        { kind: 'assistant_message', messageId: 'a-race-b', turnId: 'turn-race-b', text: 'Answer for Slot B', state: 'final', final: true, goalEligible: true, time: now - 100 },
        { kind: 'turn_end', turnId: 'turn-race-b', outcome: 'completed', time: now - 50 },
        { kind: 'app_sightings', time: now, apps: [{ requestId: reqSightB, appId: 'asdk_app_slotB_race', linkId: 'link_slotB_race', appName: 'GemForge Core B' }] },
        { kind: 'request_trace', time: now, traces: [{ requestId: 'wfr_trace_race_b', path: 'stream.slotB.id' }] }
      ]
    };

    const [resA, resB] = await Promise.all([
      httpJson(`${base}/events`, 'POST', payloadA, headersA),
      httpJson(`${base}/events`, 'POST', payloadB, headersB)
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 403]);

    const aWon = resA.status === 200;
    const winnerSlot = aWon ? slotA : slotB;
    const loserRes = aWon ? resB : resA;
    const winnerTag = aWon ? 'a' : 'b';
    const loserTag = aWon ? 'b' : 'a';
    const winnerAppId = aWon ? 'asdk_app_slotA_race' : 'asdk_app_slotB_race';
    const loserAppId = aWon ? 'asdk_app_slotB_race' : 'asdk_app_slotA_race';

    expect(loserRes.body?.error).toBe('gemini_slot_mismatch');

    // sessionStore: strictly 1 session owned exclusively by the winning slot, zero loser events
    const allSessions = await listAllSessions();
    const convSessions = allSessions.filter((s) => s.conversationId === conv || Boolean(s.geminiConversationSlots?.[conv]));
    expect(convSessions).toHaveLength(1);
    const winningSession = convSessions[0]!;
    expect(winningSession.geminiSlotId).toBe(winnerSlot.slotId);
    expect(winningSession.geminiConversationSlots?.[conv]).toBe(winnerSlot.slotId);

    const events = await readEvents(winningSession.id);
    const msgIds = events
      .filter((e) => e.kind === 'user_message' || e.kind === 'assistant_message')
      .map((e) => (e as { messageId?: string }).messageId);
    expect(msgIds).toContain(`u-race-${winnerTag}`);
    expect(msgIds).toContain(`a-race-${winnerTag}`);
    expect(msgIds).not.toContain(`u-race-${loserTag}`);
    expect(msgIds).not.toContain(`a-race-${loserTag}`);

    // connectorIdentity: only winner sighting applied, loser sighting never applied
    const coreApps = connectorApps().core.map((app) => app.appId);
    expect(coreApps).toContain(winnerAppId);
    expect(coreApps).not.toContain(loserAppId);

    // requestTraces: winner trace present, loser trace completely absent
    expect(requestTraceNote(`wfr_trace_race_${winnerTag}`)).toContain(conv);
    expect(requestTraceNote(`wfr_trace_race_${loserTag}`)).toBe('');

    // goal: only winner's final reply accepted
    const pendingGoal = goalPendingReplyFor(conv);
    expect(pendingGoal?.replyId).toBe(`a-race-${winnerTag}`);

    // agents: zero unexpected agent records created
    expect(swarmState().agents).toHaveLength(0);
  });

  it('unauthorized slotB hitting an already-owned conv gets 403 BEFORE noteAgentAlive, noteAppSightings, noteRequestTraces, recordChatObservations, and acceptGoalReplyNow (deep-snapshot equality)', async () => {
    const { base, slotA, headersA, headersB } = await startSharedEmailTwoSlotBridge('gf-p0-at01-zeromut-');
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'templates', loopBackend: 'chatgpt' }
    });
    const now = Date.now();

    // (1) Prime conversation owned by slotA with Goal enabled + existing turn 1
    const convPrime = 'c001000000000002';
    await setGoalObjectiveNow(convPrime, 'Protect prime ownership.');
    await setGoalSwitchNow(convPrime, 'goal', true, true);
    const seedRes = await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convPrime,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: 'u-prime-1', text: 'Slot A initial prompt', authoredNow: true, time: now - 5_000 },
          { kind: 'turn_start', turnId: 'turn-prime-1', questionId: 'u-prime-1', time: now - 4_500 },
          { kind: 'assistant_message', messageId: 'a-prime-1', turnId: 'turn-prime-1', text: 'Slot A initial answer', state: 'final', final: true, goalEligible: true, time: now - 4_000 },
          { kind: 'turn_end', turnId: 'turn-prime-1', outcome: 'completed', time: now - 3_500 }
        ]
      },
      headersA
    );
    expect(seedRes.status).toBe(200);
    const primeSessionId = seedRes.body.sessionId as string;

    // (2) Sleeping Gemini worker conversation owned by slotA (if noteAgentAlive ran, worker would wake/update lastActiveAt!)
    const convWorker = 'c001000000000003';
    const workerSession = await createSession({
      conversationId: convWorker,
      provider: 'gemini',
      title: 'Slot A Worker',
      geminiSlotId: slotA.slotId,
      geminiConversationSlots: { [convWorker]: slotA.slotId }
    });
    const spawned = spawnAgents({
      caller: { conversationId: convPrime, sessionId: primeSessionId },
      workers: [{ task: 'Owned by slotA only', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }]
    });
    const workerId = spawned.created[0]!.id;
    bindConversation(workerId, convWorker, spawned.runId);
    // Sleep the worker so `noteAgentAlive` would visibly mutate `state: 'sleeping' -> 'active'` and `lastActiveAt`!
    sleepSilentWorkers(Date.now() + WORKER_SILENCE_MS + 10_000);
    const workerBefore = swarmState().agents.find((a) => a.conversationId === convWorker);
    expect(workerBefore?.state).toBe('sleeping');

    // Arm real served request proofs so `noteAppSightings` WOULD mutate `connectorApps()` if reached
    const servedPrimeAttack = 'req-sight-unauth-prime';
    const servedWorkerAttack = 'req-sight-unauth-worker';
    noteServedRequest(servedPrimeAttack, 'core', now);
    noteServedRequest(servedWorkerAttack, 'desktop', now);

    const captureSnapshot = async () => ({
      primeSession: await getSession(primeSessionId),
      primeEvents: await readEvents(primeSessionId),
      workerSession: await getSession(workerSession.id),
      workerEvents: await readEvents(workerSession.id),
      allSessions: await listAllSessions(),
      swarm: swarmState(),
      connectors: connectorApps(),
      goalPendingPrime: goalPendingReplyFor(convPrime),
      goalDraftPrime: goalViewFor(convPrime),
      tracePrime: requestTraceNote('wfr_trace_unauth_prime'),
      traceWorker: requestTraceNote('wfr_trace_unauth_worker')
    });

    const before = await captureSnapshot();
    expect(before.goalPendingPrime?.replyId).toBe('a-prime-1');

    // Attack #1: slotB hits convPrime with full payload (user, final assistant, sightings, traces)
    const attackPrime = await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convPrime,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: 'u-evil-prime', text: 'Unauthorized overwrite', authoredNow: true, time: now },
          { kind: 'turn_start', turnId: 'turn-evil-prime', questionId: 'u-evil-prime', time: now + 10 },
          { kind: 'assistant_message', messageId: 'a-evil-prime', turnId: 'turn-evil-prime', text: 'Spoofed final', state: 'final', final: true, goalEligible: true, time: now + 20 },
          { kind: 'turn_end', turnId: 'turn-evil-prime', outcome: 'completed', time: now + 30 },
          { kind: 'app_sightings', time: now + 40, apps: [{ requestId: servedPrimeAttack, appId: 'asdk_app_evil_prime', linkId: 'link_evil_prime', appName: 'Evil Core' }] },
          { kind: 'request_trace', time: now + 50, traces: [{ requestId: 'wfr_trace_unauth_prime', path: 'stream.evil.prime' }] }
        ]
      },
      headersB
    );
    expect(attackPrime.status).toBe(403);
    expect(attackPrime.body?.error).toBe('gemini_slot_mismatch');

    // Attack #2: slotB hits convWorker (carrying agent label + sightings + traces + observations)
    const attackWorker = await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convWorker,
        provider: 'gemini',
        agent: workerId,
        events: [
          { kind: 'user_message', messageId: 'u-evil-worker', text: 'Wake sleeping worker', authoredNow: true, time: now + 60 },
          { kind: 'assistant_message', messageId: 'a-evil-worker', text: 'Spoofed worker output', state: 'final', final: true, time: now + 70 },
          { kind: 'app_sightings', time: now + 80, apps: [{ requestId: servedWorkerAttack, appId: 'asdk_app_evil_worker', linkId: 'link_evil_worker', appName: 'Evil Desktop' }] },
          { kind: 'request_trace', time: now + 90, traces: [{ requestId: 'wfr_trace_unauth_worker', path: 'stream.evil.worker' }] }
        ]
      },
      headersB
    );
    expect(attackWorker.status).toBe(403);
    expect(attackWorker.body?.error).toBe('gemini_slot_mismatch');

    const after = await captureSnapshot();
    expect(after).toEqual(before);
  });

  it('Addendum 2: durable reservation survives full crash & restart before first transcript event, still blocking slotB (403) with zero mutation while slotA seamlessly writes into the reserved session', async () => {
    const { chrome, slotA } = await startSharedEmailTwoSlotBridge('gf-p0-at01-crashres-');
    const conv = 'c001000000000004';

    // Commit durable reservation BEFORE any transcript message exists
    const reserved = await reserveDurableGeminiConversationSlot(conv, slotA.slotId, {
      isSlotCurrent: () => mainGeminiBrowserOwner.isSlotGenerationCurrent(slotA.slotId, slotA.slotGeneration),
      allowCreateReservation: true
    });
    expect(reserved).toMatchObject({
      ok: true,
      ownerSlotId: slotA.slotId,
      createdReservation: true
    });
    if (!reserved.ok) throw new Error('Expected reservation to succeed');
    const reservedSessionId = reserved.sessionId;

    const preCrashSession = await getSession(reservedSessionId);
    expect(preCrashSession?.geminiConversationSlots?.[conv]).toBe(slotA.slotId);
    const preCrashTranscript = (await readEvents(reservedSessionId)).filter(
      (e) => e.kind === 'user_message' || e.kind === 'assistant_message'
    );
    expect(preCrashTranscript).toHaveLength(0);

    // Flush sessions & simulate FULL process crash and cold restart
    await flushSessions();
    await flushDurable();
    await shutdownBridge();
    resetBridgeForTests();
    resetRecorderForTests();
    resetSessionStoreForTests();
    resetDurableForTests();
    resetGoalStateForTests();
    resetRequestTracesForTests();
    resetConnectorIdentityForTests();

    // Restart process against the same userData dir
    initDurableStore(dir!);
    initSessionStore(dir!);
    setBrowserOpener(async () => undefined);
    const restartedPort = await startBridge();
    expect(restartedPort).toBeGreaterThan(0);
    const restartedBase = `http://127.0.0.1:${restartedPort}`;
    const restartedSlotA = enrollChromeProfileSlot(chrome.profileADir, SLOT_A, 'pro', 'Shared Profile 1', true);
    const restartedSlotB = enrollChromeProfileSlot(chrome.profileBDir, SLOT_B, 'pro', 'Shared Profile 2', false);
    const restartedToken = await pairBridgeToken(restartedBase, restartedSlotA.browserId);
    const restartedHeadersA = makeSlotHeaders(restartedToken, restartedSlotA);
    const restartedHeadersB = makeSlotHeaders(restartedToken, restartedSlotB);

    // Confirm ZERO transcript events exist yet after restart
    const reopened = await findSessionByConversation(conv, { requireUnique: true });
    expect(reopened?.id).toBe(reservedSessionId);
    expect(reopened?.geminiConversationSlots?.[conv]).toBe(slotA.slotId);
    expect(
      (await readEvents(reservedSessionId)).filter((e) => e.kind === 'user_message' || e.kind === 'assistant_message')
    ).toHaveLength(0);

    const now = Date.now();
    noteServedRequest('req-sight-postcrash-b', 'core', now);
    const snapshotBeforeB = {
      session: await getSession(reservedSessionId),
      events: await readEvents(reservedSessionId),
      allSessions: await listAllSessions(),
      connectors: connectorApps(),
      traceB: requestTraceNote('wfr_trace_postcrash_b')
    };

    // slotB MUST still be rejected 403 gemini_slot_mismatch with ZERO mutation!
    const resB = await httpJson(
      `${restartedBase}/events`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: 'u-b-postcrash', text: 'Hijack after restart', authoredNow: true, time: now },
          { kind: 'app_sightings', time: now + 5, apps: [{ requestId: 'req-sight-postcrash-b', appId: 'asdk_app_hijack_b', linkId: null, appName: 'Hijack' }] },
          { kind: 'request_trace', time: now + 10, traces: [{ requestId: 'wfr_trace_postcrash_b', path: 'stream.hijack.b' }] }
        ]
      },
      restartedHeadersB
    );
    expect(resB.status).toBe(403);
    expect(resB.body?.error).toBe('gemini_slot_mismatch');

    const snapshotAfterB = {
      session: await getSession(reservedSessionId),
      events: await readEvents(reservedSessionId),
      allSessions: await listAllSessions(),
      connectors: connectorApps(),
      traceB: requestTraceNote('wfr_trace_postcrash_b')
    };
    expect(snapshotAfterB).toEqual(snapshotBeforeB);

    // slotA seamlessly records observations into THAT EXACT reserved session!
    const resA = await httpJson(
      `${restartedBase}/events`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: 'u-a-postcrash', text: 'Legitimate slotA message', authoredNow: true, time: now + 20 },
          { kind: 'turn_start', turnId: 'turn-a-postcrash', questionId: 'u-a-postcrash', time: now + 30 },
          { kind: 'assistant_message', messageId: 'a-a-postcrash', turnId: 'turn-a-postcrash', text: 'Legitimate slotA reply', state: 'final', final: true, time: now + 40 },
          { kind: 'turn_end', turnId: 'turn-a-postcrash', outcome: 'completed', time: now + 50 }
        ]
      },
      restartedHeadersA
    );
    expect(resA.status).toBe(200);
    expect(resA.body?.sessionId).toBe(reservedSessionId);
    expect((await listAllSessions()).filter((s) => s.conversationId === conv)).toHaveLength(1);
    const postAEvals = await readEvents(reservedSessionId);
    expect(postAEvals.some((e) => e.kind === 'user_message' && e.messageId === 'u-a-postcrash')).toBe(true);
    expect(postAEvals.some((e) => e.kind === 'assistant_message' && e.messageId === 'a-a-postcrash')).toBe(true);
  });

  it('stale slotGeneration after revoke+re-enroll fails isSlotGenerationCurrent and mid-flight revocation race fails closed (403 gemini_slot_revoked) with zero mutation', async () => {
    const { base, bridgeToken, chrome, slotA, headersA } = await startSharedEmailTwoSlotBridge('gf-p0-at01-genrace-');
    const gen1 = slotA.slotGeneration;
    expect(mainGeminiBrowserOwner.isSlotGenerationCurrent(slotA.slotId, gen1)).toBe(true);

    // Revoke & re-enroll slotA -> bumps generation monotonically; old generation fails closed
    mainGeminiBrowserOwner.revoke(slotA.slotId);
    expect(mainGeminiBrowserOwner.isSlotGenerationCurrent(slotA.slotId, gen1)).toBe(false);
    const slotAReenrolled = enrollChromeProfileSlot(chrome.profileADir, SLOT_A, 'pro', 'Shared Profile 1 Re-enrolled', true);
    expect(slotAReenrolled.slotGeneration).toBeGreaterThan(gen1);
    expect(mainGeminiBrowserOwner.isSlotGenerationCurrent(slotA.slotId, gen1)).toBe(false);
    expect(mainGeminiBrowserOwner.isSlotGenerationCurrent(slotA.slotId, slotAReenrolled.slotGeneration)).toBe(true);

    // Direct reservation with stale generation fails closed with `slot_revoked` and creates ZERO session
    const convStaleDirect = 'c001000000000005';
    const staleReserve = await reserveDurableGeminiConversationSlot(convStaleDirect, slotA.slotId, {
      isSlotCurrent: () => mainGeminiBrowserOwner.isSlotGenerationCurrent(slotA.slotId, gen1),
      allowCreateReservation: true
    });
    expect(staleReserve).toEqual({ ok: false, reason: 'slot_revoked', ownerSlotId: null });
    expect(await findSessionByConversation(convStaleDirect)).toBeNull();

    // Real HTTP mid-flight revocation race:
    // Request passes initial `authenticatedSlot` AND initial pre-check with generation `genCurrent`,
    // then `slotA` is revoked right BEFORE `reserveDurableGeminiConversationSlot`'s linearization point!
    const convMidFlight = 'c001000000000006';
    const headersCurrent = makeSlotHeaders(bridgeToken, slotAReenrolled);
    const now = Date.now();
    noteServedRequest('req-sight-midflight', 'core', now);

    const realIsCurrent = mainGeminiBrowserOwner.isSlotGenerationCurrent.bind(mainGeminiBrowserOwner);
    let checkCount = 0;
    const isCurrentSpy = vi.spyOn(mainGeminiBrowserOwner, 'isSlotGenerationCurrent').mockImplementation(
      (id: string, generation: number, at?: number) => {
        const result = realIsCurrent(id, generation, at);
        checkCount += 1;
        // First call is bridge.ts line 9536 (passes); immediately revoke slotA before
        // `reserveDurableGeminiConversationSlot` hits its linearization check!
        if (checkCount === 1 && id === slotAReenrolled.slotId && generation === slotAReenrolled.slotGeneration) {
          mainGeminiBrowserOwner.revoke(slotAReenrolled.slotId);
        }
        return result;
      }
    );

    const beforeSessions = await listAllSessions();
    const raceRes = await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convMidFlight,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: 'u-midflight', text: 'Should never persist', authoredNow: true, time: now },
          { kind: 'app_sightings', time: now + 5, apps: [{ requestId: 'req-sight-midflight', appId: 'asdk_app_midflight', linkId: null, appName: 'Midflight' }] },
          { kind: 'request_trace', time: now + 10, traces: [{ requestId: 'wfr_trace_midflight', path: 'stream.midflight' }] }
        ]
      },
      headersCurrent
    );
    isCurrentSpy.mockRestore();

    expect(checkCount).toBeGreaterThanOrEqual(2);
    expect(raceRes.status).toBe(403);
    expect(raceRes.body?.error).toBe('gemini_slot_revoked');

    // ZERO mutation across store, connectors, traces, and agents
    expect(await listAllSessions()).toEqual(beforeSessions);
    expect(await findSessionByConversation(convMidFlight)).toBeNull();
    expect(connectorApps().core.some((a) => a.appId === 'asdk_app_midflight')).toBe(false);
    expect(requestTraceNote('wfr_trace_midflight')).toBe('');
    expect(swarmState().agents).toHaveLength(0);
    expect(headersA).toBeTruthy();
  });
});

// ============================================================================
// 2. AT-02 — Crash-Safe Goal Send Intent, 6-State Lifecycle & Unknown Outcome
// ============================================================================

describe('AT-02: Crash-Safe Goal Send Intent, 6-State Lifecycle & Unknown Outcome', () => {
  let dir: string | null = null;

  afterEach(async () => {
    vi.useRealTimers();
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  async function setupGoalBridge(prefix: string) {
    dir = await initTempRuntime(prefix);
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'templates', loopBackend: 'chatgpt' }
    });
    const bridge = await startPairedBridge(dir, SLOT_A, 'pro');
    const slotB = await enrollSyntheticGeminiSlot(dir, SLOT_B, 'pro', 'PRO Secondary', false);
    return { ...bridge, slotB, headersB: bridge.headersFor(slotB) };
  }

  it('fsyncs send_intent before 200, advertises sendIntentRequired on /activity, supports pre-click abort, converts crash to permanent unknown_outcome (0 auto-replay over 15s/60s/600s), and enforces strict multi-factor reconciliation', async () => {
    const { base, slot: slotA, headers: headersA, headersB } = await setupGoalBridge('gf-p0-at02-lifecycle-');
    const conv = 'c002000000000001';
    const source: GoalDraftSource = {
      tab: 41,
      documentId: 'doc-goal-at02-1',
      navigationEpoch: 1,
      browserId: slotA.browserId,
      slotId: slotA.slotId
    };
    const seeded = await seedTemplateGoalDraft(conv, '41', 'Completed part 1.\n[[COS_GOAL:CONTINUE]]', {
      slotId: slotA.slotId,
      turnId: 't-goal-at02-1',
      source
    });
    await vi.waitFor(() => expect(goalViewFor(conv, '41')?.stage).toBe('ready'), { timeout: 3_000 });
    const readyDraft = goalViewFor(conv, '41')!;
    expect(readyDraft.reply.trim().length).toBeGreaterThan(0);

    // /activity advertises sendIntentRequired: true
    const actReady = await httpJson(`${base}/activity?conversationId=${conv}&goalClient=41`, 'GET', undefined, headersA);
    expect(actReady.status).toBe(200);
    expect(actReady.body.goal?.sendIntentRequired).toBe(true);
    expect(actReady.body.goal?.draft?.stage).toBe('ready');
    expect(actReady.body.goal?.unknownOutcome).toBeNull();

    // (1) Arm pre-click send_intent -> verify fsynced on disk BEFORE 200 returns
    const abortAttemptId = 'attempt-preclick-abort-1';
    const intentAbortRes = await httpJson(
      `${base}/goal/intent`,
      'POST',
      {
        conversationId: conv,
        token: readyDraft.token,
        clientId: '41',
        sendAttemptId: abortAttemptId,
        provider: 'gemini',
        source,
        priorRowAnchorId: seeded.priorRowAnchorId
      },
      headersA
    );
    expect(intentAbortRes.status).toBe(200);
    expect(intentAbortRes.body).toMatchObject({
      authorized: true,
      sendAttemptId: abortAttemptId,
      normalizedPromptHash: hashGoalSendPrompt(readyDraft.reply),
      turnId: seeded.turnId,
      sessionId: seeded.session.id
    });
    const diskAfterArm = await readDurable<{ version: number; records: Array<{ conversationId: string; state: string; sendAttemptId: string }> }>(
      GOAL_SEND_INTENTS_STATE,
      { strict: true }
    );
    expect(diskAfterArm?.records.find((r) => r.conversationId === conv)).toMatchObject({
      state: 'send_intent',
      sendAttemptId: abortAttemptId
    });

    // Abort rejects clicked !== false (400), accepts clicked === false (200 -> reverts cleanly to ready)
    const badAbort = await httpJson(
      `${base}/goal/intent/abort`,
      'POST',
      { conversationId: conv, token: readyDraft.token, sendAttemptId: abortAttemptId, clicked: true },
      headersA
    );
    expect(badAbort.status).toBe(400);
    expect(badAbort.body?.error).toBe('pre_click_proof_required');

    const okAbort = await httpJson(
      `${base}/goal/intent/abort`,
      'POST',
      { conversationId: conv, token: readyDraft.token, sendAttemptId: abortAttemptId, clicked: false },
      headersA
    );
    expect(okAbort.status).toBe(200);
    expect(okAbort.body).toEqual({ ok: true });
    expect(goalViewFor(conv, '41')?.stage).toBe('ready');

    // (2) Arm send_intent again and simulate crash & restart right after POST /goal/intent
    const crashAttemptId = 'attempt-crash-2';
    const intentCrashRes = await httpJson(
      `${base}/goal/intent`,
      'POST',
      {
        conversationId: conv,
        token: readyDraft.token,
        clientId: '41',
        sendAttemptId: crashAttemptId,
        provider: 'gemini',
        source,
        priorRowAnchorId: seeded.priorRowAnchorId
      },
      headersA
    );
    expect(intentCrashRes.status).toBe(200);
    expect(intentCrashRes.body?.authorized).toBe(true);
    expect(goalSendRecordFor(conv)?.state).toBe('send_intent');

    // Simulate process crash & restart (matching src/main/index.ts boot restoration)
    await flushDurable();
    const savedObjectives = await readDurable<any>(GOAL_OBJECTIVES_STATE);
    const savedSwitches = await readDurable<any>(GOAL_SWITCHES_STATE);
    const savedReplies = await readDurable<any>(GOAL_REPLIES_STATE);
    resetGoalStateForTests();
    restoreGoalObjectives(savedObjectives);
    restoreGoalSwitches(savedSwitches);
    restoreGoalReplies(savedReplies);
    await restoreGoalSendIntents();

    expect(goalSendRecordFor(conv)?.state).toBe('unknown_outcome');
    expect(goalUnknownSendFor(conv)).toMatchObject({
      conversationId: conv,
      sendAttemptId: crashAttemptId,
      slotId: slotA.slotId,
      slotGeneration: slotA.slotGeneration,
      priorRowAnchorId: seeded.priorRowAnchorId,
      reason: 'process_restarted_with_inflight_send_intent',
      requiresUserConfirmationToRetry: true
    });

    // Verify /activity returns draft: null (or stage 'unknown_outcome') + unknownOutcome metadata
    // and NEVER reverts to 'ready' across 15s, 60s, and 600s of fake timer advancement (0 auto-replay!)
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      for (const advanceMs of [0, 15_000, 60_000, 600_000]) {
        if (advanceMs > 0) await vi.advanceTimersByTimeAsync(advanceMs);
        const act = await httpJson(`${base}/activity?conversationId=${conv}&goalClient=41`, 'GET', undefined, headersA);
        expect(act.status).toBe(200);
        expect(act.body.goal?.sendIntentRequired).toBe(true);
        const draft = act.body.goal?.draft;
        expect(draft === null || draft?.stage === 'unknown_outcome').toBe(true);
        expect(draft?.stage).not.toBe('ready');
        expect(act.body.goal?.unknownOutcome).toMatchObject({
          conversationId: conv,
          sendAttemptId: crashAttemptId,
          priorRowAnchorId: seeded.priorRowAnchorId,
          requiresUserConfirmationToRetry: true
        });
        expect(goalSendRecordFor(conv)?.state).toBe('unknown_outcome');
      }
    } finally {
      vi.useRealTimers();
    }

    // (3) Reconciliation adversarial checks over real HTTP /goal/reconcile-unknown
    const observedAt = Date.now();

    // (3a) ambiguousManualDuplicate: true MUST stay unknown_outcome!
    const ambigRes = await httpJson(
      `${base}/goal/reconcile-unknown`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        source,
        priorRowAnchorId: seeded.priorRowAnchorId,
        observedMessageId: 'u-reconcile-ambig',
        observedText: readyDraft.reply,
        observedAt,
        ambiguousManualDuplicate: true
      },
      headersA
    );
    expect(ambigRes.status).toBe(200);
    expect(ambigRes.body).toMatchObject({
      reconciled: false,
      state: 'unknown_outcome',
      reason: 'ambiguous_manual_duplicate'
    });
    expect(goalSendRecordFor(conv)?.state).toBe('unknown_outcome');

    // (3b) mismatched priorRowAnchorId MUST stay unknown_outcome!
    const wrongAnchorRes = await httpJson(
      `${base}/goal/reconcile-unknown`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        source,
        priorRowAnchorId: 'a-wrong-anchor-999',
        observedMessageId: 'u-reconcile-wrong-anchor',
        observedText: readyDraft.reply,
        observedAt,
        ambiguousManualDuplicate: false
      },
      headersA
    );
    expect(wrongAnchorRes.status).toBe(200);
    expect(wrongAnchorRes.body).toMatchObject({
      reconciled: false,
      state: 'unknown_outcome',
      reason: 'prior_row_anchor_mismatch'
    });
    expect(goalSendRecordFor(conv)?.state).toBe('unknown_outcome');

    // (3c) wrong slotId (via slotB headers on HTTP AND direct module check) MUST stay unknown_outcome!
    const wrongSlotHttp = await httpJson(
      `${base}/goal/reconcile-unknown`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        source,
        priorRowAnchorId: seeded.priorRowAnchorId,
        observedMessageId: 'u-reconcile-wrong-slot',
        observedText: readyDraft.reply,
        observedAt,
        ambiguousManualDuplicate: false
      },
      headersB
    );
    expect(wrongSlotHttp.status).toBe(403);
    expect(wrongSlotHttp.body?.error).toBe('gemini_slot_mismatch');
    expect(goalSendRecordFor(conv)?.state).toBe('unknown_outcome');

    const wrongSlotDirect = await reconcileUnknownGoalSendNow({
      conversationId: conv,
      slotId: SLOT_B,
      slotGeneration: slotA.slotGeneration,
      source: { ...source, slotId: SLOT_B },
      priorRowAnchorId: seeded.priorRowAnchorId,
      observedMessageId: 'u-reconcile-wrong-slot-direct',
      observedText: readyDraft.reply,
      observedAt,
      ambiguousManualDuplicate: false
    });
    expect(wrongSlotDirect).toMatchObject({
      reconciled: false,
      state: 'unknown_outcome',
      reason: 'slot_mismatch'
    });
    expect(goalSendRecordFor(conv)?.state).toBe('unknown_outcome');

    // (3d) exact (conversationId, slotId, slotGeneration, source, priorRowAnchorId, observedMessageId, observedText) -> draft_retired!
    const exactReconcileRes = await httpJson(
      `${base}/goal/reconcile-unknown`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        source,
        priorRowAnchorId: seeded.priorRowAnchorId,
        observedMessageId: 'u-reconcile-exact-1',
        observedText: readyDraft.reply,
        observedAt,
        ambiguousManualDuplicate: false
      },
      headersA
    );
    expect(exactReconcileRes.status).toBe(200);
    expect(exactReconcileRes.body).toMatchObject({
      reconciled: true,
      state: 'draft_retired',
      reason: 'reconciled'
    });
    expect(goalUnknownSendFor(conv)).toBeNull();
    expect(goalSendRecordFor(conv)).toMatchObject({
      state: 'draft_retired',
      retirementReason: 'reconciled',
      observedMessageId: 'u-reconcile-exact-1'
    });
  });

  it('blocks browser HTTP POST /goal/resolve-unknown (403 native_ipc_required), enforces userConfirmedDuplicateRisk: true via native resolveUnknownGoalSendByUserNow, and retires draft on verified POST /goal/ack even when Prime lease is denied', async () => {
    const { base, slot: slotA, headers: headersA } = await setupGoalBridge('gf-p0-at02-resolve-ack-');

    // Part A: Browser HTTP POST /goal/resolve-unknown MUST return 403 native_ipc_required;
    // native IPC backing function resolveUnknownGoalSendByUserNow enforces userConfirmedDuplicateRisk: true.
    const convResolve = 'c002000000000002';
    const sourceResolve: GoalDraftSource = {
      tab: 42,
      documentId: 'doc-goal-at02-2',
      navigationEpoch: 1,
      browserId: slotA.browserId,
      slotId: slotA.slotId
    };
    const seededResolve = await seedTemplateGoalDraft(convResolve, '42', 'Step 1 done.\n[[COS_GOAL:CONTINUE]]', {
      slotId: slotA.slotId,
      turnId: 't-goal-at02-2',
      source: sourceResolve
    });
    await vi.waitFor(() => expect(goalViewFor(convResolve, '42')?.stage).toBe('ready'), { timeout: 3_000 });
    const draftResolve = goalViewFor(convResolve, '42')!;

    const armRes = await httpJson(
      `${base}/goal/intent`,
      'POST',
      {
        conversationId: convResolve,
        token: draftResolve.token,
        clientId: '42',
        sendAttemptId: 'attempt-resolve-1',
        provider: 'gemini',
        source: sourceResolve,
        priorRowAnchorId: seededResolve.priorRowAnchorId
      },
      headersA
    );
    expect(armRes.status).toBe(200);

    // Crash & restore -> unknown_outcome
    resetGoalStateForTests();
    await restoreGoalSendIntents();
    expect(goalSendRecordFor(convResolve)?.state).toBe('unknown_outcome');

    // Browser extension HTTP POST /goal/resolve-unknown MUST NEVER self-certify (always 403 native_ipc_required!)
    const httpRejectFalse = await httpJson(
      `${base}/goal/resolve-unknown`,
      'POST',
      { conversationId: convResolve, action: 'retry', userConfirmedDuplicateRisk: false },
      headersA
    );
    expect(httpRejectFalse.status).toBe(403);
    expect(httpRejectFalse.body).toMatchObject({ ok: false, error: 'native_ipc_required' });
    expect(goalSendRecordFor(convResolve)?.state).toBe('unknown_outcome');

    const httpRejectTrue = await httpJson(
      `${base}/goal/resolve-unknown`,
      'POST',
      { conversationId: convResolve, action: 'retry', userConfirmedDuplicateRisk: true },
      headersA
    );
    expect(httpRejectTrue.status).toBe(403);
    expect(httpRejectTrue.body).toMatchObject({ ok: false, error: 'native_ipc_required' });
    expect(goalSendRecordFor(convResolve)?.state).toBe('unknown_outcome');

    // Native Electron IPC handler (`goal:resolveUnknown` -> resolveUnknownGoalSendByUserNow):
    // Retry WITHOUT duplicate-risk confirmation -> rejected
    const rejectRetry = await resolveUnknownGoalSendByUserNow({
      conversationId: convResolve,
      action: 'retry',
      userConfirmedDuplicateRisk: false
    });
    expect(rejectRetry).toEqual({
      ok: false,
      reason: 'duplicate_risk_confirmation_required'
    });
    expect(goalSendRecordFor(convResolve)?.state).toBe('unknown_outcome');

    // Retry WITH userConfirmedDuplicateRisk: true -> ok: true
    const acceptRetry = await resolveUnknownGoalSendByUserNow({
      conversationId: convResolve,
      action: 'retry',
      userConfirmedDuplicateRisk: true
    });
    expect(acceptRetry).toEqual({ ok: true });
    expect(goalUnknownSendFor(convResolve)).toBeNull();
    expect(goalSendRecordFor(convResolve)).toMatchObject({
      state: 'draft_retired',
      retirementReason: 'user_retried_with_warning'
    });

    // Part B: Verified POST /goal/ack (sent: true) retires draft (draftRetired: true) EVEN WHEN Prime lease is denied!
    const convAckDenied = 'c002000000000003';
    const sourceAck: GoalDraftSource = {
      tab: 43,
      documentId: 'doc-goal-at02-3',
      navigationEpoch: 1,
      browserId: slotA.browserId,
      slotId: slotA.slotId
    };
    const seededAck = await seedTemplateGoalDraft(convAckDenied, '43', 'Step 1 done.\n[[COS_GOAL:CONTINUE]]', {
      slotId: slotA.slotId,
      turnId: 't-goal-at02-3',
      source: sourceAck
    });
    await vi.waitFor(() => expect(goalViewFor(convAckDenied, '43')?.stage).toBe('ready'), { timeout: 3_000 });
    const draftAck = goalViewFor(convAckDenied, '43')!;

    const armAckRes = await httpJson(
      `${base}/goal/intent`,
      'POST',
      {
        conversationId: convAckDenied,
        token: draftAck.token,
        clientId: '43',
        sendAttemptId: 'attempt-ack-denied-1',
        provider: 'gemini',
        source: sourceAck,
        priorRowAnchorId: seededAck.priorRowAnchorId
      },
      headersA
    );
    expect(armAckRes.status).toBe(200);

    // Send verified POST /goal/ack (`sent: true`) with mismatched navigationEpoch (99 != 1) so
    // Prime lease authority MUST be denied (`authorityOutcome: 'denied'`), while the verified send
    // STILL permanently retires the draft (`draftRetired: true`, `state: 'draft_retired'`).
    const ackDeniedRes = await httpJson(
      `${base}/goal/ack`,
      'POST',
      {
        conversationId: convAckDenied,
        token: draftAck.token,
        clientId: '43',
        provider: 'gemini',
        sent: true,
        clicked: true,
        sendAttemptId: 'attempt-ack-denied-1',
        messageId: 'u-goal-sent-verified-1',
        sentAt: Date.now(),
        source: { tab: 43, documentId: 'doc-goal-at02-3', navigationEpoch: 99 }
      },
      headersA
    );
    expect(ackDeniedRes.status).toBe(200);
    expect(ackDeniedRes.body).toMatchObject({
      acknowledged: true,
      draftRetired: true,
      authorityOutcome: 'denied'
    });
    expect(ackDeniedRes.body.geminiPrime).toBeUndefined();
    expect(goalSendRecordFor(convAckDenied)).toMatchObject({
      state: 'draft_retired',
      authorityOutcome: 'denied',
      retirementReason: 'send_confirmed'
    });
    expect(goalViewFor(convAckDenied, '43')).toBeNull();
  });
});

// ============================================================================
// 3. AT-03 — Exact Current-Generation Recovery (#2163 Preserved, Historical MCP Rejected)
// ============================================================================

describe('AT-03: Exact Current-Generation Recovery (#2163 Preserved, Historical MCP Rejected)', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    vi.useRealTimers();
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

  it('historical MCP calls NEVER grant current silence recovery authority (no Prime lease, revoked lease, or Task mode)', async () => {
    dir = await initTempRuntime('gf-p0-at03-histmcp-');
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'loop' }
    });
    const { base, bridgeToken, slot: slotA, headers: headersA } = await startPairedBridge(dir, SLOT_A, 'pro');
    const slotB = await enrollSyntheticGeminiSlot(dir, SLOT_B, 'pro', 'PRO Secondary', false);
    const headersB = makeSlotHeaders(bridgeToken, slotB);

    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);

    // Case A: Gemini session with prior Turn 1 MCP tool call and NO Prime lease
    const convNoLease = 'c003000000000001';
    const sessNoLease = await createSession({
      conversationId: convNoLease,
      provider: 'gemini',
      title: 'Historical MCP No Lease',
      geminiSlotId: slotA.slotId,
      geminiConversationSlots: { [convNoLease]: slotA.slotId }
    });
    await setGoalSwitchNow(convNoLease, 'loop', true, true);
    await observeSessionModel(sessNoLease.id, convNoLease, 'neon', t0 - 5_000, 'high');
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convNoLease,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: 'u-hist-1', text: 'Turn 1 prompt', authoredNow: true, time: t0 - 4_000 },
          { kind: 'turn_start', turnId: 'turn-hist-1', questionId: 'u-hist-1', time: t0 - 3_900 }
        ]
      },
      headersA
    )).status).toBe(200);
    await recordToolCall({
      tool: 'read',
      requestId: 'req-at03-hist-1',
      args: { paths: ['AGENTS.md'] },
      content: [{ type: 'text', text: 'rules' }],
      outcome: 'ok',
      durationMs: 4,
      startedAt: t0 - 3_500,
      conversationId: convNoLease,
      sessionId: sessNoLease.id,
      evidence: emptyEvidence()
    });
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convNoLease,
        provider: 'gemini',
        events: [
          { kind: 'assistant_message', messageId: 'a-hist-1', turnId: 'turn-hist-1', text: 'Turn 1 done', state: 'final', final: true, time: t0 - 3_000 },
          { kind: 'turn_end', turnId: 'turn-hist-1', outcome: 'completed', time: t0 - 2_900 }
        ]
      },
      headersA
    )).status).toBe(200);

    // Observe Turn 2 stalling with reconnecting: true -> NO active Prime lease!
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convNoLease,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: 'u-hist-2', text: 'Turn 2 follow-up', authoredNow: true, time: t0 - 200 },
          { kind: 'turn_start', turnId: 'turn-hist-2', questionId: 'u-hist-2', time: t0 - 100 },
          { kind: 'assistant_message', messageId: 'a-hist-2', turnId: 'turn-hist-2', text: '... Reconnecting', state: 'streaming', activeNow: true, reconnecting: true, time: t0 }
        ]
      },
      headersA
    )).status).toBe(200);

    // Case B: Task mode input (`geminiChatMode: 'task'`) + prior MCP call -> MUST NEVER get Prime lease or silence recovery
    const convTask = 'c003000000000002';
    const taskDelivery = await deliverDirectGeminiInput(
      base,
      headersA,
      null,
      convTask,
      { tab: 51, documentId: 'doc-task-51', navigationEpoch: 0 },
      'Task mode prompt',
      'u-task-1',
      { geminiChatMode: 'task' }
    );
    expect(taskDelivery.ackRes.body?.geminiPrime).toBeUndefined();
    const sessTask = (await getSession(taskDelivery.deliveredRow.deliveredSessionId!))!;
    await setGoalSwitchNow(convTask, 'loop', true, true);
    await recordToolCall({
      tool: 'read',
      requestId: 'req-at03-task-1',
      args: { paths: ['AGENTS.md'] },
      content: [{ type: 'text', text: 'rules' }],
      outcome: 'ok',
      durationMs: 4,
      startedAt: t0 - 500,
      conversationId: convTask,
      sessionId: sessTask.id,
      evidence: emptyEvidence()
    });
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convTask,
        provider: 'gemini',
        events: [
          { kind: 'turn_start', turnId: 'turn-task-1', questionId: 'u-task-1', time: t0 - 100 },
          { kind: 'assistant_message', messageId: 'a-task-1', turnId: 'turn-task-1', text: '... Reconnecting', state: 'streaming', activeNow: true, reconnecting: true, time: t0 }
        ]
      },
      headersA
    )).status).toBe(200);

    // Case C: Previously leased Prime chat with Turn 1 MCP tool call whose Prime lease is then revoked
    mainGeminiBrowserOwner.selectSlot(slotB.slotId);
    const convRevokedLease = 'c003000000000009';
    const revDelivery = await deliverDirectGeminiInput(
      base,
      headersB,
      null,
      convRevokedLease,
      { tab: 59, documentId: 'doc-revlease-59', navigationEpoch: 0 },
      'Leased Turn 1 prompt',
      'u-revlease-1'
    );
    expect(revDelivery.ackRes.body?.geminiPrime).toBe(true);
    const sessRevLease = (await getSession(revDelivery.deliveredRow.deliveredSessionId!))!;
    await setGoalSwitchNow(convRevokedLease, 'loop', true, true);
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convRevokedLease,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: 'u-revlease-1', text: 'Leased Turn 1 prompt', authoredNow: true, time: t0 - 4_000 },
          { kind: 'turn_start', turnId: 'turn-revlease-1', questionId: 'u-revlease-1', time: t0 - 3_900 }
        ]
      },
      headersB
    )).status).toBe(200);
    await recordToolCall({
      tool: 'read',
      requestId: 'req-at03-revlease-1',
      args: { paths: ['AGENTS.md'] },
      content: [{ type: 'text', text: 'rules' }],
      outcome: 'ok',
      durationMs: 4,
      startedAt: t0 - 3_500,
      conversationId: convRevokedLease,
      sessionId: sessRevLease.id,
      evidence: emptyEvidence()
    });
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convRevokedLease,
        provider: 'gemini',
        events: [
          { kind: 'assistant_message', messageId: 'a-revlease-1', turnId: 'turn-revlease-1', text: 'Turn 1 done', state: 'final', final: true, time: t0 - 3_000 },
          { kind: 'turn_end', turnId: 'turn-revlease-1', outcome: 'completed', time: t0 - 2_900 }
        ]
      },
      headersB
    )).status).toBe(200);
    // Revoke Prime lease for slotB, re-enroll slotB (without minting a new Prime lease), then observe Turn 2 stalling
    revokeGeminiEnrollment(slotB.slotId);
    mainGeminiBrowserOwner.selectSlot(slotA.slotId);
    const slotB2 = await enrollSyntheticGeminiSlot(dir, SLOT_B, 'pro', 'PRO Secondary Re-enrolled', false);
    const headersB2 = makeSlotHeaders(bridgeToken, slotB2);
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convRevokedLease,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: 'u-revlease-2', text: 'Turn 2 after revoke', authoredNow: true, time: t0 - 200 },
          { kind: 'turn_start', turnId: 'turn-revlease-2', questionId: 'u-revlease-2', time: t0 - 100 },
          { kind: 'assistant_message', messageId: 'a-revlease-2', turnId: 'turn-revlease-2', text: '... Reconnecting', state: 'streaming', activeNow: true, reconnecting: true, time: t0 }
        ]
      },
      headersB2
    )).status).toBe(200);

    const tAfter = t0 + Math.max(CHAT_SILENCE_MS, DELIBERATE_SILENCE_MS) + 5_000;
    vi.setSystemTime(tAfter);
    await sweepStaleSwarm(tAfter);

    const status = await httpJson(`${base}/status`, 'GET', undefined, headersA);
    const statusB = await httpJson(`${base}/status`, 'GET', undefined, headersB2);
    const repairs: any[] = [...(status.body?.repairs ?? []), ...(statusB.body?.repairs ?? [])];
    expect(repairs.find((r) => r.conversationId === convNoLease)).toBeUndefined();
    expect(repairs.find((r) => r.conversationId === convTask)).toBeUndefined();
    expect(repairs.find((r) => r.conversationId === convRevokedLease)).toBeUndefined();
  });

  it('revoked slotGeneration after Prime lease mint causes BOTH POST /gemini/reprove-turn and silence recovery to fail closed', async () => {
    dir = await initTempRuntime('gf-p0-at03-revgen-');
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'loop' }
    });
    const { base, bridgeToken, slot: slotA, headers: headersA } = await startPairedBridge(dir, SLOT_A, 'pro');
    const gen1 = slotA.slotGeneration;

    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);

    const convRevGen = 'c003000000000003';
    const promptText = 'App-owned turn minted at slotGeneration 1';
    const anchorMsgId = 'u-revgen-anchor-1';
    const delivered = await deliverDirectGeminiInput(
      base,
      headersA,
      null,
      convRevGen,
      { tab: 52, documentId: 'doc-revgen-orig', navigationEpoch: 0 },
      promptText,
      anchorMsgId
    );
    expect(delivered.ackRes.body?.geminiPrime).toBe(true);
    await setGoalSwitchNow(convRevGen, 'loop', true, true);

    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: convRevGen,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: anchorMsgId, text: promptText, authoredNow: true, time: t0 - 200 },
          { kind: 'turn_start', turnId: 'turn-revgen-1', questionId: anchorMsgId, time: t0 - 100 },
          { kind: 'assistant_message', messageId: 'a-revgen-1', turnId: 'turn-revgen-1', text: '... Reconnecting', state: 'streaming', activeNow: true, reconnecting: true, time: t0 }
        ]
      },
      headersA
    )).status).toBe(200);

    // Revoke + re-enroll slotA on `mainGeminiBrowserOwner` directly (bumping slotGeneration
    // while the old lease with `slotGeneration === gen1` remains in `geminiPrimeLeases`).
    mainGeminiBrowserOwner.revoke(slotA.slotId);
    const slotAReenrolled = await enrollSyntheticGeminiSlot(dir, SLOT_A, 'pro', 'PRO Re-enrolled', true);
    expect(slotAReenrolled.slotGeneration).toBeGreaterThan(gen1);
    const headersA2 = makeSlotHeaders(bridgeToken, slotAReenrolled);

    // 1. POST /gemini/reprove-turn with bumped slotGeneration MUST fail closed!
    const reproveRes = await httpJson(
      `${base}/gemini/reprove-turn`,
      'POST',
      {
        conversationId: convRevGen,
        commandId: delivered.inputId,
        anchorUserMessageId: anchorMsgId,
        promptSha256: createHash('sha256').update(promptText, 'utf8').digest('hex'),
        source: { tab: 53, documentId: 'doc-revgen-new', navigationEpoch: 2 }
      },
      headersA2
    );
    expect([403, 409]).toContain(reproveRes.status);
    expect(reproveRes.body?.ok).toBe(false);
    expect(['invalid_gemini_document_lease', 'gemini_slot_revoked']).toContain(reproveRes.body?.error);

    // 2. Silence recovery sweep MUST fail closed (0 silence repairs emitted!)
    const tAfter = t0 + Math.max(CHAT_SILENCE_MS, DELIBERATE_SILENCE_MS) + 5_000;
    vi.setSystemTime(tAfter);
    await sweepStaleSwarm(tAfter);

    const status = await httpJson(`${base}/status`, 'GET', undefined, headersA2);
    expect((status.body?.repairs ?? []).find((r: any) => r.conversationId === convRevGen)).toBeUndefined();

    // Also verify full revokeGeminiEnrollment clears any residual authority cleanly
    revokeGeminiEnrollment(slotA.slotId);
  });

  it('Incident #2163: pre-first-tool-call Prime lease persists across restoreCommands(), /gemini/reprove-turn validates anchor/hash/slot/taskMode and rebinds replacement document, app-authored turn recovers, and manual follow-up gets ZERO recovery', async () => {
    dir = await initTempRuntime('gf-p0-at03-2163-');
    await mountMcp(path.join(dir, 'repo'));
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'loop' }
    });
    const { base, slot: slotA, headers: headersA } = await startPairedBridge(dir, SLOT_A, 'pro');

    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);

    const conv2163 = 'c003000000000004';
    const promptText = 'Audit Phase 0 recovery before any tool call runs.';
    const promptHash = createHash('sha256').update(promptText.replace(/\r\n?/g, '\n').trim(), 'utf8').digest('hex');
    const anchorUserMsgId = 'u-2163-anchor-1';
    const origSource = { tab: 55, documentId: 'doc-2163-orig', navigationEpoch: 0 };

    const delivered = await deliverDirectGeminiInput(
      base,
      headersA,
      null,
      conv2163,
      origSource,
      promptText,
      anchorUserMsgId
    );
    expect(delivered.ackRes.body?.geminiPrime).toBe(true);
    const ackSource = delivered.ackSource;
    await setGoalSwitchNow(conv2163, 'loop', true, true);

    // Flush and verify durable bridge-commands holds primeLeases provenance
    await flushDurable();
    const persistedCmds = await readDurable<{ primeLeases?: Array<Record<string, unknown>> }>('bridge-commands');
    const savedLease = persistedCmds?.primeLeases?.find((l) => l.conversationId === conv2163);
    expect(savedLease).toMatchObject({
      conversationId: conv2163,
      commandId: delivered.inputId,
      anchorUserMessageId: anchorUserMsgId,
      promptSha256: promptHash,
      slotId: slotA.slotId,
      slotGeneration: slotA.slotGeneration
    });

    // Save protected snapshots & Goal switches to simulate clean process restart on same bridge port
    const savedSlotASnap = mainGeminiBrowserOwner.protectedSnapshot(slotA.slotId)!;
    const savedActiveSnap = mainGeminiBrowserOwner.activeSlotsSnapshot();
    const savedSwitches = await readDurable<any>(GOAL_SWITCHES_STATE);
    await flushSessions();

    // Simulate restart (clear in-memory bridge/recorder/session/goal caches, then cold-restore)
    resetBridgeForTests();
    resetRecorderForTests();
    resetSessionStoreForTests();
    resetGoalStateForTests();
    initSessionStore(dir);
    restoreGoalSwitches(savedSwitches);
    simulateColdBootRestoreGeminiSlots([{ slotId: slotA.slotId, snapshot: savedSlotASnap }], savedActiveSnap);
    expect(mainGeminiBrowserOwner.slotGeneration(slotA.slotId)).toBe(slotA.slotGeneration);

    const restartedToken = await pairBridgeToken(base, slotA.browserId);
    const restartedHeadersA = makeSlotHeaders(restartedToken, slotA);
    const slotB = await enrollSyntheticGeminiSlot(dir, SLOT_B, 'pro', 'PRO Secondary', false);
    const restartedHeadersB = makeSlotHeaders(restartedToken, slotB);

    // Restore commands & primeLeases from disk
    await restoreCommands();

    const replacementSource = { tab: 56, documentId: 'doc-2163-reloaded', navigationEpoch: 2 };

    // Before reprove: replacementSource is NOT authorized for Prime catalog, original ackSource IS
    const preToolsNew = await httpJson(
      `${base}/mcp-bridge/tools`,
      'POST',
      { scope: 'prime', conversationId: conv2163, agentCommandId: delivered.inputId, source: replacementSource },
      restartedHeadersA
    );
    expect(preToolsNew.status).toBe(403);
    expect(preToolsNew.body?.error).toBe('gemini_prime_scope_unverified');

    // Negative /gemini/reprove-turn checks:
    // (a) wrong anchorUserMessageId & wrong promptSha256 -> 409 generation_anchor_mismatch
    const badAnchor = await httpJson(
      `${base}/gemini/reprove-turn`,
      'POST',
      {
        conversationId: conv2163,
        commandId: delivered.inputId,
        anchorUserMessageId: 'u-wrong-anchor',
        promptSha256: '0'.repeat(64),
        source: replacementSource
      },
      restartedHeadersA
    );
    expect(badAnchor.status).toBe(409);
    expect(badAnchor.body?.error).toBe('generation_anchor_mismatch');

    // (b) wrong slot (slotB) -> 403 gemini_slot_mismatch
    const badSlot = await httpJson(
      `${base}/gemini/reprove-turn`,
      'POST',
      {
        conversationId: conv2163,
        commandId: delivered.inputId,
        anchorUserMessageId: anchorUserMsgId,
        promptSha256: promptHash,
        source: replacementSource
      },
      restartedHeadersB
    );
    expect(badSlot.status).toBe(403);
    expect(badSlot.body?.error).toBe('gemini_slot_mismatch');

    // (c) geminiChatMode: 'task' -> 409 invalid_gemini_document_lease
    const badTaskMode = await httpJson(
      `${base}/gemini/reprove-turn`,
      'POST',
      {
        conversationId: conv2163,
        commandId: delivered.inputId,
        anchorUserMessageId: anchorUserMsgId,
        promptSha256: promptHash,
        geminiChatMode: 'task',
        source: replacementSource
      },
      restartedHeadersA
    );
    expect(badTaskMode.status).toBe(409);
    expect(badTaskMode.body?.error).toBe('invalid_gemini_document_lease');

    // Positive /gemini/reprove-turn: matching anchorUserMessageId rebinds replacement document onto existing lease
    const okReprove = await httpJson(
      `${base}/gemini/reprove-turn`,
      'POST',
      {
        conversationId: conv2163,
        commandId: delivered.inputId,
        anchorUserMessageId: anchorUserMsgId,
        source: replacementSource
      },
      restartedHeadersA
    );
    expect(okReprove.status).toBe(200);
    expect(okReprove.body).toMatchObject({
      ok: true,
      commandId: delivered.inputId
    });

    // After reprove: replacementSource IS now authorized for Prime catalog, while old ackSource is revoked!
    const postToolsNew = await httpJson(
      `${base}/mcp-bridge/tools`,
      'POST',
      { scope: 'prime', conversationId: conv2163, agentCommandId: delivered.inputId, source: replacementSource },
      restartedHeadersA
    );
    expect(postToolsNew.status).toBe(200);
    const postToolsOld = await httpJson(
      `${base}/mcp-bridge/tools`,
      'POST',
      { scope: 'prime', conversationId: conv2163, agentCommandId: delivered.inputId, source: ackSource },
      restartedHeadersA
    );
    expect(postToolsOld.status).toBe(403);

    // Pre-first-tool-call recovery (#2163): Turn 1 with ZERO MCP tool calls stalls with reconnecting: true -> RECOVERS!
    const tTurn1 = t0 + 10_000;
    vi.setSystemTime(tTurn1);
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: conv2163,
        provider: 'gemini',
        events: [
          { kind: 'user_message', messageId: anchorUserMsgId, text: promptText, authoredNow: true, time: tTurn1 - 100 },
          { kind: 'turn_start', turnId: 'turn-2163-app', questionId: anchorUserMsgId, time: tTurn1 - 50 },
          { kind: 'assistant_message', messageId: 'a-2163-app', turnId: 'turn-2163-app', text: '... Reconnecting', state: 'streaming', activeNow: true, reconnecting: true, time: tTurn1 }
        ]
      },
      restartedHeadersA
    )).status).toBe(200);

    const tSweep1 = tTurn1 + Math.max(CHAT_SILENCE_MS, DELIBERATE_SILENCE_MS) + 5_000;
    vi.setSystemTime(tSweep1);
    await sweepStaleSwarm(tSweep1);

    const status1 = await httpJson(`${base}/status`, 'GET', undefined, restartedHeadersA);
    expect((status1.body?.repairs ?? []).find((r: any) => r.conversationId === conv2163)).toMatchObject({
      conversationId: conv2163,
      reason: 'silence',
      provider: 'gemini'
    });

    // Complete Turn 1 cleanly (retires repair), then observe a MANUAL follow-up turn in the SAME leased chat
    const tManual = tSweep1 + 10_000;
    vi.setSystemTime(tManual);
    expect((await httpJson(
      `${base}/events`,
      'POST',
      {
        conversationId: conv2163,
        provider: 'gemini',
        events: [
          { kind: 'assistant_message', messageId: 'a-2163-app', turnId: 'turn-2163-app', text: 'Completed Turn 1 answer.', state: 'final', final: true, time: tManual - 5_000 },
          { kind: 'turn_end', turnId: 'turn-2163-app', outcome: 'completed', time: tManual - 4_500 },
          { kind: 'user_message', messageId: 'u-2163-manual-2', text: 'Manual user follow-up question', authoredNow: true, time: tManual - 200 },
          { kind: 'turn_start', turnId: 'turn-2163-manual-2', questionId: 'u-2163-manual-2', time: tManual - 100 },
          { kind: 'assistant_message', messageId: 'a-2163-manual-2', turnId: 'turn-2163-manual-2', text: '... Reconnecting', state: 'streaming', activeNow: true, reconnecting: true, time: tManual }
        ]
      },
      restartedHeadersA
    )).status).toBe(200);

    const tSweep2 = tManual + Math.max(CHAT_SILENCE_MS, DELIBERATE_SILENCE_MS) + 5_000;
    vi.setSystemTime(tSweep2);
    await sweepStaleSwarm(tSweep2);

    const status2 = await httpJson(`${base}/status`, 'GET', undefined, restartedHeadersA);
    expect((status2.body?.repairs ?? []).find((r: any) => r.conversationId === conv2163)).toBeUndefined();
  });
});

// ============================================================================
// 4. AT-04 — Accurate Time-Window Accounting & Unified Authoritative Gemini Quota
// ============================================================================

describe('AT-04: Accurate Time-Window Accounting & Unified Authoritative Gemini Quota', () => {
  let dir: string | null = null;

  afterEach(async () => {
    vi.useRealTimers();
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('prevents 48h-old lifetime tokens from leaking into 5h window after metadata-only updatedAt bump, and classifies legacy summary-only sessions as unbucketed without leaking into 5h', async () => {
    dir = await initTempRuntime('gf-p0-at04-windows-');
    const now = Date.now();
    const t48hAgo = now - 48 * 3_600_000;

    // Part A: Legacy summary-only session (no timestamped events, only summary totals + fresh updatedAt)
    const legacyConv = 'c004000000000001';
    const legacySession = await createSession({
      conversationId: legacyConv,
      provider: 'gemini',
      title: 'Legacy Summary Only'
    });
    await flushSessions();
    const legacyMetaPath = path.join(sessionsRoot(), legacySession.id, 'meta.json');
    const legacyMeta = JSON.parse(await fs.readFile(legacyMetaPath, 'utf8'));
    legacyMeta.estimatedTokens = 25_000;
    legacyMeta.contextTokens = 12_000;
    legacyMeta.userMessages = 4;
    legacyMeta.toolCalls = 2;
    legacyMeta.events = 0;
    legacyMeta.updatedAt = now;
    legacyMeta.lastTurnOutcome = 'completed';
    await fs.writeFile(legacyMetaPath, JSON.stringify(legacyMeta, null, 2), 'utf8');
    // Remove backup + events.jsonl so store reloads strictly the summary-only legacy record
    await fs.rm(path.join(sessionsRoot(), legacySession.id, 'meta.backup.json'), { force: true });
    await fs.rm(path.join(sessionsRoot(), legacySession.id, 'events.jsonl'), { force: true });
    resetSessionStoreForTests();
    initSessionStore(dir);

    const legacyOverview = await usageOverview();
    const legacyIntel = legacyOverview.intelligence!;
    expect(legacyIntel.localEstimated.windows['5h'].localEstimatedTokens).toBe(0);
    expect(legacyIntel.localEstimated.windows['24h'].localEstimatedTokens).toBe(0);
    expect(legacyIntel.localEstimated.windows['7d'].localEstimatedTokens).toBe(0);
    expect(legacyIntel.localEstimated.windows.all.localEstimatedTokens).toBe(25_000);
    expect(legacyIntel.unbucketedTokensEst).toBe(25_000);
    expect(legacyIntel.accountingStatus).toBe('unbucketed');
    expect(legacyIntel.localEstimated.unbucketedTokensEst).toBe(25_000);
    expect(legacyIntel.localEstimated.accountingStatus).toBe('unbucketed');
    const legacyTop = legacyIntel.localEstimated.topSessions.find((s) => s.sessionId === legacySession.id);
    expect(legacyTop?.unbucketedTokensEst).toBe(25_000);
    expect(legacyTop?.accountingStatus).toBe('unbucketed');

    // Part B: 48h-old timestamped session (~30,000 tokens, model gemini-4-neon) whose updatedAt is bumped to `now`
    const oldConv = 'c004000000000002';
    const oldSession = await createSession({
      conversationId: oldConv,
      provider: 'gemini',
      title: 'Old 48h Session',
      now: t48hAgo
    });
    const bigPayload = 'x'.repeat(120_000); // ~30,000 estimated tokens (chars / 4)
    await appendEvent(oldSession.id, {
      time: t48hAgo,
      source: 'extension',
      kind: 'user_message',
      turnId: 'turn-old-48h',
      messageId: 'u-old-48h',
      model: 'gemini-4-neon',
      authoredAt: t48hAgo,
      message: { text: bigPayload, chars: bigPayload.length, truncated: false }
    });
    await appendEvent(oldSession.id, {
      time: t48hAgo + 500,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 'turn-old-48h',
      messageId: 'a-old-48h',
      model: 'gemini-4-neon',
      resolvedModel: 'gemini-4-neon',
      final: true,
      message: { text: 'Historical answer from 48 hours ago.', chars: 36, truncated: false }
    });
    // Metadata-only update bumping session.updatedAt to `now` (0 new AI requests!)
    await endSession(oldSession.id);
    await reopenSession(oldSession.id);
    const refreshedOld = (await getSession(oldSession.id))!;
    expect(refreshedOld.updatedAt).toBeGreaterThanOrEqual(now - 5_000);
    expect(refreshedOld.estimatedTokens).toBeGreaterThanOrEqual(29_000);

    const combinedOverview = await usageOverview();
    const combinedIntel = combinedOverview.intelligence!;
    // ZERO leakage into 5h or 24h windows!
    expect(combinedIntel.localEstimated.windows['5h'].localEstimatedTokens).toBe(0);
    expect(combinedIntel.localEstimated.windows['5h'].requests).toBe(0);
    expect(combinedIntel.localEstimated.windows['24h'].localEstimatedTokens).toBe(0);
    // 48h-old tokens ARE properly accounted inside 7d and all!
    expect(combinedIntel.localEstimated.windows['7d'].localEstimatedTokens).toBeGreaterThanOrEqual(29_000);
    expect(combinedIntel.localEstimated.windows.all.localEstimatedTokens).toBeGreaterThanOrEqual(54_000);
    // Mixed bucketed + legacy unbucketed -> partial_unbucketed with unbucketedTokensEst > 0
    expect(combinedIntel.unbucketedTokensEst).toBe(25_000);
    expect(combinedIntel.accountingStatus).toBe('partial_unbucketed');
  });

  it('keeps resolveAuthoritativeGeminiQuota, activeGeminiQuotaPressure (goal.ts), and isActiveGeminiQuotaCritical (goal-reviewer.ts) strictly consistent across unbound-ambiguous, bound slots, tier mismatch, and refresh timeout', async () => {
    dir = await initTempRuntime('gf-p0-at04-quota-');
    mainGeminiBrowserOwner.revoke();
    const slotA = await enrollSyntheticGeminiSlot(dir, SLOT_A, 'pro', 'Pro Alpha', true);
    const slotB = await enrollSyntheticGeminiSlot(dir, SLOT_B, 'pro', 'Pro Beta', false);
    const now = Date.now();

    // Observe fresh usage: slotA = 95% (critical), slotB = 10% (low)
    observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: now,
        windows: [{ kind: 'five_hour', usedPercent: 95, resetAt: now + 3_600_000 }]
      },
      { slotId: slotA.slotId, accountLabel: 'Pro Alpha', tier: 'pro' }
    );
    observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: now,
        windows: [{ kind: 'five_hour', usedPercent: 10, resetAt: now + 3_600_000 }]
      },
      { slotId: slotB.slotId, accountLabel: 'Pro Beta', tier: 'pro' }
    );

    // 1. UNBOUND session with 2 enrolled slots -> ALL 3 modules MUST agree on unbound_ambiguous / null / false!
    const unboundSession = { conversationId: 'c004000000000010', geminiSlotId: undefined, geminiConversationSlots: undefined };
    const authUnbound = resolveAuthoritativeGeminiQuota(unboundSession, now);
    expect(authUnbound.ownershipStatus).toBe('unbound_ambiguous');
    expect(authUnbound.slotId).toBeNull();
    expect(authUnbound.freshness).toBe('unknown');
    expect(authUnbound.critical).toBe(false);
    expect(activeGeminiQuotaPressure(unboundSession, now)).toBeNull();
    expect(isActiveGeminiQuotaCritical(unboundSession, now)).toBe(false);

    // Bound sessions agree accurately per slot
    const boundA = { conversationId: 'c004000000000011', geminiSlotId: slotA.slotId, geminiConversationSlots: { c004000000000011: slotA.slotId } };
    const boundB = { conversationId: 'c004000000000012', geminiSlotId: slotB.slotId, geminiConversationSlots: { c004000000000012: slotB.slotId } };
    expect(resolveAuthoritativeGeminiQuota(boundA, now)).toMatchObject({
      slotId: slotA.slotId,
      ownershipStatus: 'bound',
      freshness: 'fresh',
      maxUsedPercent: 95,
      high: true,
      critical: true
    });
    expect(activeGeminiQuotaPressure(boundA, now)).toMatchObject({
      slotId: slotA.slotId,
      maxUsedPercent: 95,
      high: true,
      critical: true
    });
    expect(isActiveGeminiQuotaCritical(boundA, now)).toBe(true);

    expect(resolveAuthoritativeGeminiQuota(boundB, now)).toMatchObject({
      slotId: slotB.slotId,
      ownershipStatus: 'bound',
      freshness: 'fresh',
      maxUsedPercent: 10,
      high: false,
      critical: false
    });
    expect(activeGeminiQuotaPressure(boundB, now)).toMatchObject({
      slotId: slotB.slotId,
      maxUsedPercent: 10,
      high: false,
      critical: false
    });
    expect(isActiveGeminiQuotaCritical(boundB, now)).toBe(false);

    // 2. Authenticated enrolledTier: 'pro' is NEVER overwritten by DOM-parsed tier: 'ultra'
    observeGeminiUsage(
      {
        tier: 'ultra',
        observedAt: now + 50,
        windows: [{ kind: 'five_hour', usedPercent: 42, resetAt: now + 3_600_000 }]
      },
      { slotId: slotB.slotId, accountLabel: 'Pro Beta' }
    );
    const mismatchAuth = resolveAuthoritativeGeminiQuota(boundB, now + 50);
    expect(mismatchAuth.enrolledTier).toBe('pro');
    expect(mismatchAuth.observedProviderTier).toBe('ultra');
    expect(mismatchAuth.tierMismatch).toBe(true);
    const providerRowB = reportedProviderLimits(now + 50).find((row) => row.slotId === slotB.slotId);
    expect(providerRowB).toMatchObject({
      tier: 'pro',
      enrolledTier: 'pro',
      observedProviderTier: 'ultra',
      tierMismatch: true
    });

    // 3. Refresh timeout (50ms with no browser reply) resolves false, records timedOut: true,
    // NEVER equates timeout with quota exhaustion, and preserves user-enabled optional reviewer on unknown quota!
    resetGeminiUsageForTests();
    const refreshed = await requestGeminiUsageRefresh({ slotId: slotA.slotId, timeoutMs: 50 });
    expect(refreshed).toBe(false);

    const outcome = lastGeminiRefreshOutcome(slotA.slotId);
    expect(outcome).toMatchObject({
      ok: false,
      timedOut: true,
      staleOrUnapplied: false
    });

    const afterTimeout = resolveAuthoritativeGeminiQuota(boundA);
    expect(afterTimeout).toMatchObject({
      slotId: slotA.slotId,
      ownershipStatus: 'bound',
      freshness: 'unknown',
      maxUsedPercent: null,
      high: false,
      critical: false,
      lastRefresh: { ok: false, timedOut: true }
    });
    expect(activeGeminiQuotaPressure(boundA)).toBeNull();
    expect(isActiveGeminiQuotaCritical(boundA)).toBe(false);

    // Prove real `startStepReview` respects user-enabled optional reviewer on unknown quota after timeout!
    const reviewConv = 'c004000000000013';
    const reviewSession = await createSession({
      conversationId: reviewConv,
      provider: 'gemini',
      title: 'Optional Reviewer On Unknown Quota',
      geminiSlotId: slotA.slotId,
      geminiConversationSlots: { [reviewConv]: slotA.slotId }
    });
    const spawnMock = vi.fn(async () => 'worker-review-1');
    const reviewStart = await startStepReview(
      { conversationId: reviewConv, sessionId: reviewSession.id, turnId: 'turn-rev-1' },
      {
        settings: () => ({ reviewerModel: 'same', workersOn: true, profileId: 'default' }),
        mode: () => 'goal',
        objective: () => 'Update README documentation.',
        facts: async () => ({
          files: [{ path: 'README.md', state: 'edited', added: 2, removed: 0, approximate: false, edits: 1, diff: '+doc', unavailable: null }],
          more: 0,
          step: 'Update docs',
          firstRequest: 'Update docs',
          chatModel: 'neon'
        }),
        offered: () => [],
        reviewer: () => null,
        spawn: spawnMock,
        wake: async () => undefined,
        cancel: async () => undefined,
        now: () => Date.now(),
        wait: async () => undefined,
        provider: () => 'gemini',
        geminiQuotaCritical: () => isActiveGeminiQuotaCritical(reviewSession)
      }
    );
    expect(reviewStart).toBe('asked');
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });
});
