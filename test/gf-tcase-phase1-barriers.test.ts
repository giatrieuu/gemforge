/**
 * GEMFORGE OMEGA — TCASE B+ Phase 1 Exit Gate Suite (AT-05, AT-06, AT-07, AT-08).
 *
 * Production-path fault-injection & adversarial verification against REAL production modules:
 *   - `src/main/bridge.ts`
 *   - `src/main/mcp-bridge-barriers.ts`
 *   - `src/main/agents.ts`
 *   - `src/main/mcp/tools-core.ts`
 *   - `src/main/mcp/error-evidence.ts`
 *   - `src/main/durable.ts`
 *   - `src/main/approval-wait.ts`
 *   - `src/main/session/local-intelligence.ts`
 *   - `extension/content.js`
 *   - `extension/background.js`
 *
 * Zero toy replicas. Every crash boundary, protocol compatibility matrix case, generation closure
 * fence, mixed-batch pre-validation, and proactive error slice assertion exercises real code.
 */
import { createHash, randomUUID, webcrypto } from 'node:crypto';
import { once } from 'node:events';
import { promises as fs, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { makeTempDir, removeTempDir } from './helpers.js';
import { startContentPage } from './gemini-content-fixture.js';
import { FakeStorageArea, loadWorker } from './extension-worker-fixture.js';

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
import {
  flushDurable,
  initDurableStore,
  readDurable,
  resetDurableForTests,
  writeDurableNow
} from '../src/main/durable.js';
import {
  createSession,
  flushSessions,
  initSessionStore,
  resetSessionStoreForTests
} from '../src/main/session/store.js';
import { resetRecorderForTests } from '../src/main/session/recorder.js';
import {
  configureInputDelivery,
  enqueueInput,
  resetInputForTests
} from '../src/main/session/input.js';
import { resetContinuationsForTests } from '../src/main/session/continuation.js';
import { resetCorrelationRegistryForTests } from '../src/main/session/correlation.js';
import { resetRequestTracesForTests } from '../src/main/session/request-trace.js';
import { resetConnectorIdentityForTests } from '../src/main/connector-identity.js';
import { observeUsage, resetGeminiUsageForTests } from '../src/main/session/usage.js';
import {
  bindConversation,
  completeWorkerGenerationClosure,
  fenceWorkerGenerationAdmission,
  onSwarmPersistNow,
  peekOfferableAgentMessages,
  persistCriticalSwarmNow,
  releaseQuiescentRun,
  resetAgentsForTests,
  sendMessage as sendAgentMessage,
  snapshotSwarm,
  spawn as spawnAgents,
  stageFinishAgent,
  swarmRunning,
  swarmState,
  type Caller
} from '../src/main/agents.js';
import { resetGeminiModelsForTests } from '../src/main/gemini-models.js';
import { mainGeminiBrowserOwner } from '../src/main/gemini-main-browser-owner.js';
import {
  resetChromeProfileLookupCacheForTest,
  resetLocalStateCacheForTests
} from '../src/main/gemini-chrome-profiles.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { publishBridgeMcpEndpoint } from '../src/main/mcp/bridge-endpoint.js';
import { resetReleasedCallsForTests } from '../src/main/mcp/call-context.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
import {
  DEFAULT_PORTS,
  bridgePort,
  browserWakeConnected,
  pendingCommands,
  resetBridgeForTests,
  restoreCommands,
  setBrowserOpener,
  shutdownBridge,
  startBridge
} from '../src/main/bridge.js';
import {
  MAX_ACTIVE_BARRIERS,
  MCP_BRIDGE_BARRIERS_SCHEMA_VERSION,
  MCP_BRIDGE_BARRIERS_STATE,
  BarrierCrossFileConflictError,
  activeBarrierCount,
  armBarrierDeliveryIntentNow,
  barrierRollbackQuiescenceStatus,
  cancelBarrierForConversationNow,
  canonicalBarrierPayloadSha256,
  getBarrierById,
  getBarrierForConversation,
  getBarrierSidecarStoreHealth,
  isDurableWaitBarriersEnabled,
  isMcpBridgeKeyPinnedByBarrier,
  markBarrierDeliveryUnknownNow,
  persistSuspendedBarrier,
  readyBarrierActivityTargets,
  reconcileBarriersWithParentLedger,
  resolveUnknownBarrierByUserNow,
  resetBarriersForTests,
  setBarrierHostHooks,
  setBarrierWriteFaultHookForTests,
  setDurableWaitBarriersEnabled,
  type DurableWaitBarrierRecord,
  type DurableWaitBarrierSnapshot
} from '../src/main/mcp-bridge-barriers.js';
import { approvalCardWaiting, resetApprovalWaits } from '../src/main/approval-wait.js';
import { resetBlockedChatsForTests } from '../src/main/session/blocked-chats.js';
import { resetGoalStateForTests } from '../src/main/goal.js';
import { resetStepReviewsForTests } from '../src/main/goal-reviewer.js';
import { clearConversationReadLedger, conversationReadLedger } from '../src/main/session/local-intelligence.js';
import { PROACTIVE_ERROR_EVIDENCE_HEADER } from '../src/main/mcp/error-evidence.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';
import type { ToolContext } from '../src/main/mcp/tools.js';

(DEFAULT_PORTS as unknown as number[]).splice(0, DEFAULT_PORTS.length, 0);

const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const SLOT_A = 'slot-p1alpha00001';
const SLOT_B = 'slot-p1beta000002';

const contentSource = readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
const backgroundSource = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');

function sliceSource(src: string, startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  if (start < 0) throw new Error(`Missing start marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  if (end < 0) throw new Error(`Missing end marker: ${endMarker}`);
  return src.slice(start, end);
}

function mcpCallKey(conversation: string, callId: string): string {
  return createHash('sha256').update(`${conversation}\0${callId}`).digest('hex');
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

interface EnrolledSlot {
  slotId: string;
  browserId: string;
  proof: string;
  port: number;
  tier: 'pro' | 'ultra';
  profileDir: string;
  slotGeneration: number;
}

async function initTempRuntime(prefix: string, roots: Array<{ name: string; path: string }> = []): Promise<string> {
  const dir = await makeTempDir(prefix);
  electronMocks.getPath.mockImplementation(() => dir);
  electronMocks.getAppPath.mockImplementation(() => process.cwd());
  initConfigPath(dir);
  initSecretsPath(dir);
  initDurableStore(dir);
  initSessionStore(dir);
  onSwarmPersistNow((snapshot) => writeDurableNow('swarm', snapshot));
  await saveConfig({
    ...defaultConfig(),
    roots,
    capabilities: { ...DEFAULT_CAPABILITIES, read: true, create: true, edit: true, browse: true, command: true },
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
  setBarrierWriteFaultHookForTests(null);
  await setDurableWaitBarriersEnabled(true).catch(() => undefined);
  resetBarriersForTests();
  resetApprovalWaits();
  clearConversationReadLedger();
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

async function startPairedBridgeWithMcp(
  dir: string,
  workspaceDir: string,
  openedUrls?: string[]
): Promise<{
  base: string;
  listeningPort: number;
  bridgeToken: string;
  slot: EnrolledSlot;
  headers: Record<string, string>;
  headersFor: (enrolled: { browserId: string; proof: string }) => Record<string, string>;
  endpoint: McpEndpoint;
}> {
  mainGeminiBrowserOwner.revoke();
  resetBridgeForTests();
  setBrowserOpener(async (url) => {
    openedUrls?.push(url);
  });
  const listeningPort = await startBridge();
  expect(listeningPort).toBeGreaterThan(0);
  const port = listeningPort!;
  const base = `http://127.0.0.1:${port}`;
  const slot = await enrollSyntheticGeminiSlot(dir, SLOT_A, 'pro', 'Pro Primary', true);
  const bridgeToken = await pairBridgeToken(base, slot.browserId);

  const ctx: ToolContext = {
    roots: [{ name: 'workspace', path: workspaceDir }],
    caps: { ...DEFAULT_CAPABILITIES, read: true, create: true, edit: true, browse: true, command: true },
    readOnly: false,
    agentTools: true,
    sessionTools: true
  };
  const endpoint = await startMcpServer(() => ctx);
  publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication);

  return {
    base,
    listeningPort: port,
    bridgeToken,
    slot,
    headers: makeSlotHeaders(bridgeToken, slot),
    headersFor: (enrolled) => makeSlotHeaders(bridgeToken, enrolled),
    endpoint
  };
}

async function mintGeminiPrime(
  base: string,
  headers: Record<string, string>,
  sessionId: string,
  conversationId: string,
  tab = 31,
  exact?: { documentId: string; navigationEpoch: number; messageId: string }
) {
  const source = { tab, documentId: exact?.documentId ?? `doc-prime-${tab}-${randomUUID().slice(0, 6)}`, navigationEpoch: exact?.navigationEpoch ?? 1 };
  const inputId = randomUUID();
  const owner = `${source.tab}:${source.documentId}:0`;
  await enqueueInput({
    id: inputId,
    sessionId,
    provider: 'gemini',
    text: 'Orchestrate workers and wait cleanly',
    mode: 'auto',
    dueAt: Date.now(),
    model: null,
    reasoningEffort: null
  });
  const claim = await httpJson(
    `${base}/input/claim`,
    'POST',
    {
      id: inputId,
      owner,
      conversationId,
      requiresAuthorization: true,
      provider: 'gemini',
      source
    },
    headers
  );
  expect(claim.status).toBe(200);
  const auth = await httpJson(
    `${base}/input/claim`,
    'POST',
    { id: inputId, owner, conversationId, authorize: true },
    headers
  );
  expect(auth.body).toEqual({ ok: true });
  const ack = await httpJson(
    `${base}/input/ack`,
    'POST',
    {
      id: inputId,
      owner,
      conversationId,
      messageId: exact?.messageId ?? `u-prime-${randomUUID().slice(0, 8)}`,
      provider: 'gemini',
      source
    },
    headers
  );
  expect(ack.status).toBe(200);
  expect(ack.body).toEqual({ ok: true, geminiPrime: true });
  return {
    inputId,
    source,
    authority: {
      conversationId,
      provider: 'gemini' as const,
      agentCommandId: inputId,
      source
    }
  };
}

async function restartBridgeKeepingDisk(
  _dir: string,
  workspaceDir: string,
  slot: EnrolledSlot,
  existingEndpoint: McpEndpoint | null,
  beforeStart?: () => Promise<void>
): Promise<{
  base: string;
  bridgeToken: string;
  slot: EnrolledSlot;
  headers: Record<string, string>;
  endpoint: McpEndpoint;
}> {
  await flushDurable().catch(() => undefined);
  const savedSlotSnapshot = mainGeminiBrowserOwner.protectedSnapshot(slot.slotId);
  const savedActiveSnapshot = mainGeminiBrowserOwner.activeSlotsSnapshot();
  expect(savedSlotSnapshot).toBeTruthy();

  if (existingEndpoint) {
    publishBridgeMcpEndpoint(null);
    await existingEndpoint.stop().catch(() => undefined);
  }
  await shutdownBridge().catch(() => undefined);
  resetBridgeForTests();
  resetBarriersForTests();
  if (beforeStart) await beforeStart();
  mainGeminiBrowserOwner.revoke();
  // Simulate cold-boot restart (new process has empty slotGenerations high-water cache and reloads secrets.bin).
  const ownerInternals = mainGeminiBrowserOwner as unknown as { slotGenerations?: Map<string, number> };
  ownerInternals.slotGenerations?.clear();
  expect(mainGeminiBrowserOwner.restoreProtectedSnapshot(slot.slotId, savedSlotSnapshot)).toBe(true);
  expect(mainGeminiBrowserOwner.restoreActiveSlots(savedActiveSnapshot)).toBe(true);

  setBrowserOpener(async () => undefined);
  // Cold-boot restart binds the same loopback port so permanent Gemini proof (`bridgePort` + `slotGeneration`) stays valid!
  const prevBridgePorts = process.env.CLF_BRIDGE_PORTS;
  process.env.CLF_BRIDGE_PORTS = String(slot.port);
  let listeningPort: number | null;
  try {
    listeningPort = await startBridge();
  } finally {
    if (prevBridgePorts === undefined) delete process.env.CLF_BRIDGE_PORTS;
    else process.env.CLF_BRIDGE_PORTS = prevBridgePorts;
  }
  expect(listeningPort).toBe(slot.port);
  await restoreCommands();

  const base = `http://127.0.0.1:${listeningPort}`;
  const bridgeToken = await pairBridgeToken(base, slot.browserId);

  const ctx: ToolContext = {
    roots: [{ name: 'workspace', path: workspaceDir }],
    caps: { ...DEFAULT_CAPABILITIES, read: true, create: true, edit: true, browse: true, command: true },
    readOnly: false,
    agentTools: true,
    sessionTools: true
  };
  const endpoint = await startMcpServer(() => ctx);
  publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication);

  return {
    base,
    bridgeToken,
    slot,
    headers: makeSlotHeaders(bridgeToken, slot),
    endpoint
  };
}

async function finishWorkerCleanly(
  workerConv: string,
  runId: string,
  resultText: string,
  assignmentSeq = 1
): Promise<{ finishReceiptId: string; reportId: string }> {
  const fenced = fenceWorkerGenerationAdmission(workerConv, assignmentSeq);
  expect(fenced?.fenced).toBe(true);
  const workerCaller: Caller = { requestId: null, conversationId: workerConv, runId };
  const staged = stageFinishAgent(workerCaller, resultText);
  expect(staged.repeat).toBe(false);
  expect(staged.report).not.toBeNull();
  const finishReceiptId = staged.info.finishReceiptId!;
  const reportId = staged.report!.id;
  expect(finishReceiptId).toBeTruthy();
  staged.commit();
  const closed = completeWorkerGenerationClosure({
    conversationId: workerConv,
    assignmentSeq,
    inFlightAdmittedCount: 0,
    unknownOutcomeCount: 0,
    finishReceiptId,
    reportId
  });
  expect(closed).toEqual({ verifiedTerminal: true, reason: 'verified_terminal' });
  await persistCriticalSwarmNow();
  return { finishReceiptId, reportId };
}

async function seedTwoWorkerRun(
  primeConv: string,
  primeSessionId: string
): Promise<{ runId: string; w1Conv: string; w2Conv: string; primeCaller: Caller }> {
  const spawned = spawnAgents({
    caller: { requestId: null, conversationId: primeConv, sessionId: primeSessionId },
    workers: [
      { label: 'Worker-One', task: 'Analyze module A', provider: 'chatgpt' },
      { label: 'Worker-Two', task: 'Analyze module B', provider: 'chatgpt' }
    ]
  });
  const w1Conv = randomUUID().replace(/-/g, '').slice(0, 16);
  const w2Conv = randomUUID().replace(/-/g, '').slice(0, 16);
  expect(bindConversation('worker-1', w1Conv, spawned.runId)).toBe(true);
  expect(bindConversation('worker-2', w2Conv, spawned.runId)).toBe(true);
  await createSession({ conversationId: w1Conv, provider: 'chatgpt', title: 'Worker 1' });
  await createSession({ conversationId: w2Conv, provider: 'chatgpt', title: 'Worker 2' });
  return {
    runId: spawned.runId,
    w1Conv,
    w2Conv,
    primeCaller: { requestId: null, conversationId: primeConv, sessionId: primeSessionId, runId: spawned.runId }
  };
}

// ============================================================================
// 1. AT-05 — Cross-File Ledger Crash Consistency (Addendum 1) & Compatibility
// ============================================================================

describe('AT-05: Cross-File Ledger Crash Consistency (Addendum 1) & Protocol Compatibility', () => {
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

  it.each(['same-document', 'reload-native-id', 'same-document-remount', 'remount-changed-transcript', 'unknown'] as const)('Daily v1.0.2 composed native barrier continuation (%s)', async scenario => {
    dir = await initTempRuntime('gf-daily-v102-composed-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    const priorText = 'DAILY_COMPOSED_PRIOR_42';
    const workerText = 'DAILY_COMPOSED_WORKER_FINISHED_73';
    await fs.writeFile(path.join(workspaceDir, 'prior.txt'), priorText, 'utf8');
    const successorText = 'DAILY_COMPOSED_SUCCESSOR_84';
    await fs.writeFile(path.join(workspaceDir, 'successor.txt'), successorText, 'utf8');
    await saveConfig({ ...getConfig(), roots: [{ name: 'workspace', path: workspaceDir }] });
    const boot = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = boot.endpoint;
    const primeConv = 'a502000000000001', tab = 31;
    const pageUrl = `https://gemini.google.com/app/${primeConv}`;
    const primeSession = await createSession({ conversationId: primeConv, provider: 'gemini', title: 'Daily composed Prime' });
    const initialDoc = 'composed-prime-before-f5';
    const prime = await mintGeminiPrime(boot.base, boot.headers, primeSession.id, primeConv, tab,
      { documentId: initialDoc, navigationEpoch: 0, messageId: 'user:composed-user-a' });
    const primeCaller = { requestId: null, conversationId: primeConv, sessionId: primeSession.id };
    const spawned = spawnAgents({ caller: primeCaller, workers: [{ label: 'Composed GPT worker', task: 'Return a harmless report', provider: 'chatgpt' }] });
    const workerConv = 'a502000000000002';
    expect(bindConversation('worker-1', workerConv, spawned.runId)).toBe(true);
    await createSession({ conversationId: workerConv, provider: 'chatgpt', title: 'Composed GPT worker' });

    // The existing MV3 test harness executes the actual worker JS. Only the
    // discovery port, browser API/storage, and browser-generated Origin are inert
    // adapters. Every request and socket is confined to this case's real bridge.
    type Receipt = { path: string; input: any; status: number; output: any };
    const receipts: Receipt[] = [], frames: string[] = [], sockets = new Set<WebSocket>();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    let alive = true;
    let currentPage: ReturnType<typeof startContentPage> | null = null;
    let sends = 0, clickedText = '', phaseAtClick: string | undefined;
    const sentTexts: string[] = [];
    let barrierId = '', reportId = '', retainedAtClaim = false, retainedAtAck = false;
    const reportUnacked = () => Boolean(snapshotSwarm()?.dormantRuns?.flatMap(run => run.agents)
      .flatMap(agent => agent.queue).some(message => message.id === reportId && !message.ackedAt));
    class CaseSocket extends WebSocket {
      constructor(url: string) {
        expect(alive).toBe(true);
        expect(url).toBe(boot.base.replace('http:', 'ws:') + '/wake?host=browser');
        super(url, { origin: EXTENSION_ORIGIN });
        sockets.add(this);
        this.on('message', frame => frames.push(String(frame)));
        this.on('error', () => undefined);
        this.on('close', () => sockets.delete(this));
      }
    }
    const clock = {
      setTimeout: ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
        const timer = setTimeout(() => { timers.delete(timer); if (alive) fn(...args); }, ms);
        timers.add(timer); timer.unref(); return timer;
      }) as typeof setTimeout,
      clearTimeout: ((timer: ReturnType<typeof setTimeout>) => { timers.delete(timer); clearTimeout(timer); }) as typeof clearTimeout
    };
    const tabState = { id: tab, url: pageUrl, status: 'complete', active: true, windowId: 7 };
    const worker = loadWorker({
      loopbackPort: boot.listeningPort,
      local: new FakeStorageArea({ port: boot.listeningPort, token: boot.bridgeToken, browserId: boot.slot.browserId, cosGeminiDedicatedProfile: true }),
      session: new FakeStorageArea({ geminiMainGrant: { port: boot.listeningPort, proof: boot.slot.proof, browserId: boot.slot.browserId, tier: boot.slot.tier, slotId: boot.slot.slotId } }),
      tabsGet: async id => { if (id !== tab) throw Error('foreign tab'); return tabState; },
      tabsQuery: async () => [tabState],
      tabsSendMessage: async (id, message) => id === tab && currentPage ? currentPage.runtime(message) : { ok: false },
      WebSocket: CaseSocket,
      clock,
      fetch: async (url, init) => {
        if (!alive || new URL(url).origin !== boot.base) throw Error('outside case-local bridge');
        const route = new URL(url).pathname;
        const input = init?.body ? JSON.parse(String(init.body)) : null;
        if (route === '/mcp-bridge/barrier/claim') retainedAtClaim ||= reportUnacked();
        if (route === '/mcp-bridge/barrier/delivery-ack') retainedAtAck ||= reportUnacked();
        const response = await fetch(url, { ...(init as RequestInit), headers: { ...(init?.headers as Record<string, string>), origin: EXTENSION_ORIGIN } });
        receipts.push({ path: route, input, status: response.status, output: await response.clone().json().catch(() => null) });
        return response;
      }
    });
    const calls = () => receipts.filter(receipt => receipt.path === '/mcp-bridge/call');
    const body = (suffix: string) => `<user-query id="composed-user-${suffix}"><div class="query-text">Orchestrate workers and wait cleanly</div></user-query>`;
    const editor = '<input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea><button class="send-button" aria-label="Send"></button></input-area-v2>';
    const waitMarkup = (suffix: string) => `<model-response id="composed-response-${suffix}"><message-content>${[
      { cos_mcp: true, surface: 'core', name: 'read', arguments: { paths: ['/workspace/prior.txt'] } },
      { cos_mcp: true, surface: 'core', name: 'agents', arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 } }
    ].map(value => `<pre><code class="language-json">${JSON.stringify(value)}</code></pre>`).join('')}</message-content></model-response>`;
    const openPage = (documentId: string, suffix: string, history: boolean) => {
      const fixture = startContentPage(`/app/${primeConv}`, body(suffix) + (history ? waitMarkup(suffix) : '') + editor, {
        runtimeTransport: message => worker.send(message, tab, documentId, pageUrl)
      });
      currentPage = fixture;
      const doc = fixture.win.document, box = doc.querySelector('.ql-editor')!;
      doc.querySelector('.send-button')!.addEventListener('click', () => {
        sends++;
        phaseAtClick = getBarrierById(barrierId)?.phase;
        clickedText = box.textContent || '';
        sentTexts.push(clickedText);
        const acceptedText = clickedText;
        const sendNumber = sends;
        fixture.win.setTimeout(() => {
          for (let n = 0; n < (scenario === 'unknown' ? 2 : 1); n++) {
            const user = doc.createElement('user-query');
            user.id = `composed-delivery-${sendNumber}-${n}`;
            const text = doc.createElement('div'); text.className = 'query-text'; text.textContent = acceptedText;
            user.append(text); doc.querySelector('main')!.append(user);
          }
          box.textContent = ''; box.innerText = ''; box.dispatchEvent(new fixture.win.InputEvent('input', { bubbles: true }));
        }, 0);
      });
      return fixture;
    };
    try {
      let fixture = openPage(initialDoc, 'a', false);
      await vi.waitFor(() => {
        expect(fixture.hook()).toBeTruthy();
        expect(receipts.some(r => r.path === '/activity' && r.status === 200)).toBe(true);
        expect(browserWakeConnected()).toBe(true);
      }, { timeout: 5_000 });
      fixture.hook().setActivityWakeForTest(true);
      fixture.hook().observe();
      const user = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user');
      expect(user.id).toBe('user:composed-user-a');
      // Initial app input was claimed and ACKed via real HTTP above. The fixture
      // seeds the content-local receipt for that already accepted native row.
      expect(fixture.hook().armGeminiPrimeMcpTurnForTest(primeConv, prime.inputId, user.id)).toBe(true);
      fixture.win.document.querySelector('main')!.insertAdjacentHTML('beforeend', waitMarkup('a'));
      fixture.hook().observe();
      await vi.waitFor(() => expect(calls().some(r => r.status === 202)).toBe(true), { timeout: 12_000 });
      expect(calls().map(r => [r.input.name, r.status])).toEqual([['read', 200], ['agents', 202]]);
      const wait = calls()[1]!;
      barrierId = wait.output.barrierId;
      expect(wait.input.priorBatchCallIds).toEqual([calls()[0]!.input.callId]);
      const witness = JSON.stringify(fixture.win.CLF_DOM.messages().map((row: any) => [row.role, row.text]));
      expect(wait.input.transcriptSha256).toBe(createHash('sha256').update(witness).digest('hex'));
      expect(getBarrierById(barrierId)?.phase).toBe('suspended');
      expect(sends).toBe(0);

      if (scenario === 'reload-native-id') {
        fixture.close(); currentPage = null;
        fixture = openPage('composed-prime-after-f5', 'b', true);
        await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
        fixture.hook().setActivityWakeForTest(true);
        expect(JSON.stringify(fixture.win.CLF_DOM.messages().map((row: any) => [row.role, row.text]))).toBe(witness);
        expect(fixture.win.CLF_DOM.messages().at(-1)).toMatchObject({ id: 'assistant:composed-response-b', turnId: 'gemini-turn:composed-response-b' });
      } else if (scenario === 'same-document-remount' || scenario === 'remount-changed-transcript') {
        // Angular may recreate a native response node without navigation. Preserve
        // every transcript byte, but deliberately change the native DOM identity.
        fixture.win.document.querySelector('model-response')!.outerHTML = waitMarkup('b');
        await vi.waitFor(() => expect(fixture.win.CLF_DOM.messages().at(-1)).toMatchObject({ id: 'assistant:composed-response-b', turnId: 'gemini-turn:composed-response-b' }));
        expect(JSON.stringify(fixture.win.CLF_DOM.messages().map((row: any) => [row.role, row.text]))).toBe(witness);
        if (scenario === 'remount-changed-transcript') {
          fixture.win.document.querySelector('model-response message-content')!.insertAdjacentHTML('beforeend', '<p>Changed transcript</p>');
          await vi.waitFor(() => expect(JSON.stringify(fixture.win.CLF_DOM.messages().map((row: any) => [row.role, row.text]))).not.toBe(witness));
        }
      }

      const finished = await finishWorkerCleanly(workerConv, spawned.runId, workerText);
      reportId = finished.reportId;
      if (swarmRunning(spawned.runId)) expect(releaseQuiescentRun({}, spawned.runId)).toBe(true);
      expect(swarmRunning(spawned.runId)).toBe(false);
      await persistCriticalSwarmNow();
      expect(reportUnacked()).toBe(true);
      await vi.waitFor(() => expect(frames).toContain(`activity:${primeConv}`), { timeout: 5_000 });

      if (scenario === 'reload-native-id' || scenario === 'same-document-remount' || scenario === 'remount-changed-transcript') {
        await vi.waitFor(() => expect(receipts.some(r => r.path === '/gemini/reprove-turn')).toBe(true), { timeout: 6_000 });
        const proof = receipts.find(r => r.path === '/gemini/reprove-turn')!;
        expect(proof.input).toMatchObject({
          sourceAssistantId: 'assistant:composed-response-b', sourceTurnId: 'gemini-turn:composed-response-b',
          expectedSourceAssistantId: 'assistant:composed-response-a', expectedSourceTurnId: 'gemini-turn:composed-response-a'
        });
        if (scenario === 'remount-changed-transcript') {
          expect(proof.input.transcriptSha256).not.toBe(wait.input.transcriptSha256);
          expect(proof.status).toBe(409);
          expect(proof.output).toMatchObject({ ok: false, error: 'barrier_reproof_mismatch' });
          const before = receipts.filter(r => r.path === '/gemini/reprove-turn').length;
          expect(await fixture.runtime({ type: 'clf-activity-wake', conversationId: primeConv })).toEqual({ ok: true });
          await vi.waitFor(() => expect(receipts.filter(r => r.path === '/gemini/reprove-turn').length).toBeGreaterThan(before), { timeout: 6_000 });
          expect(receipts.filter(r => r.path === '/gemini/reprove-turn').every(r => r.status === 409)).toBe(true);
          expect(getBarrierById(barrierId)?.phase).toBe('result_ready');
          expect(reportUnacked()).toBe(true);
          expect(sends).toBe(0);
          expect(receipts.filter(r => ['/mcp-bridge/barrier/delivery-intent', '/mcp-bridge/barrier/delivery-ack'].includes(r.path))).toHaveLength(0);
          expect(calls()).toHaveLength(2);
          return;
        }
        expect(proof.input.transcriptSha256).toBe(wait.input.transcriptSha256);
        expect(proof.status, JSON.stringify(proof.output)).toBe(200);
      }
      if (scenario === 'same-document-remount') {
        await vi.waitFor(() => expect(receipts.some(r => r.path === '/mcp-bridge/barrier/claim' && r.status === 200)).toBe(true), { timeout: 6_000 });
      }
      await vi.waitFor(() => expect(receipts.some(r => r.path === '/mcp-bridge/barrier/delivery-ack'), JSON.stringify({
        barrier: getBarrierById(barrierId)?.phase,
        claims: receipts.filter(r => r.path === '/mcp-bridge/barrier/claim').map(r => ({ status: r.status, source: r.output?.sourceAssistantTurn })),
        native: fixture.win.CLF_DOM.messages().at(-1)?.id,
        diagnostics: fixture.sent.filter(m => m.type === 'gemini_mcp_diag').slice(-5)
      })).toBe(true), { timeout: scenario === 'unknown' ? 20_000 : 6_000 });
      const ack = receipts.find(r => r.path === '/mcp-bridge/barrier/delivery-ack')!;
      expect(ack.status, JSON.stringify(ack.output)).toBe(200);
      expect(retainedAtClaim).toBe(true);
      expect(retainedAtAck).toBe(true);
      expect(phaseAtClick).toBe('delivery_intent');
      expect(sends).toBe(1);
      expect(clickedText).toContain(priorText);
      expect(clickedText).toContain(workerText);
      if (scenario === 'unknown') {
        expect(ack.input).toMatchObject({ clicked: true, sent: false });
        expect(ack.output).toMatchObject({ outcome: 'delivery_unknown' });
        expect(getBarrierById(barrierId)?.phase).toBe('delivery_unknown');
        expect(reportUnacked()).toBe(true);
        const before = receipts.filter(r => r.path === '/activity').length;
        expect(await fixture.runtime({ type: 'clf-activity-wake', conversationId: primeConv })).toEqual({ ok: true });
        await vi.waitFor(() => expect(receipts.filter(r => r.path === '/activity').length).toBeGreaterThan(before));
        expect(sends).toBe(1);
        expect(receipts.filter(r => r.path === '/mcp-bridge/barrier/delivery-intent')).toHaveLength(1);
        expect(calls()).toHaveLength(2);
      } else {
        expect(ack.input).toMatchObject({ clicked: true, sent: true, observedPayloadSha256: canonicalBarrierPayloadSha256(clickedText) });
        expect(ack.output).toMatchObject({ phase: 'completed', consumedMessages: 1 });
        expect(reportUnacked()).toBe(false);
        expect(getBarrierById(barrierId)).toBeNull();
        const parent = await readDurable<{ calls: any[] }>('mcp-bridge-calls');
        expect(parent?.calls.find(c => c.key === mcpCallKey(primeConv, wait.input.callId))?.state).toBe('completed');
        await vi.waitFor(() => expect(fixture.hook().geminiMcpOwnerForTest().armed).toMatchObject({
          commandId: prime.inputId, userMessageId: ack.input.acceptedUserMessageId
        }));
        // A distinct native assistant fence follows the ACK-owned receipt. The
        // ordinary observer/settlement path must dispatch it through Main with
        // the same lease (rebound after F5), not replay the read+wait batch.
        fixture.win.document.querySelector('main')!.insertAdjacentHTML('beforeend',
          `<model-response id="composed-successor"><message-content><pre><code class="language-json">${JSON.stringify({ cos_mcp: true, surface: 'core', name: 'read', arguments: { paths: ['/workspace/successor.txt'] } })}</code></pre></message-content></model-response>`);
        fixture.hook().observe();
        await vi.waitFor(() => expect(calls(), JSON.stringify({
          diagnostic: fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic(),
          rows: fixture.win.CLF_DOM.messages().map((row: any) => ({ role: row.role, id: row.id, turnId: row.turnId })),
          messages: fixture.sent.slice(-12).map(message => ({ type: message.type, ms: message.ms })),
          activity: receipts.filter(r => r.path === '/activity').slice(-3).map(r => ({ pendingTools: r.output?.pendingTools, status: r.status })),
          catalog: receipts.filter(r => r.path.includes('tool-catalog')).slice(-3).map(r => ({ status: r.status, output: r.output }))
        })).toHaveLength(3), { timeout: 24_000 });
        const successor = calls()[2]!;
        expect(successor.input).toMatchObject({ name: 'read', agentCommandId: prime.inputId, arguments: { paths: ['/workspace/successor.txt'] } });
        expect(successor.status, JSON.stringify(successor.output)).toBe(200);
        expect(JSON.stringify(successor.output)).toContain(successorText);
        expect(successor.input.callId).not.toBe(wait.input.callId);
        // The successor is distinct; only its own result may cause a second Send.
        await vi.waitFor(() => expect(sentTexts.some(text => text.includes(successorText))).toBe(true), { timeout: 5_000 });
        expect(sentTexts.filter(text => text.includes(workerText))).toHaveLength(1);
        expect(sentTexts).toHaveLength(2);
        expect(calls()).toHaveLength(3);
      }
    } finally {
      (currentPage as ReturnType<typeof startContentPage> | null)?.close(); currentPage = null;
      alive = false;
      for (const timer of timers) clearTimeout(timer);
      for (const socket of sockets) socket.terminate();
    }
  }, 45_000);

  it.each([
    { reload: false, park: false },
    { reload: true, park: false },
    { reload: false, park: true },
    { reload: true, park: true }
  ])('1. End-to-End HTTP 202 Suspend -> Wake -> Claim -> Delivery Intent -> Delivery Confirmed -> Report Consumption & 120s Pin Protection (reload=$reload, park=$park)', async ({ reload, park }) => {
    dir = await initTempRuntime('gf-p1-at05-e2e-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(path.join(workspaceDir, 'prior-fixture.txt'), 'PRIOR_BATCH_UNCOMPACTED_TOKEN_42\n', 'utf8');
    await saveConfig({ ...getConfig(), roots: [{ name: 'workspace', path: workspaceDir }] });

    const boot = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = boot.endpoint;
    const { base, headers } = boot;

    const primeConv = 'a501000000000001';
    const primeSession = await createSession({ conversationId: primeConv, provider: 'gemini', title: 'AT-05 E2E Prime' });
    const prime = await mintGeminiPrime(base, headers, primeSession.id, primeConv, 31);
    const { runId, w1Conv, w2Conv, primeCaller } = await seedTwoWorkerRun(primeConv, primeSession.id);

    // Execute prior sibling call `call-prior-1` in the same turn so it lands in parent ledger.
    const priorRes = await httpJson(
      `${base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-prior-1',
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/workspace/prior-fixture.txt'] }
      },
      headers
    );
    expect(priorRes.status).toBe(200);
    expect(JSON.stringify(priorRes.body)).toContain('PRIOR_BATCH_UNCOMPACTED_TOKEN_42');

    const sourceAssistantTurn = {
      messageId: 'a-prime-turn-e2e',
      turnId: 'turn-e2e-1',
      blocksSignature: 'sig-e2e-blocks-1'
    };

    // Call explicit wait with durableWaitBarrier: 1, fastPathMs: 25, priorBatchCallIds: ['call-prior-1'].
    const waitRes = await httpJson(
      `${base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-wait-1',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 25,
        priorBatchCallIds: ['call-prior-1'],
        ...(reload ? { transcriptSha256: 'a'.repeat(64) } : {}),
        sourceAssistantTurn
      },
      headers
    );

    expect(waitRes.body, `waitRes status=${waitRes.status}`).toMatchObject({
      ok: true,
      suspended: true,
      callId: 'call-wait-1'
    });
    expect(waitRes.status).toBe(202);
    const barrierId = waitRes.body.barrierId as string;
    expect(barrierId).toBeTruthy();

    // Verify durable disk state in BOTH parent ledger AND sidecar.
    const parentLedger = await readDurable<{ version: number; calls: any[] }>('mcp-bridge-calls');
    const waitParentKey = mcpCallKey(primeConv, 'call-wait-1');
    const priorKey = mcpCallKey(primeConv, 'call-prior-1');
    const parentWaitRow = parentLedger?.calls.find((c) => c.key === waitParentKey);
    expect(parentWaitRow?.state).toBe('admitted');

    const sidecarSnap = await readDurable<DurableWaitBarrierSnapshot>(MCP_BRIDGE_BARRIERS_STATE);
    const sidecarRow = sidecarSnap?.barriers.find((b) => b.barrierId === barrierId);
    expect(sidecarRow?.phase).toBe('suspended');
    expect(readyBarrierActivityTargets()).not.toContain(primeConv);
    expect(sidecarRow?.pinnedPriorBatchKeys).toContain(priorKey);

    // Verify priorBatchCallIds is pinned against 120s compaction!
    expect(isMcpBridgeKeyPinnedByBarrier(priorKey)).toBe(true);
    expect(barrierRollbackQuiescenceStatus()).toMatchObject({
      quiescent: false,
      activeSuspended: 1,
      pinnedPriorKeys: 1
    });

    // Backdate `call-prior-1` completedAt > 120s on disk and verify restart/boot compaction STILL protects it!
    const priorDiskRow = parentLedger!.calls.find((c) => c.key === priorKey);
    expect(priorDiskRow?.state).toBe('completed');
    priorDiskRow.completedAt = Date.now() - 180_000;
    await writeDurableNow('mcp-bridge-calls', parentLedger, { sync: true });

    // Finish BOTH workers cleanly via stageFinishAgent + completeWorkerGenerationClosure.
    const finished1 = await finishWorkerCleanly(w1Conv, runId, 'Worker 1 verified deliverable A');
    const finished2 = await finishWorkerCleanly(w2Conv, runId, 'Worker 2 verified deliverable B');
    const expectedReportIds = [finished1.reportId, finished2.reportId].sort();
    if (park) {
      // Daily-use incident: the final worker can finish and the active incarnation
      // can park before the Prime receives its durable wait result. Prove the
      // remaining HTTP delivery path against a genuinely dormant family, not an
      // active worker artificially held awake for this test.
      if (swarmRunning(runId)) expect(releaseQuiescentRun({}, runId)).toBe(true);
      expect(swarmRunning(runId)).toBe(false);
      expect(snapshotSwarm()?.dormantRuns?.some(run => run.primeConversationId === primeConv)).toBe(true);
      await persistCriticalSwarmNow();
    }

    // Wait for watcher coalescing (~750ms) to transition barrier to `result_ready`.
    await vi.waitFor(
      () => {
        expect(getBarrierById(barrierId)?.phase).toBe('result_ready');
      },
      { timeout: 4_000, interval: 25 }
    );

    // Reports MUST NOT be consumed in agents.ts before delivery_confirmed!
    expect(peekOfferableAgentMessages(primeCaller)).toHaveLength(2);
    expect(peekOfferableAgentMessages(primeCaller).map(report => report.id).sort()).toEqual(expectedReportIds);
    expect(getBarrierById(barrierId)?.resultPayload?.canonicalReportIds?.slice().sort()).toEqual(expectedReportIds);
    if (park) {
      expect(swarmRunning(runId)).toBe(false);
      // The ready transition happened without an authenticated wake socket.
      // A reconnect must discover this durable work via a targeted activity hint,
      // independently of another worker report or another native Send.
      expect(browserWakeConnected()).toBe(false);
      const socket = new WebSocket(base.replace('http:', 'ws:') + '/wake?host=browser', { origin: EXTENSION_ORIGIN });
      const frames: string[] = [];
      socket.on('message', frame => frames.push(String(frame)));
      try {
        await once(socket, 'open');
        socket.send(boot.bridgeToken);
        await vi.waitFor(() => {
          expect(frames).toContain('wake');
          expect(frames).toContain(`activity:${primeConv}`);
        }, { timeout: 1_000, interval: 20 });
        expect(peekOfferableAgentMessages(primeCaller).map(report => report.id).sort()).toEqual(expectedReportIds);
        expect(getBarrierById(barrierId)?.phase).toBe('result_ready');
      } finally {
        const closed = once(socket, 'close');
        socket.close();
        await closed;
      }
    }

    // `/activity` surfaces `pendingMcpBarrier` with `phase: 'result_ready'`.
    const activityRes = await httpJson(
      `${base}/activity?conversationId=${primeConv}&since=0`,
      'GET',
      undefined,
      headers
    );
    expect(activityRes.status).toBe(200);
    expect(activityRes.body.pendingMcpBarrier).toEqual({
      barrierId,
      callId: 'call-wait-1',
      agentCommandId: prime.inputId,
      phase: 'result_ready',
      sourceAssistantTurn
    });

    if (reload) {
      const source = { ...prime.source, documentId: 'reloaded' };
      const proof = { barrierId, conversationId: primeConv, commandId: prime.inputId, source,
        transcriptSha256: 'a'.repeat(64), sourceTurnId: 'gemini-turn-newdoc-2',
        sourceAssistantId: 'gemini-turn-newdoc-2:message', geminiChatMode: 'chat' };
      const reprove = (extra = {}) => httpJson(base + '/gemini/reprove-turn', 'POST', { ...proof, ...extra }, headers);
      expect(JSON.stringify(activityRes.body)).not.toContain(proof.transcriptSha256);
      expect((await reprove({ transcriptSha256: 'b'.repeat(64) })).status).toBe(409);
      expect((await reprove({ source: { ...source, tab: source.tab + 1 } })).status).toBe(409);
      expect((await reprove({ geminiChatMode: 'task' })).status).toBe(409);
      expect((await reprove()).body).toMatchObject({ ok: true, barrierId });
      const claim = (document: typeof source) => httpJson(base + '/mcp-bridge/barrier/claim', 'POST',
        { barrierId, conversationId: primeConv, source: document }, headers);
      expect((await claim(prime.source)).status).toBe(409);
      expect((await claim(source)).body).toMatchObject({ ok: true, sourceAssistantTurn: { messageId: proof.sourceAssistantId } });
      expect(peekOfferableAgentMessages(primeCaller)).toHaveLength(2);
      return;
    }
    // `POST /mcp-bridge/barrier/claim` returns BOTH uncompacted `priorOutputs` and `result`.
    const claimRes = await httpJson(
      `${base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId, conversationId: primeConv, source: prime.source },
      headers
    );
    expect(claimRes.status).toBe(200);
    expect(claimRes.body.ok).toBe(true);
    expect(claimRes.body.priorOutputs).toHaveLength(1);
    expect(claimRes.body.priorOutputs[0].callId).toBe('call-prior-1');
    expect(JSON.stringify(claimRes.body.priorOutputs[0].body)).toContain('PRIOR_BATCH_UNCOMPACTED_TOKEN_42');
    expect(claimRes.body.result.ok).toBe(true);
    expect(claimRes.body.result.peekedMessageIds).toHaveLength(2);
    expect(claimRes.body.result.content[0].text).toContain('Worker 1 verified deliverable A');
    expect(claimRes.body.result.content[0].text).toContain('Worker 2 verified deliverable B');

    // Still unconsumed after claim!
    expect(peekOfferableAgentMessages(primeCaller)).toHaveLength(2);

    // `POST /mcp-bridge/barrier/delivery-intent` fsyncs `delivery_intent` BEFORE DOM click.
    const deliveryAttemptId = `attempt-${randomUUID().slice(0, 8)}`;
    const payloadText = claimRes.body.canonicalDeliveryText as string;
    const resultRevision = claimRes.body.resultRevision as string;
    expect(payloadText).toBeTruthy();
    expect(resultRevision).toBeTruthy();
    const intentRes = await httpJson(
      `${base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId,
        conversationId: primeConv,
        deliveryAttemptId,
        payloadText,
        resultRevision,
        priorRowAnchorId: 'a-prime-turn-e2e',
        observedPriorAssistantId: 'a-prime-turn-e2e',
        source: prime.source
      },
      headers
    );
    expect(intentRes.status).toBe(200);
    expect(intentRes.body).toMatchObject({
      authorized: true,
      barrierId,
      deliveryAttemptId
    });
    const intentDisk = await readDurable<DurableWaitBarrierSnapshot>(MCP_BRIDGE_BARRIERS_STATE);
    expect(intentDisk?.barriers.find((b) => b.barrierId === barrierId)?.phase).toBe('delivery_intent');
    expect(readyBarrierActivityTargets()).not.toContain(primeConv);
    // Gate FP-A (LC-01): Armed `delivery_intent` suppresses re-offer from ordinary inbox without consuming reports yet
    // (`ackRes.body.consumedMessages === 2` below proves they remain unconsumed until delivery_confirmed!).
    expect(peekOfferableAgentMessages(primeCaller)).toHaveLength(0);

    // `POST /mcp-bridge/barrier/delivery-ack` commits parent `completed` FIRST, consumes exact reports ONLY NOW,
    // cleans up sidecar SECOND, and leaves quiescence === true!
    const ackRes = await httpJson(
      `${base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId,
        conversationId: primeConv,
        deliveryAttemptId,
        resultRevision,
        sent: true,
        acceptedUserMessageId: 'u-barrier-delivered-1',
        observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
        observedPriorAssistantId: 'a-prime-turn-e2e',
        observedPriorUserRowId: 'a-prime-turn-e2e',
        source: prime.source
      },
      headers
    );
    expect(ackRes.status).toBe(200);
    expect(ackRes.body).toMatchObject({
      ok: true,
      phase: 'completed'
    });
    expect(ackRes.body.consumedMessages).toBe(2);

    // Parent ledger committed `completed`.
    const finalParent = await readDurable<{ version: number; calls: any[] }>('mcp-bridge-calls');
    const completedWaitRow = finalParent?.calls.find((c) => c.key === waitParentKey);
    expect(completedWaitRow?.state).toBe('completed');
    expect(completedWaitRow?.response?.status).toBe(200);
    expect(completedWaitRow?.response?.body?.acceptedUserMessageId).toBe('u-barrier-delivered-1');

    // Exact reports consumed ONLY after delivery-ack.
    expect(peekOfferableAgentMessages(primeCaller)).toHaveLength(0);

    // Sidecar cleaned up + prior key unpinned + rollback quiescent.
    const finalSidecar = await readDurable<DurableWaitBarrierSnapshot>(MCP_BRIDGE_BARRIERS_STATE);
    expect(finalSidecar?.barriers).toEqual([]);
    expect(isMcpBridgeKeyPinnedByBarrier(priorKey)).toBe(false);
    expect(barrierRollbackQuiescenceStatus()).toMatchObject({
      quiescent: true,
      activeSuspended: 0,
      pendingDeliveries: 0,
      deliveryIntents: 0,
      unknownOutcomes: 0,
      pinnedPriorKeys: 0
    });
  });

  it('2. Fault A (Crash between parent admitted and sidecar suspend): fail-closed 409 call_outcome_unknown on restart, 0 replay', async () => {
    dir = await initTempRuntime('gf-p1-at05-faultA-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({ ...getConfig(), roots: [{ name: 'workspace', path: workspaceDir }] });

    const boot = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = boot.endpoint;
    const primeConv = 'a502000000000001';
    const primeSession = await createSession({ conversationId: primeConv, provider: 'gemini', title: 'Fault A Prime' });
    const prime = await mintGeminiPrime(boot.base, boot.headers, primeSession.id, primeConv, 32);
    await seedTwoWorkerRun(primeConv, primeSession.id);

    const callId = 'call-fault-a-1';
    const parentKey = mcpCallKey(primeConv, callId);
    const parentLedgerPath = path.join(dir, 'state', 'mcp-bridge-calls.json');
    const sidecarPath = path.join(dir, 'state', 'mcp-bridge-barriers.json');

    let crashMomentParentRaw = '';
    let hookFired = false;

    setBarrierWriteFaultHookForTests(async (stage) => {
      if (stage === 'suspend') {
        hookFired = true;
        // At this exact boundary: parent `admitted` MUST already be fsynced on disk while sidecar has NOT landed!
        crashMomentParentRaw = await fs.readFile(parentLedgerPath, 'utf8');
        const parsedParent = JSON.parse(crashMomentParentRaw) as { calls: any[] };
        expect(parsedParent.calls.find((c) => c.key === parentKey)?.state).toBe('admitted');
        const sidecarExists = await fs.access(sidecarPath).then(() => true, () => false);
        expect(sidecarExists).toBe(false);
        throw new Error('EIO: simulated crash between parent admitted and sidecar suspend');
      }
    });

    const liveRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId,
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 20
      },
      boot.headers
    );
    expect(hookFired).toBe(true);
    expect(liveRes.status).toBe(503);
    expect(String(liveRes.body?.error)).toContain('barrier_sidecar_not_durable');
    expect(activeBarrierCount()).toBe(0);

    // Simulate hard process death right at the crash boundary (before live catch could overwrite parent ledger):
    // Restore the exact crash-moment disk state (parent `admitted` + NO sidecar) BEFORE the restarted process boots!
    setBarrierWriteFaultHookForTests(null);
    const restarted = await restartBridgeKeepingDisk(dir, workspaceDir, boot.slot, endpoint, async () => {
      await fs.writeFile(parentLedgerPath, crashMomentParentRaw, 'utf8');
      await fs.rm(sidecarPath, { force: true });
    });
    endpoint = restarted.endpoint;

    // Retry the EXACT same call (same `prime.authority`, restored via `restoreCommands()`) ->
    // `ensureMcpBridgeLedger()` MUST convert the orphaned parent `admitted` row to `409 call_outcome_unknown` (0 replay)!
    const retryRes = await httpJson(
      `${restarted.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId,
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 20
      },
      restarted.headers
    );
    expect(retryRes.status).toBe(409);
    expect(retryRes.body).toMatchObject({ error: 'call_outcome_unknown', callId });

    // Confirm parent ledger on disk was sealed permanently to 409 call_outcome_unknown with 0 sidecar rows.
    const sealedParent = await readDurable<{ calls: any[] }>('mcp-bridge-calls');
    const row = sealedParent?.calls.find((c) => c.key === parentKey);
    expect(row?.state).toBe('completed');
    expect(row?.response).toEqual({ status: 409, body: { error: 'call_outcome_unknown', callId } });
    expect(activeBarrierCount()).toBe(0);
  });

  it('3. Fault B (Crash during result_ready): sidecar stays suspended; restart re-attaches watcher and immediately detects terminal workers -> result_ready (0 lost wake)', async () => {
    dir = await initTempRuntime('gf-p1-at05-faultB-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({ ...getConfig(), roots: [{ name: 'workspace', path: workspaceDir }] });

    const boot = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = boot.endpoint;
    const primeConv = 'a503000000000001';
    const primeSession = await createSession({ conversationId: primeConv, provider: 'gemini', title: 'Fault B Prime' });
    const prime = await mintGeminiPrime(boot.base, boot.headers, primeSession.id, primeConv, 34);
    const { runId, w1Conv, w2Conv } = await seedTwoWorkerRun(primeConv, primeSession.id);

    const waitRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-fault-b-1',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 20
      },
      boot.headers
    );
    expect(waitRes.status).toBe(202);
    const barrierId = waitRes.body.barrierId as string;

    // Inject write fault on `result_ready` transition!
    let resultReadyFaultHit = false;
    setBarrierWriteFaultHookForTests((stage) => {
      if (stage === 'result_ready') {
        resultReadyFaultHit = true;
        throw new Error('EIO: simulated crash persisting result_ready');
      }
    });

    await finishWorkerCleanly(w1Conv, runId, 'Fault-B Worker 1 done');
    await finishWorkerCleanly(w2Conv, runId, 'Fault-B Worker 2 done');

    await vi.waitFor(() => expect(resultReadyFaultHit).toBe(true), { timeout: 4_000, interval: 25 });

    // Sidecar remains `suspended` both in memory and on disk!
    expect(getBarrierById(barrierId)?.phase).toBe('suspended');
    const diskBeforeRestart = await readDurable<DurableWaitBarrierSnapshot>(MCP_BRIDGE_BARRIERS_STATE);
    expect(diskBeforeRestart?.barriers.find((b) => b.barrierId === barrierId)?.phase).toBe('suspended');

    // Clear fault hook and simulate bridge restart (reloading parent + sidecar ledger from disk).
    setBarrierWriteFaultHookForTests(null);
    const restarted = await restartBridgeKeepingDisk(dir, workspaceDir, boot.slot, endpoint);
    endpoint = restarted.endpoint;

    // Trigger ledger load & boot reconciliation via `/mcp-bridge/barrier/claim` (initially `suspended`,
    // which triggers `ensureMcpBridgeLedger()` -> `reconcileBarriersWithParentLedger()` -> re-attaches watcher!).
    const firstProbe = await httpJson(
      `${restarted.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId, conversationId: primeConv, source: prime.source },
      restarted.headers
    );
    expect([200, 409]).toContain(firstProbe.status);

    // Re-attached watcher detects already-terminal workers and transitions to `result_ready` (0 lost wake!).
    await vi.waitFor(
      () => {
        expect(getBarrierById(barrierId)?.phase).toBe('result_ready');
      },
      { timeout: 4_000, interval: 25 }
    );

    const claimAfterWake = await httpJson(
      `${restarted.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId, conversationId: primeConv, source: prime.source },
      restarted.headers
    );
    expect(claimAfterWake.status).toBe(200);
    expect(claimAfterWake.body.result.content[0].text).toContain('Fault-B Worker 1 done');
    expect(claimAfterWake.body.result.content[0].text).toContain('Fault-B Worker 2 done');
  });

  it('4. Fault C (Crash right after delivery_intent before delivery-ack): restart converts delivery_intent -> delivery_unknown (NEVER reverts to result_ready or auto-replays)', async () => {
    dir = await initTempRuntime('gf-p1-at05-faultC-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({ ...getConfig(), roots: [{ name: 'workspace', path: workspaceDir }] });

    const boot = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = boot.endpoint;
    const primeConv = 'a504000000000001';
    const primeSession = await createSession({ conversationId: primeConv, provider: 'gemini', title: 'Fault C Prime' });
    const prime = await mintGeminiPrime(boot.base, boot.headers, primeSession.id, primeConv, 35);
    const { runId, w1Conv, w2Conv, primeCaller } = await seedTwoWorkerRun(primeConv, primeSession.id);

    const waitRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-fault-c-1',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 20
      },
      boot.headers
    );
    expect(waitRes.status).toBe(202);
    const barrierId = waitRes.body.barrierId as string;

    await finishWorkerCleanly(w1Conv, runId, 'Fault-C W1');
    await finishWorkerCleanly(w2Conv, runId, 'Fault-C W2');
    await vi.waitFor(() => expect(getBarrierById(barrierId)?.phase).toBe('result_ready'), { timeout: 4_000, interval: 25 });

    const claimRes = await httpJson(
      `${boot.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId, conversationId: primeConv, source: prime.source },
      boot.headers
    );
    expect(claimRes.status).toBe(200);

    // Arm durable `delivery_intent`, then CRASH immediately before `delivery-ack`!
    const intentRes = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId,
        conversationId: primeConv,
        deliveryAttemptId: 'attempt-fault-c-1',
        payloadText: claimRes.body.canonicalDeliveryText,
        resultRevision: claimRes.body.resultRevision,
        priorRowAnchorId: 'a-anchor-c',
        source: prime.source
      },
      boot.headers
    );
    expect(intentRes.status).toBe(200);
    expect((await readDurable<DurableWaitBarrierSnapshot>(MCP_BRIDGE_BARRIERS_STATE))?.barriers[0]?.phase).toBe('delivery_intent');

    // Crash & restart -> trigger `ensureMcpBridgeLedger()` -> `reconcileBarriersWithParentLedger`.
    const restarted = await restartBridgeKeepingDisk(dir, workspaceDir, boot.slot, endpoint);
    endpoint = restarted.endpoint;

    const claimAfterRestart = await httpJson(
      `${restarted.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId, conversationId: primeConv, source: prime.source },
      restarted.headers
    );
    expect(claimAfterRestart.status).toBe(409);
    expect(claimAfterRestart.body).toMatchObject({
      ok: false,
      error: 'delivery_outcome_unknown',
      phase: 'delivery_unknown',
      unknownReason: 'process_restarted_during_delivery_intent'
    });

    // Must NEVER revert to `result_ready` and MUST refuse replay delivery-intent!
    expect(getBarrierById(barrierId)?.phase).toBe('delivery_unknown');
    const diskAfterRestart = await readDurable<DurableWaitBarrierSnapshot>(MCP_BRIDGE_BARRIERS_STATE);
    expect(diskAfterRestart?.barriers.find((b) => b.barrierId === barrierId)?.phase).toBe('delivery_unknown');

    const replayIntent = await httpJson(
      `${restarted.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId,
        conversationId: primeConv,
        deliveryAttemptId: 'attempt-fault-c-replay',
        payloadText: claimRes.body.canonicalDeliveryText,
        resultRevision: claimRes.body.resultRevision,
        priorRowAnchorId: 'a-anchor-c',
        source: prime.source
      },
      restarted.headers
    );
    expect(replayIntent.status).toBe(409);
    expect(replayIntent.body).toMatchObject({ authorized: false, error: 'delivery_outcome_unknown' });

    // `/activity` exposes `delivery_unknown`, reports remain suppressed under custody (never re-offered while unknown),
    // and native dismiss proves both reports were preserved unconsumed rather than prematurely consumed!
    const act = await httpJson(`${restarted.base}/activity?conversationId=${primeConv}&since=0`, 'GET', undefined, restarted.headers);
    expect(act.body.pendingMcpBarrier?.phase).toBe('delivery_unknown');
    expect(peekOfferableAgentMessages(primeCaller)).toHaveLength(0);
    expect(barrierRollbackQuiescenceStatus()).toMatchObject({ quiescent: false, unknownOutcomes: 1 });
    expect(await resolveUnknownBarrierByUserNow({ barrierId, action: 'dismiss' })).toEqual({ ok: true });
    expect(peekOfferableAgentMessages(primeCaller)).toHaveLength(2);
  });

  it('5. Fault D (Crash between parent completed and sidecar cleanup): restart discards orphan sidecar and NEVER resurrects completed barrier', async () => {
    dir = await initTempRuntime('gf-p1-at05-faultD-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({ ...getConfig(), roots: [{ name: 'workspace', path: workspaceDir }] });

    const boot = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = boot.endpoint;
    const primeConv = 'a505000000000001';
    const primeSession = await createSession({ conversationId: primeConv, provider: 'gemini', title: 'Fault D Prime' });
    const prime = await mintGeminiPrime(boot.base, boot.headers, primeSession.id, primeConv, 36);
    const { runId, w1Conv, w2Conv } = await seedTwoWorkerRun(primeConv, primeSession.id);

    const callId = 'call-fault-d-1';
    const parentKey = mcpCallKey(primeConv, callId);
    const waitRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId,
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 20
      },
      boot.headers
    );
    expect(waitRes.status).toBe(202);
    const barrierId = waitRes.body.barrierId as string;

    await finishWorkerCleanly(w1Conv, runId, 'Fault-D W1');
    await finishWorkerCleanly(w2Conv, runId, 'Fault-D W2');
    await vi.waitFor(() => expect(getBarrierById(barrierId)?.phase).toBe('result_ready'), { timeout: 4_000, interval: 25 });

    const claimRes = await httpJson(
      `${boot.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId, conversationId: primeConv, source: prime.source },
      boot.headers
    );
    expect(claimRes.status).toBe(200);

    const deliveryAttemptId = 'attempt-fault-d-1';
    const payloadTextD = claimRes.body.canonicalDeliveryText as string;
    const resultRevisionD = claimRes.body.resultRevision as string;
    const intentRes = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId,
        conversationId: primeConv,
        deliveryAttemptId,
        payloadText: payloadTextD,
        resultRevision: resultRevisionD,
        priorRowAnchorId: 'a-fault-d-turn',
        source: prime.source
      },
      boot.headers
    );
    expect(intentRes.status).toBe(200);

    // Fault on sidecar `cleanup` write AFTER parent ledger commits `completed`!
    let cleanupFaultHit = false;
    setBarrierWriteFaultHookForTests(async (stage) => {
      if (stage === 'cleanup') {
        cleanupFaultHit = true;
        // Verify parent ledger ALREADY committed `completed` BEFORE sidecar cleanup attempted!
        const parentNow = await readDurable<{ calls: any[] }>('mcp-bridge-calls');
        expect(parentNow?.calls.find((c) => c.key === parentKey)?.state).toBe('completed');
        throw new Error('EIO: simulated crash after parent completed before sidecar cleanup');
      }
    });

    const ackRes = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId,
        conversationId: primeConv,
        deliveryAttemptId,
        resultRevision: resultRevisionD,
        sent: true,
        acceptedUserMessageId: 'u-fault-d-delivered',
        observedPayloadSha256: canonicalBarrierPayloadSha256(payloadTextD),
        observedPriorUserRowId: 'a-fault-d-turn',
        source: prime.source
      },
      boot.headers
    );
    expect(cleanupFaultHit).toBe(true);
    expect(ackRes.status).toBe(200);
    expect(ackRes.body).toMatchObject({ ok: true, phase: 'completed', consumedMessages: 2 });

    // On disk right now: parent is `completed`, sidecar STILL holds the stale barrier row!
    const staleSidecar = await readDurable<DurableWaitBarrierSnapshot>(MCP_BRIDGE_BARRIERS_STATE);
    expect(staleSidecar?.barriers.some((b) => b.barrierId === barrierId)).toBe(true);

    // Restart & reconcile -> terminal parent wins; orphan sidecar MUST be pruned and NEVER resurrected!
    setBarrierWriteFaultHookForTests(null);
    const restarted = await restartBridgeKeepingDisk(dir, workspaceDir, boot.slot, endpoint);
    endpoint = restarted.endpoint;

    const claimAfterRestart = await httpJson(
      `${restarted.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId, conversationId: primeConv, source: prime.source },
      restarted.headers
    );
    expect(claimAfterRestart.status).toBe(404);
    expect(claimAfterRestart.body).toMatchObject({ ok: false, error: 'barrier_not_found' });
    expect(getBarrierById(barrierId)).toBeNull();
    expect(activeBarrierCount()).toBe(0);
    expect((await readDurable<DurableWaitBarrierSnapshot>(MCP_BRIDGE_BARRIERS_STATE))?.barriers).toEqual([]);
    expect(barrierRollbackQuiescenceStatus()).toMatchObject({
      quiescent: true,
      pendingConsumptionReconciliations: 0,
      barrierWriteLaneIdle: true,
      swarmCriticalPersistIdle: true,
      parentLedgerDrainIdle: true,
      admittedParentRecords: 0,
      pendingCompletionFlights: 0,
      inFlightAuthorityOperations: 0
    });
  });

  it('6. Fault E (Orphan sidecar with missing parent or mismatched callId/conversationId) + armBarrierDeliveryIntentNow parent_ledger_not_admitted guard', async () => {
    dir = await initTempRuntime('gf-p1-at05-faultE-');

    const makeOrphan = (
      key: string,
      barrierId: string,
      callId: string,
      conversationId: string
    ): DurableWaitBarrierRecord => ({
      key,
      barrierId,
      callId,
      agentCommandId: 'cmd-orphan',
      primeRunId: randomUUID(),
      sessionId: 'sess-orphan',
      conversationId,
      slotId: SLOT_A,
      slotGeneration: 1,
      document: { browserId: 'browser-e', tab: 10, documentId: 'doc-e', navigationEpoch: 1 },
      sourceAssistantTurn: { messageId: null, turnId: null, blocksSignature: null },
      workerGenerations: {},
      mode: 'all_terminal',
      targets: ['worker-1'],
      urgentPreempt: true,
      coalesceMs: 0,
      phase: 'result_ready',
      createdAt: Date.now() - 1000,
      deadlineAt: Date.now() + 60_000,
      updatedAt: Date.now() - 500,
      pinnedPriorBatchKeys: [],
      resultPayload: {
        ok: true,
        wakeReason: 'all_terminal_settled',
        content: [{ type: 'text', text: 'stale' }],
        peekedMessageIds: [],
        assembledAt: Date.now() - 500
      }
    });

    const missingKey = mcpCallKey('a506000000000001', 'orphan-missing');
    const badCallKey = mcpCallKey('a506000000000002', 'orphan-call-mismatch');
    const badConvKey = mcpCallKey('a506000000000003', 'orphan-conv-mismatch');
    const validKey = mcpCallKey('a506000000000004', 'valid-call');
    const completedKey = mcpCallKey('a506000000000005', 'stage4-completed-call');

    // (a) FA-03 fail-closed: orphan sidecar row (missing parent) throws BarrierCrossFileConflictError,
    //     marks barrier sidecar `malformed`, and NEVER overwrites disk!
    const orphanOnlySnapshot: DurableWaitBarrierSnapshot = {
      version: MCP_BRIDGE_BARRIERS_SCHEMA_VERSION,
      savedAt: Date.now(),
      barriers: [
        makeOrphan(missingKey, 'b-missing-parent', 'orphan-missing', 'a506000000000001'),
        makeOrphan(validKey, 'b-valid', 'valid-call', 'a506000000000004')
      ]
    };
    await writeDurableNow(MCP_BRIDGE_BARRIERS_STATE, orphanOnlySnapshot, { sync: true });
    const validParentMap = new Map<string, { key: string; callId: string; conversationId?: string; state: 'admitted' | 'completed'; barrierId?: string }>([
      [validKey, { key: validKey, callId: 'valid-call', conversationId: 'a506000000000004', state: 'admitted', barrierId: 'b-valid' }]
    ]);
    await expect(reconcileBarriersWithParentLedger(validParentMap)).rejects.toThrow(BarrierCrossFileConflictError);
    expect(getBarrierSidecarStoreHealth()).toMatchObject({
      status: 'malformed',
      healthy: false,
      reason: 'cross_file_orphan_sidecar_row'
    });
    const orphanDiskAfterFail = await readDurable<DurableWaitBarrierSnapshot>(MCP_BRIDGE_BARRIERS_STATE);
    expect(orphanDiskAfterFail?.barriers.map((b) => b.barrierId)).toEqual(['b-missing-parent', 'b-valid']);

    // (b) FA-03 fail-closed: mismatched callId or conversationId throws BarrierCrossFileConflictError without pruning disk!
    const mismatchSnapshot: DurableWaitBarrierSnapshot = {
      version: MCP_BRIDGE_BARRIERS_SCHEMA_VERSION,
      savedAt: Date.now(),
      barriers: [
        makeOrphan(badCallKey, 'b-call-mismatch', 'orphan-call-mismatch', 'a506000000000002'),
        makeOrphan(badConvKey, 'b-conv-mismatch', 'orphan-conv-mismatch', 'a506000000000003'),
        makeOrphan(validKey, 'b-valid', 'valid-call', 'a506000000000004')
      ]
    };
    await writeDurableNow(MCP_BRIDGE_BARRIERS_STATE, mismatchSnapshot, { sync: true });
    const mismatchParentMap = new Map<string, { key: string; callId: string; conversationId?: string; state: 'admitted' | 'completed'; barrierId?: string }>([
      [badCallKey, { key: badCallKey, callId: 'DIFFERENT-CALL-ID', conversationId: 'a506000000000002', state: 'admitted', barrierId: 'b-call-mismatch' }],
      [badConvKey, { key: badConvKey, callId: 'orphan-conv-mismatch', conversationId: 'ffffffffffffffff', state: 'admitted', barrierId: 'b-conv-mismatch' }],
      [validKey, { key: validKey, callId: 'valid-call', conversationId: 'a506000000000004', state: 'admitted', barrierId: 'b-valid' }]
    ]);
    await expect(reconcileBarriersWithParentLedger(mismatchParentMap)).rejects.toThrow(BarrierCrossFileConflictError);
    expect(getBarrierSidecarStoreHealth()).toMatchObject({
      status: 'malformed',
      healthy: false,
      reason: 'cross_file_missing_or_mismatched_barrier_row'
    });
    // Also verify Sidecar -> Parent identity mismatch when parent omits `barrierId`:
    const mismatchParentNoBarrierId = new Map<string, { key: string; callId: string; conversationId?: string; state: 'admitted' | 'completed'; barrierId?: string }>([
      [badCallKey, { key: badCallKey, callId: 'DIFFERENT-CALL-ID', conversationId: 'a506000000000002', state: 'admitted' }],
      [badConvKey, { key: badConvKey, callId: 'orphan-conv-mismatch', conversationId: 'ffffffffffffffff', state: 'admitted' }],
      [validKey, { key: validKey, callId: 'valid-call', conversationId: 'a506000000000004', state: 'admitted', barrierId: 'b-valid' }]
    ]);
    await expect(reconcileBarriersWithParentLedger(mismatchParentNoBarrierId)).rejects.toThrow(BarrierCrossFileConflictError);
    expect(getBarrierSidecarStoreHealth()).toMatchObject({
      status: 'malformed',
      healthy: false,
      reason: 'cross_file_sidecar_identity_mismatch'
    });
    const mismatchDiskAfterFail = await readDurable<DurableWaitBarrierSnapshot>(MCP_BRIDGE_BARRIERS_STATE);
    expect(mismatchDiskAfterFail?.barriers.map((b) => b.barrierId)).toEqual([
      'b-call-mismatch',
      'b-conv-mismatch',
      'b-valid'
    ]);

    // (c) Legitimate Stage-4 deferred cleanup: matched completed & reconciled parent prunes cleanly while preserving valid admitted barrier!
    const stage4Snapshot: DurableWaitBarrierSnapshot = {
      version: MCP_BRIDGE_BARRIERS_SCHEMA_VERSION,
      savedAt: Date.now(),
      barriers: [
        makeOrphan(completedKey, 'b-stage4-done', 'stage4-completed-call', 'a506000000000005'),
        makeOrphan(validKey, 'b-valid', 'valid-call', 'a506000000000004')
      ]
    };
    await writeDurableNow(MCP_BRIDGE_BARRIERS_STATE, stage4Snapshot, { sync: true });
    const stage4ParentMap = new Map<string, { key: string; callId: string; conversationId?: string; state: 'admitted' | 'completed'; barrierId?: string }>([
      [completedKey, { key: completedKey, callId: 'stage4-completed-call', conversationId: 'a506000000000005', state: 'completed' }],
      [validKey, { key: validKey, callId: 'valid-call', conversationId: 'a506000000000004', state: 'admitted', barrierId: 'b-valid' }]
    ]);

    const owned = await reconcileBarriersWithParentLedger(stage4ParentMap);
    expect([...owned]).toEqual([validKey]);
    expect(activeBarrierCount()).toBe(1);
    expect(getBarrierById('b-stage4-done')).toBeNull();
    expect(getBarrierById('b-valid')?.phase).toBe('result_ready');
    expect(getBarrierSidecarStoreHealth()).toMatchObject({ status: 'loaded_valid', healthy: true });

    const cleanedDisk = await readDurable<DurableWaitBarrierSnapshot>(MCP_BRIDGE_BARRIERS_STATE);
    expect(cleanedDisk?.barriers.map((b) => b.barrierId)).toEqual(['b-valid']);

    // Now prove `armBarrierDeliveryIntentNow` refuses `parent_ledger_not_admitted` if parent is no longer admitted!
    setBarrierHostHooks({
      inFlightBridgeCallsForConversation: () => 0,
      wakeBrowser: () => undefined,
      hasAdmittedParentRecord: () => false,
      commitParentCompleted: async () => ({ committed: true })
    });
    const refused = await armBarrierDeliveryIntentNow({
      barrierId: 'b-valid',
      conversationId: 'a506000000000004',
      slotId: SLOT_A,
      slotGeneration: 1,
      document: { browserId: 'browser-e', tab: 10, documentId: 'doc-e', navigationEpoch: 1 },
      deliveryAttemptId: 'attempt-e-refused',
      payloadText: 'stale',
      priorRowAnchorId: 'row-e1'
    });
    expect(refused).toEqual({ authorized: false, reason: 'parent_ledger_not_admitted' });
    setBarrierHostHooks(null);
  });

  it('7. Fault F (delivery_unknown multi-factor reconcile-unknown & userConfirmedDuplicateRisk resolve-unknown)', async () => {
    dir = await initTempRuntime('gf-p1-at05-faultF-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({ ...getConfig(), roots: [{ name: 'workspace', path: workspaceDir }] });

    const boot = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = boot.endpoint;
    // Enroll a second slot (Slot B) to prove cross-slot reconciliation rejection.
    const slotB = await enrollSyntheticGeminiSlot(dir, SLOT_B, 'pro', 'Pro Secondary', false);
    const headersB = boot.headersFor(slotB);

    const primeConv = 'a507000000000001';
    const primeSession = await createSession({ conversationId: primeConv, provider: 'gemini', title: 'Fault F Prime' });
    const prime = await mintGeminiPrime(boot.base, boot.headers, primeSession.id, primeConv, 37);
    const { runId, w1Conv, w2Conv, primeCaller } = await seedTwoWorkerRun(primeConv, primeSession.id);

    const waitRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-fault-f-1',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 20
      },
      boot.headers
    );
    expect(waitRes.status).toBe(202);
    const barrierId = waitRes.body.barrierId as string;

    await finishWorkerCleanly(w1Conv, runId, 'Fault-F W1');
    await finishWorkerCleanly(w2Conv, runId, 'Fault-F W2');
    await vi.waitFor(() => expect(getBarrierById(barrierId)?.phase).toBe('result_ready'), { timeout: 4_000, interval: 25 });

    const claimRes = await httpJson(
      `${boot.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId, conversationId: primeConv, source: prime.source },
      boot.headers
    );
    const payloadText = claimRes.body.canonicalDeliveryText as string;
    const priorRowAnchorId = 'a-row-anchor-f-exact';
    const deliveryAttemptId = 'attempt-fault-f-1';

    expect(
      (
        await httpJson(
          `${boot.base}/mcp-bridge/barrier/delivery-intent`,
          'POST',
          {
            barrierId,
            conversationId: primeConv,
            deliveryAttemptId,
            payloadText,
            resultRevision: claimRes.body.resultRevision,
            priorRowAnchorId,
            source: prime.source
          },
          boot.headers
        )
      ).status
    ).toBe(200);

    // Post-click unconfirmed -> `delivery_unknown`.
    const unconfirmedAck = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId,
        conversationId: primeConv,
        deliveryAttemptId,
        clicked: true,
        sent: false,
        reason: 'dom_receipt_timeout'
      },
      boot.headers
    );
    expect(unconfirmedAck.status).toBe(200);
    expect(unconfirmedAck.body).toEqual({ ok: false, outcome: 'delivery_unknown' });
    expect(getBarrierById(barrierId)?.phase).toBe('delivery_unknown');

    // Reconcile rejections on pure ACK-lost `delivery_unknown`:
    // (a) ambiguousManualDuplicate: true
    const ambigRes = await httpJson(
      `${boot.base}/mcp-bridge/barrier/reconcile-unknown`,
      'POST',
      {
        barrierId,
        conversationId: primeConv,
        source: prime.source,
        priorRowAnchorId,
        observedMessageId: 'u-reconcile-1',
        observedText: payloadText,
        observedAt: Date.now(),
        ambiguousManualDuplicate: true
      },
      boot.headers
    );
    expect(ambigRes.body).toEqual({
      reconciled: false,
      phase: 'delivery_unknown',
      reason: 'ambiguous_manual_duplicate'
    });

    // (b) wrong priorRowAnchorId
    const wrongAnchorRes = await httpJson(
      `${boot.base}/mcp-bridge/barrier/reconcile-unknown`,
      'POST',
      {
        barrierId,
        conversationId: primeConv,
        source: prime.source,
        priorRowAnchorId: 'a-wrong-anchor',
        observedMessageId: 'u-reconcile-1',
        observedText: payloadText,
        observedAt: Date.now(),
        ambiguousManualDuplicate: false
      },
      boot.headers
    );
    expect(wrongAnchorRes.body).toEqual({
      reconciled: false,
      phase: 'delivery_unknown',
      reason: 'prior_row_anchor_mismatch'
    });

    // (c) wrong slotId (Slot B headers)
    const wrongSlotRes = await httpJson(
      `${boot.base}/mcp-bridge/barrier/reconcile-unknown`,
      'POST',
      {
        barrierId,
        conversationId: primeConv,
        source: prime.source,
        priorRowAnchorId,
        observedMessageId: 'u-reconcile-1',
        observedText: payloadText,
        observedAt: Date.now(),
        ambiguousManualDuplicate: false
      },
      headersB
    );
    expect(wrongSlotRes.status).toBe(403);
    expect(wrongSlotRes.body).toEqual({
      reconciled: false,
      error: 'gemini_slot_mismatch'
    });

    // (d) wrong payload text (hash mismatch)
    const wrongHashRes = await httpJson(
      `${boot.base}/mcp-bridge/barrier/reconcile-unknown`,
      'POST',
      {
        barrierId,
        conversationId: primeConv,
        source: prime.source,
        priorRowAnchorId,
        observedMessageId: 'u-reconcile-1',
        observedText: `${payloadText}\nTAMPERED`,
        observedAt: Date.now(),
        ambiguousManualDuplicate: false
      },
      boot.headers
    );
    expect(wrongHashRes.body).toEqual({
      reconciled: false,
      phase: 'delivery_unknown',
      reason: 'payload_hash_mismatch'
    });

    // (e) Exact multi-factor match succeeds!
    const exactMatchRes = await httpJson(
      `${boot.base}/mcp-bridge/barrier/reconcile-unknown`,
      'POST',
      {
        barrierId,
        conversationId: primeConv,
        source: prime.source,
        priorRowAnchorId,
        observedMessageId: 'u-reconcile-exact-1',
        observedText: payloadText,
        observedAt: Date.now(),
        ambiguousManualDuplicate: false
      },
      boot.headers
    );
    expect(exactMatchRes.status).toBe(200);
    expect(exactMatchRes.body).toEqual({
      reconciled: true,
      phase: 'completed',
      reason: 'reconciled_confirmed'
    });
    expect(peekOfferableAgentMessages(primeCaller)).toHaveLength(0);
    expect(barrierRollbackQuiescenceStatus()).toMatchObject({ quiescent: true });

    // Now test `POST /mcp-bridge/barrier/resolve-unknown` (retry requires userConfirmedDuplicateRisk: true)
    // AND ordinary cancel on `delivery_unknown` (never silently discards, sets `cancelAmbiguous: true` blocking retry).
    const primeConv2 = 'a507000000000002';
    const primeSession2 = await createSession({ conversationId: primeConv2, provider: 'gemini', title: 'Fault F2 Prime' });
    const prime2 = await mintGeminiPrime(boot.base, boot.headers, primeSession2.id, primeConv2, 38);
    const run2 = await seedTwoWorkerRun(primeConv2, primeSession2.id);

    const waitRes2 = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime2.authority,
        callId: 'call-fault-f-2',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 20
      },
      boot.headers
    );
    const barrierId2 = waitRes2.body.barrierId as string;
    await finishWorkerCleanly(run2.w1Conv, run2.runId, 'F2 W1');
    await finishWorkerCleanly(run2.w2Conv, run2.runId, 'F2 W2');
    await vi.waitFor(() => expect(getBarrierById(barrierId2)?.phase).toBe('result_ready'), { timeout: 4_000, interval: 25 });

    const claim2 = await httpJson(
      `${boot.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId: barrierId2, conversationId: primeConv2, source: prime2.source },
      boot.headers
    );
    expect(
      (
        await httpJson(
          `${boot.base}/mcp-bridge/barrier/delivery-intent`,
          'POST',
          {
            barrierId: barrierId2,
            conversationId: primeConv2,
            deliveryAttemptId: 'attempt-f2-1',
            payloadText: claim2.body.canonicalDeliveryText,
            resultRevision: claim2.body.resultRevision,
            priorRowAnchorId: 'a-fault-f2-turn',
            source: prime2.source
          },
          boot.headers
        )
      ).status
    ).toBe(200);
    await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      { barrierId: barrierId2, conversationId: primeConv2, deliveryAttemptId: 'attempt-f2-1', clicked: true, sent: false },
      boot.headers
    );
    expect(getBarrierById(barrierId2)?.phase).toBe('delivery_unknown');

    // Browser HTTP POST /mcp-bridge/barrier/resolve-unknown MUST fail closed 403 native_ipc_required!
    const httpRetryDenied = await httpJson(
      `${boot.base}/mcp-bridge/barrier/resolve-unknown`,
      'POST',
      { barrierId: barrierId2, action: 'retry', userConfirmedDuplicateRisk: true },
      boot.headers
    );
    expect(httpRetryDenied.status).toBe(403);
    expect(httpRetryDenied.body).toEqual({ ok: false, error: 'native_ipc_required' });
    expect(getBarrierById(barrierId2)?.phase).toBe('delivery_unknown');

    // Native IPC backing (`barrier:resolveUnknown` -> resolveUnknownBarrierByUserNow):
    // Retry WITHOUT explicit duplicate-risk confirmation -> rejected!
    const retryDenied = await resolveUnknownBarrierByUserNow({
      barrierId: barrierId2,
      action: 'retry'
    });
    expect(retryDenied).toEqual({ ok: false, reason: 'duplicate_risk_confirmation_required' });
    expect(getBarrierById(barrierId2)?.phase).toBe('delivery_unknown');

    // Retry WITH `userConfirmedDuplicateRisk: true` -> ok: true and moves back to `result_ready`!
    const retryAllowed = await resolveUnknownBarrierByUserNow({
      barrierId: barrierId2,
      action: 'retry',
      userConfirmedDuplicateRisk: true
    });
    expect(retryAllowed).toEqual({ ok: true });
    expect(getBarrierById(barrierId2)?.phase).toBe('result_ready');

    // Put back into `delivery_unknown`: browser HTTP dismiss MUST also return 403 native_ipc_required,
    // while native resolveUnknownBarrierByUserNow dismiss cleans up and preserves reports unconsumed!
    expect(
      (
        await httpJson(
          `${boot.base}/mcp-bridge/barrier/delivery-intent`,
          'POST',
          {
            barrierId: barrierId2,
            conversationId: primeConv2,
            deliveryAttemptId: 'attempt-f2-2',
            payloadText: claim2.body.canonicalDeliveryText,
            resultRevision: claim2.body.resultRevision,
            priorRowAnchorId: 'a-fault-f2-turn',
            source: prime2.source
          },
          boot.headers
        )
      ).status
    ).toBe(200);
    await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      { barrierId: barrierId2, conversationId: primeConv2, deliveryAttemptId: 'attempt-f2-2', clicked: true, sent: false },
      boot.headers
    );
    // Ordinary cancel on `delivery_unknown` MUST NOT silently discard it and marks `cancelAmbiguous: true` (Gate FP-B B4),
    // preventing retry while keeping native IPC dismiss available!
    const refusedCancel = await httpJson(
      `${boot.base}/mcp-bridge/barrier/cancel`,
      'POST',
      { conversationId: primeConv2, kind: 'cancel_delivery', reason: 'ordinary_cancel' },
      boot.headers
    );
    expect(refusedCancel.status).toBe(409);
    expect(refusedCancel.body.cancelled).toBe(false);
    expect(getBarrierById(barrierId2)?.phase).toBe('delivery_unknown');
    expect(getBarrierById(barrierId2)?.cancelAmbiguous).toBe(true);
    expect(
      await resolveUnknownBarrierByUserNow({ barrierId: barrierId2, action: 'retry', userConfirmedDuplicateRisk: true })
    ).toEqual({ ok: false, reason: 'cancel_outcome_ambiguous' });

    const httpDismissDenied = await httpJson(
      `${boot.base}/mcp-bridge/barrier/resolve-unknown`,
      'POST',
      { barrierId: barrierId2, action: 'dismiss' },
      boot.headers
    );
    expect(httpDismissDenied.status).toBe(403);
    expect(httpDismissDenied.body).toEqual({ ok: false, error: 'native_ipc_required' });
    expect(getBarrierById(barrierId2)?.phase).toBe('delivery_unknown');

    const dismissRes = await resolveUnknownBarrierByUserNow({
      barrierId: barrierId2,
      action: 'dismiss'
    });
    expect(dismissRes).toEqual({ ok: true });
    expect(peekOfferableAgentMessages(run2.primeCaller)).toHaveLength(2);
    await persistCriticalSwarmNow();
    expect(barrierRollbackQuiescenceStatus()).toMatchObject({ quiescent: true });
  });

  it('8. Fault G (Capacity exhaustion & MAX_ACTIVE_BARRIERS): fails closed 503 barrier_capacity_exhausted without losing pending result_ready or delivery_unknown', async () => {
    dir = await initTempRuntime('gf-p1-at05-faultG-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({ ...getConfig(), roots: [{ name: 'workspace', path: workspaceDir }] });

    const boot = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = boot.endpoint;

    // Create barrier #0 (`result_ready`) and barrier #1 (`delivery_unknown`) through REAL HTTP.
    const convReady = 'a508000000000000';
    const sessReady = await createSession({ conversationId: convReady, provider: 'gemini', title: 'Cap Ready' });
    const primeReady = await mintGeminiPrime(boot.base, boot.headers, sessReady.id, convReady, 40);
    const runReady = await seedTwoWorkerRun(convReady, sessReady.id);
    const waitReady = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeReady.authority,
        callId: 'cap-call-0',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 15
      },
      boot.headers
    );
    expect(waitReady.status).toBe(202);
    const readyBarrierId = waitReady.body.barrierId as string;
    await finishWorkerCleanly(runReady.w1Conv, runReady.runId, 'Cap Ready W1');
    await finishWorkerCleanly(runReady.w2Conv, runReady.runId, 'Cap Ready W2');
    await vi.waitFor(() => expect(getBarrierById(readyBarrierId)?.phase).toBe('result_ready'), { timeout: 4_000, interval: 25 });

    const convUnknown = 'a508000000000001';
    const sessUnknown = await createSession({ conversationId: convUnknown, provider: 'gemini', title: 'Cap Unknown' });
    const primeUnknown = await mintGeminiPrime(boot.base, boot.headers, sessUnknown.id, convUnknown, 41);
    const runUnknown = await seedTwoWorkerRun(convUnknown, sessUnknown.id);
    const waitUnknown = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeUnknown.authority,
        callId: 'cap-call-1',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 15
      },
      boot.headers
    );
    expect(waitUnknown.status).toBe(202);
    const unknownBarrierId = waitUnknown.body.barrierId as string;
    await finishWorkerCleanly(runUnknown.w1Conv, runUnknown.runId, 'Cap Unknown W1');
    await finishWorkerCleanly(runUnknown.w2Conv, runUnknown.runId, 'Cap Unknown W2');
    await vi.waitFor(() => expect(getBarrierById(unknownBarrierId)?.phase).toBe('result_ready'), { timeout: 4_000, interval: 25 });

    const claimUnknown = await httpJson(
      `${boot.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId: unknownBarrierId, conversationId: convUnknown, source: primeUnknown.source },
      boot.headers
    );
    const intentUnknown = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId: unknownBarrierId,
        conversationId: convUnknown,
        deliveryAttemptId: 'cap-attempt-1',
        payloadText: claimUnknown.body.canonicalDeliveryText,
        resultRevision: claimUnknown.body.resultRevision,
        priorRowAnchorId: 'a-cap-unknown-turn',
        source: primeUnknown.source
      },
      boot.headers
    );
    expect(intentUnknown.status).toBe(200);
    expect(await markBarrierDeliveryUnknownNow(unknownBarrierId, 'cap-attempt-1', 'cap_test_unknown')).toBe(true);

    // Fill slots 2..31 up to exact MAX_ACTIVE_BARRIERS (32) with active suspended barriers.
    for (let i = 2; i < MAX_ACTIVE_BARRIERS; i++) {
      const fillConv = `a50800000000${String(i).padStart(4, '0')}`;
      const fillRun = spawnAgents({
        caller: { requestId: null, conversationId: fillConv },
        workers: [{ task: `Keep active ${i}`, provider: 'chatgpt' }]
      });
      const persisted = await persistSuspendedBarrier({
        key: mcpCallKey(fillConv, `cap-fill-${i}`),
        callId: `cap-fill-${i}`,
        agentCommandId: `cmd-fill-${i}`,
        primeRunId: fillRun.runId,
        sessionId: `sess-fill-${i}`,
        conversationId: fillConv,
        slotId: SLOT_A,
        slotGeneration: boot.slot.slotGeneration,
        document: { browserId: boot.slot.browserId, tab: 100 + i, documentId: `doc-fill-${i}`, navigationEpoch: 1 },
        sourceAssistantTurn: { messageId: null, turnId: null, blocksSignature: null },
        mode: 'all_terminal',
        targets: ['worker-1'],
        urgentPreempt: true,
        coalesceMs: 0,
        deadlineAt: Date.now() + 60_000,
        pinnedPriorBatchKeys: []
      });
      expect(persisted.ok).toBe(true);
    }
    expect(activeBarrierCount()).toBe(MAX_ACTIVE_BARRIERS);

    // Barrier #33 via direct API fails closed `barrier_capacity_exhausted`.
    const directOverflow = await persistSuspendedBarrier({
      key: mcpCallKey('a508000000000099', 'cap-overflow-direct'),
      callId: 'cap-overflow-direct',
      agentCommandId: 'cmd-overflow',
      primeRunId: randomUUID(),
      sessionId: 'sess-overflow',
      conversationId: 'a508000000000099',
      slotId: SLOT_A,
      slotGeneration: boot.slot.slotGeneration,
      document: { browserId: boot.slot.browserId, tab: 200, documentId: 'doc-overflow', navigationEpoch: 1 },
      sourceAssistantTurn: { messageId: null, turnId: null, blocksSignature: null },
      mode: 'all_terminal',
      targets: ['worker-1'],
      urgentPreempt: true,
      coalesceMs: 0,
      deadlineAt: Date.now() + 60_000,
      pinnedPriorBatchKeys: []
    });
    expect(directOverflow).toEqual({ ok: false, error: 'barrier_capacity_exhausted' });

    // Barrier #33 via live HTTP `/mcp-bridge/call` fails closed with HTTP 503 `barrier_capacity_exhausted`!
    const convOverflow = 'a508000000000098';
    const sessOverflow = await createSession({ conversationId: convOverflow, provider: 'gemini', title: 'Cap Overflow' });
    const primeOverflow = await mintGeminiPrime(boot.base, boot.headers, sessOverflow.id, convOverflow, 42);
    await seedTwoWorkerRun(convOverflow, sessOverflow.id);
    const httpOverflow = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeOverflow.authority,
        callId: 'cap-overflow-http',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 15
      },
      boot.headers
    );
    expect(httpOverflow.status).toBe(503);
    expect(httpOverflow.body).toMatchObject({ error: 'barrier_capacity_exhausted', callId: 'cap-overflow-http' });

    // Existing `result_ready` and `delivery_unknown` barriers remain 100% preserved!
    expect(getBarrierById(readyBarrierId)?.phase).toBe('result_ready');
    expect(getBarrierById(unknownBarrierId)?.phase).toBe('delivery_unknown');
    expect(activeBarrierCount()).toBe(MAX_ACTIVE_BARRIERS);
  });

  it('9. Protocol Compatibility Matrix (old extension sync 200 vs new extension 202), Mid-Flight Feature Flag Disable & Rollback Quiescence', async () => {
    dir = await initTempRuntime('gf-p1-at05-compat-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({ ...getConfig(), roots: [{ name: 'workspace', path: workspaceDir }] });

    const boot = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = boot.endpoint;

    // (A) Main new + Extension old (NO `capabilities.durableWaitBarrier`): NEVER returns HTTP 202!
    const convOld = 'a509000000000001';
    const sessOld = await createSession({ conversationId: convOld, provider: 'gemini', title: 'Old Ext Prime' });
    const primeOld = await mintGeminiPrime(boot.base, boot.headers, sessOld.id, convOld, 45);
    await seedTwoWorkerRun(convOld, sessOld.id);

    const oldExtRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeOld.authority,
        callId: 'compat-old-ext-wait',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 40 }
        // Deliberately omit `capabilities: { durableWaitBarrier: 1 }`!
      },
      boot.headers
    );
    expect(oldExtRes.status).toBe(200);
    expect(oldExtRes.body.suspended).toBeUndefined();
    expect(oldExtRes.body.ok).toBe(true);
    expect(activeBarrierCount()).toBe(0);
    expect(barrierRollbackQuiescenceStatus()).toMatchObject({ quiescent: true });

    // (B) Main new + Extension new: returns HTTP 202 suspended.
    const convNew = 'a509000000000002';
    const sessNew = await createSession({ conversationId: convNew, provider: 'gemini', title: 'New Ext Prime' });
    const primeNew = await mintGeminiPrime(boot.base, boot.headers, sessNew.id, convNew, 46);
    await seedTwoWorkerRun(convNew, sessNew.id);

    const newExtRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeNew.authority,
        callId: 'compat-new-ext-wait',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 20
      },
      boot.headers
    );
    expect(newExtRes.status).toBe(202);
    expect(newExtRes.body.suspended).toBe(true);
    const suspendedBarrierId = newExtRes.body.barrierId as string;

    // Also create a second barrier in `delivery_unknown` to verify anti-replay fence stays 100% ACTIVE when flag flips OFF!
    const convFence = 'a509000000000003';
    const sessFence = await createSession({ conversationId: convFence, provider: 'gemini', title: 'Fence Prime' });
    const primeFence = await mintGeminiPrime(boot.base, boot.headers, sessFence.id, convFence, 47);
    const runFence = await seedTwoWorkerRun(convFence, sessFence.id);
    const fenceWait = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeFence.authority,
        callId: 'compat-fence-wait',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 20
      },
      boot.headers
    );
    const fenceBarrierId = fenceWait.body.barrierId as string;
    await finishWorkerCleanly(runFence.w1Conv, runFence.runId, 'Fence W1');
    await finishWorkerCleanly(runFence.w2Conv, runFence.runId, 'Fence W2');
    await vi.waitFor(() => expect(getBarrierById(fenceBarrierId)?.phase).toBe('result_ready'), { timeout: 4_000, interval: 25 });
    const fenceClaim = await httpJson(
      `${boot.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId: fenceBarrierId, conversationId: convFence, source: primeFence.source },
      boot.headers
    );
    const fenceIntent = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId: fenceBarrierId,
        conversationId: convFence,
        deliveryAttemptId: 'fence-attempt-1',
        payloadText: fenceClaim.body.canonicalDeliveryText,
        resultRevision: fenceClaim.body.resultRevision,
        priorRowAnchorId: 'a-fence-turn',
        source: primeFence.source
      },
      boot.headers
    );
    expect(fenceIntent.status).toBe(200);
    await markBarrierDeliveryUnknownNow(fenceBarrierId, 'fence-attempt-1', 'fence_test');

    expect(barrierRollbackQuiescenceStatus()).toMatchObject({
      quiescent: false,
      activeSuspended: 1,
      unknownOutcomes: 1
    });

    // (C) Feature flag OFF mid-flight:
    await setDurableWaitBarriersEnabled(false);
    expect(isDurableWaitBarriersEnabled()).toBe(false);

    // 1. Suspended barrier woke cleanly into `result_ready` with `feature_disabled_early_wake`.
    const woken = getBarrierById(suspendedBarrierId);
    expect(woken?.phase).toBe('result_ready');
    expect(woken?.resultPayload?.wakeReason).toBe('feature_disabled_early_wake');

    // 2. New calls NEVER suspend with HTTP 202 (fall back to synchronous HTTP 200!).
    const convFlagOff = 'a509000000000004';
    const sessFlagOff = await createSession({ conversationId: convFlagOff, provider: 'gemini', title: 'FlagOff Prime' });
    const primeFlagOff = await mintGeminiPrime(boot.base, boot.headers, sessFlagOff.id, convFlagOff, 48);
    await seedTwoWorkerRun(convFlagOff, sessFlagOff.id);

    const flagOffRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeFlagOff.authority,
        callId: 'compat-flag-off-wait',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 40 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 10
      },
      boot.headers
    );
    expect(flagOffRes.status).toBe(200);
    expect(flagOffRes.body.suspended).toBeUndefined();

    // 3. `delivery_unknown` anti-replay fence remains 100% ACTIVE while flag is OFF!
    const fencedClaim = await httpJson(
      `${boot.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId: fenceBarrierId, conversationId: convFence, source: primeFence.source },
      boot.headers
    );
    expect(fencedClaim.status).toBe(409);
    expect(fencedClaim.body.error).toBe('delivery_outcome_unknown');

    // (D) Rollback Quiescence turns `true` ONLY once every `result_ready` and `delivery_unknown` settles!
    expect(barrierRollbackQuiescenceStatus()).toMatchObject({
      quiescent: false,
      activeSuspended: 0,
      pendingDeliveries: 1,
      unknownOutcomes: 1
    });

    // Deliver the woken `result_ready` barrier -> still NOT quiescent (`unknownOutcomes: 1`).
    const wokenClaim = await httpJson(
      `${boot.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId: suspendedBarrierId, conversationId: convNew, source: primeNew.source },
      boot.headers
    );
    expect(wokenClaim.status).toBe(200);
    const wokenPayloadText = wokenClaim.body.canonicalDeliveryText as string;
    const wokenRevision = wokenClaim.body.resultRevision as string;
    const wokenIntent = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId: suspendedBarrierId,
        conversationId: convNew,
        deliveryAttemptId: 'woken-attempt-1',
        payloadText: wokenPayloadText,
        resultRevision: wokenRevision,
        priorRowAnchorId: 'a-woken-turn',
        source: primeNew.source
      },
      boot.headers
    );
    expect(wokenIntent.status).toBe(200);
    const wokenAck = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId: suspendedBarrierId,
        conversationId: convNew,
        deliveryAttemptId: 'woken-attempt-1',
        resultRevision: wokenRevision,
        sent: true,
        acceptedUserMessageId: 'u-woken-delivered',
        observedPayloadSha256: canonicalBarrierPayloadSha256(wokenPayloadText),
        observedPriorUserRowId: 'a-woken-turn',
        source: primeNew.source
      },
      boot.headers
    );
    expect(wokenAck.status).toBe(200);
    expect(barrierRollbackQuiescenceStatus()).toMatchObject({
      quiescent: false,
      pendingDeliveries: 0,
      unknownOutcomes: 1
    });

    // Browser HTTP resolve-unknown MUST be blocked (403 native_ipc_required) without clearing quiescence!
    const httpDismissFence = await httpJson(
      `${boot.base}/mcp-bridge/barrier/resolve-unknown`,
      'POST',
      { barrierId: fenceBarrierId, action: 'dismiss' },
      boot.headers
    );
    expect(httpDismissFence.status).toBe(403);
    expect(httpDismissFence.body).toEqual({ ok: false, error: 'native_ipc_required' });
    expect(barrierRollbackQuiescenceStatus().quiescent).toBe(false);

    // Dismiss the `delivery_unknown` barrier via native IPC handler (`resolveUnknownBarrierByUserNow`) -> NOW quiescent === true!
    const dismissFence = await resolveUnknownBarrierByUserNow({
      barrierId: fenceBarrierId,
      action: 'dismiss'
    });
    expect(dismissFence).toEqual({ ok: true });
    expect(barrierRollbackQuiescenceStatus()).toMatchObject({
      quiescent: true,
      activeSuspended: 0,
      pendingDeliveries: 0,
      deliveryIntents: 0,
      unknownOutcomes: 0,
      pinnedPriorKeys: 0
    });
  });
});

// ============================================================================
// 2. AT-06 — Atomic Generation Closure (Addendum 3) & All Edge Cases
// ============================================================================

describe('AT-06: Atomic Generation Closure (Addendum 3), Pre-Emption & Lifecycle Edge Cases', () => {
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

  it('10. Fence-Then-Drain Late-Admission Race: live /mcp-bridge/call returns 409 worker_generation_closed (executed: false) & completeWorkerGenerationClosure enforces drain + receipt', async () => {
    dir = await initTempRuntime('gf-p1-at06-fence-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(path.join(workspaceDir, 'worker-read.txt'), 'WORKER_CAN_READ_BEFORE_FENCE\n', 'utf8');
    await saveConfig({ ...getConfig(), roots: [{ name: 'workspace', path: workspaceDir }] });

    const openedUrls: string[] = [];
    const boot = await startPairedBridgeWithMcp(dir, workspaceDir, openedUrls);
    endpoint = boot.endpoint;

    const primeConv = 'a601000000000001';
    const primeSession = await createSession({ conversationId: primeConv, provider: 'gemini', title: 'AT-06 Prime' });
    const prime = await mintGeminiPrime(boot.base, boot.headers, primeSession.id, primeConv, 51);

    // Spawn a REAL Gemini worker through `/mcp-bridge/call` `agents(spawn)` so bridge queues a real worker command!
    const spawnRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'at06-spawn-gemini-worker',
        surface: 'core',
        name: 'agents',
        arguments: {
          action: 'spawn',
          workers: [{ label: 'GeminiWorker', task: 'Read /workspace/worker-read.txt', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }]
        }
      },
      boot.headers
    );
    expect(spawnRes.status).toBe(200);
    expect(spawnRes.body).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(pendingCommands().length).toBeGreaterThanOrEqual(1), { timeout: 5_000, interval: 25 });

    const workerCommandId = pendingCommands()[0]!.id;
    expect(workerCommandId).toBeTruthy();

    // Redeem + send-intent + ACK the Gemini worker command to mint a real `geminiLease`.
    const workerSource = { tab: 81, documentId: 'doc-gem-worker-1', navigationEpoch: 0 };
    const workerClient = 'gem-worker-client-1';
    const workerConv = 'a601000000000002';

    const redeemRes = await httpJson(
      `${boot.base}/commands/redeem`,
      'POST',
      { id: workerCommandId, client: workerClient, provider: 'gemini', source: workerSource, geminiWorkerIntent: true },
      boot.headers
    );
    expect(redeemRes.status).toBe(200);

    const stepRes = await httpJson(
      `${boot.base}/commands/step`,
      'POST',
      { id: workerCommandId, client: workerClient, source: workerSource, step: 'gemini-worker-send-intent' },
      boot.headers
    );
    expect(stepRes.status).toBe(200);
    expect(stepRes.body).toMatchObject({ authorized: true });

    const ackRes = await httpJson(
      `${boot.base}/commands/ack`,
      'POST',
      {
        id: workerCommandId,
        client: workerClient,
        provider: 'gemini',
        source: workerSource,
        conversationId: workerConv,
        status: 'sent'
      },
      boot.headers
    );
    expect(ackRes.status).toBe(200);
    expect(ackRes.body).toMatchObject({ committed: true });
    await createSession({ conversationId: workerConv, provider: 'gemini', title: 'Gemini Worker 1' });

    // Confirm worker CAN execute read tool while generation is open.
    const openRead = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        conversationId: workerConv,
        provider: 'gemini',
        agentCommandId: workerCommandId,
        callId: 'w1-read-before-fence',
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/workspace/worker-read.txt'] },
        source: workerSource
      },
      boot.headers
    );
    expect(openRead.status).toBe(200);
    expect(JSON.stringify(openRead.body)).toContain('WORKER_CAN_READ_BEFORE_FENCE');

    // Fence BEFORE draining in-flight calls!
    const fenced = fenceWorkerGenerationAdmission(workerConv, 1);
    expect(fenced).toMatchObject({ fenced: true, assignmentSeq: 1, agentId: 'worker-1' });

    // Late `/mcp-bridge/call` from that exact leased worker MUST fail closed with 409 `worker_generation_closed` (`executed: false`)!
    const lateCall = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        conversationId: workerConv,
        provider: 'gemini',
        agentCommandId: workerCommandId,
        callId: 'w1-read-after-fence',
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/workspace/worker-read.txt'] },
        source: workerSource
      },
      boot.headers
    );
    expect(lateCall.status).toBe(409);
    expect(lateCall.body).toEqual({ error: 'worker_generation_closed', executed: false });

    // Stage finish, then verify ALL closure invariants of `completeWorkerGenerationClosure`:
    const runId = swarmState().agents.find((a) => a.conversationId === workerConv)!.runId!;
    const staged = stageFinishAgent({ requestId: null, conversationId: workerConv, runId }, 'Worker 1 final findings');
    const finishReceiptId = staged.info.finishReceiptId!;
    const reportId = staged.report!.id;

    // Refuses while `inFlightAdmittedCount > 0`.
    expect(
      completeWorkerGenerationClosure({
        conversationId: workerConv,
        assignmentSeq: 1,
        inFlightAdmittedCount: 1,
        unknownOutcomeCount: 0,
        finishReceiptId,
        reportId
      })
    ).toEqual({ verifiedTerminal: false, reason: 'in_flight_tools_draining' });

    // Refuses while `unknownOutcomeCount > 0`.
    expect(
      completeWorkerGenerationClosure({
        conversationId: workerConv,
        assignmentSeq: 1,
        inFlightAdmittedCount: 0,
        unknownOutcomeCount: 1,
        finishReceiptId,
        reportId
      })
    ).toEqual({ verifiedTerminal: false, reason: 'unknown_tool_outcome_preserved' });

    // Refuses while staged finish is NOT committed (`activeFinishStages.has(agent)`).
    expect(
      completeWorkerGenerationClosure({
        conversationId: workerConv,
        assignmentSeq: 1,
        inFlightAdmittedCount: 0,
        unknownOutcomeCount: 0,
        finishReceiptId,
        reportId
      })
    ).toEqual({ verifiedTerminal: false, reason: 'finish_not_committed' });

    // Commit staged finish -> wrong receipt/report STILL refused (`finish_receipt_mismatch`).
    staged.commit();
    expect(
      completeWorkerGenerationClosure({
        conversationId: workerConv,
        assignmentSeq: 1,
        inFlightAdmittedCount: 0,
        unknownOutcomeCount: 0,
        finishReceiptId: 'wrong-receipt',
        reportId
      })
    ).toEqual({ verifiedTerminal: false, reason: 'finish_receipt_mismatch' });

    // Passes ONLY when drained + zero unknown outcomes + exact committed receipt & report!
    expect(
      completeWorkerGenerationClosure({
        conversationId: workerConv,
        assignmentSeq: 1,
        inFlightAdmittedCount: 0,
        unknownOutcomeCount: 0,
        finishReceiptId,
        reportId
      })
    ).toEqual({ verifiedTerminal: true, reason: 'verified_terminal' });
  });

  it('11a. Urgent Finding (agents message urgent: true) wakes suspended all_terminal barrier IMMEDIATELY (urgent_action_required, bypassing coalescing & deadline)', async () => {
    dir = await initTempRuntime('gf-p1-at06-urgent-msg-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({ ...getConfig(), roots: [{ name: 'workspace', path: workspaceDir }] });

    const boot = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = boot.endpoint;

    const primeConvA = 'a602000000000001';
    const sessA = await createSession({ conversationId: primeConvA, provider: 'gemini', title: 'Urgent Msg Prime' });
    const primeA = await mintGeminiPrime(boot.base, boot.headers, sessA.id, primeConvA, 52);
    const runA = await seedTwoWorkerRun(primeConvA, sessA.id);

    const waitA = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeA.authority,
        callId: 'urgent-msg-wait',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 20
      },
      boot.headers
    );
    expect(waitA.status).toBe(202);
    const barrierA = waitA.body.barrierId as string;
    expect(getBarrierById(barrierA)?.coalesceMs).toBeGreaterThanOrEqual(500);

    const t0 = Date.now();
    sendAgentMessage(
      { requestId: null, conversationId: runA.w1Conv, runId: runA.runId },
      'prime',
      'URGENT: Critical schema mismatch requires immediate Prime decision!',
      { urgent: true }
    );

    await vi.waitFor(
      () => {
        expect(getBarrierById(barrierA)?.phase).toBe('result_ready');
      },
      { timeout: 450, interval: 10 }
    );
    const elapsedA = Date.now() - t0;
    // Must bypass 750ms coalescing debounce AND 60s deadline!
    expect(elapsedA).toBeLessThan(450);
    expect(getBarrierById(barrierA)?.resultPayload?.wakeReason).toBe('urgent_action_required');
    expect(getBarrierById(barrierA)?.resultPayload?.content[0]?.text).toContain('[URGENT] worker-1:');
  });

  it('11b. Approval Card Waiting (/activity?approval=1) wakes suspended all_terminal barrier IMMEDIATELY (urgent_action_required, bypassing coalescing & deadline)', async () => {
    dir = await initTempRuntime('gf-p1-at06-urgent-approval-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({ ...getConfig(), roots: [{ name: 'workspace', path: workspaceDir }] });

    const boot = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = boot.endpoint;

    const primeConvB = 'a602000000000002';
    const sessB = await createSession({ conversationId: primeConvB, provider: 'gemini', title: 'Approval Preempt Prime' });
    const primeB = await mintGeminiPrime(boot.base, boot.headers, sessB.id, primeConvB, 53);
    const runB = await seedTwoWorkerRun(primeConvB, sessB.id);

    const waitB = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeB.authority,
        callId: 'approval-preempt-wait',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 20
      },
      boot.headers
    );
    expect(waitB.status).toBe(202);
    const barrierB = waitB.body.barrierId as string;

    const approvalCard = encodeURIComponent(
      JSON.stringify({ id: 'card-p1-urgent-01', allow: true, lines: ['Allow GemForge Core?'] })
    );
    const t1 = Date.now();
    const workerPoll = await httpJson(
      `${boot.base}/activity?conversationId=${runB.w1Conv}&since=0&approval=1&approvalCard=${approvalCard}`,
      'GET',
      undefined,
      boot.headers
    );
    expect(workerPoll.status).toBe(200);
    expect(approvalCardWaiting(runB.w1Conv)).toBe(true);

    // Suspended barrier MUST wake IMMEDIATELY (`urgent_action_required`) without waiting for coalescing or deadline!
    await vi.waitFor(
      () => {
        expect(getBarrierById(barrierB)?.phase).toBe('result_ready');
      },
      { timeout: 500, interval: 10 }
    );
    expect(Date.now() - t1).toBeLessThan(500);
    expect(getBarrierById(barrierB)?.resultPayload?.wakeReason).toBe('urgent_action_required');
    expect(getBarrierById(barrierB)?.resultPayload?.content[0]?.text).toContain('approval_waiting');
  });

  it('12. 4-Way Cancellation (workers keep running, reports unconsumed), Deliberate Close vs Tab Discard, and Compact & Resume Mid-Suspend', async () => {
    dir = await initTempRuntime('gf-p1-at06-lifecycle-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({ ...getConfig(), roots: [{ name: 'workspace', path: workspaceDir }] });

    const boot = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = boot.endpoint;

    // (A) Test all 4 explicit cancellation kinds (`cancel_wait`, `cancel_delivery`, `user_interjection`, `stop`).
    const cancelKinds: Array<'cancel_wait' | 'cancel_delivery' | 'user_interjection' | 'stop'> = [
      'cancel_wait',
      'cancel_delivery',
      'user_interjection',
      'stop'
    ];
    for (let idx = 0; idx < cancelKinds.length; idx++) {
      const kind = cancelKinds[idx]!;
      const conv = `a60300000000000${idx}`;
      const sess = await createSession({ conversationId: conv, provider: 'gemini', title: `Cancel ${kind}` });
      const prime = await mintGeminiPrime(boot.base, boot.headers, sess.id, conv, 60 + idx);
      const run = await seedTwoWorkerRun(conv, sess.id);

      // Have worker-1 send a normal progress report while worker-2 stays active!
      sendAgentMessage(
        { requestId: null, conversationId: run.w1Conv, runId: run.runId },
        'prime',
        `Preserved report for ${kind}`
      );

      const waitRes = await httpJson(
        `${boot.base}/mcp-bridge/call`,
        'POST',
        {
          ...prime.authority,
          callId: `cancel-call-${kind}`,
          surface: 'core',
          name: 'agents',
          arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
          capabilities: { durableWaitBarrier: 1 },
          fastPathMs: 20
        },
        boot.headers
      );
      expect(waitRes.status).toBe(202);

      const cancelRes = await httpJson(
        `${boot.base}/mcp-bridge/barrier/cancel`,
        'POST',
        { conversationId: conv, kind, reason: `test_${kind}` },
        boot.headers
      );
      expect(cancelRes.status).toBe(200);
      expect(cancelRes.body).toMatchObject({ ok: true, cancelled: true });
      expect(getBarrierForConversation(conv)).toBeNull();

      // Workers MUST keep running (`state === 'active'`) and reports MUST remain UNCONSUMED!
      const agents = swarmState(run.runId).agents.filter((a) => a.role === 'worker');
      expect(agents.every((a) => a.state === 'active')).toBe(true);
      const unconsumed = peekOfferableAgentMessages(run.primeCaller);
      expect(unconsumed.some((m) => m.text.includes(`Preserved report for ${kind}`))).toBe(true);
    }

    // (B) Deliberate Tab Close (`POST /closed` `manual: true`) vs Chrome Memory Saver Tab Discard (`manual: false`).
    const convDeliberate = 'a603000000000010';
    const sessDeliberate = await createSession({ conversationId: convDeliberate, provider: 'gemini', title: 'Deliberate Close' });
    const primeDelib = await mintGeminiPrime(boot.base, boot.headers, sessDeliberate.id, convDeliberate, 70);
    const runDelib = await seedTwoWorkerRun(convDeliberate, sessDeliberate.id);
    const waitDelib = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeDelib.authority,
        callId: 'deliberate-close-wait',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 20
      },
      boot.headers
    );
    const delibBarrierId = waitDelib.body.barrierId as string;
    await finishWorkerCleanly(runDelib.w1Conv, runDelib.runId, 'Delib W1');
    await finishWorkerCleanly(runDelib.w2Conv, runDelib.runId, 'Delib W2');
    await vi.waitFor(() => expect(getBarrierById(delibBarrierId)?.phase).toBe('result_ready'), { timeout: 4_000, interval: 25 });

    // `manual: true` -> sets `tabDeliberatelyClosed: true` and suppresses `/activity` `pendingMcpBarrier`!
    const closedManual = await httpJson(
      `${boot.base}/closed`,
      'POST',
      { conversationId: convDeliberate, provider: 'gemini', manual: true },
      boot.headers
    );
    expect(closedManual.status).toBe(200);
    expect(getBarrierById(delibBarrierId)?.tabDeliberatelyClosed).toBe(true);
    expect(readyBarrierActivityTargets()).not.toContain(convDeliberate);
    const actSuppressed = await httpJson(
      `${boot.base}/activity?conversationId=${convDeliberate}&since=0`,
      'GET',
      undefined,
      boot.headers
    );
    expect(actSuppressed.body.pendingMcpBarrier).toBeUndefined();

    // A hidden poll cannot reopen a manually closed document. A visible poll of
    // the exact authenticated Gemini conversation can restore eligibility even
    // if there are no new transcript events to send.
    const actHidden = await httpJson(
      `${boot.base}/activity?conversationId=${convDeliberate}&since=0&visible=0`,
      'GET', undefined, boot.headers
    );
    expect(actHidden.body.pendingMcpBarrier).toBeUndefined();
    expect(getBarrierById(delibBarrierId)?.tabDeliberatelyClosed).toBe(true);
    const wrongProof = await httpJson(
      `${boot.base}/activity?conversationId=${convDeliberate}&since=0&visible=1`,
      'GET', undefined, { ...boot.headers, 'x-extension-gemini-proof': 'wrong-proof' }
    );
    expect(wrongProof.status).toBe(403);
    expect(getBarrierById(delibBarrierId)?.tabDeliberatelyClosed).toBe(true);
    const actReopened = await httpJson(
      `${boot.base}/activity?conversationId=${convDeliberate}&since=0&visible=1`,
      'GET',
      undefined,
      boot.headers
    );
    expect(getBarrierById(delibBarrierId)?.tabDeliberatelyClosed).toBe(false);
    expect(actReopened.body.pendingMcpBarrier?.barrierId).toBe(delibBarrierId);
    expect(readyBarrierActivityTargets()).toContain(convDeliberate);

    // `manual: false` (Chrome Memory Saver discard) preserves recovery eligibility!
    const convDiscard = 'a603000000000011';
    const sessDiscard = await createSession({ conversationId: convDiscard, provider: 'gemini', title: 'Discarded Tab' });
    const primeDiscard = await mintGeminiPrime(boot.base, boot.headers, sessDiscard.id, convDiscard, 71);
    const runDiscard = await seedTwoWorkerRun(convDiscard, sessDiscard.id);
    const waitDiscard = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeDiscard.authority,
        callId: 'discarded-tab-wait',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 20
      },
      boot.headers
    );
    const discardBarrierId = waitDiscard.body.barrierId as string;
    await finishWorkerCleanly(runDiscard.w1Conv, runDiscard.runId, 'Discard W1');
    await finishWorkerCleanly(runDiscard.w2Conv, runDiscard.runId, 'Discard W2');
    await vi.waitFor(() => expect(getBarrierById(discardBarrierId)?.phase).toBe('result_ready'), { timeout: 4_000, interval: 25 });

    const closedDiscard = await httpJson(
      `${boot.base}/closed`,
      'POST',
      { conversationId: convDiscard, provider: 'gemini', manual: false },
      boot.headers
    );
    expect(closedDiscard.status).toBe(200);
    expect(getBarrierById(discardBarrierId)?.tabDiscarded).toBe(true);
    expect(getBarrierById(discardBarrierId)?.tabDeliberatelyClosed).toBeFalsy();
    const actDiscarded = await httpJson(
      `${boot.base}/activity?conversationId=${convDiscard}&since=0`,
      'GET',
      undefined,
      boot.headers
    );
    expect(actDiscarded.body.pendingMcpBarrier?.barrierId).toBe(discardBarrierId);

    // (C) Compact & Resume Mid-Suspend (`cancelBarrierForConversationNow(conv, 'compact_handoff', ...)`).
    const convCompact = 'a603000000000012';
    const sessCompact = await createSession({ conversationId: convCompact, provider: 'gemini', title: 'Compact Handoff' });
    const primeCompact = await mintGeminiPrime(boot.base, boot.headers, sessCompact.id, convCompact, 72);
    const runCompact = await seedTwoWorkerRun(convCompact, sessCompact.id);

    // Worker 1 finishes with a real report while worker 2 is still running.
    await finishWorkerCleanly(runCompact.w1Conv, runCompact.runId, 'Compact preserved worker-1 result');
    const waitCompact = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeCompact.authority,
        callId: 'compact-mid-suspend-wait',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 20
      },
      boot.headers
    );
    expect(waitCompact.status).toBe(202);

    const handoff = await cancelBarrierForConversationNow(convCompact, 'compact_handoff', 'compact_and_resume_handoff');
    expect(handoff.cancelled).toBe(true);
    expect(getBarrierForConversation(convCompact)).toBeNull();
    // Unconsumed worker-1 report is preserved for the resumed conversation!
    const compactReports = peekOfferableAgentMessages(runCompact.primeCaller);
    expect(compactReports.some((m) => m.text.includes('Compact preserved worker-1 result'))).toBe(true);
  });
});

// ============================================================================
// 3. AT-07 — Mixed Batch Pre-Validation & HTTP 202 Suspend in Real extension/content.js
// ============================================================================

describe('AT-07: Mixed Batch Pre-Validation & HTTP 202 Suspend in Real extension/content.js + background.js', () => {
  function createRealDispatchHarness(askImpl: (msg: any) => Promise<any>) {
    const helpersSrc = sliceSource(
      contentSource,
      "  const GEMINI_BOUND_CALL_ID_PREFIX = 'gmc1:';",
      '  function boundedGeminiMcpResult('
    );
    const replyHelpersSrc = sliceSource(
      contentSource,
      '  function geminiMcpReplyText(reply) {',
      '  function geminiMcpConversationCurrent('
    );
    const failureHelperSrc = sliceSource(
      contentSource,
      '  function formatGeminiMcpFailure(callId, call, reply) {',
      '  async function dispatchGeminiMcpBlocks('
    );
    const dispatchSrc = sliceSource(
      contentSource,
      '  async function dispatchGeminiMcpBlocks(proof, owner, found) {',
      '  /**\n   * Refreshes the cache.'
    );

    const asked: any[] = [];
    const emitted: any[] = [];
    const diags: Array<{ phase: string; detail: string }> = [];
    const insertedPrompts: string[] = [];
    let sendCalls = 0;

    const userNode = { isConnected: true };
    const candidateNode = { isConnected: true };
    const foundRef: { current: any } = { current: null };

    const CLF_DOM = {
      composerAuthoredText: () => '',
      hasComposerAttachments: () => false,
      turnIdOf: (node: any) => node?.turnId ?? 'dom-turn-1',
      messages: () => [{ role: 'assistant', id: 'a-msg-1' }],
      insertPrompt: (text: string) => {
        insertedPrompts.push(text);
        return true;
      },
      captureComposerDraft: (_text: string) => ({
        current: () => true,
        clear: async () => undefined,
        dispose: () => undefined
      }),
      send: async () => {
        sendCalls += 1;
        return true;
      }
    };

    const ctx: Record<string, unknown> = {
      console,
      JSON,
      Math,
      Date,
      Set,
      Map,
      Array,
      Object,
      String,
      Number,
      Boolean,
      Promise,
      TextEncoder,
      Uint8Array,
      btoa: globalThis.btoa,
      crypto: webcrypto,
      GEMINI_MCP_MAX_CALLS: 16,
      GEMINI_MCP_PARALLEL_READ_LIMIT: 4,
      GEMINI_MCP_RESULT_LIMIT: 24_000,
      GEMINI_MCP_INLINE_SOFT_LIMIT: 10_000,
      GEMINI_MCP_FALLBACK_INLINE_LIMIT: 9_500,
      GEMINI_MCP_ATTACHMENT_MAX_BYTES: 1024 * 1024,
      GEMINI_MCP_PURE_READ_CORE_TOOLS: new Set([
        'read',
        'view_image',
        'find',
        'read_session_document',
        'inspect_session_document'
      ]),
      geminiTxtUploadDisabledConversations: new Set<string>(),
      GEMINI_TXT_UPLOAD_DISABLED_MAX: 64,
      agent: null,
      geminiMcpRole: 'prime',
      agentCommandId: '0123456789abcdef',
      geminiNativeMcpTurn: null,
      geminiMcpArmState: 'armed',
      CLF_DOM,
      geminiMcpActor: () => true,
      geminiMcpConversationCurrent: () => true,
      geminiMcpAssistantCurrent: () => true,
      geminiMcpStaleBusyFinishReady: () => false,
      geminiNativeFinalCandidate: () => foundRef.current,
      describeGeminiMcpOwnerBlocked: () => 'ok',
      loadGeminiMcpTools: async () => [
        { surface: 'core', name: 'read' },
        { surface: 'core', name: 'edit' },
        { surface: 'core', name: 'agents' }
      ],
      reportGeminiMcpDiag: (phase: string, detail: string) => {
        diags.push({ phase, detail });
      },
      emit: (ev: any) => emitted.push(ev),
      sendText: (value: string) => String(value || '').trim(),
      maybeReassertGeminiModelBeforeSend: async () => undefined,
      refreshGeminiRequestedModelFromReply: () => undefined,
      archivedGeminiMcpResult: async () => null,
      boundedGeminiMcpResult: (outputs: any[]) => JSON.stringify(outputs),
      attachedGeminiMcpResultEnvelope: () => null,
      armGeminiMcpAfterAcceptedResultSend: () => true,
      ask: async (msg: any) => {
        asked.push(msg);
        return askImpl(msg);
      }
    };

    vm.runInNewContext(
      `${helpersSrc}\n${replyHelpersSrc}\n${failureHelperSrc}\n${dispatchSrc}\nglobalThis.dispatchGeminiMcpBlocks = dispatchGeminiMcpBlocks;`,
      ctx
    );

    const runDispatch = async (blocks: Array<{ index: number; marked: boolean; text: string }>) => {
      const proof = { conversationId: 'a701000000000001', commandId: '0123456789abcdef', resultTurn: 1 };
      ctx.geminiNativeMcpTurn = proof;
      const found = {
        user: { node: userNode },
        candidate: { node: candidateNode, turnId: 'turn-at07-1', text: 'assistant text' },
        signature: `sig-${blocks.length}`,
        blocks
      };
      foundRef.current = found;
      const owner = { conversationId: proof.conversationId, epoch: 1, messageId: 'a-msg-1' };
      const fn = ctx.dispatchGeminiMcpBlocks as (p: any, o: any, f: any) => Promise<boolean>;
      return fn(proof, owner, found);
    };

    return { runDispatch, asked, emitted, diags, insertedPrompts, getSendCalls: () => sendCalls };
  }

  it('13a. Rejects [core.agents(wait), core.edit] AND [core.agents(spawn, wait_mode=all_terminal), core.edit] BEFORE executing block 0 (explicit_wait_must_be_final_block, 0 mcp_bridge_call dispatches)', async () => {
    const h1 = createRealDispatchHarness(async () => ({ ok: true, status: 200, data: { ok: true, content: [] } }));
    const ok1 = await h1.runDispatch([
      {
        index: 0,
        marked: true,
        text: JSON.stringify({
          cos_mcp: true,
          surface: 'core',
          name: 'agents',
          arguments: { action: 'wait', mode: 'all_terminal' }
        })
      },
      {
        index: 1,
        marked: true,
        text: JSON.stringify({
          cos_mcp: true,
          surface: 'core',
          name: 'edit',
          arguments: { path: '/workspace/a.ts', old: 'a', new: 'b' }
        })
      }
    ]);
    expect(ok1).toBe(true);
    // ZERO mcp_bridge_call requests dispatched!
    expect(h1.asked.filter((m) => m.type === 'mcp_bridge_call')).toHaveLength(0);
    // Error response prepared for Gemini explains `explicit_wait_must_be_final_block` on BOTH blocks!
    expect(h1.insertedPrompts).toHaveLength(1);
    expect(h1.insertedPrompts[0]).toContain('explicit_wait_must_be_final_block');
    expect(h1.insertedPrompts[0]).toContain('No tools were executed.');

    // Also verify `agents(spawn, wait_mode: 'all_terminal')` followed by `core.edit` is pre-rejected!
    const h2 = createRealDispatchHarness(async () => ({ ok: true, status: 200, data: { ok: true, content: [] } }));
    const ok2 = await h2.runDispatch([
      {
        index: 0,
        marked: true,
        text: JSON.stringify({
          cos_mcp: true,
          surface: 'core',
          name: 'agents',
          arguments: { action: 'spawn', wait_mode: 'all_terminal', workers: [{ task: 't' }] }
        })
      },
      {
        index: 1,
        marked: true,
        text: JSON.stringify({
          cos_mcp: true,
          surface: 'core',
          name: 'edit',
          arguments: { path: '/workspace/b.ts', old: 'x', new: 'y' }
        })
      }
    ]);
    expect(ok2).toBe(true);
    expect(h2.asked.filter((m) => m.type === 'mcp_bridge_call')).toHaveLength(0);
    expect(h2.insertedPrompts[0]).toContain('explicit_wait_must_be_final_block');
  });

  it('13b. Dispatches [core.read (200), core.agents(wait) (202 suspended)] passing priorBatchCallIds:[callId0] and stops cleanly WITHOUT typing raw JSON into composer', async () => {
    const h = createRealDispatchHarness(async (msg) => {
      if (msg.type === 'mcp_bridge_call' && msg.name === 'read') {
        return {
          ok: true,
          status: 200,
          data: { ok: true, content: [{ type: 'text', text: 'file contents from block 0' }] }
        };
      }
      if (msg.type === 'mcp_bridge_call' && msg.name === 'agents') {
        return {
          ok: true,
          status: 202,
          data: { ok: true, suspended: true, barrierId: 'barrier-at07-202', callId: msg.callId }
        };
      }
      return { ok: false, status: 500 };
    });

    const ok = await h.runDispatch([
      {
        index: 0,
        marked: true,
        text: JSON.stringify({
          cos_mcp: true,
          surface: 'core',
          name: 'read',
          arguments: { paths: ['/workspace/a.ts'] }
        })
      },
      {
        index: 1,
        marked: true,
        text: JSON.stringify({
          cos_mcp: true,
          surface: 'core',
          name: 'agents',
          arguments: { action: 'wait', mode: 'all_terminal' }
        })
      }
    ]);

    expect(ok).toBe(true);
    const bridgeCalls = h.asked.filter((m) => m.type === 'mcp_bridge_call');
    expect(bridgeCalls).toHaveLength(2);
    expect(bridgeCalls[0].name).toBe('read');
    const callId0 = bridgeCalls[0].callId as string;
    expect(callId0).toBeTruthy();

    expect(bridgeCalls[1].name).toBe('agents');
    expect(bridgeCalls[1].priorBatchCallIds).toEqual([callId0]);
    expect(bridgeCalls[1].sourceAssistantTurn).toEqual({
      messageId: 'a-msg-1',
      turnId: 'turn-at07-1',
      blocksSignature: 'sig-2'
    });

    // CRITICAL: HTTP 202 suspended MUST return cleanly WITHOUT inserting raw JSON or clicking Send!
    expect(h.insertedPrompts).toHaveLength(0);
    expect(h.getSendCalls()).toBe(0);
    expect(h.diags.some((d) => d.phase === 'barrier-suspended' && d.detail.includes('barrierId=barrier-at07-202'))).toBe(true);
  });

  it('13c. Real extension/background.js mcp_bridge_call handler attaches capabilities:{durableWaitBarrier:1} and forwards priorBatchCallIds', async () => {
    const bgHandlerSrc = sliceSource(
      backgroundSource,
      '  async mcp_bridge_call(message, _sender, source) {',
      '  gemini_mcp_result_intent(message, _sender, source) {'
    );

    let capturedRoute = '';
    let capturedBody: any = null;
    const bgCtx: Record<string, unknown> = {
      JSON,
      Array,
      Object,
      String,
      Number,
      Boolean,
      Set,
      console,
      PORTS: [28765],
      GEMINI_COMMAND_ID: /^[0-9a-f]{16}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      GEMINI_MCP_REQUEST_TIMEOUT_MS: 60_000,
      chrome: {
        tabs: {
          get: async () => ({ url: 'https://gemini.google.com/app/a701000000000001', pendingUrl: '' })
        }
      },
      isGeminiUrl: (url: string) => typeof url === 'string' && url.startsWith('https://gemini.google.com/'),
      conversationFromUrl: (url: string) => url.split('/').pop() ?? null,
      ownsDocument: () => true,
      currentConversationDocument: async () => true,
      call: async (route: string, opts: any) => {
        capturedRoute = route;
        capturedBody = JSON.parse(opts.body);
        return { ok: true, status: 202, data: { ok: true, suspended: true, barrierId: 'bg-barrier-1' } };
      }
    };

    vm.runInNewContext(`const handlers = {\n${bgHandlerSrc}\n};\nglobalThis.mcpBridgeCall = handlers.mcp_bridge_call;`, bgCtx);
    const fn = bgCtx.mcpBridgeCall as (msg: any, sender: any, source: any) => Promise<any>;

    const reply = await fn(
      {
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal' },
        conversationId: 'a701000000000001',
        callId: 'gemini-wait-bg-1',
        agentCommandId: '0123456789abcdef',
        priorBatchCallIds: ['gemini-prior-bg-0'],
        transcriptSha256: 'a'.repeat(64),
        sourceAssistantTurn: { messageId: 'a-1', turnId: 't-1', blocksSignature: 'sig-bg' }
      },
      null,
      { tab: 12, documentId: 'doc-bg-1', navigationEpoch: 2 }
    );

    expect(reply).toMatchObject({ ok: true, status: 202, data: { suspended: true, barrierId: 'bg-barrier-1' } });
    expect(capturedRoute).toBe('/mcp-bridge/call');
    expect(capturedBody.transcriptSha256).toBe('a'.repeat(64));
    expect(capturedBody.capabilities).toEqual({ durableWaitBarrier: 1 });
    expect(capturedBody.priorBatchCallIds).toEqual(['gemini-prior-bg-0']);
    expect(capturedBody.sourceAssistantTurn).toEqual({ messageId: 'a-1', turnId: 't-1', blocksSignature: 'sig-bg' });
  });
});

// ============================================================================
// 4. AT-08 — End-to-End exec_command Proactive Error Slices & Deferred ReadLedger
// ============================================================================

describe('AT-08: End-to-End exec_command Proactive Error Slices & Deferred ReadLedger', () => {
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

  it('14. Failing exec_command emits @lezer enclosing function with truthful unverified-revision label, omits .env/traversal/symlink, and does NOT mutate conversationReadLedger prior to confirmed delivery', async () => {
    dir = await initTempRuntime('gf-p1-at08-exec-');
    const workspaceDir = path.join(dir, 'workspace');
    const projectDir = path.join(workspaceDir, 'proj');
    const outsideDir = path.join(dir, 'outside-secret-dir');
    await fs.mkdir(path.join(projectDir, 'src'), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    // 1. Legitimate TypeScript file inside project with an enclosing function.
    const brokenSource = [
      'export interface BudgetInput {',
      '  base: number;',
      '  multiplier: number;',
      '}',
      '',
      'export function calculateBudget(input: BudgetInput): number {',
      '  const subtotal = input.base * input.multiplier;',
      '  const broken: number = "WRONG_TYPE_LITERAL_AT08";',
      '  return subtotal + broken;',
      '}'
    ].join('\n');
    const brokenPath = path.join(projectDir, 'src', 'broken.ts');
    await fs.writeFile(brokenPath, brokenSource, 'utf8');
    const brokenSha = createHash('sha256').update(Buffer.from(brokenSource, 'utf8')).digest('hex');

    // 2. Protected `.env` inside project.
    await fs.writeFile(path.join(projectDir, '.env'), 'API_SECRET=DOTENV_TOP_SECRET_AT08_NEVER_LEAK\n', 'utf8');

    // 3. Traversal target outside project root.
    await fs.writeFile(
      path.join(workspaceDir, 'traversal-outside.ts'),
      'export const leak = "TRAVERSAL_OUTSIDE_SECRET_AT08";\n',
      'utf8'
    );

    // 4. Symlink / Windows NTFS junction inside project pointing outside project root.
    await fs.writeFile(
      path.join(outsideDir, 'linked.ts'),
      'export const symlinkLeak = "SYMLINK_ESCAPE_SECRET_AT08";\n',
      'utf8'
    );
    await fs.symlink(
      outsideDir,
      path.join(projectDir, 'src', 'linked-outside'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );

    // 5. Failing compiler-like Node script outputting TypeScript errors for all 4 paths.
    await fs.writeFile(
      path.join(projectDir, 'run-tsc-fail.mjs'),
      [
        "console.error('src/broken.ts(8,9): error TS2322: Type \\'string\\' is not assignable to type \\'number\\'.');",
        "console.error('../traversal-outside.ts(1,1): error TS2304: Cannot find name \\'leak\\'.');",
        "console.error('src/linked-outside/linked.ts(1,1): error TS2304: Cannot find name \\'symlinkLeak\\'.');",
        "console.error('.env(1,1): error TS1005: \\';\\' expected.');",
        'process.exit(2);'
      ].join('\n'),
      'utf8'
    );

    await saveConfig({
      ...getConfig(),
      roots: [{ name: 'workspace', path: workspaceDir }],
      ui: { ...getConfig().ui, geminiContextMode: false, secretsShield: true }
    });

    const boot = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = boot.endpoint;
    const primeConv = 'a801000000000001';
    const primeSession = await createSession({ conversationId: primeConv, provider: 'gemini', title: 'AT-08 Prime' });
    const prime = await mintGeminiPrime(boot.base, boot.headers, primeSession.id, primeConv, 55);

    clearConversationReadLedger(primeConv);

    const execRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'at08-exec-tsc-fail',
        surface: 'core',
        name: 'exec_command',
        arguments: { cmd: 'node run-tsc-fail.mjs', workdir: '/workspace/proj' }
      },
      boot.headers
    );

    expect(execRes.status).toBe(200);
    expect(execRes.body.ok).toBe(true);
    const outText = execRes.body.content[0].text as string;

    // Includes untrusted-data nonce framing, truthful unverified-revision label, and `@lezer` enclosing FunctionDeclaration!
    const openTagMatch = outText.match(/\[Proactive Source Context \| untrusted:([0-9a-f]{16})\]/);
    expect(openTagMatch).not.toBeNull();
    expect(outText).toContain(`[End Proactive Source Context:${openTagMatch![1]}]`);
    expect(outText).toContain(PROACTIVE_ERROR_EVIDENCE_HEADER);
    expect(outText).toContain('current source context, compile-time revision unverified');
    expect(outText).toContain(
      `--- /workspace/proj/src/broken.ts (current source context — compile-time revision unverified, sha256=${brokenSha.slice(0, 12)}, FunctionDeclaration) ---`
    );
    expect(outText).toContain('L6: export function calculateBudget(input: BudgetInput): number {');
    expect(outText).toContain('L8:   const broken: number = "WRONG_TYPE_LITERAL_AT08";');
    expect(outText).toContain('L10: }');

    // Strictly omits `.env`, traversal, and symlink/junction contents!
    expect(outText).not.toContain('DOTENV_TOP_SECRET_AT08_NEVER_LEAK');
    expect(outText).not.toContain('TRAVERSAL_OUTSIDE_SECRET_AT08');
    expect(outText).not.toContain('SYMLINK_ESCAPE_SECRET_AT08');
    expect(outText).not.toContain('--- /workspace/proj/.env');
    expect(outText).not.toContain('traversal-outside.ts (current source context');
    expect(outText).not.toContain('linked-outside/linked.ts (current source context');

    // Unused `proactiveErrorSlices` metadata was removed from persisted ledger `body` (RT-B P1-5 / P2-2);
    // untrusted workspace source context travels separated in text framing / structuredContent.proactive_source_context.
    expect(execRes.body.proactiveErrorSlices).toBeUndefined();

    // CRITICAL: `conversationReadLedger` MUST NOT be mutated before confirmed delivery!
    const ledgerCheck = conversationReadLedger.checkRepeatedFileRead(primeConv, {
      realPath: brokenPath,
      virtualPath: '/workspace/proj/src/broken.ts',
      sha256: brokenSha,
      size: Buffer.byteLength(brokenSource, 'utf8'),
      totalLines: 10,
      startLine: 6,
      endLine: 10,
      currentText: brokenSource
    });
    expect(ledgerCheck).toBeNull();
  });
});
