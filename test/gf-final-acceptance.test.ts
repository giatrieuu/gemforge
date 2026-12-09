/**
 * GemForge Final Acceptance Suite (FA-01 through FA-06).
 *
 * Production-path, deterministic verification covering every mandatory Final Acceptance gate
 * against REAL production modules (`src/main/bridge.ts`, `src/main/mcp-bridge-barriers.ts`,
 * `src/main/agents.ts`, `src/main/goal.ts`, `src/main/goal-reviewer.ts`, `src/main/session/input.ts`,
 * `src/main/session/telemetry-observer.ts`, `src/main/admission-fence.ts`, `src/main/durable.ts`,
 * `extension/content.js`).
 *
 * Sections:
 *   - FA-01: Command-Bound Call Identity & Safe Bounded Legacy Retention (7 cases)
 *   - FA-02: Semantic Authority Validation (6 cases)
 *   - FA-03: Bidirectional Parent/Sidecar Consistency (6 cases)
 *   - FA-04: Invocation Telemetry (9 production-path cases)
 *   - FA-05: Exact Delivery Revision & Post-Send DOM Receipt (9 cases)
 *   - FA-06: Backend Reconciliation Completeness (3 cases)
 */

import { createHash, randomUUID, webcrypto } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

const electronMocks = vi.hoisted(() => ({
  getPath: vi.fn((_name: string) => ''),
  getAppPath: vi.fn(() => process.cwd()),
  ipcHandlers: new Map<string, (event: unknown, payload: unknown) => Promise<any>>()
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

import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initSecretsPath, setSecret } from '../src/main/secrets.js';
import {
  flushDurable,
  initDurableStore,
  readDurable,
  resetDurableForTests,
  writeDurableNow
} from '../src/main/durable.js';
import {
  appendEvent,
  createSession,
  flushSessions,
  initSessionStore,
  resetSessionStoreForTests
} from '../src/main/session/store.js';
import { resetRecorderForTests } from '../src/main/session/recorder.js';
import { resetContinuationsForTests } from '../src/main/session/continuation.js';
import {
  cancelInput,
  claimBrowserInput,
  configureInputDelivery,
  enqueueInput,
  listInputs,
  resetInputForTests
} from '../src/main/session/input.js';
import { resetCorrelationRegistryForTests } from '../src/main/session/correlation.js';
import { recordLoopMcpProof } from './goal-mcp-proof.js';
import { resetRequestTracesForTests } from '../src/main/session/request-trace.js';
import { resetConnectorIdentityForTests } from '../src/main/connector-identity.js';
import { observeUsage, resetGeminiUsageForTests } from '../src/main/session/usage.js';
import {
  TCASE_TELEMETRY_STATE,
  flushTelemetryObserver,
  getInvocationLifecycleSummary,
  getTelemetryDurabilityStatus,
  hashTelemetryId,
  reconcileTelemetryFromDurableEvents,
  recordInvocationLifecycle,
  resetTelemetryObserverForTests,
  restoreTelemetryObserver,
  telemetrySnapshot,
  type TelemetryInvocationEvent
} from '../src/main/session/telemetry-observer.js';
import {
  resetAdmissionFenceForTests,
  setAdmissionFenceStoreHealthForTests,
  setAdmissionFenceWriteFaultHookForTests
} from '../src/main/admission-fence.js';
import {
  PRIME_ID,
  agentForOwnedConversation,
  bindConversation,
  completeWorkerGenerationClosureDurable,
  fenceWorkerGenerationAdmission,
  getSwarmAuthorityStoreHealth,
  offerMessagesForCaller,
  onRetiredWorkersPersistNow,
  onSwarmPersistNow,
  peekOfferableAgentMessages,
  persistCriticalSwarmNow,
  requestWorkerRevivals,
  resetAgentsForTests,
  restoreSwarm,
  restoreSwarmAuthorityNow,
  reviewerFor,
  spawn as spawnAgents,
  stageFinishAgent,
  stageMessages,
  snapshotSwarm,
  validateSwarmSnapshotSemanticStrict,
  type Caller,
  type SwarmSnapshot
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
  getParentLedgerStoreHealth,
  makeCanonicalCommandBoundCallId,
  parseCanonicalCommandBoundCallId,
  pendingCommands,
  reconcileOperatorPendingConsumptionsNow,
  resetBridgeForTests,
  restoreCommands,
  retireGeminiAuthorityGenerationNow,
  setBrowserOpener,
  setMcpBridgeLedgerWriteFaultHookForTests,
  shutdownBridge,
  startBridge
} from '../src/main/bridge.js';
import {
  BarrierCrossFileConflictError,
  MCP_BRIDGE_BARRIERS_SCHEMA_VERSION,
  MCP_BRIDGE_BARRIERS_STATE,
  activeBarrierCount,
  canonicalBarrierPayloadSha256,
  getBarrierById,
  getBarrierSidecarStoreHealth,
  reconcileBarriersWithParentLedger,
  resetBarriersForTests,
  setBarrierWriteFaultHookForTests,
  setDurableWaitBarriersEnabled,
  type DurableWaitBarrierRecord,
  type DurableWaitBarrierSnapshot
} from '../src/main/mcp-bridge-barriers.js';
import { resetApprovalWaits } from '../src/main/approval-wait.js';
import { resetBlockedChatsForTests } from '../src/main/session/blocked-chats.js';
import {
  goalViewFor,
  resetGoalStateForTests,
  setGoalAdmissionPausedChecker,
  setGoalSendIntentStoreHealthForTests,
  setGoalSwitchNow,
  startGoalDraft
} from '../src/main/goal.js';
import {
  resetStepReviewsForTests,
  reviewForDraft,
  startStepReview,
  type StepReviewDeps
} from '../src/main/goal-reviewer.js';
import { clearConversationReadLedger } from '../src/main/session/local-intelligence.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';
import type { ToolContext } from '../src/main/mcp/tools.js';

(DEFAULT_PORTS as unknown as number[]).splice(0, DEFAULT_PORTS.length, 0);

const EXTENSION_ORIGIN = 'chrome-extension://abcdefabcdefabcdefabcdefabcdefab';
const SLOT_A = 'slot-faalpha00001';
const SLOT_B = 'slot-fabeta000002';

const contentSource = readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');

const noopDeliveryHooks = {
  applyAutomation: async () => undefined,
  changed: () => undefined
};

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

function mcpRequestId(conversation: string, callId: string): string {
  return `cosmcp_${createHash('sha256').update(`req:${conversation}:${callId}`).digest('hex')}`;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function stateFilePath(dir: string, stateName: string): string {
  return path.join(dir, 'state', `${stateName}.json`);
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

interface EnrolledSlot {
  slotId: string;
  browserId: string;
  proof: string;
  port: number;
  tier: 'pro' | 'ultra';
  profileDir: string;
  slotGeneration: number;
}

async function initTempRuntime(prefix: string): Promise<{ dir: string; workspaceDir: string }> {
  const dir = await makeTempDir(prefix);
  const workspaceDir = path.join(dir, 'ws');
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.writeFile(path.join(workspaceDir, 'seed.txt'), 'FA_SEED_CONTENT\n', 'utf8');
  await fs.writeFile(path.join(workspaceDir, 'alpha.txt'), 'ALPHA_LINE\n', 'utf8');
  await fs.writeFile(path.join(workspaceDir, 'beta.txt'), 'BETA_LINE\n', 'utf8');
  electronMocks.getPath.mockImplementation(() => dir);
  electronMocks.getAppPath.mockImplementation(() => process.cwd());
  electronMocks.ipcHandlers.clear();
  initConfigPath(dir);
  initSecretsPath(dir);
  initDurableStore(dir);
  initSessionStore(dir);
  onSwarmPersistNow((snapshot) => writeDurableNow('swarm', snapshot, { sync: true }));
  await restoreSwarmAuthorityNow();
  await saveConfig({
    ...defaultConfig(),
    readOnly: false,
    roots: [{ name: 'workspace', path: workspaceDir }],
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
  configureInputDelivery(noopDeliveryHooks);
  return { dir, workspaceDir };
}

async function teardownTempRuntime(dir: string | null, endpoint?: McpEndpoint | null): Promise<void> {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (endpoint) {
    publishBridgeMcpEndpoint(null);
    await endpoint.stop().catch(() => undefined);
  }
  await shutdownBridge().catch(() => undefined);
  setAdmissionFenceWriteFaultHookForTests(null);
  setBarrierWriteFaultHookForTests(null);
  setMcpBridgeLedgerWriteFaultHookForTests(null);
  setGoalAdmissionPausedChecker(null);
  await setDurableWaitBarriersEnabled(true).catch(() => undefined);
  resetAdmissionFenceForTests();
  resetBridgeForTests();
  resetBarriersForTests();
  resetApprovalWaits();
  clearConversationReadLedger();
  resetGoalStateForTests();
  resetStepReviewsForTests();
  resetContinuationsForTests();
  resetTelemetryObserverForTests();
  await new Promise((resolve) => setTimeout(resolve, 15));
  await flushDurable().catch(() => undefined);
  resetGeminiUsageForTests();
  observeUsage([], Date.now());
  resetInputForTests();
  configureInputDelivery(noopDeliveryHooks);
  onSwarmPersistNow(null);
  onRetiredWorkersPersistNow(null);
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
  mainGeminiBrowserOwner.revoke();
  await flushSessions().catch(() => undefined);
  resetSessionStoreForTests();
  resetDurableForTests();
  if (dir) await removeTempDir(dir).catch(() => undefined);
}

async function enrollSyntheticGeminiSlot(
  dir: string,
  slotId: string,
  tier: 'pro' | 'ultra' = 'pro',
  select = true,
  browserId = randomUUID().replace(/-/g, '')
): Promise<EnrolledSlot> {
  const profileDir = path.join(dir, slotId, 'gemini-staging-chrome-profile');
  await fs.mkdir(profileDir, { recursive: true });
  await fs.writeFile(
    path.join(profileDir, '.cos-staging-profile.json'),
    JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile: profileDir }),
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
    label: `${tier.toUpperCase()} (${slotId})`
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

function makeChatgptHeaders(bridgeToken: string, browserId: string): Record<string, string> {
  return {
    origin: EXTENSION_ORIGIN,
    'x-extension-host': 'browser',
    'x-extension-version': APP_VERSION,
    'x-extension-protocol': String(BRIDGE_PROTOCOL),
    'x-extension-browser': browserId,
    authorization: `Bearer ${bridgeToken}`
  };
}

async function startPairedBridgeWithMcp(
  dir: string,
  workspaceDir: string,
  options?: { enrollSecondSlot?: boolean }
): Promise<{
  base: string;
  listeningPort: number;
  bridgeToken: string;
  slot: EnrolledSlot;
  slotB?: EnrolledSlot;
  headers: Record<string, string>;
  headersB?: Record<string, string>;
  endpoint: McpEndpoint;
}> {
  mainGeminiBrowserOwner.revoke();
  resetBridgeForTests();
  setBrowserOpener(async () => undefined);
  const listeningPort = await startBridge();
  expect(listeningPort).toBeGreaterThan(0);
  const port = listeningPort!;
  const base = `http://127.0.0.1:${port}`;
  const slot = await enrollSyntheticGeminiSlot(dir, SLOT_A, 'pro', true);
  const bridgeToken = await pairBridgeToken(base, slot.browserId);

  let slotB: EnrolledSlot | undefined;
  let headersB: Record<string, string> | undefined;
  if (options?.enrollSecondSlot) {
    slotB = await enrollSyntheticGeminiSlot(dir, SLOT_B, 'pro', false);
    headersB = makeSlotHeaders(bridgeToken, slotB);
  }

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
    ...(slotB ? { slotB, headersB } : {}),
    headers: makeSlotHeaders(bridgeToken, slot),
    endpoint
  };
}

async function restartBridgeKeepingDisk(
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
  const ownerInternals = mainGeminiBrowserOwner as unknown as { slotGenerations?: Map<string, number> };
  ownerInternals.slotGenerations?.clear();
  expect(mainGeminiBrowserOwner.restoreProtectedSnapshot(slot.slotId, savedSlotSnapshot)).toBe(true);
  expect(mainGeminiBrowserOwner.restoreActiveSlots(savedActiveSnapshot)).toBe(true);

  setBrowserOpener(async () => undefined);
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

async function mintGeminiPrime(
  base: string,
  headers: Record<string, string>,
  sessionId: string,
  conversationId: string,
  tab = 31,
  options?: {
    text?: string;
    messageId?: string;
    existingSource?: { tab: number; documentId: string; navigationEpoch: number };
  }
) {
  const source = options?.existingSource ?? { tab, documentId: `doc-fa-${tab}-${randomUUID().slice(0, 6)}`, navigationEpoch: 1 };
  const inputId = randomUUID();
  const text = options?.text ?? `Execute FA workflow ${inputId.slice(0, 8)}`;
  const messageId = options?.messageId ?? `u-prime-${randomUUID().slice(0, 8)}`;
  const owner = `${source.tab}:${source.documentId}:0`;
  await enqueueInput({
    id: inputId,
    sessionId,
    provider: 'gemini',
    text,
    mode: 'auto',
    dueAt: Date.now(),
    model: 'neon',
    reasoningEffort: 'high'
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
      messageId,
      provider: 'gemini',
      source
    },
    headers
  );
  expect(ack.status).toBe(200);
  expect(ack.body).toEqual({ ok: true, geminiPrime: true });
  return {
    inputId,
    messageId,
    text,
    source,
    authority: {
      conversationId,
      provider: 'gemini' as const,
      agentCommandId: inputId,
      source
    }
  };
}

function makeMutatingLedgerRecord(params: {
  conversationId: string;
  sessionId: string;
  callId: string;
  agentCommandId: string;
  authorityGenerationSeq: number;
  state?: 'admitted' | 'completed';
  barrierId?: string;
  slotId?: string;
}) {
  const state = params.state ?? 'completed';
  return {
    key: mcpCallKey(params.conversationId, params.callId),
    fingerprint: sha256Hex(`fp:${params.conversationId}:${params.callId}:${params.agentCommandId}`),
    callId: params.callId,
    requestId: mcpRequestId(params.conversationId, params.callId),
    state,
    conversationId: params.conversationId,
    sessionId: params.sessionId,
    slotId: params.slotId ?? SLOT_A,
    agentCommandId: params.agentCommandId,
    authorityGenerationSeq: params.authorityGenerationSeq,
    mutating: true,
    requestFingerprint: sha256Hex(`rfp:${params.callId}`),
    ...(params.barrierId ? { barrierId: params.barrierId } : {}),
    ...(state === 'completed'
      ? {
          completedAt: Date.now() - 60_000,
          response: { status: 200, body: { ok: true, content: [{ type: 'text', text: 'done' }] } }
        }
      : {})
  };
}

function makeSyntheticBarrierRecord(params: {
  key: string;
  barrierId: string;
  callId: string;
  conversationId: string;
  sessionId?: string;
  slotId?: string | null;
  phase?: DurableWaitBarrierRecord['phase'];
}): DurableWaitBarrierRecord {
  const now = Date.now();
  return {
    key: params.key,
    barrierId: params.barrierId,
    callId: params.callId,
    agentCommandId: 'cmd-fa-barrier',
    primeRunId: randomUUID(),
    sessionId: params.sessionId ?? 'sess-fa-barrier',
    conversationId: params.conversationId,
    slotId: params.slotId !== undefined ? params.slotId : SLOT_A,
    slotGeneration: 1,
    document: { browserId: 'browser-fa', tab: 10, documentId: 'doc-fa', navigationEpoch: 1 },
    sourceAssistantTurn: { messageId: 'a-src', turnId: 't-src', blocksSignature: 'sig-src' },
    workerGenerations: {},
    mode: 'all_terminal',
    targets: ['worker-1'],
    urgentPreempt: true,
    coalesceMs: 0,
    phase: params.phase ?? 'result_ready',
    createdAt: now - 2_000,
    deadlineAt: now + 60_000,
    updatedAt: now - 1_000,
    pinnedPriorBatchKeys: [],
    resultPayload: {
      ok: true,
      wakeReason: 'all_terminal_settled',
      content: [{ type: 'text', text: 'barrier settled' }],
      peekedMessageIds: [],
      assembledAt: now - 1_000
    }
  };
}

async function finishWorkerCleanly(
  workerConv: string,
  runId: string,
  summary: string,
  assignmentSeq = 1
): Promise<{ finishReceiptId: string; reportId: string }> {
  const fenced = fenceWorkerGenerationAdmission(workerConv, assignmentSeq);
  expect(fenced?.fenced).toBe(true);
  const staged = stageFinishAgent({ requestId: null, conversationId: workerConv, runId }, summary, { deferClosure: true });
  expect(staged.repeat).toBe(false);
  expect(staged.report).not.toBeNull();
  const finishReceiptId = staged.info.finishReceiptId!;
  const reportId = staged.report!.id;
  staged.commit();
  const closed = await completeWorkerGenerationClosureDurable({
    conversationId: workerConv,
    assignmentSeq,
    inFlightAdmittedCount: 0,
    unknownOutcomeCount: 0,
    finishReceiptId,
    reportId
  });
  expect(closed.verifiedTerminal).toBe(true);
  return { finishReceiptId, reportId };
}

async function createReadyBarrier(
  base: string,
  headers: Record<string, string>,
  conv: string,
  tab: number,
  sourceAssistantId: string,
  options: { workerSummaries?: string[]; priorBatchCallIds?: string[] } = {}
) {
  const summaries = options.workerSummaries ?? [`FA verified worker output for ${conv}`];
  const session = await createSession({
    conversationId: conv,
    provider: 'gemini',
    title: `FA Prime ${conv}`,
    geminiSlotId: SLOT_A,
    geminiConversationSlots: { [conv]: SLOT_A }
  });
  const prime = await mintGeminiPrime(base, headers, session.id, conv, tab);
  const caller: Caller = { requestId: null, conversationId: conv, sessionId: session.id };
  const spawned = spawnAgents({
    caller,
    workers: summaries.map((_, i) => ({
      label: `fa-worker-${i + 1}`,
      task: `FA task ${i + 1}`,
      provider: 'chatgpt' as const
    }))
  });
  const workerConvs: string[] = [];
  for (let i = 0; i < spawned.created.length; i++) {
    const wConv = randomUUID();
    expect(bindConversation(spawned.created[i]!.id, wConv, spawned.runId)).toBe(true);
    workerConvs.push(wConv);
  }
  await persistCriticalSwarmNow();

  const priorBatchCallIds: string[] = [];
  for (const cid of options.priorBatchCallIds ?? []) {
    const priorRes = await httpJson(
      `${base}/mcp-bridge/call`,
      'POST',
      { ...prime.authority, callId: cid, surface: 'core', name: 'read', arguments: { paths: ['/workspace/seed.txt'] } },
      headers
    );
    expect(priorRes.status).toBe(200);
    priorBatchCallIds.push(cid);
  }

  const waitCallId = makeCanonicalCommandBoundCallId(prime.authority.agentCommandId, `wait-${conv}`);
  const waitRes = await httpJson(
    `${base}/mcp-bridge/call`,
    'POST',
    {
      ...prime.authority,
      callId: waitCallId,
      surface: 'core',
      name: 'agents',
      arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
      capabilities: { durableWaitBarrier: 1 },
      fastPathMs: 10,
      ...(priorBatchCallIds.length ? { priorBatchCallIds } : {}),
      sourceAssistantTurn: { messageId: sourceAssistantId, turnId: `turn-${sourceAssistantId}`, blocksSignature: `sig-${sourceAssistantId}` }
    },
    headers
  );
  expect(waitRes.status).toBe(202);
  const barrierId = waitRes.body.barrierId as string;
  expect(barrierId).toBeTruthy();

  const reportIds: string[] = [];
  for (let i = 0; i < workerConvs.length; i++) {
    const done = await finishWorkerCleanly(workerConvs[i]!, spawned.runId, summaries[i]!);
    reportIds.push(done.reportId);
  }
  await vi.waitFor(() => expect(getBarrierById(barrierId)?.phase).toBe('result_ready'), { timeout: 5_000, interval: 20 });

  return {
    sessionId: session.id,
    prime,
    barrierId,
    callId: waitCallId,
    parentKey: mcpCallKey(conv, waitCallId),
    runId: spawned.runId,
    reportIds,
    caller
  };
}

/**
 * Real VM harness executing `dispatchGeminiMcpBlocks` from `extension/content.js`
 * with real FA-01 canonical command-bound call ID helpers.
 */
function createRealContentDispatchHarness(options: {
  conversationId: string;
  commandId: string;
  resultTurn?: number;
  askImpl: (msg: any) => Promise<any>;
}) {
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
  const insertedPrompts: string[] = [];
  const foundRef: { current: any } = { current: null };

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
    agentCommandId: options.commandId,
    geminiNativeMcpTurn: null,
    geminiMcpArmState: 'armed',
    CLF_DOM: {
      composerAuthoredText: () => '',
      hasComposerAttachments: () => false,
      turnIdOf: (node: any) => node?.turnId ?? 'dom-turn-fa',
      messages: () => [{ role: 'assistant', id: 'a-fa-1' }],
      insertPrompt: (text: string) => {
        insertedPrompts.push(text);
        return true;
      },
      captureComposerDraft: () => ({
        current: () => true,
        clear: async () => undefined,
        dispose: () => undefined
      }),
      send: async () => true
    },
    geminiMcpActor: () => true,
    geminiMcpConversationCurrent: () => true,
    geminiMcpAssistantCurrent: () => true,
    geminiMcpStaleBusyFinishReady: () => false,
    geminiNativeFinalCandidate: () => foundRef.current,
    describeGeminiMcpOwnerBlocked: () => 'ok',
    loadGeminiMcpTools: async () => [
      { surface: 'core', name: 'read' },
      { surface: 'core', name: 'apply_patch' },
      { surface: 'core', name: 'edit' },
      { surface: 'core', name: 'agents' }
    ],
    reportGeminiMcpDiag: () => undefined,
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
      return options.askImpl(msg);
    }
  };

  vm.runInNewContext(
    `${helpersSrc}\n${replyHelpersSrc}\n${failureHelperSrc}\n${dispatchSrc}\nglobalThis.dispatchGeminiMcpBlocks = dispatchGeminiMcpBlocks;`,
    ctx
  );

  const runDispatch = async (blocks: Array<{ index: number; marked: boolean; text: string }>) => {
    const proof = {
      conversationId: options.conversationId,
      commandId: options.commandId,
      resultTurn: options.resultTurn ?? 1
    };
    ctx.geminiNativeMcpTurn = proof;
    const found = {
      user: { node: { isConnected: true } },
      candidate: { node: { isConnected: true }, turnId: 'turn-fa-1', text: 'assistant block' },
      signature: `sig-${blocks.length}`,
      blocks
    };
    foundRef.current = found;
    const owner = { conversationId: proof.conversationId, epoch: 1, messageId: 'a-fa-1' };
    return (ctx.dispatchGeminiMcpBlocks as (p: any, o: any, f: any) => Promise<boolean>)(proof, owner, found);
  };

  return { runDispatch, asked, emitted, insertedPrompts };
}

/**
 * Real VM harness executing `maybeDeliverPendingMcpBarrier` from `extension/content.js`
 * for deterministic FA-05 post-Send DOM receipt testing.
 */
function createRealBarrierDomReceiptHarness(options: {
  scenario:
    | 'missing_prior_anchor_post_send'
    | 'disconnected_accepted_row'
    | 'zero_matching_connected_rows'
    | 'mismatched_accepted_row_id'
    | 'duplicate_manual_message'
    | 'navigation_during_send'
    | 'pre_send_anchor_mismatch_post_send'
    | 'happy_path';
  resultRevision?: string;
}) {
  const hashHelpersSrc = sliceSource(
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
  const barrierSrc = sliceSource(
    contentSource,
    '  async function maybeDeliverPendingMcpBarrier(data) {',
    '  // ------------------------------------------------------- composer control'
  );

  const asked: any[] = [];
  const emitted: any[] = [];
  const inserted: string[] = [];
  const diags: Array<{ phase: string; detail: string }> = [];
  const conv = 'fa05000000000001';
  const resultRevision = options.resultRevision ?? 'rev-fa05-canonical';

  const priorUserRow = { role: 'user', id: 'u-prior-fa05', node: { isConnected: true }, text: 'Start task' };
  const priorAssistantRow = { role: 'assistant', id: 'a-prior-fa05', node: { isConnected: true }, text: 'Waiting on workers' };
  let domMessages: Array<{ role: string; id: string; turnId?: string; node: { isConnected: boolean }; text: string }> = [
    priorUserRow,
    priorAssistantRow
  ];

  const ctx: Record<string, any> = {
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
    crypto: { randomUUID, subtle: webcrypto.subtle },
    RUN_ID: 'fa05-run',
    alive: true,
    epoch: 7,
    conversationId: conv,
    desktopInputBusy: false,
    modelCatalogBusy: false,
    pluginRefreshBusy: false,
    desktopDecision: null,
    commandAttempt: null,
    stopRequestedAt: 0,
    goalBusy: false,
    nativeBusy: false,
    job: null,
    pendingTools: 0,
    agent: null,
    agentCommandId: null,
    geminiMcpRole: null,
    geminiNativeMcpTurn: null,
    geminiMcpArmState: 'idle',
    deliveringBarrierIds: new Set<string>(),
    GEMINI_MCP_RESULT_LIMIT: 24_000,
    GEMINI_MCP_INLINE_SOFT_LIMIT: 10_000,
    GEMINI_MCP_FALLBACK_INLINE_LIMIT: 9_500,
    isGeminiProvider: () => true,
    CLF_DOM: {
      conversationId: () => ctx.conversationId,
      geminiChatMode: () => 'chat',
      generating: () => false,
      composerVisible: () => true,
      composerWritable: () => true,
      hasComposerAttachments: () => false,
      composerAuthoredText: () => '',
      messages: () => domMessages.slice(),
      insertPrompt: (text: string) => {
        inserted.push(text);
        return true;
      },
      captureComposerDraft: () => ({
        current: () => true,
        clear: async () => undefined,
        dispose: () => undefined
      }),
      send: async (sendOpts: any) => {
        const okBefore = await sendOpts.beforeSend(() => true);
        if (!okBefore) return false;
        sendOpts.onSendClick?.();
        const deliveredText = inserted[inserted.length - 1] ?? '';
        const acceptedNode = { isConnected: true };
        const acceptedRow = {
          role: 'user',
          id: 'u-delivered-fa05',
          turnId: 'turn-fa05-delivered',
          node: acceptedNode,
          text: deliveredText
        };
        const accepted = sendOpts.acceptUserReceipt(acceptedRow, conv);
        expect(accepted).toBe(true);

        if (options.scenario === 'missing_prior_anchor_post_send') {
          // Prior anchor disappears post-Send even though new matching user row is connected!
          domMessages = [priorAssistantRow, acceptedRow];
        } else if (options.scenario === 'disconnected_accepted_row') {
          acceptedNode.isConnected = false;
          domMessages = [priorUserRow, priorAssistantRow, acceptedRow];
        } else if (options.scenario === 'zero_matching_connected_rows') {
          // Prior anchor + assistant remain connected, but zero connected matching user rows exist after anchor.
          domMessages = [priorUserRow, priorAssistantRow];
        } else if (options.scenario === 'mismatched_accepted_row_id') {
          // 1 connected matching user row after anchor, but its ID != acceptedResultUser.id!
          domMessages = [
            priorUserRow,
            priorAssistantRow,
            { role: 'user', id: 'u-different-row-99', turnId: 'turn-diff', node: { isConnected: true }, text: deliveredText }
          ];
        } else if (options.scenario === 'duplicate_manual_message') {
          // Two connected user rows matching payloadText after anchor!
          domMessages = [
            priorUserRow,
            priorAssistantRow,
            acceptedRow,
            { role: 'user', id: 'u-manual-duplicate-2', turnId: 'turn-dup', node: { isConnected: true }, text: deliveredText }
          ];
        } else if (options.scenario === 'navigation_during_send') {
          // Navigation epoch advances mid-Send right before post-Send verification!
          domMessages = [priorUserRow, priorAssistantRow, acceptedRow];
          ctx.epoch += 1;
        } else if (options.scenario === 'pre_send_anchor_mismatch_post_send') {
          // Freshly observed post-Send connected DOM has a DIFFERENT preceding assistant row than pre-Send anchor!
          domMessages = [
            priorUserRow,
            { role: 'assistant', id: 'a-different-post-send', node: { isConnected: true }, text: 'Different assistant' },
            acceptedRow
          ];
        } else {
          // Valid happy path: freshly observed post-Send connected DOM preserves exact anchors + delivered row!
          domMessages = [priorUserRow, priorAssistantRow, acceptedRow];
        }
        return true;
      }
    },
    sendText: (value: string) => String(value || '').trim(),
    fullGeminiMcpResult: (outputs: any[]) => `\`\`\`cos-mcp-result\n${JSON.stringify({ outputs })}\n\`\`\``,
    archivedGeminiMcpResult: async () => null,
    boundedGeminiMcpResult: (outputs: any[]) => `\`\`\`cos-mcp-result\n${JSON.stringify({ outputs })}\n\`\`\``,
    maybeReassertGeminiModelBeforeSend: async () => undefined,
    clearGeminiPrimeArmTimer: () => undefined,
    armGeminiMcpAfterAcceptedResultSend: () => true,
    armGeminiNativeMcpTurn: () => true,
    reproveGeminiPrimeUserRemount: () => false,
    reportGeminiMcpDiag: (phase: string, detail: string) => diags.push({ phase, detail }),
    emit: (ev: any) => emitted.push(ev),
    ask: async (msg: any) => {
      asked.push(msg);
      if (msg.type === 'mcp_barrier_claim') {
        return {
          ok: true,
          status: 200,
          data: {
            ok: true,
            barrierId: msg.barrierId,
            callId: 'call-wait-fa05',
            agentCommandId: 'cmd-prime-fa05',
            resultRevision,
            sourceAssistantTurn: { messageId: 'a-prior-fa05', turnId: 't-prior-fa05', blocksSignature: 'sig-fa05' },
            priorOutputs: [],
            result: {
              ok: true,
              wakeReason: 'all_terminal',
              content: [{ type: 'text', text: 'All workers settled cleanly' }]
            }
          }
        };
      }
      if (msg.type === 'mcp_barrier_delivery_intent') {
        return { ok: true, status: 200, data: { authorized: true, deliveryAttemptId: msg.deliveryAttemptId, resultRevision } };
      }
      if (msg.type === 'mcp_barrier_delivery_ack') {
        return { ok: true, status: 200, data: { ok: msg.sent === true, phase: msg.sent ? 'completed' : 'delivery_unknown' } };
      }
      return { ok: false, status: 500 };
    }
  };

  vm.runInNewContext(
    `${hashHelpersSrc}\n${replyHelpersSrc}\n${failureHelperSrc}\n${barrierSrc}\nglobalThis.maybeDeliverPendingMcpBarrier = maybeDeliverPendingMcpBarrier;`,
    ctx
  );

  const trigger = () =>
    ctx.maybeDeliverPendingMcpBarrier({
      pendingMcpBarrier: {
        barrierId: 'barrier-fa05-1',
        conversationId: conv,
        callId: 'call-wait-fa05',
        agentCommandId: 'cmd-prime-fa05',
        phase: 'result_ready'
      }
    });

  return { trigger, asked, emitted, inserted, diags, conv, resultRevision };
}

// ============================================================================
// SECTION 1 — FA-01: Command-Bound Call Identity & Safe Bounded Legacy Retention
// ============================================================================

describe('FA-01: Command-Bound Call Identity & Safe Bounded Legacy Retention', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir, endpoint);
    dir = null;
    endpoint = null;
  });

  it('FA-01.1: Combined E2E — bound call evicted on Pass-4 while unbound stays protected; after cold restart & Command B restoration, BOTH old identities reject 409 call_id_conflict with 0 side effects', async () => {
    const rt = await initTempRuntime('gf-fa01-1-');
    dir = rt.dir;
    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;

    const conv = 'fa01000000000001';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'FA-01.1 Prime',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const primeA = await mintGeminiPrime(boot1.base, boot1.headers, session.id, conv, 41);
    const cmdA = primeA.authority.agentCommandId;

    const boundCallIdA = makeCanonicalCommandBoundCallId(cmdA, 'fa01-bound-op');
    const unboundCallIdA = 'legacy-unbound-fa01-op';

    // Execute BOTH a canonical bound mutating call AND an unbound legacy mutating call under Command A:
    const boundRes = await httpJson(
      `${boot1.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeA.authority,
        callId: boundCallIdA,
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/fa01-bound.txt\n+bound-v1\n*** End Patch' }
      },
      boot1.headers
    );
    expect(boundRes.status).toBe(200);
    expect(await fs.readFile(path.join(rt.workspaceDir, 'fa01-bound.txt'), 'utf8')).toContain('bound-v1');

    const unboundRes = await httpJson(
      `${boot1.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeA.authority,
        callId: unboundCallIdA,
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/fa01-unbound.txt\n+unbound-v1\n*** End Patch' }
      },
      boot1.headers
    );
    expect(unboundRes.status).toBe(200);
    expect(await fs.readFile(path.join(rt.workspaceDir, 'fa01-unbound.txt'), 'utf8')).toContain('unbound-v1');

    // Pad ledger to exact MCP_BRIDGE_MAX_CALLS (10,000) with unretired mutating rows on a separate conversation
    // keeping our two real Command A receipts first (bound at index 0, unbound at index 1):
    const currentLedger = await readDurable<{ version: 1; calls: any[]; retiredAuthorityWatermarks?: Record<string, any> }>('mcp-bridge-calls');
    expect(currentLedger?.calls).toHaveLength(2);
    const boundRow = currentLedger!.calls.find((c) => c.callId === boundCallIdA)!;
    const unboundRow = currentLedger!.calls.find((c) => c.callId === unboundCallIdA)!;
    expect(boundRow).toBeTruthy();
    expect(unboundRow).toBeTruthy();

    const fillerConv = 'fa01000000000099';
    const filler = Array.from({ length: 9_998 }, (_, i) =>
      makeMutatingLedgerRecord({
        conversationId: fillerConv,
        sessionId: 'sess-fa01-filler',
        callId: `filler-unbound-${i}`,
        agentCommandId: 'cmd-fa01-filler',
        authorityGenerationSeq: 1
      })
    );
    await writeDurableNow(
      'mcp-bridge-calls',
      { version: 1, calls: [boundRow, unboundRow, ...filler] },
      { sync: true }
    );

    // Cold restart so `conv` has NO active in-memory lease (truly inactive), then durably retire Command A:
    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, boot1.slot, endpoint);
    endpoint = boot2.endpoint;
    await retireGeminiAuthorityGenerationNow(session.id, conv, 'prime', 2, cmdA);

    // Trigger ACTUAL Pass-4 eviction by executing a new mutating call on an active separate conversation:
    const triggerConv = 'fa01000000000002';
    const triggerSession = await createSession({
      conversationId: triggerConv,
      provider: 'gemini',
      title: 'FA-01.1 Eviction Trigger',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [triggerConv]: SLOT_A }
    });
    const primeTrigger = await mintGeminiPrime(boot2.base, boot2.headers, triggerSession.id, triggerConv, 42);
    const triggerCallId = makeCanonicalCommandBoundCallId(primeTrigger.authority.agentCommandId, 'trigger-pass4');
    const triggerRes = await httpJson(
      `${boot2.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeTrigger.authority,
        callId: triggerCallId,
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/fa01-trigger.txt\n+evicted-bound\n*** End Patch' }
      },
      boot2.headers
    );
    expect(triggerRes.status).toBe(200);

    // Verify Pass-4 evicted ONLY the bound retired receipt while protecting the unbound legacy receipt!
    const diskAfterEvict = await readDurable<{ calls: Array<{ callId: string }> }>('mcp-bridge-calls');
    expect(diskAfterEvict?.calls.some((c) => c.callId === boundCallIdA)).toBe(false);
    expect(diskAfterEvict?.calls.some((c) => c.callId === unboundCallIdA)).toBe(true);
    expect(diskAfterEvict?.calls.some((c) => c.callId === triggerCallId)).toBe(true);

    // Cold restart again, legitimately restore `conv` with fresh valid Command B:
    const boot3 = await restartBridgeKeepingDisk(rt.workspaceDir, boot2.slot, endpoint);
    endpoint = boot3.endpoint;
    const primeB = await mintGeminiPrime(boot3.base, boot3.headers, session.id, conv, 43);
    expect(primeB.authority.agentCommandId).not.toBe(cmdA);

    // Attempt BOTH old call identities under Command B -> BOTH MUST reject 409 call_id_conflict (executed: false) with 0 side effects!
    const replayBoundUnderB = await httpJson(
      `${boot3.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeB.authority,
        callId: boundCallIdA,
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/fa01-bound-replay.txt\n+BAD\n*** End Patch' }
      },
      boot3.headers
    );
    expect(replayBoundUnderB.status).toBe(409);
    expect(replayBoundUnderB.body).toMatchObject({
      error: 'call_id_conflict',
      reason: 'foreign_command_bound_call_id',
      executed: false
    });
    await expect(fs.stat(path.join(rt.workspaceDir, 'fa01-bound-replay.txt'))).rejects.toThrow();

    const replayUnboundUnderB = await httpJson(
      `${boot3.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeB.authority,
        callId: unboundCallIdA,
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/fa01-unbound-replay.txt\n+BAD\n*** End Patch' }
      },
      boot3.headers
    );
    expect(replayUnboundUnderB.status).toBe(409);
    expect(replayUnboundUnderB.body).toMatchObject({
      error: 'call_id_conflict',
      executed: false
    });
    await expect(fs.stat(path.join(rt.workspaceDir, 'fa01-unbound-replay.txt'))).rejects.toThrow();
  }, 30_000);

  it('FA-01.2: Foreign bound-ID rewrapping — real extension/content.js NEVER rewraps gmc1:<cmdA> under Command B and Main rejects 409 foreign_command_bound_call_id', async () => {
    const rt = await initTempRuntime('gf-fa01-2-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fa01000000000012';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'FA-01.2 Foreign Rewrap',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const primeB = await mintGeminiPrime(boot.base, boot.headers, session.id, conv, 44);
    const cmdA = `cmd-foreign-${randomUUID().slice(0, 8)}`;
    const foreignCallId = makeCanonicalCommandBoundCallId(cmdA, 'mutating-op');

    const forwardedReplies: Array<{ status: number; body: any }> = [];
    const harness = createRealContentDispatchHarness({
      conversationId: conv,
      commandId: primeB.authority.agentCommandId,
      askImpl: async (msg) => {
        if (msg.type === 'mcp_bridge_call') {
          const res = await httpJson(
            `${boot.base}/mcp-bridge/call`,
            'POST',
            {
              ...primeB.authority,
              callId: msg.callId,
              surface: msg.surface,
              name: msg.name,
              arguments: msg.arguments
            },
            boot.headers
          );
          forwardedReplies.push({ status: res.status, body: res.body });
          return { ok: res.status >= 200 && res.status < 300, status: res.status, data: res.body };
        }
        return { ok: false, status: 500 };
      }
    });

    await harness.runDispatch([
      {
        index: 0,
        marked: true,
        text: JSON.stringify({
          cos_mcp: true,
          callId: foreignCallId,
          surface: 'core',
          name: 'apply_patch',
          arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/fa01-foreign.txt\n+bad\n*** End Patch' }
        })
      }
    ]);

    const bridgeDispatches = harness.asked.filter((m) => m.type === 'mcp_bridge_call');
    expect(bridgeDispatches).toHaveLength(1);
    // Real content.js MUST preserve the exact foreign `gmc1:<cmdA>:...` callId without rewrapping!
    expect(bridgeDispatches[0].callId).toBe(foreignCallId);
    expect(forwardedReplies).toHaveLength(1);
    expect(forwardedReplies[0]!.status).toBe(409);
    expect(forwardedReplies[0]!.body).toMatchObject({
      error: 'call_id_conflict',
      reason: 'foreign_command_bound_call_id',
      executed: false
    });
    await expect(fs.stat(path.join(rt.workspaceDir, 'fa01-foreign.txt'))).rejects.toThrow();
  });

  it('FA-01.3: Malformed canonical gmc1: IDs (bad base64url, wrong digest length, non-hex digest, >200 chars) reject 400 invalid_canonical_call_id with executed: false', async () => {
    const rt = await initTempRuntime('gf-fa01-3-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fa01000000000013';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'FA-01.3 Malformed gmc1',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const prime = await mintGeminiPrime(boot.base, boot.headers, session.id, conv, 45);
    const validCmdB64u = Buffer.from(prime.authority.agentCommandId, 'utf8').toString('base64url');

    const malformedIds = [
      `gmc1:bad+base/64==:${'a'.repeat(20)}`,
      `gmc1:a:${'a'.repeat(20)}`,
      `gmc1:${validCmdB64u}:deadbeef`,
      `gmc1:${validCmdB64u}:${'a'.repeat(21)}`,
      `gmc1:${validCmdB64u}:${'g'.repeat(20)}`,
      `gmc1:${validCmdB64u}:${'A'.repeat(20)}`,
      `gmc1:${validCmdB64u}:extra:${'a'.repeat(20)}`,
      `gmc1:${'A'.repeat(180)}:${'a'.repeat(20)}`
    ];

    for (let idx = 0; idx < malformedIds.length; idx++) {
      const badId = malformedIds[idx]!;
      expect(parseCanonicalCommandBoundCallId(badId).kind).toBe('malformed');
      const res = await httpJson(
        `${boot.base}/mcp-bridge/call`,
        'POST',
        {
          ...prime.authority,
          callId: badId,
          surface: 'core',
          name: 'apply_patch',
          arguments: { patch: `*** Begin Patch\n*** Add File: /workspace/fa01-bad-${idx}.txt\n+nope\n*** End Patch` }
        },
        boot.headers
      );
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: 'invalid_canonical_call_id', executed: false });
      await expect(fs.stat(path.join(rt.workspaceDir, `fa01-bad-${idx}.txt`))).rejects.toThrow();
    }
  });

  it('FA-01.4: Changed arguments under same bound callId reject 409 call_id_conflict with executed: false', async () => {
    const rt = await initTempRuntime('gf-fa01-4-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fa01000000000014';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'FA-01.4 Changed Args',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const prime = await mintGeminiPrime(boot.base, boot.headers, session.id, conv, 46);
    const boundId = makeCanonicalCommandBoundCallId(prime.authority.agentCommandId, 'single-op');

    const okRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: boundId,
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/fa01-4-orig.txt\n+original\n*** End Patch' }
      },
      boot.headers
    );
    expect(okRes.status).toBe(200);
    expect(await fs.readFile(path.join(rt.workspaceDir, 'fa01-4-orig.txt'), 'utf8')).toContain('original');

    const conflictRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: boundId,
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/fa01-4-mutated.txt\n+mutated\n*** End Patch' }
      },
      boot.headers
    );
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body).toMatchObject({ error: 'call_id_conflict', executed: false });
    await expect(fs.stat(path.join(rt.workspaceDir, 'fa01-4-mutated.txt'))).rejects.toThrow();
  });

  it('FA-01.5: Batch calls & compound execution (generated IDs, explicit bare IDs, parallel read batch, compound) maintain distinct stable bound identities across retransmission, remount, and restart', async () => {
    const rt = await initTempRuntime('gf-fa01-5-');
    dir = rt.dir;
    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;

    const conv = 'fa01000000000015';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'FA-01.5 Batch & Compound',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const prime = await mintGeminiPrime(boot1.base, boot1.headers, session.id, conv, 47);

    const blocks = [
      // Parallel pure reads: one generated ID, one explicit bare ID
      {
        index: 0,
        marked: true,
        text: JSON.stringify({ cos_mcp: true, surface: 'core', name: 'read', arguments: { paths: ['/workspace/alpha.txt'] } })
      },
      {
        index: 1,
        marked: true,
        text: JSON.stringify({ cos_mcp: true, callId: 'bare-read-beta', surface: 'core', name: 'read', arguments: { paths: ['/workspace/beta.txt'] } })
      },
      // Compound mutating step with explicit bare ID
      {
        index: 2,
        marked: true,
        text: JSON.stringify({
          cos_mcp: true,
          callId: 'bare-patch-1',
          surface: 'core',
          name: 'apply_patch',
          arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/fa01-5-compound.txt\n+compound-ok\n*** End Patch' }
        })
      },
      // Compound mutating step with generated ID
      {
        index: 3,
        marked: true,
        text: JSON.stringify({
          cos_mcp: true,
          surface: 'core',
          name: 'apply_patch',
          arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/fa01-5-gen.txt\n+gen-ok\n*** End Patch' }
        })
      }
    ];

    const runInFreshVm = async (base: string, headers: Record<string, string>) => {
      const h = createRealContentDispatchHarness({
        conversationId: conv,
        commandId: prime.authority.agentCommandId,
        resultTurn: 1,
        askImpl: async (msg) => {
          if (msg.type === 'mcp_bridge_call') {
            const res = await httpJson(
              `${base}/mcp-bridge/call`,
              'POST',
              {
                ...prime.authority,
                callId: msg.callId,
                surface: msg.surface,
                name: msg.name,
                arguments: msg.arguments,
                ...(msg.suppressInbox ? { suppressInbox: true } : {})
              },
              headers
            );
            return { ok: res.status >= 200 && res.status < 300, status: res.status, data: res.body };
          }
          return { ok: false, status: 500 };
        }
      });
      expect(await h.runDispatch(blocks)).toBe(true);
      return h.asked.filter((m) => m.type === 'mcp_bridge_call');
    };

    const run1Calls = await runInFreshVm(boot1.base, boot1.headers);
    expect(run1Calls).toHaveLength(4);
    const ids1 = run1Calls.map((c) => c.callId as string);
    // All 4 callIds must be distinct, valid canonical bound IDs matching prime.authority.agentCommandId:
    expect(new Set(ids1).size).toBe(4);
    for (const id of ids1) {
      expect(parseCanonicalCommandBoundCallId(id)).toMatchObject({
        kind: 'bound',
        commandId: prime.authority.agentCommandId
      });
    }
    // Parallel pure-read batch sets suppressInbox: true on second parallel read:
    expect(run1Calls[0].name).toBe('read');
    expect(run1Calls[1].name).toBe('read');
    expect(run1Calls[1].suppressInbox).toBe(true);
    expect(await fs.readFile(path.join(rt.workspaceDir, 'fa01-5-compound.txt'), 'utf8')).toContain('compound-ok');
    expect(await fs.readFile(path.join(rt.workspaceDir, 'fa01-5-gen.txt'), 'utf8')).toContain('gen-ok');

    // Retransmission / remount in a brand-new VM instance generates IDENTICAL stable callIds and replays cleanly!
    const run2Calls = await runInFreshVm(boot1.base, boot1.headers);
    expect(run2Calls.map((c) => c.callId)).toEqual(ids1);

    // Cold restart keeping disk: same callIds still match and ledger preserves exact 4 receipts!
    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, boot1.slot, endpoint);
    endpoint = boot2.endpoint;
    const disk = await readDurable<{ calls: Array<{ callId: string }> }>('mcp-bridge-calls');
    for (const id of ids1) {
      expect(disk?.calls.some((c) => c.callId === id)).toBe(true);
    }
  });

  it('FA-01.6: Legitimate new calls under Command B execute cleanly after restoration with fresh bound ID', async () => {
    const rt = await initTempRuntime('gf-fa01-6-');
    dir = rt.dir;
    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;

    const conv = 'fa01000000000016';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'FA-01.6 Command B',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const primeA = await mintGeminiPrime(boot1.base, boot1.headers, session.id, conv, 48);
    await retireGeminiAuthorityGenerationNow(session.id, conv, 'prime', 2, primeA.authority.agentCommandId);

    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, boot1.slot, endpoint);
    endpoint = boot2.endpoint;
    const primeB = await mintGeminiPrime(boot2.base, boot2.headers, session.id, conv, 49);
    const freshCallIdB = makeCanonicalCommandBoundCallId(primeB.authority.agentCommandId, 'fresh-b-op');

    const res = await httpJson(
      `${boot2.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeB.authority,
        callId: freshCallIdB,
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/fa01-6-new.txt\n+fresh-command-b\n*** End Patch' }
      },
      boot2.headers
    );
    expect(res.status).toBe(200);
    expect(await fs.readFile(path.join(rt.workspaceDir, 'fa01-6-new.txt'), 'utf8')).toContain('fresh-command-b');
  });

  it('FA-01.7: Unbound mutating receipts reaching MCP_BRIDGE_MAX_CALLS are NEVER evicted by Pass-4 (even when retired) and fail closed 503 idempotency_capacity_exhausted', async () => {
    const rt = await initTempRuntime('gf-fa01-7-');
    dir = rt.dir;
    const convOld = 'fa01000000000017';
    const records = Array.from({ length: 10_000 }, (_, i) =>
      makeMutatingLedgerRecord({
        conversationId: convOld,
        sessionId: 'sess-fa01-7-old',
        callId: `legacy-unbound-${i}`,
        agentCommandId: 'cmd-fa01-7-old',
        authorityGenerationSeq: 1
      })
    );
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: records }, { sync: true });

    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;
    // Durably retire old command + generation -> Pass-4 MUST STILL refuse to evict UNBOUND receipts!
    await retireGeminiAuthorityGenerationNow('sess-fa01-7-old', convOld, 'prime', 2, 'cmd-fa01-7-old');

    const convActive = 'fa01000000000018';
    const activeSession = await createSession({
      conversationId: convActive,
      provider: 'gemini',
      title: 'FA-01.7 Active Blocked',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convActive]: SLOT_A }
    });
    const prime = await mintGeminiPrime(boot.base, boot.headers, activeSession.id, convActive, 50);

    const blockedRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: makeCanonicalCommandBoundCallId(prime.authority.agentCommandId, 'must-block'),
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/fa01-7-must-not-exist.txt\n+no\n*** End Patch' }
      },
      boot.headers
    );
    expect(blockedRes.status).toBe(503);
    expect(blockedRes.body).toMatchObject({ error: 'idempotency_capacity_exhausted', executed: false });
    await expect(fs.stat(path.join(rt.workspaceDir, 'fa01-7-must-not-exist.txt'))).rejects.toThrow();

    const disk = await readDurable<{ calls: Array<{ callId: string }> }>('mcp-bridge-calls');
    expect(disk?.calls).toHaveLength(10_000);
    expect(disk?.calls[0]?.callId).toBe('legacy-unbound-0');
  }, 30_000);
});

// ============================================================================
// SECTION 2 — FA-02: Semantic Authority Validation
// ============================================================================

describe('FA-02: Semantic Authority Validation', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir, endpoint);
    dir = null;
    endpoint = null;
  });

  function makeValidV7Snapshot(primeConv: string, workerConv: string): SwarmSnapshot {
    const runId = randomUUID();
    const now = Date.now();
    return {
      version: 7,
      savedAt: now,
      runId,
      primeConversationId: primeConv,
      startedAt: now,
      agents: [],
      activeRuns: [
        {
          runId,
          primeConversationId: primeConv,
          startedAt: now,
          agents: [
            {
              info: {
                id: PRIME_ID,
                role: 'prime',
                label: 'Prime',
                provider: 'gemini',
                conversationId: primeConv,
                state: 'active',
                revivable: false,
                pending: 0,
                awaitingAck: 0,
                contextTokens: 0,
                model: 'neon',
                reasoningEffort: 'high',
                lastSeenAt: now,
                runId,
                primeConversationId: primeConv
              },
              queue: []
            },
            {
              info: {
                id: 'worker-1',
                role: 'worker',
                label: 'Worker 1',
                provider: 'chatgpt',
                conversationId: workerConv,
                state: 'active',
                revivable: true,
                pending: 0,
                awaitingAck: 0,
                contextTokens: 0,
                model: 'gpt-6-thinking',
                reasoningEffort: 'xhigh',
                assignmentSeq: 1,
                lastSeenAt: now,
                runId,
                primeConversationId: primeConv
              },
              queue: []
            }
          ]
        }
      ],
      dormantRuns: []
    } as unknown as SwarmSnapshot;
  }

  it('FA-02.1: Malformed nested agent entry in swarm.json marks malformed, preserves live runs, and NEVER overwrites disk', async () => {
    const rt = await initTempRuntime('gf-fa02-1-');
    dir = rt.dir;

    const livePrimeConv = 'fa02000000000001';
    const liveWorkerConv = 'fa02000000000002';
    const spawned = spawnAgents({
      caller: { requestId: null, conversationId: livePrimeConv, sessionId: 'sess-fa02-live' },
      workers: [{ label: 'LiveWorker', task: 'Stay intact', provider: 'chatgpt' }]
    });
    expect(bindConversation(spawned.created[0]!.id, liveWorkerConv, spawned.runId)).toBe(true);
    await persistCriticalSwarmNow();
    expect(agentForOwnedConversation(livePrimeConv)).toBe(PRIME_ID);
    expect(agentForOwnedConversation(liveWorkerConv)).toBe(spawned.created[0]!.id);

    // Write a syntactically valid JSON envelope containing a semantically malformed nested agent entry:
    const badSnap = makeValidV7Snapshot('fa02000000000091', 'fa02000000000092') as any;
    badSnap.activeRuns[0].agents[1].queue = 'NOT_AN_ARRAY';
    const rawCorrupt = JSON.stringify(badSnap, null, 2);
    const swarmPath = stateFilePath(rt.dir, 'swarm');
    await fs.mkdir(path.dirname(swarmPath), { recursive: true });
    await fs.writeFile(swarmPath, rawCorrupt, 'utf8');

    const result = await restoreSwarmAuthorityNow();
    expect(result.healthy).toBe(false);
    expect(getSwarmAuthorityStoreHealth()).toMatchObject({
      status: 'malformed',
      healthy: false,
      reason: 'invalid_agent_queue'
    });
    // Live runs MUST NOT be cleared!
    expect(agentForOwnedConversation(livePrimeConv)).toBe(PRIME_ID);
    expect(agentForOwnedConversation(liveWorkerConv)).toBe(spawned.created[0]!.id);
    // Disk MUST NOT be overwritten!
    expect(await fs.readFile(swarmPath, 'utf8')).toBe(rawCorrupt);
  });

  it('FA-02.2: Duplicate workerId inside same run rejects fail-closed as malformed', () => {
    const snap = makeValidV7Snapshot('fa02000000000021', 'fa02000000000022') as any;
    const dupWorker = structuredClone(snap.activeRuns[0].agents[1]);
    dupWorker.info.conversationId = 'fa02000000000023';
    snap.activeRuns[0].agents.push(dupWorker);

    expect(validateSwarmSnapshotSemanticStrict(snap)).toEqual({ ok: false, reason: 'duplicate_agent_id' });
    restoreSwarm(snap);
    expect(getSwarmAuthorityStoreHealth()).toMatchObject({
      status: 'malformed',
      healthy: false,
      reason: 'duplicate_agent_id'
    });
  });

  it('FA-02.3: Conflicting active primeConversationId or worker conversationId across runs rejects fail-closed as malformed', () => {
    // (a) Conflicting active ordinary primeConversationId across two runs:
    const snapDupPrime = makeValidV7Snapshot('fa02000000000031', 'fa02000000000032') as any;
    const secondRunPrime = structuredClone(snapDupPrime.activeRuns[0]);
    secondRunPrime.runId = randomUUID();
    secondRunPrime.agents[0].info.runId = secondRunPrime.runId;
    secondRunPrime.agents[1].info.runId = secondRunPrime.runId;
    secondRunPrime.agents[1].info.conversationId = 'fa02000000000033';
    snapDupPrime.activeRuns.push(secondRunPrime);
    expect(validateSwarmSnapshotSemanticStrict(snapDupPrime)).toEqual({
      ok: false,
      reason: 'conflicting_active_prime_conversation'
    });

    // (b) Conflicting worker conversationId across two runs:
    const snapDupWorker = makeValidV7Snapshot('fa02000000000034', 'fa02000000000035') as any;
    const secondRunWorker = structuredClone(snapDupWorker.activeRuns[0]);
    secondRunWorker.runId = randomUUID();
    secondRunWorker.primeConversationId = 'fa02000000000036';
    secondRunWorker.agents[0].info.runId = secondRunWorker.runId;
    secondRunWorker.agents[0].info.conversationId = secondRunWorker.primeConversationId;
    secondRunWorker.agents[0].info.primeConversationId = secondRunWorker.primeConversationId;
    secondRunWorker.agents[1].info.runId = secondRunWorker.runId;
    secondRunWorker.agents[1].info.primeConversationId = secondRunWorker.primeConversationId;
    snapDupWorker.activeRuns.push(secondRunWorker);
    expect(validateSwarmSnapshotSemanticStrict(snapDupWorker)).toEqual({
      ok: false,
      reason: 'conflicting_worker_conversation'
    });
    restoreSwarm(snapDupWorker);
    expect(getSwarmAuthorityStoreHealth()).toMatchObject({
      status: 'malformed',
      healthy: false,
      reason: 'conflicting_worker_conversation'
    });
  });

  it('FA-02.4: Invalid assignmentSeq, invalid AgentState, agy on worker, and malformed/duplicate pendingMessages reject fail-closed as malformed', () => {
    // 1. Invalid assignmentSeq
    const badSeq = makeValidV7Snapshot('fa02000000000041', 'fa02000000000042') as any;
    badSeq.activeRuns[0].agents[1].info.assignmentSeq = -1;
    expect(validateSwarmSnapshotSemanticStrict(badSeq)).toEqual({ ok: false, reason: 'invalid_agent_assignment_seq' });

    // 2. Invalid AgentState (`working`)
    const badState = makeValidV7Snapshot('fa02000000000043', 'fa02000000000044') as any;
    badState.activeRuns[0].agents[0].info.state = 'working';
    expect(validateSwarmSnapshotSemanticStrict(badState)).toEqual({ ok: false, reason: 'invalid_agent_state' });

    // 3. `agy` on worker (forbidden, while `agy` on prime is permitted)
    const agyWorker = makeValidV7Snapshot('fa02000000000045', 'fa02000000000046') as any;
    agyWorker.activeRuns[0].agents[1].info.provider = 'agy';
    expect(validateSwarmSnapshotSemanticStrict(agyWorker)).toEqual({ ok: false, reason: 'invalid_agent_provider' });

    const agyPrime = makeValidV7Snapshot('fa02000000000045', 'fa02000000000046') as any;
    agyPrime.activeRuns[0].agents[0].info.provider = 'agy';
    expect(validateSwarmSnapshotSemanticStrict(agyPrime).ok).toBe(true);

    // 4. Malformed pendingMessages entry
    const badPendingMsg = makeValidV7Snapshot('fa02000000000047', 'fa02000000000048') as any;
    badPendingMsg.activeRuns[0].agents[0].pendingMessages = [
      { id: 'msg-1', from: 'worker-1', to: PRIME_ID, text: 'ok', time: Date.now(), sourceAssignmentSeq: 0 }
    ];
    expect(validateSwarmSnapshotSemanticStrict(badPendingMsg)).toEqual({
      ok: false,
      reason: 'invalid_queue_message_assignment_seq'
    });

    // 5. Duplicate message ID across queue & pendingMessages
    const dupMsg = makeValidV7Snapshot('fa02000000000049', 'fa0200000000004a') as any;
    const validMsg = { id: 'msg-dup-1', from: 'worker-1', to: PRIME_ID, text: 'report', time: Date.now(), ackedAt: null, offeredAt: null };
    dupMsg.activeRuns[0].agents[0].queue = [validMsg];
    dupMsg.activeRuns[0].agents[0].pendingMessages = [{ ...validMsg }];
    expect(validateSwarmSnapshotSemanticStrict(dupMsg)).toEqual({
      ok: false,
      reason: 'duplicate_queue_message_id'
    });
  });

  it('FA-02.5: Valid legacy v4-v7 snapshots (omitted optional provider/workerGenerationReceipts) migrate cleanly to loaded_valid', () => {
    const now = Date.now();
    // v4 legacy snapshot: top-level `agents`, no `provider`, no `workerGenerationReceipts`, no `activeRuns`
    const runV4 = randomUUID();
    const v4Snap: any = {
      version: 4,
      savedAt: now,
      runId: runV4,
      primeConversationId: 'fa02000000000051',
      startedAt: now,
      agents: [
        {
          info: { id: PRIME_ID, role: 'prime', label: 'Prime', conversationId: 'fa02000000000051', state: 'active', lastSeenAt: now },
          queue: []
        },
        {
          info: { id: 'worker-1', role: 'worker', label: 'W1', conversationId: 'fa02000000000052', state: 'sleeping', lastSeenAt: now },
          queue: []
        }
      ]
    };
    expect(validateSwarmSnapshotSemanticStrict(v4Snap).ok).toBe(true);
    restoreSwarm(v4Snap);
    expect(getSwarmAuthorityStoreHealth()).toMatchObject({ status: 'loaded_valid', healthy: true });
    expect(agentForOwnedConversation('fa02000000000051')).toBe(PRIME_ID);

    // v5 with dormantRuns, v6 with activeRuns, v7 with activeRuns + primeRequestId:
    const v5Snap: any = {
      ...v4Snap,
      version: 5,
      dormantRuns: [
        {
          primeConversationId: 'fa02000000000053',
          startedAt: now - 5_000,
          parkedAt: now - 1_000,
          agents: [
            { info: { id: PRIME_ID, role: 'prime', label: 'Prime', conversationId: 'fa02000000000053', state: 'active', lastSeenAt: now }, queue: [] },
            { info: { id: 'worker-1', role: 'worker', label: 'W1', conversationId: 'fa02000000000054', state: 'sleeping', lastSeenAt: now }, queue: [] }
          ]
        }
      ]
    };
    resetAgentsForTests();
    restoreSwarm(v5Snap);
    expect(getSwarmAuthorityStoreHealth()).toMatchObject({ status: 'loaded_valid', healthy: true });

    const v6Snap = makeValidV7Snapshot('fa02000000000055', 'fa02000000000056') as any;
    v6Snap.version = 6;
    delete v6Snap.activeRuns[0].agents[0].info.provider;
    delete v6Snap.activeRuns[0].agents[1].info.provider;
    resetAgentsForTests();
    restoreSwarm(v6Snap);
    expect(getSwarmAuthorityStoreHealth()).toMatchObject({ status: 'loaded_valid', healthy: true });

    const v7Snap = makeValidV7Snapshot('fa02000000000057', 'fa02000000000058') as any;
    v7Snap.activeRuns[0].primeRequestId = 'req-fa02-v7';
    resetAgentsForTests();
    restoreSwarm(v7Snap);
    expect(getSwarmAuthorityStoreHealth()).toMatchObject({ status: 'loaded_valid', healthy: true });
    expect(snapshotSwarm()).not.toBeNull();
  });

  it('FA-02.6: Malformed parent deliveryWitness, invalid consumptionReconciliation, deliveryWitness on admitted, pending without witness, and mismatched row.key reject malformed without overwriting disk', async () => {
    const rt = await initTempRuntime('gf-fa02-6-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fa02000000000061';
    const callId = 'call-fa02-6';
    const validKey = mcpCallKey(conv, callId);
    const makeValidWitness = () => ({
      parentKey: validKey,
      callId,
      barrierId: 'bar-fa02-6',
      sessionId: 'sess-fa02-6',
      conversationId: conv,
      primeRunId: randomUUID(),
      agentCommandId: 'cmd-fa02-6',
      sourceAssistantTurn: { messageId: 'a-1', turnId: 't-1', blocksSignature: 'sig-1' },
      slotId: SLOT_A,
      slotGeneration: 1,
      document: { browserId: 'browser-fa', tab: 1, documentId: 'doc-1', navigationEpoch: 1 },
      deliveryAttemptId: 'att-fa02-6',
      payloadSha256: sha256Hex('canonical-payload'),
      acceptedUserMessageId: 'u-acc-1',
      deliveredAt: Date.now() - 1_000,
      deliveredReportIds: ['rep-1']
    });

    const baseRow = () =>
      makeMutatingLedgerRecord({
        conversationId: conv,
        sessionId: 'sess-fa02-6',
        callId,
        agentCommandId: 'cmd-fa02-6',
        authorityGenerationSeq: 1,
        state: 'completed'
      });

    const invalidCases: Array<{ label: string; row: any }> = [
      {
        label: 'malformed_deliveryWitness',
        row: { ...baseRow(), deliveryWitness: { ...makeValidWitness(), payloadSha256: 'NOT_HEX_64' } }
      },
      {
        label: 'invalid_consumptionReconciliation',
        row: { ...baseRow(), deliveryWitness: makeValidWitness(), consumptionReconciliation: { status: 'bogus_status' } }
      },
      {
        label: 'deliveryWitness_on_admitted',
        row: {
          ...makeMutatingLedgerRecord({
            conversationId: conv,
            sessionId: 'sess-fa02-6',
            callId,
            agentCommandId: 'cmd-fa02-6',
            authorityGenerationSeq: 1,
            state: 'admitted'
          }),
          deliveryWitness: makeValidWitness()
        }
      },
      {
        label: 'pending_without_witness',
        row: { ...baseRow(), consumptionReconciliation: { status: 'pending' } }
      },
      {
        label: 'mismatched_row_key',
        row: { ...baseRow(), key: sha256Hex('WRONG_KEY_MISMATCH') }
      }
    ];

    const callsPath = stateFilePath(rt.dir, 'mcp-bridge-calls');
    for (const tc of invalidCases) {
      const rawJson = JSON.stringify({ version: 1, calls: [tc.row] }, null, 2);
      await fs.mkdir(path.dirname(callsPath), { recursive: true });
      await fs.writeFile(callsPath, rawJson, 'utf8');

      const restarted = await restartBridgeKeepingDisk(rt.workspaceDir, boot.slot, endpoint);
      endpoint = restarted.endpoint;

      await expect(reconcileOperatorPendingConsumptionsNow()).rejects.toThrow(/Invalid MCP bridge call ledger/);
      expect(getParentLedgerStoreHealth()).toMatchObject({
        status: 'malformed',
        healthy: false,
        reason: 'invalid_mcp_bridge_call_ledger_schema'
      });
      // Disk MUST NOT be overwritten!
      expect(await fs.readFile(callsPath, 'utf8')).toBe(rawJson);
    }
  });
});

// ============================================================================
// SECTION 3 — FA-03: Bidirectional Parent/Sidecar Consistency
// ============================================================================

describe('FA-03: Bidirectional Parent/Sidecar Consistency', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir, endpoint);
    dir = null;
    endpoint = null;
  });

  it('FA-03.1: Missing sidecar file with stamped admitted parent fails closed as malformed without overwriting parent disk', async () => {
    const rt = await initTempRuntime('gf-fa03-1-');
    dir = rt.dir;
    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;

    const conv = 'fa03000000000001';
    const parentRow = makeMutatingLedgerRecord({
      conversationId: conv,
      sessionId: 'sess-fa03-1',
      callId: 'call-fa03-1',
      agentCommandId: 'cmd-fa03-1',
      authorityGenerationSeq: 1,
      state: 'admitted',
      barrierId: 'bar-missing-sidecar'
    });
    const rawParent = JSON.stringify({ version: 1, calls: [parentRow] }, null, 2);
    const callsPath = stateFilePath(rt.dir, 'mcp-bridge-calls');
    await fs.mkdir(path.dirname(callsPath), { recursive: true });
    await fs.writeFile(callsPath, rawParent, 'utf8');
    await fs.unlink(stateFilePath(rt.dir, MCP_BRIDGE_BARRIERS_STATE)).catch(() => undefined);

    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, boot1.slot, endpoint);
    endpoint = boot2.endpoint;

    await expect(reconcileOperatorPendingConsumptionsNow()).rejects.toThrow(BarrierCrossFileConflictError);
    expect(getBarrierSidecarStoreHealth()).toMatchObject({
      status: 'malformed',
      healthy: false,
      reason: 'cross_file_sidecar_missing_with_parent_barrier'
    });
    expect(getParentLedgerStoreHealth()).toMatchObject({
      status: 'malformed',
      healthy: false,
      reason: 'cross_file_sidecar_missing_with_parent_barrier'
    });
    expect(await fs.readFile(callsPath, 'utf8')).toBe(rawParent);
  });

  it('FA-03.2: Valid EMPTY sidecar (barriers: []) with stamped admitted parent fails closed as malformed, row.barrierId is NOT stripped, disk NOT overwritten', async () => {
    const rt = await initTempRuntime('gf-fa03-2-');
    dir = rt.dir;
    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;

    const conv = 'fa03000000000002';
    const parentRow = makeMutatingLedgerRecord({
      conversationId: conv,
      sessionId: 'sess-fa03-2',
      callId: 'call-fa03-2',
      agentCommandId: 'cmd-fa03-2',
      authorityGenerationSeq: 1,
      state: 'admitted',
      barrierId: 'bar-empty-sidecar'
    });
    const rawParent = JSON.stringify({ version: 1, calls: [parentRow] }, null, 2);
    const rawEmptySidecar = JSON.stringify(
      { version: MCP_BRIDGE_BARRIERS_SCHEMA_VERSION, savedAt: Date.now(), barriers: [] },
      null,
      2
    );
    const callsPath = stateFilePath(rt.dir, 'mcp-bridge-calls');
    const barriersPath = stateFilePath(rt.dir, MCP_BRIDGE_BARRIERS_STATE);
    await fs.mkdir(path.dirname(callsPath), { recursive: true });
    await fs.writeFile(callsPath, rawParent, 'utf8');
    await fs.writeFile(barriersPath, rawEmptySidecar, 'utf8');

    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, boot1.slot, endpoint);
    endpoint = boot2.endpoint;

    await expect(reconcileOperatorPendingConsumptionsNow()).rejects.toThrow(BarrierCrossFileConflictError);
    expect(getBarrierSidecarStoreHealth()).toMatchObject({
      status: 'malformed',
      healthy: false,
      reason: 'cross_file_missing_or_mismatched_barrier_row'
    });
    expect(getParentLedgerStoreHealth()).toMatchObject({
      status: 'malformed',
      healthy: false,
      reason: 'cross_file_missing_or_mismatched_barrier_row'
    });
    // `row.barrierId` MUST NOT be stripped and neither file may be overwritten!
    const parentDisk = JSON.parse(await fs.readFile(callsPath, 'utf8'));
    expect(parentDisk.calls[0].barrierId).toBe('bar-empty-sidecar');
    expect(await fs.readFile(callsPath, 'utf8')).toBe(rawParent);
    expect(await fs.readFile(barriersPath, 'utf8')).toBe(rawEmptySidecar);
  });

  it('FA-03.3: Valid NON-EMPTY sidecar missing ONE required row fails closed as malformed and preserves unrelated valid rows untouched on disk', async () => {
    const rt = await initTempRuntime('gf-fa03-3-');
    dir = rt.dir;
    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;

    const convA = 'fa03000000000031';
    const convB = 'fa03000000000032';
    const parentA = makeMutatingLedgerRecord({
      conversationId: convA,
      sessionId: 'sess-fa03-3a',
      callId: 'call-fa03-3a',
      agentCommandId: 'cmd-fa03-3a',
      authorityGenerationSeq: 1,
      state: 'admitted',
      barrierId: 'bar-present'
    });
    const parentB = makeMutatingLedgerRecord({
      conversationId: convB,
      sessionId: 'sess-fa03-3b',
      callId: 'call-fa03-3b',
      agentCommandId: 'cmd-fa03-3b',
      authorityGenerationSeq: 1,
      state: 'admitted',
      barrierId: 'bar-missing-row'
    });
    const sidecarOnlyA: DurableWaitBarrierSnapshot = {
      version: MCP_BRIDGE_BARRIERS_SCHEMA_VERSION,
      savedAt: Date.now(),
      barriers: [
        makeSyntheticBarrierRecord({
          key: parentA.key,
          barrierId: 'bar-present',
          callId: 'call-fa03-3a',
          conversationId: convA,
          sessionId: 'sess-fa03-3a',
          slotId: SLOT_A
        })
      ]
    };
    const rawParent = JSON.stringify({ version: 1, calls: [parentA, parentB] }, null, 2);
    const rawSidecar = JSON.stringify(sidecarOnlyA, null, 2);
    const callsPath = stateFilePath(rt.dir, 'mcp-bridge-calls');
    const barriersPath = stateFilePath(rt.dir, MCP_BRIDGE_BARRIERS_STATE);
    await fs.mkdir(path.dirname(callsPath), { recursive: true });
    await fs.writeFile(callsPath, rawParent, 'utf8');
    await fs.writeFile(barriersPath, rawSidecar, 'utf8');

    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, boot1.slot, endpoint);
    endpoint = boot2.endpoint;

    await expect(reconcileOperatorPendingConsumptionsNow()).rejects.toThrow(BarrierCrossFileConflictError);
    expect(getBarrierSidecarStoreHealth()).toMatchObject({
      status: 'malformed',
      healthy: false,
      reason: 'cross_file_missing_or_mismatched_barrier_row'
    });
    expect(await fs.readFile(callsPath, 'utf8')).toBe(rawParent);
    expect(await fs.readFile(barriersPath, 'utf8')).toBe(rawSidecar);
  });

  it('FA-03.4: Mismatched barrierId, duplicate sidecar key/barrierId, and mismatched (sessionId, conversationId, slotId, callId) all fail closed as malformed without pruning', async () => {
    const rt = await initTempRuntime('gf-fa03-4-');
    dir = rt.dir;

    const conv1 = 'fa03000000000041';
    const conv2 = 'fa03000000000042';
    const key1 = mcpCallKey(conv1, 'call-1');
    const key2 = mcpCallKey(conv2, 'call-2');

    const baseRow1 = makeSyntheticBarrierRecord({
      key: key1,
      barrierId: 'bar-1',
      callId: 'call-1',
      conversationId: conv1,
      sessionId: 'sess-1',
      slotId: SLOT_A
    });

    const cases: Array<{
      name: string;
      barriers: DurableWaitBarrierRecord[];
      parents: Map<string, any>;
      expectedReason: string;
    }> = [
      {
        name: 'mismatched_barrierId',
        barriers: [baseRow1],
        parents: new Map([[key1, { key: key1, callId: 'call-1', conversationId: conv1, sessionId: 'sess-1', slotId: SLOT_A, state: 'admitted', barrierId: 'bar-OTHER' }]]),
        expectedReason: 'cross_file_missing_or_mismatched_barrier_row'
      },
      {
        name: 'duplicate_sidecar_key',
        barriers: [baseRow1, { ...baseRow1, barrierId: 'bar-1-dup' }],
        parents: new Map([[key1, { key: key1, callId: 'call-1', conversationId: conv1, sessionId: 'sess-1', slotId: SLOT_A, state: 'admitted', barrierId: 'bar-1' }]]),
        expectedReason: 'cross_file_duplicate_sidecar_key'
      },
      {
        name: 'duplicate_sidecar_barrier_id',
        barriers: [
          baseRow1,
          makeSyntheticBarrierRecord({ key: key2, barrierId: 'bar-1', callId: 'call-2', conversationId: conv2, sessionId: 'sess-2', slotId: SLOT_A })
        ],
        parents: new Map([
          [key1, { key: key1, callId: 'call-1', conversationId: conv1, sessionId: 'sess-1', slotId: SLOT_A, state: 'admitted', barrierId: 'bar-1' }],
          [key2, { key: key2, callId: 'call-2', conversationId: conv2, sessionId: 'sess-2', slotId: SLOT_A, state: 'admitted', barrierId: 'bar-2' }]
        ]),
        expectedReason: 'cross_file_duplicate_sidecar_barrier_id'
      },
      {
        name: 'mismatched_sessionId',
        barriers: [baseRow1],
        parents: new Map([[key1, { key: key1, callId: 'call-1', conversationId: conv1, sessionId: 'sess-WRONG', slotId: SLOT_A, state: 'admitted' }]]),
        expectedReason: 'cross_file_sidecar_identity_mismatch'
      },
      {
        name: 'mismatched_conversationId',
        barriers: [baseRow1],
        parents: new Map([[key1, { key: key1, callId: 'call-1', conversationId: 'ffffffffffffffff', sessionId: 'sess-1', slotId: SLOT_A, state: 'admitted' }]]),
        expectedReason: 'cross_file_sidecar_identity_mismatch'
      },
      {
        name: 'mismatched_slotId',
        barriers: [baseRow1],
        parents: new Map([[key1, { key: key1, callId: 'call-1', conversationId: conv1, sessionId: 'sess-1', slotId: SLOT_B, state: 'admitted' }]]),
        expectedReason: 'cross_file_sidecar_identity_mismatch'
      },
      {
        name: 'mismatched_callId',
        barriers: [baseRow1],
        parents: new Map([[key1, { key: key1, callId: 'call-WRONG', conversationId: conv1, sessionId: 'sess-1', slotId: SLOT_A, state: 'admitted' }]]),
        expectedReason: 'cross_file_sidecar_identity_mismatch'
      }
    ];

    const barriersPath = stateFilePath(rt.dir, MCP_BRIDGE_BARRIERS_STATE);
    for (const tc of cases) {
      const raw = JSON.stringify(
        { version: MCP_BRIDGE_BARRIERS_SCHEMA_VERSION, savedAt: Date.now(), barriers: tc.barriers },
        null,
        2
      );
      await fs.mkdir(path.dirname(barriersPath), { recursive: true });
      await fs.writeFile(barriersPath, raw, 'utf8');

      await expect(reconcileBarriersWithParentLedger(tc.parents)).rejects.toThrow(BarrierCrossFileConflictError);
      expect(getBarrierSidecarStoreHealth()).toMatchObject({
        status: 'malformed',
        healthy: false,
        reason: tc.expectedReason
      });
      // Disk MUST NOT be silently pruned!
      expect(await fs.readFile(barriersPath, 'utf8')).toBe(raw);
    }
  });

  it('FA-03.5: Ordinary report offering (peekOfferableAgentMessages & offerMessagesForCaller) is blocked fail-closed before healthy custody recovery', async () => {
    const rt = await initTempRuntime('gf-fa03-5-');
    dir = rt.dir;
    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;

    const conv = 'fa03000000000051';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'FA-03.5 Offer Gate',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const caller: Caller = { requestId: null, conversationId: conv, sessionId: session.id };
    const spawned = spawnAgents({
      caller,
      workers: [{ label: 'w1', task: 'Produce report', provider: 'chatgpt' }]
    });
    const wConv = 'fa03000000000052';
    expect(bindConversation(spawned.created[0]!.id, wConv, spawned.runId)).toBe(true);
    await finishWorkerCleanly(wConv, spawned.runId, 'RESULT: Report must stay gated until custody healthy');

    // Introduce cross-file conflict (stamped admitted parent, empty sidecar) -> custody stores become malformed!
    const badParent = makeMutatingLedgerRecord({
      conversationId: conv,
      sessionId: session.id,
      callId: 'call-fa03-5-bad',
      agentCommandId: 'cmd-fa03-5',
      authorityGenerationSeq: 1,
      state: 'admitted',
      barrierId: 'bar-missing'
    });
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [badParent] }, { sync: true });
    await writeDurableNow(
      MCP_BRIDGE_BARRIERS_STATE,
      { version: MCP_BRIDGE_BARRIERS_SCHEMA_VERSION, savedAt: Date.now(), barriers: [] },
      { sync: true }
    );

    const savedSwarm = snapshotSwarm();
    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, boot1.slot, endpoint, async () => {
      resetAgentsForTests();
      restoreSwarm(savedSwarm);
    });
    endpoint = boot2.endpoint;

    await expect(reconcileOperatorPendingConsumptionsNow()).rejects.toThrow(BarrierCrossFileConflictError);
    expect(getBarrierSidecarStoreHealth().healthy).toBe(false);
    expect(getParentLedgerStoreHealth().healthy).toBe(false);

    // BOTH ordinary report peeking AND offering MUST fail closed (`[]`)!
    expect(peekOfferableAgentMessages(caller)).toEqual([]);
    expect(offerMessagesForCaller(caller)?.messages ?? []).toEqual([]);
  });

  it('FA-03.6: Legitimate Stage-4 deferred cleanup (completed parent, reconciled, matching identity) prunes cleanly', async () => {
    const rt = await initTempRuntime('gf-fa03-6-');
    dir = rt.dir;

    const convDone = 'fa03000000000061';
    const convLive = 'fa03000000000062';
    const keyDone = mcpCallKey(convDone, 'call-done');
    const keyLive = mcpCallKey(convLive, 'call-live');

    const snapshot: DurableWaitBarrierSnapshot = {
      version: MCP_BRIDGE_BARRIERS_SCHEMA_VERSION,
      savedAt: Date.now(),
      barriers: [
        makeSyntheticBarrierRecord({
          key: keyDone,
          barrierId: 'bar-stage4-done',
          callId: 'call-done',
          conversationId: convDone,
          sessionId: 'sess-done',
          slotId: SLOT_A
        }),
        makeSyntheticBarrierRecord({
          key: keyLive,
          barrierId: 'bar-live-keep',
          callId: 'call-live',
          conversationId: convLive,
          sessionId: 'sess-live',
          slotId: SLOT_A
        })
      ]
    };
    await writeDurableNow(MCP_BRIDGE_BARRIERS_STATE, snapshot, { sync: true });

    const parentMap = new Map<string, any>([
      [
        keyDone,
        {
          key: keyDone,
          callId: 'call-done',
          conversationId: convDone,
          sessionId: 'sess-done',
          slotId: SLOT_A,
          state: 'completed',
          deliveryWitness: { barrierId: 'bar-stage4-done', deliveredReportIds: ['r1'] },
          consumptionReconciliation: { status: 'reconciled' }
        }
      ],
      [
        keyLive,
        {
          key: keyLive,
          callId: 'call-live',
          conversationId: convLive,
          sessionId: 'sess-live',
          slotId: SLOT_A,
          state: 'admitted',
          barrierId: 'bar-live-keep'
        }
      ]
    ]);

    const owned = await reconcileBarriersWithParentLedger(parentMap);
    expect([...owned]).toEqual([keyLive]);
    expect(activeBarrierCount()).toBe(1);
    expect(getBarrierById('bar-stage4-done')).toBeNull();
    expect(getBarrierById('bar-live-keep')?.phase).toBe('result_ready');
    expect(getBarrierSidecarStoreHealth()).toMatchObject({ status: 'loaded_valid', healthy: true });

    const onDisk = await readDurable<DurableWaitBarrierSnapshot>(MCP_BRIDGE_BARRIERS_STATE);
    expect(onDisk?.barriers.map((b) => b.barrierId)).toEqual(['bar-live-keep']);
  });
});

// ============================================================================
// SECTION 4 — FA-04: Invocation Telemetry (9 Production-Path Cases)
// ============================================================================

describe('FA-04: Invocation Telemetry (Production Paths)', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir, endpoint);
    dir = null;
    endpoint = null;
  });

  it('FA-04.1: Out-of-order terminal event A arriving AFTER B becomes active correlates strictly to A via causal userMessageId (not B)', async () => {
    const rt = await initTempRuntime('gf-fa04-1-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fa04000000000001';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'FA-04.1 Out-of-Order Correlation',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    resetTelemetryObserverForTests();

    const primeA = await mintGeminiPrime(boot.base, boot.headers, session.id, conv, 61, {
      text: 'Prompt A unique content',
      messageId: 'u-causal-A'
    });
    const primeB = await mintGeminiPrime(boot.base, boot.headers, session.id, conv, 62, {
      text: 'Prompt B unique content',
      messageId: 'u-causal-B'
    });
    const now = Date.now();

    // First report B's user_message echo, then A's user_message + turn_end arriving OUT OF ORDER AFTER B is active!
    expect(
      (
        await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: conv,
            provider: 'gemini',
            events: [
              { kind: 'user_message', time: now + 10, turnId: 'turn-B', messageId: 'u-causal-B', text: primeB.text, authoredNow: true },
              { kind: 'user_message', time: now + 20, turnId: 'turn-A', messageId: 'u-causal-A', text: primeA.text, authoredNow: true },
              { kind: 'assistant_message', time: now + 30, turnId: 'turn-A', messageId: 'a-causal-A', text: 'Answer A', resolvedModel: 'neon', resolvedEffort: 'high' },
              { kind: 'turn_end', time: now + 40, turnId: 'turn-A', outcome: 'completed', model: 'neon', resolvedEffort: 'high' }
            ]
          },
          boot.headers
        )
      ).status
    ).toBe(200);

    // Then B's terminal event arrives:
    expect(
      (
        await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: conv,
            provider: 'gemini',
            events: [
              { kind: 'assistant_message', time: now + 50, turnId: 'turn-B', messageId: 'a-causal-B', text: 'Answer B', resolvedModel: 'neon', resolvedEffort: 'high' },
              { kind: 'turn_end', time: now + 60, turnId: 'turn-B', outcome: 'completed', model: 'neon', resolvedEffort: 'high' }
            ]
          },
          boot.headers
        )
      ).status
    ).toBe(200);

    const summary = getInvocationLifecycleSummary();
    expect(summary.totalUniqueInvocations).toBe(2);
    expect(summary.byRole.prime).toBe(2);
    expect(summary.byOrigin.manual_turn).toBe(0);

    const invEvents = telemetrySnapshot().events.filter((e): e is TelemetryInvocationEvent => e.kind === 'invocation');
    const lineageA = hashTelemetryId('command', `input:${primeA.inputId}`);
    const lineageB = hashTelemetryId('command', `input:${primeB.inputId}`);
    const turnAHash = hashTelemetryId('turn', 'turn-A');
    const turnBHash = hashTelemetryId('turn', 'turn-B');

    const evA = invEvents.find((e) => e.lineageCommandIdHash === lineageA);
    const evB = invEvents.find((e) => e.lineageCommandIdHash === lineageB);
    expect(evA).toBeTruthy();
    expect(evB).toBeTruthy();
    expect(evA!.canonicalTurnIdHash).toBe(turnAHash);
    expect(evB!.canonicalTurnIdHash).toBe(turnBHash);
    expect(evA!.attemptIdHash).not.toBe(evB!.attemptIdHash);
  });

  it('FA-04.2: Multiple genuine attempts under one command/lineage produce distinct stable invocationAttemptIds sharing lineageCommandId', async () => {
    const rt = await initTempRuntime('gf-fa04-2-');
    dir = rt.dir;
    resetTelemetryObserverForTests();

    await setSecret('openRouterApiKey', 'sk-test-fa04-2');
    await saveConfig({
      ...defaultConfig(),
      roots: [{ name: 'workspace', path: rt.workspaceDir }],
      sessions: { ...defaultConfig().sessions, record: true },
      goal: {
        ...defaultConfig().goal,
        enabled: true,
        mode: 'loop',
        backend: 'api',
        loopBackend: 'api',
        model: 'z-ai/glm-5.3',
        reasoning: 'high'
      }
    });

    const conv = 'fa04000000000002';
    const session = await createSession({ conversationId: conv, provider: 'chatgpt', title: 'FA-04.2 Loop Attempts' });
    await appendEvent(session.id, {
      time: Date.now() - 3_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-loop-1',
      messageId: 'u-loop-1',
      message: { text: 'Keep improving the tests', chars: 24, truncated: false }
    });
    await recordLoopMcpProof(session.id, 't-loop-1');
    await appendEvent(session.id, {
      time: Date.now() - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-loop-1',
      messageId: 'a-loop-1',
      final: true,
      message: { text: 'Finished pass 1.', chars: 17, truncated: false }
    });
    await flushSessions();

    let callNum = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        callNum += 1;
        // Attempt 1 tries to stop -> Loop refuses stop and issues genuine Attempt 2 sharing lineageCommandId!
        const payload =
          callNum === 1
            ? { choices: [{ message: { content: '{"action":"stop","reply":""}' } }] }
            : { choices: [{ message: { content: '{"action":"continue","reply":"Run pass 2 verification."}' } }] };
        return Response.json(payload);
      })
    );

    await setGoalSwitchNow(conv, 'loop', true, true);
    startGoalDraft({ sessionId: session.id, conversationId: conv, turnId: 't-loop-1' });
    await vi.waitFor(() => expect(goalViewFor(conv)?.stage).toBe('ready'), { timeout: 5_000, interval: 25 });

    expect(callNum).toBe(2);
    const judgeEvents = telemetrySnapshot().events.filter(
      (e): e is TelemetryInvocationEvent => e.kind === 'invocation' && e.role === 'goal_judge'
    );
    expect(judgeEvents).toHaveLength(2);
    expect(judgeEvents[0]!.lineageCommandIdHash).toBeTruthy();
    expect(judgeEvents[0]!.lineageCommandIdHash).toBe(judgeEvents[1]!.lineageCommandIdHash);
    expect(judgeEvents[0]!.attemptIdHash).not.toBe(judgeEvents[1]!.attemptIdHash);
    expect(judgeEvents[1]!.isRetry).toBe(true);
    expect(getInvocationLifecycleSummary().byRole.goal_judge).toBe(2);
  });

  it('FA-04.3: Cold restart between dispatch and terminal correlates via durable lineage & passive reconcileTelemetryFromDurableEvents() without double-counting, preserving incompleteObservation', async () => {
    const rt = await initTempRuntime('gf-fa04-3-');
    dir = rt.dir;
    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;
    resetTelemetryObserverForTests();

    const primeConv = 'fa04000000000031';
    const primeSession = await createSession({
      conversationId: primeConv,
      provider: 'gemini',
      title: 'FA-04.3 Restart Prime',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [primeConv]: SLOT_A }
    });
    const spawned = spawnAgents({
      caller: { requestId: null, conversationId: primeConv, sessionId: primeSession.id },
      workers: [{ label: 'w-restart', task: 'Work across restart', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }]
    });
    await persistCriticalSwarmNow();

    const cmd = pendingCommands().find((c) => c.what.includes(spawned.created[0]!.id))!;
    expect(cmd).toBeTruthy();
    const wConv = 'fa04000000000032';
    const wSource = { tab: 63, documentId: 'doc-fa04-3', navigationEpoch: 1 };

    expect((await httpJson(`${boot1.base}/commands/redeem`, 'POST', { id: cmd.id, client: 'ext-fa04-3', provider: 'gemini', geminiWorkerIntent: true, source: wSource }, boot1.headers)).status).toBe(200);
    expect((await httpJson(`${boot1.base}/commands/step`, 'POST', { id: cmd.id, client: 'ext-fa04-3', step: 'gemini-worker-send-intent', source: wSource }, boot1.headers)).status).toBe(200);
    expect((await httpJson(`${boot1.base}/commands/ack`, 'POST', { id: cmd.id, client: 'ext-fa04-3', provider: 'gemini', status: 'sent', conversationId: wConv, source: wSource }, boot1.headers)).status).toBe(200);
    await flushTelemetryObserver();
    expect(getInvocationLifecycleSummary().byRole.gemini_worker).toBe(1);

    // Simulate corrupt/lost telemetry file during restart (gap exists) while durable `commandReceipts` survive:
    const telemetryPath = stateFilePath(rt.dir, TCASE_TELEMETRY_STATE);
    await fs.writeFile(telemetryPath, '{corrupted_json_gap', 'utf8');
    resetTelemetryObserverForTests();
    await restoreTelemetryObserver();
    expect(getTelemetryDurabilityStatus().incompleteObservation).toBe(true);

    // Cold restart keeping durable `commands` + `mcp-bridge-calls`: triggers passive boot reconciliation from `commandReceipts`!
    const savedSwarm = snapshotSwarm();
    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, boot1.slot, endpoint, async () => {
      resetAgentsForTests();
      restoreSwarm(savedSwarm);
    });
    endpoint = boot2.endpoint;
    await reconcileOperatorPendingConsumptionsNow();

    expect(getInvocationLifecycleSummary().byRole.gemini_worker).toBe(1);
    expect(getTelemetryDurabilityStatus().incompleteObservation).toBe(true);

    // Re-running `reconcileTelemetryFromDurableEvents` with the exact same durable lineage MUST skip duplicate (0 double-count)
    // and MUST preserve `incompleteObservation === true`!
    const repeat = reconcileTelemetryFromDurableEvents(
      [
        {
          role: 'gemini_worker',
          provider: 'gemini',
          state: 'terminal',
          scopeId: `cmd:${cmd.id}`,
          conversationId: wConv,
          workerId: spawned.created[0]!.id,
          invocationAttemptId: `cmd:${cmd.id}:attempt-1`,
          lineageCommandId: `cmd:${cmd.id}`,
          canonicalTurnId: 'turn-after-restart-1',
          observedAt: Date.now()
        }
      ],
      Date.now(),
      { markIncompleteGap: true, incompleteReason: 'reconciled_after_restart_gap' }
    );
    expect(repeat.reconciled).toBe(1); // Monotonic accepted -> terminal upgrade on the SAME dedup key
    expect(getInvocationLifecycleSummary().byRole.gemini_worker).toBe(1);
    expect(getInvocationLifecycleSummary().totalUniqueInvocations).toBe(1);

    // Exact replay after terminal is skipped with 0 double-count:
    const replay = reconcileTelemetryFromDurableEvents([
      {
        role: 'gemini_worker',
        provider: 'gemini',
        state: 'terminal',
        scopeId: `cmd:${cmd.id}`,
        conversationId: wConv,
        workerId: spawned.created[0]!.id,
        invocationAttemptId: `cmd:${cmd.id}:attempt-1`,
        lineageCommandId: `cmd:${cmd.id}`,
        canonicalTurnId: 'turn-after-restart-1',
        observedAt: Date.now()
      }
    ]);
    expect(replay.reconciled).toBe(0);
    expect(replay.skippedDuplicates).toBe(1);
    expect(getInvocationLifecycleSummary().byRole.gemini_worker).toBe(1);
    expect(getTelemetryDurabilityStatus().incompleteObservation).toBe(true);
  });

  it('FA-04.4: /input/claim & /commands/redeem without Send (state: claimed) produce 0 provider invocations, and pre-send fail emits claimed_without_send with 0 invocations', async () => {
    const rt = await initTempRuntime('gf-fa04-4-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;
    resetTelemetryObserverForTests();

    // (a) Prime `/input/claim` without Send -> `claimed` (0 invocations), then `/input/fail` -> `claimed_without_send` (0 invocations):
    const conv = 'fa04000000000041';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'FA-04.4 Claim Only',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const inputId = randomUUID();
    const source = { tab: 64, documentId: 'doc-fa04-4', navigationEpoch: 1 };
    const owner = `${source.tab}:${source.documentId}:0`;
    await enqueueInput({
      id: inputId,
      sessionId: session.id,
      provider: 'gemini',
      text: 'Claim without sending',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'neon',
      reasoningEffort: 'high'
    });
    expect(
      (
        await httpJson(
          `${boot.base}/input/claim`,
          'POST',
          { id: inputId, owner, conversationId: conv, requiresAuthorization: true, provider: 'gemini', source },
          boot.headers
        )
      ).status
    ).toBe(200);

    const afterClaim = getInvocationLifecycleSummary();
    expect(afterClaim.claimedCount).toBe(1);
    expect(afterClaim.totalUniqueInvocations).toBe(0);
    expect(afterClaim.byRole.prime).toBe(0);

    expect(
      (
        await httpJson(
          `${boot.base}/input/fail`,
          'POST',
          { id: inputId, owner, provider: 'gemini', error: 'Model picker failed before Send', detail: 'model-unconfirmed' },
          boot.headers
        )
      ).status
    ).toBe(200);
    const afterInputFail = getInvocationLifecycleSummary();
    expect(afterInputFail.totalUniqueInvocations).toBe(0);
    expect(afterInputFail.byRole.prime).toBe(0);
    expect(afterInputFail.decisionCounts.claimed_without_send).toBe(1);

    // (b) Sleeping Gemini worker revival `/commands/redeem` without Send -> `claimed` (0 invocations), then pre-send failed `/commands/ack` -> `claimed_without_send` (0 invocations):
    const caller: Caller = { requestId: null, conversationId: conv, sessionId: session.id };
    const spawned = spawnAgents({
      caller,
      workers: [{ label: 'w-revive', task: 'Sleep then revive', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }]
    });
    const wId = spawned.created[0]!.id;
    const wConv = 'fa04000000000042';
    expect(bindConversation(wId, wConv, spawned.runId)).toBe(true);
    await finishWorkerCleanly(wConv, spawned.runId, 'RESULT: Initial pass complete');
    const wSession = await createSession({
      conversationId: wConv,
      provider: 'gemini',
      title: 'FA-04.4 Sleeping Worker',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [wConv]: SLOT_A }
    });
    expect(wSession.id).toBeTruthy();

    const stagedMsg = stageMessages(caller, [{ to: wId, text: 'Follow-up after sleep' }]);
    stagedMsg.commit();
    const revivals = requestWorkerRevivals([wId], spawned.runId);
    expect(revivals).toBeGreaterThanOrEqual(1);
    await persistCriticalSwarmNow();

    // Let bridge queue the revival command:
    await vi.waitFor(() => expect(pendingCommands().some((c) => c.what.includes('revive') || c.what.includes(wId))).toBe(true), {
      timeout: 3_000,
      interval: 25
    });
    const revCmd = pendingCommands().find((c) => c.what.includes(wId) && c.what.includes('revive')) ?? pendingCommands().at(-1)!;
    const revSource = { tab: 65, documentId: 'doc-fa04-4-rev', navigationEpoch: 1 };

    const redeemRes = await httpJson(
      `${boot.base}/commands/redeem`,
      'POST',
      { id: revCmd.id, client: 'ext-fa04-4-rev', provider: 'gemini', geminiRevivalIntent: true, source: revSource },
      boot.headers
    );
    expect(redeemRes.status).toBe(200);
    expect(getInvocationLifecycleSummary().totalUniqueInvocations).toBe(0);
    expect(getInvocationLifecycleSummary().byRole.gemini_worker).toBe(0);

    const failRevRes = await httpJson(
      `${boot.base}/commands/ack`,
      'POST',
      {
        id: revCmd.id,
        client: 'ext-fa04-4-rev',
        provider: 'gemini',
        status: 'failed',
        error: 'Composer closed before Send',
        conversationId: wConv,
        source: revSource
      },
      boot.headers
    );
    expect(failRevRes.body).toMatchObject({ ok: true, committed: false });
    expect(failRevRes.status).toBe(200);
    const finalSummary = getInvocationLifecycleSummary();
    expect(finalSummary.totalUniqueInvocations).toBe(0);
    expect(finalSummary.byRole.gemini_worker).toBe(0);
    expect(finalSummary.decisionCounts.claimed_without_send).toBe(2);
  });

  it('FA-04.5: Ambiguous post-click Send (state: send_intent / unknown) is counted as 1 uncertain attempt (NEVER 0)', async () => {
    const rt = await initTempRuntime('gf-fa04-5-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;
    resetTelemetryObserverForTests();

    const conv = 'fa04000000000051';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'FA-04.5 Send Intent',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    await saveConfig({
      ...defaultConfig(),
      roots: [{ name: 'workspace', path: rt.workspaceDir }],
      sessions: { ...defaultConfig().sessions, record: true },
      goal: { ...defaultConfig().goal, enabled: true, mode: 'goal', backend: 'templates', model: 'gpt-6-thinking', reasoning: 'high' }
    });
    await appendEvent(session.id, {
      time: Date.now() - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-fa04-5',
      messageId: 'u-fa04-5',
      message: { text: 'Do task', chars: 7, truncated: false }
    });
    await appendEvent(session.id, {
      time: Date.now() - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-fa04-5',
      messageId: 'a-fa04-5',
      final: true,
      message: { text: 'Step 1 complete.\n[[COS_GOAL:CONTINUE]]', chars: 38, truncated: false }
    });
    await flushSessions();

    const draft = startGoalDraft({ sessionId: session.id, conversationId: conv, turnId: 't-fa04-5' });
    await vi.waitFor(() => expect(goalViewFor(conv)?.stage).toBe('ready'), { timeout: 5_000, interval: 20 });

    const source = { tab: 66, documentId: 'doc-fa04-5', navigationEpoch: 1 };
    const intentRes = await httpJson(
      `${boot.base}/goal/intent`,
      'POST',
      {
        conversationId: conv,
        token: draft.token,
        sendAttemptId: 'goal-att-fa04-5',
        provider: 'gemini',
        source,
        priorRowAnchorId: 'a-fa04-5'
      },
      boot.headers
    );
    expect(intentRes.status).toBe(200);
    expect(intentRes.body.authorized).toBe(true);

    // Immediately after durable pre-click `send_intent` (without any accepted ACK): MUST count as 1 uncertain attempt!
    const afterIntent = getInvocationLifecycleSummary();
    expect(afterIntent.totalUniqueInvocations).toBe(1);
    expect(afterIntent.byRole.prime).toBe(1);
    expect(afterIntent.byState.send_intent).toBe(1);

    // Advancing the same attempt to `unknown` after ambiguous post-click outcome MUST stay 1 (NEVER 0 and NEVER 2)!
    recordInvocationLifecycle({
      role: 'prime',
      provider: 'gemini',
      state: 'unknown',
      scopeId: conv,
      conversationId: conv,
      sessionId: session.id,
      invocationAttemptId: 'goal-send:goal-att-fa04-5',
      lineageCommandId: `goal:${draft.turnId}`,
      slotId: SLOT_A
    });
    const afterUnknown = getInvocationLifecycleSummary();
    expect(afterUnknown.totalUniqueInvocations).toBe(1);
    expect(afterUnknown.byRole.prime).toBe(1);
    expect(afterUnknown.byState.unknown).toBe(1);
  });

  it('FA-04.6: Pre-dispatch rejections (goal_browser_busy & goal_browser_send_unconfirmed) emit goal_pre_dispatch_rejected with 0 new invocations AND preserve earlier helper unknown attempt', async () => {
    const rt = await initTempRuntime('gf-fa04-6-');
    dir = rt.dir;
    resetTelemetryObserverForTests();

    await saveConfig({
      ...defaultConfig(),
      roots: [{ name: 'workspace', path: rt.workspaceDir }],
      sessions: { ...defaultConfig().sessions, record: true },
      goal: {
        ...defaultConfig().goal,
        enabled: true,
        mode: 'goal',
        backend: 'chatgpt',
        model: 'gpt-6-thinking',
        reasoning: 'high'
      }
    });

    const conv1 = 'fa04000000000061';
    const conv2 = 'fa04000000000062';
    const session = await createSession({ conversationId: conv1, provider: 'chatgpt', title: 'FA-04.6 Helper Session' });
    await appendEvent(session.id, {
      time: Date.now() - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-fa04-6',
      messageId: 'u-fa04-6',
      message: { text: 'Complete feature X', chars: 18, truncated: false }
    });
    await appendEvent(session.id, {
      time: Date.now() - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-fa04-6',
      messageId: 'a-fa04-6',
      final: true,
      message: { text: 'Implemented first module, next module remaining.', chars: 48, truncated: false }
    });
    await flushSessions();

    // 1. Start Draft #1 -> queues browser helper decision and claim it (before Send):
    startGoalDraft({ sessionId: session.id, conversationId: conv1, turnId: 't-fa04-6' });
    await vi.waitFor(
      async () => expect((await listInputs()).some((r) => r.purpose === 'decision' && r.decisionSourceSessionId === session.id)).toBe(true),
      { timeout: 5_000, interval: 20 }
    );
    const helperRow1 = (await listInputs()).find((r) => r.purpose === 'decision' && r.decisionSourceSessionId === session.id)!;
    expect(await claimBrowserInput(helperRow1.id, 'owner-fa04-6', null, false)).not.toBeNull();
    expect(getInvocationLifecycleSummary().totalUniqueInvocations).toBe(0);

    // 2. While helper #1 is active (`state: 'browser'`), Draft #2 on the SAME source session hits `goal_browser_busy`!
    startGoalDraft({ sessionId: session.id, conversationId: conv2, turnId: 't-fa04-6-busy' });
    await vi.waitFor(() => expect(goalViewFor(conv2)?.stage).toBe('failed'), { timeout: 5_000, interval: 20 });

    const busySnap = telemetrySnapshot();
    expect(
      busySnap.orchestrationDecisions.some(
        (d) => d.decisionKind === 'goal_pre_dispatch_rejected' && d.reasonCode === 'goal_browser_busy'
      )
    ).toBe(true);
    expect(getInvocationLifecycleSummary().totalUniqueInvocations).toBe(0);

    // 3. User cancels claimed helper #1 without send receipt -> helper #1 emits uncertain `'unknown'` (count = 1):
    expect(await cancelInput(helperRow1.id)).toBe(true);
    await vi.waitFor(() => expect(goalViewFor(conv1)?.stage).toBe('failed'), { timeout: 5_000, interval: 20 });
    expect(getInvocationLifecycleSummary().totalUniqueInvocations).toBe(1);
    expect(getInvocationLifecycleSummary().byRole.goal_judge).toBe(1);
    expect(getInvocationLifecycleSummary().byState.unknown).toBe(1);

    // 4. Draft #3 on same source session hits `goal_browser_send_unconfirmed` -> emits `goal_pre_dispatch_rejected`,
    //    adds 0 new invocations, AND preserves helper #1's uncertain `'unknown'` attempt!
    startGoalDraft({ sessionId: session.id, conversationId: conv1, turnId: 't-fa04-6-unconfirmed' });
    await vi.waitFor(() => expect(goalViewFor(conv1)?.stage).toBe('failed'), { timeout: 5_000, interval: 20 });

    const finalSnap = telemetrySnapshot();
    expect(
      finalSnap.orchestrationDecisions.some(
        (d) => d.decisionKind === 'goal_pre_dispatch_rejected' && d.reasonCode === 'goal_browser_send_unconfirmed'
      )
    ).toBe(true);
    const finalSummary = getInvocationLifecycleSummary();
    expect(finalSummary.totalUniqueInvocations).toBe(1);
    expect(finalSummary.byRole.goal_judge).toBe(1);
    expect(finalSummary.byState.unknown).toBe(1);
  });

  it('FA-04.7: Reviewer cancelled while still queued emits reviewer_cancelled_while_queued with 0 provider invocations', async () => {
    const rt = await initTempRuntime('gf-fa04-7-');
    dir = rt.dir;
    resetTelemetryObserverForTests();

    const conv = 'fa04000000000071';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'FA-04.7 Queued Reviewer Cancel',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    let clock = Date.now();
    let reviewerState: 'none' | 'active' | 'failed' = 'none';

    const deps: StepReviewDeps = {
      settings: () => ({ reviewerModel: 'neon', workersOn: true, profileId: 'default' }),
      mode: () => 'goal',
      objective: () => 'Check queued cancellation',
      facts: async () => ({
        files: [{ path: 'src/a.ts', state: 'edited', added: 2, removed: 0, approximate: false, edits: 1, diff: '+ok', unavailable: null }],
        more: 0,
        step: 'Step 1',
        firstRequest: 'Request 1',
        chatModel: 'neon'
      }),
      offered: () => [{ id: 'neon', name: 'neon', efforts: ['high'], supportsReasoning: true, pro: false } as any],
      reviewer: () =>
        reviewerState === 'none'
          ? null
          : ({ id: 'worker-rev-q', role: 'worker', provider: 'gemini', state: reviewerState, reviewer: true } as any),
      spawn: async () => {
        reviewerState = 'active';
        return 'worker-rev-q';
      },
      wake: async () => undefined,
      cancel: async () => undefined,
      now: () => (clock += 200),
      wait: async () => undefined,
      provider: () => 'gemini'
    };

    expect(await startStepReview({ conversationId: conv, sessionId: session.id, turnId: 't-rev-q' }, deps)).toBe('asked');
    expect(getInvocationLifecycleSummary()).toMatchObject({
      queuedCount: 1,
      totalUniqueInvocations: 0,
      byRole: { reviewer: 0 }
    });

    // Reviewer fails/cancels while still queued (before `observeReviewerAccepted` ever runs):
    reviewerState = 'failed';
    expect(reviewForDraft(conv, 't-rev-q', deps)).toEqual({ unavailable: true });

    const summary = getInvocationLifecycleSummary();
    expect(summary.totalUniqueInvocations).toBe(0);
    expect(summary.byRole.reviewer).toBe(0);
    expect(summary.decisionCounts.reviewer_cancelled_while_queued).toBe(1);
  });

  it('FA-04.8: Cross-slot and ChatGPT reviewer attribution NEVER inherits Prime Gemini sessionSlotId and uses actual reviewer provider/slot/command/generation', async () => {
    const rt = await initTempRuntime('gf-fa04-8-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir, { enrollSecondSlot: true });
    endpoint = boot.endpoint;
    const now = Date.now();

    function makeDeps(provider: 'gemini' | 'chatgpt', modelId: string): StepReviewDeps {
      let clock = now;
      return {
        settings: () => ({ reviewerModel: modelId, workersOn: true, profileId: 'default' }),
        mode: () => 'goal',
        objective: () => `Cross-slot audit (${provider})`,
        facts: async () => ({
          files: [{ path: 'src/x.ts', state: 'edited', added: 1, removed: 0, approximate: false, edits: 1, diff: '+x', unavailable: null }],
          more: 0,
          step: 'Step X',
          firstRequest: 'Req X',
          chatModel: 'neon'
        }),
        offered: () => [{ id: modelId, name: modelId, efforts: ['high', 'xhigh'], supportsReasoning: true, pro: false } as any],
        reviewer: (conversationId) => reviewerFor(conversationId),
        spawn: async (caller, brief, model) => {
          const res = spawnAgents({
            caller,
            workers: [
              {
                label: `Reviewer-${provider}`,
                task: brief,
                provider,
                model: model ?? modelId,
                reasoning_effort: provider === 'gemini' ? 'high' : 'xhigh',
                reviewer: true
              }
            ]
          });
          return res.created[0]!.id;
        },
        wake: async () => undefined,
        cancel: async () => undefined,
        now: () => (clock += 200),
        wait: async () => undefined,
        provider: () => provider
      };
    }

    // (a) ChatGPT reviewer reviewing a Gemini Prime on SLOT_A -> provider:'chatgpt', slotIdHash MUST be undefined (NOT SLOT_A)!
    const primeConvGpt = 'fa04000000000081';
    const primeSessGpt = await createSession({
      conversationId: primeConvGpt,
      provider: 'gemini',
      title: 'FA-04.8 Gemini Prime (Slot A) + ChatGPT Reviewer',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [primeConvGpt]: SLOT_A }
    });
    resetTelemetryObserverForTests();
    expect(
      await startStepReview({ conversationId: primeConvGpt, sessionId: primeSessGpt.id, turnId: 't-rev-gpt' }, makeDeps('chatgpt', 'gpt-6-thinking'))
    ).toBe('asked');
    const gptReviewer = reviewerFor(primeConvGpt)!;
    const gptCmd = pendingCommands().find((c) => c.what.includes(gptReviewer.id))!;
    const gptWorkerConv = 'fa04000000000082';
    const chatgptHeaders = makeChatgptHeaders(boot.bridgeToken, boot.slot.browserId);

    expect((await httpJson(`${boot.base}/commands/redeem`, 'POST', { id: gptCmd.id, client: 'ext-gpt-rev', provider: 'chatgpt' }, chatgptHeaders)).status).toBe(200);
    expect((await httpJson(`${boot.base}/commands/ack`, 'POST', { id: gptCmd.id, client: 'ext-gpt-rev', provider: 'chatgpt', status: 'sent', conversationId: gptWorkerConv }, chatgptHeaders)).status).toBe(200);
    expect(
      (
        await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: gptWorkerConv,
            provider: 'chatgpt',
            events: [
              { kind: 'user_message', time: now + 100, turnId: 't-gpt-rev-1', messageId: 'u-gpt-rev-1', text: 'Review' },
              { kind: 'assistant_message', time: now + 200, turnId: 't-gpt-rev-1', messageId: 'a-gpt-rev-1', text: 'RESULT: LGTM', resolvedModel: 'gpt-6-thinking', resolvedEffort: 'xhigh' },
              { kind: 'turn_end', time: now + 300, turnId: 't-gpt-rev-1', outcome: 'completed', model: 'gpt-6-thinking', resolvedEffort: 'xhigh' }
            ]
          },
          chatgptHeaders
        )
      ).status
    ).toBe(200);

    const gptRevEvents = telemetrySnapshot().events.filter((e): e is TelemetryInvocationEvent => e.kind === 'invocation' && e.role === 'reviewer');
    expect(gptRevEvents).toHaveLength(1);
    expect(gptRevEvents[0]!.provider).toBe('chatgpt');
    expect(gptRevEvents[0]!.slotIdHash).toBeUndefined();
    expect(gptRevEvents[0]!.slotIdHash).not.toBe(hashTelemetryId('slot', SLOT_A));

    // (b) Gemini reviewer running on SLOT_B reviewing Gemini Prime on SLOT_A -> slotIdHash MUST be SLOT_B (NEVER SLOT_A)!
    const primeConvCross = 'fa04000000000083';
    const primeSessCross = await createSession({
      conversationId: primeConvCross,
      provider: 'gemini',
      title: 'FA-04.8 Gemini Prime (Slot A) + Gemini Reviewer (Slot B)',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [primeConvCross]: SLOT_A }
    });
    resetTelemetryObserverForTests();
    // Select Slot B for the Gemini reviewer worker execution:
    mainGeminiBrowserOwner.selectSlot(SLOT_B);
    expect(
      await startStepReview({ conversationId: primeConvCross, sessionId: primeSessCross.id, turnId: 't-rev-slotb' }, makeDeps('gemini', 'neon'))
    ).toBe('asked');
    const slotBReviewer = reviewerFor(primeConvCross)!;
    const slotBCmd = pendingCommands().find((c) => c.what.includes(slotBReviewer.id))!;
    const slotBWorkerConv = 'fa04000000000084';
    const slotBSource = { tab: 68, documentId: 'doc-rev-slotb', navigationEpoch: 1 };

    expect((await httpJson(`${boot.base}/commands/redeem`, 'POST', { id: slotBCmd.id, client: 'ext-slotb-rev', provider: 'gemini', geminiWorkerIntent: true, source: slotBSource }, boot.headersB!)).status).toBe(200);
    expect((await httpJson(`${boot.base}/commands/step`, 'POST', { id: slotBCmd.id, client: 'ext-slotb-rev', step: 'gemini-worker-send-intent', source: slotBSource }, boot.headersB!)).status).toBe(200);
    expect((await httpJson(`${boot.base}/commands/ack`, 'POST', { id: slotBCmd.id, client: 'ext-slotb-rev', provider: 'gemini', status: 'sent', conversationId: slotBWorkerConv, source: slotBSource }, boot.headersB!)).status).toBe(200);
    expect(
      (
        await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: slotBWorkerConv,
            provider: 'gemini',
            events: [
              { kind: 'user_message', time: now + 400, turnId: 't-slotb-rev-1', messageId: 'u-slotb-rev-1', text: 'Review on Slot B' },
              { kind: 'assistant_message', time: now + 500, turnId: 't-slotb-rev-1', messageId: 'a-slotb-rev-1', text: 'RESULT: Approved on Slot B', resolvedModel: 'neon', resolvedEffort: 'high' },
              { kind: 'turn_end', time: now + 600, turnId: 't-slotb-rev-1', outcome: 'completed', model: 'neon', resolvedEffort: 'high' }
            ]
          },
          boot.headersB!
        )
      ).status
    ).toBe(200);

    const slotBRevEvents = telemetrySnapshot().events.filter((e): e is TelemetryInvocationEvent => e.kind === 'invocation' && e.role === 'reviewer');
    expect(slotBRevEvents).toHaveLength(1);
    expect(slotBRevEvents[0]!.provider).toBe('gemini');
    expect(slotBRevEvents[0]!.slotIdHash).toBe(hashTelemetryId('slot', SLOT_B));
    expect(slotBRevEvents[0]!.slotIdHash).not.toBe(hashTelemetryId('slot', SLOT_A));
    expect(slotBRevEvents[0]!.lineageCommandIdHash).toBe(hashTelemetryId('command', slotBCmd.id));
  });

  it('FA-04.9: authoredNow: true without acceptedUserMessageId or unique promptSha256 proof is NOT absorbed as app echo', async () => {
    const rt = await initTempRuntime('gf-fa04-9-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;
    resetTelemetryObserverForTests();

    const conv = 'fa04000000000091';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'FA-04.9 Non-Echo AuthoredNow',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });

    // (a) Single unsettled Prime `send_intent` (NO acceptedUserMessageId) + `authoredNow: true` with non-matching text
    //     -> MUST NOT be absorbed as app echo!
    const appInputId = randomUUID();
    const appSource = { tab: 70, documentId: 'doc-fa04-9-0', navigationEpoch: 1 };
    const appOwner = `${appSource.tab}:${appSource.documentId}:0`;
    await enqueueInput({
      id: appInputId,
      sessionId: session.id,
      provider: 'gemini',
      text: 'App prompt text ALPHA',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'neon',
      reasoningEffort: 'high'
    });
    expect((await httpJson(`${boot.base}/input/claim`, 'POST', { id: appInputId, owner: appOwner, conversationId: conv, requiresAuthorization: true, provider: 'gemini', source: appSource }, boot.headers)).status).toBe(200);
    expect((await httpJson(`${boot.base}/input/claim`, 'POST', { id: appInputId, owner: appOwner, conversationId: conv, authorize: true }, boot.headers)).body).toEqual({ ok: true });

    const now = Date.now();
    // Send `authoredNow: true` with DIFFERENT text and NO matching `acceptedUserMessageId`:
    // MUST NOT be blindly absorbed as an app echo!
    expect(
      (
        await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: conv,
            provider: 'gemini',
            events: [
              { kind: 'user_message', time: now + 10, turnId: 't-non-echo-1', messageId: 'u-manual-unproven', text: 'Distinct human manual prompt', authoredNow: true },
              { kind: 'assistant_message', time: now + 20, turnId: 't-non-echo-1', messageId: 'a-non-echo-1', text: 'Manual reply', resolvedModel: 'neon', resolvedEffort: 'high' },
              { kind: 'turn_end', time: now + 30, turnId: 't-non-echo-1', outcome: 'completed', model: 'neon', resolvedEffort: 'high' }
            ]
          },
          boot.headers
        )
      ).status
    ).toBe(200);

    const summaryAfterSingle = getInvocationLifecycleSummary();
    expect(summaryAfterSingle.byOrigin.manual_turn).toBe(1);
    expect(summaryAfterSingle.byOrigin.app_dispatch).toBe(1);
    expect(summaryAfterSingle.totalUniqueInvocations).toBe(2);

    // (b) Two competing unsettled attempts on the SAME conversation sharing IDENTICAL `promptSha256`
    //     (Prime input `send_intent` + Goal `send_intent` with same normalized reply text) without `acceptedUserMessageId`:
    //     `promptSha256` is NOT unique across candidates -> `authoredNow: true` MUST NOT be absorbed as app echo!
    const convDup = 'fa04000000000092';
    const sessDup = await createSession({
      conversationId: convDup,
      provider: 'gemini',
      title: 'FA-04.9 Non-Unique PromptSha256',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convDup]: SLOT_A }
    });
    await saveConfig({
      ...defaultConfig(),
      roots: [{ name: 'workspace', path: rt.workspaceDir }],
      sessions: { ...defaultConfig().sessions, record: true },
      goal: { ...defaultConfig().goal, enabled: true, mode: 'goal', backend: 'templates', model: 'gpt-6-thinking', reasoning: 'high' }
    });
    await appendEvent(sessDup.id, {
      time: now - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-dup-0',
      messageId: 'u-dup-0',
      message: { text: 'Continue work', chars: 13, truncated: false }
    });
    await appendEvent(sessDup.id, {
      time: now - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-dup-0',
      messageId: 'a-dup-0',
      final: true,
      message: { text: 'Ready for next step.\n[[COS_GOAL:CONTINUE]]', chars: 42, truncated: false }
    });
    await flushSessions();

    resetTelemetryObserverForTests();
    const gDraft = startGoalDraft({ sessionId: sessDup.id, conversationId: convDup, turnId: 't-dup-0' });
    await vi.waitFor(() => expect(goalViewFor(convDup)?.stage).toBe('ready'), { timeout: 5_000, interval: 20 });
    const goalReplyText = goalViewFor(convDup)!.reply!;
    expect(goalReplyText.length).toBeGreaterThan(0);

    // 1st unsettled attempt: Goal `send_intent` (holds normalized hash of `goalReplyText`)
    expect(
      (
        await httpJson(
          `${boot.base}/goal/intent`,
          'POST',
          {
            conversationId: convDup,
            token: gDraft.token,
            sendAttemptId: 'goal-att-dup-sha',
            provider: 'gemini',
            source: { tab: 71, documentId: 'doc-fa04-9-goal', navigationEpoch: 1 },
            priorRowAnchorId: 'a-dup-0'
          },
          boot.headers
        )
      ).status
    ).toBe(200);

    // 2nd unsettled attempt: Prime input `send_intent` with IDENTICAL `goalReplyText`
    const dupInputId = randomUUID();
    const dupSource = { tab: 72, documentId: 'doc-fa04-9-input', navigationEpoch: 1 };
    const dupOwner = `${dupSource.tab}:${dupSource.documentId}:0`;
    await enqueueInput({
      id: dupInputId,
      sessionId: sessDup.id,
      provider: 'gemini',
      text: goalReplyText,
      mode: 'auto',
      dueAt: Date.now(),
      model: 'neon',
      reasoningEffort: 'high'
    });
    expect((await httpJson(`${boot.base}/input/claim`, 'POST', { id: dupInputId, owner: dupOwner, conversationId: convDup, requiresAuthorization: true, provider: 'gemini', source: dupSource }, boot.headers)).status).toBe(200);
    expect((await httpJson(`${boot.base}/input/claim`, 'POST', { id: dupInputId, owner: dupOwner, conversationId: convDup, authorize: true }, boot.headers)).body).toEqual({ ok: true });

    // `authoredNow: true` carrying `goalReplyText` without `acceptedUserMessageId` matches 2 competing candidates (non-unique!) -> NOT absorbed!
    expect(
      (
        await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: convDup,
            provider: 'gemini',
            events: [
              { kind: 'user_message', time: now + 50, turnId: 't-non-unique-1', messageId: 'u-non-unique-1', text: goalReplyText, authoredNow: true },
              { kind: 'assistant_message', time: now + 60, turnId: 't-non-unique-1', messageId: 'a-non-unique-1', text: 'Reply', resolvedModel: 'neon', resolvedEffort: 'high' },
              { kind: 'turn_end', time: now + 70, turnId: 't-non-unique-1', outcome: 'completed', model: 'neon', resolvedEffort: 'high' }
            ]
          },
          boot.headers
        )
      ).status
    ).toBe(200);

    const summary = getInvocationLifecycleSummary();
    expect(summary.byOrigin.manual_turn).toBe(1);
    expect(summary.byOrigin.app_dispatch).toBe(2);
    expect(summary.totalUniqueInvocations).toBe(3);
  });
});

// ============================================================================
// SECTION 5 — FA-05: Exact Delivery Revision & Post-Send DOM Receipt
// ============================================================================

describe('FA-05: Exact Delivery Revision & Post-Send DOM Receipt', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir, endpoint);
    dir = null;
    endpoint = null;
  });

  it('FA-05.1: Production /mcp-bridge/barrier/delivery-intent rejects missing and mismatched resultRevision with 409', async () => {
    const rt = await initTempRuntime('gf-fa05-1-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fa05000000000001';
    const b = await createReadyBarrier(boot.base, boot.headers, conv, 81, 'a-fa05-1');
    const claim = await httpJson(
      `${boot.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId: b.barrierId, conversationId: conv, source: b.prime.source },
      boot.headers
    );
    expect(claim.status).toBe(200);
    const payloadText = claim.body.canonicalDeliveryText as string;
    const realRev = claim.body.resultRevision as string;
    expect(realRev).toBeTruthy();

    // Missing resultRevision -> 409
    const missingRev = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId: b.barrierId,
        conversationId: conv,
        deliveryAttemptId: 'att-fa05-missing-rev',
        payloadText,
        priorRowAnchorId: 'a-fa05-1',
        observedPriorAssistantId: 'a-fa05-1',
        source: b.prime.source
      },
      boot.headers
    );
    expect(missingRev.status).toBe(409);
    expect(missingRev.body).toMatchObject({ authorized: false, error: 'missing_result_revision' });
    expect(getBarrierById(b.barrierId)?.phase).toBe('result_ready');

    // Mismatched resultRevision -> 409
    const wrongRev = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId: b.barrierId,
        conversationId: conv,
        deliveryAttemptId: 'att-fa05-wrong-rev',
        payloadText,
        resultRevision: `${realRev}-WRONG`,
        priorRowAnchorId: 'a-fa05-1',
        observedPriorAssistantId: 'a-fa05-1',
        source: b.prime.source
      },
      boot.headers
    );
    expect(wrongRev.status).toBe(409);
    expect(wrongRev.body).toMatchObject({ authorized: false, error: 'result_revision_mismatch' });
    expect(getBarrierById(b.barrierId)?.phase).toBe('result_ready');
  });

  it('FA-05.2: Production /mcp-bridge/barrier/delivery-ack rejects missing and mismatched resultRevision -> delivery_unknown, 0 reports consumed', async () => {
    const rt = await initTempRuntime('gf-fa05-2-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    // (a) Missing resultRevision on delivery-ack -> 409 result_revision_missing -> delivery_unknown, 0 consumed:
    const convA = 'fa05000000000021';
    const bA = await createReadyBarrier(boot.base, boot.headers, convA, 82, 'a-fa05-2a');
    const claimA = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: bA.barrierId, conversationId: convA, source: bA.prime.source }, boot.headers);
    const payloadA = claimA.body.canonicalDeliveryText as string;
    const revA = claimA.body.resultRevision as string;
    expect(
      (
        await httpJson(
          `${boot.base}/mcp-bridge/barrier/delivery-intent`,
          'POST',
          {
            barrierId: bA.barrierId,
            conversationId: convA,
            deliveryAttemptId: 'att-fa05-2a',
            payloadText: payloadA,
            resultRevision: revA,
            priorRowAnchorId: 'a-fa05-2a',
            observedPriorAssistantId: 'a-fa05-2a',
            source: bA.prime.source
          },
          boot.headers
        )
      ).status
    ).toBe(200);

    const ackMissingRev = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId: bA.barrierId,
        conversationId: convA,
        deliveryAttemptId: 'att-fa05-2a',
        sent: true,
        acceptedUserMessageId: 'u-fa05-2a',
        observedPayloadSha256: canonicalBarrierPayloadSha256(payloadA),
        observedPriorAssistantId: 'a-fa05-2a',
        observedPriorUserRowId: 'a-fa05-2a',
        source: bA.prime.source
      },
      boot.headers
    );
    expect(ackMissingRev.status).toBe(409);
    expect(ackMissingRev.body).toMatchObject({ ok: false, error: 'result_revision_missing' });
    expect(getBarrierById(bA.barrierId)?.phase).toBe('delivery_unknown');

    // (b) Mismatched resultRevision on delivery-ack -> 409 result_revision_mismatch -> delivery_unknown, 0 consumed:
    const convB = 'fa05000000000022';
    const bB = await createReadyBarrier(boot.base, boot.headers, convB, 83, 'a-fa05-2b');
    const claimB = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: bB.barrierId, conversationId: convB, source: bB.prime.source }, boot.headers);
    const payloadB = claimB.body.canonicalDeliveryText as string;
    const revB = claimB.body.resultRevision as string;
    expect(
      (
        await httpJson(
          `${boot.base}/mcp-bridge/barrier/delivery-intent`,
          'POST',
          {
            barrierId: bB.barrierId,
            conversationId: convB,
            deliveryAttemptId: 'att-fa05-2b',
            payloadText: payloadB,
            resultRevision: revB,
            priorRowAnchorId: 'a-fa05-2b',
            observedPriorAssistantId: 'a-fa05-2b',
            source: bB.prime.source
          },
          boot.headers
        )
      ).status
    ).toBe(200);

    const ackWrongRev = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId: bB.barrierId,
        conversationId: convB,
        deliveryAttemptId: 'att-fa05-2b',
        resultRevision: `${revB}-STALE`,
        sent: true,
        acceptedUserMessageId: 'u-fa05-2b',
        observedPayloadSha256: canonicalBarrierPayloadSha256(payloadB),
        observedPriorAssistantId: 'a-fa05-2b',
        observedPriorUserRowId: 'a-fa05-2b',
        source: bB.prime.source
      },
      boot.headers
    );
    expect(ackWrongRev.status).toBe(409);
    expect(ackWrongRev.body).toMatchObject({ ok: false, error: 'result_revision_mismatch' });
    expect(getBarrierById(bB.barrierId)?.phase).toBe('delivery_unknown');

    // Verify 0 reports were consumed in Swarm for both barriers (reports remain in Prime queue, unacked):
    const snap = snapshotSwarm()!;
    const allQueuedIds = snap.activeRuns!.flatMap((r) =>
      r.agents.filter((a) => a.info.id === PRIME_ID).flatMap((a) => a.queue.filter((m) => m.ackedAt === null).map((m) => m.id))
    );
    for (const repId of [...bA.reportIds, ...bB.reportIds]) {
      expect(allQueuedIds).toContain(repId);
    }
  });

  it('FA-05.3: Real extension/content.js — missing prior anchor post-Send fails closed without full-history fallback', async () => {
    const h = createRealBarrierDomReceiptHarness({ scenario: 'missing_prior_anchor_post_send' });
    expect(await h.trigger()).toBe(false);
    const ack = h.asked.find((m) => m.type === 'mcp_barrier_delivery_ack');
    expect(ack).toMatchObject({
      type: 'mcp_barrier_delivery_ack',
      resultRevision: h.resultRevision,
      clicked: true,
      sent: false,
      reason: 'prior_anchor_missing_post_send'
    });
  });

  it('FA-05.4: Real extension/content.js — disconnected accepted user row fails closed to delivery_unknown', async () => {
    const h = createRealBarrierDomReceiptHarness({ scenario: 'disconnected_accepted_row' });
    expect(await h.trigger()).toBe(false);
    const ack = h.asked.find((m) => m.type === 'mcp_barrier_delivery_ack');
    expect(ack).toMatchObject({
      type: 'mcp_barrier_delivery_ack',
      resultRevision: h.resultRevision,
      clicked: true,
      sent: false,
      reason: 'accepted_row_disconnected'
    });
  });

  it('FA-05.5: Real extension/content.js — zero matching connected user rows after anchor fails closed to delivery_unknown', async () => {
    const h = createRealBarrierDomReceiptHarness({ scenario: 'zero_matching_connected_rows' });
    expect(await h.trigger()).toBe(false);
    const ack = h.asked.find((m) => m.type === 'mcp_barrier_delivery_ack');
    expect(ack).toMatchObject({
      type: 'mcp_barrier_delivery_ack',
      resultRevision: h.resultRevision,
      clicked: true,
      sent: false,
      reason: 'no_matching_connected_user_row'
    });
  });

  it('FA-05.6: Real extension/content.js — 1 matching connected row whose ID != acceptedResultUser.id fails closed to delivery_unknown', async () => {
    const h = createRealBarrierDomReceiptHarness({ scenario: 'mismatched_accepted_row_id' });
    expect(await h.trigger()).toBe(false);
    const ack = h.asked.find((m) => m.type === 'mcp_barrier_delivery_ack');
    expect(ack).toMatchObject({
      type: 'mcp_barrier_delivery_ack',
      resultRevision: h.resultRevision,
      clicked: true,
      sent: false,
      reason: 'accepted_row_mismatch'
    });
  });

  it('FA-05.7: Real extension/content.js — duplicate identical manual message after anchor fails closed to delivery_unknown', async () => {
    const h = createRealBarrierDomReceiptHarness({ scenario: 'duplicate_manual_message' });
    expect(await h.trigger()).toBe(false);
    const ack = h.asked.find((m) => m.type === 'mcp_barrier_delivery_ack');
    expect(ack).toMatchObject({
      type: 'mcp_barrier_delivery_ack',
      resultRevision: h.resultRevision,
      clicked: true,
      sent: false,
      reason: 'ambiguous_manual_duplicate'
    });
  });

  it('FA-05.8: Real extension/content.js — navigation/remount during Send fails closed to delivery_unknown', async () => {
    const h = createRealBarrierDomReceiptHarness({ scenario: 'navigation_during_send' });
    expect(await h.trigger()).toBe(false);
    const ack = h.asked.find((m) => m.type === 'mcp_barrier_delivery_ack');
    expect(ack).toMatchObject({
      type: 'mcp_barrier_delivery_ack',
      resultRevision: h.resultRevision,
      clicked: true,
      sent: false,
      reason: 'document_navigated_during_send'
    });
  });

  it('FA-05.9: Real extension/content.js — pre-Send anchor mismatch vs freshly observed post-Send connected DOM fails closed, while valid happy path sends freshly observed post-Send anchors', async () => {
    // (a) Failure case: post-Send connected DOM preceding assistant differs from pre-Send anchor
    const mismatch = createRealBarrierDomReceiptHarness({ scenario: 'pre_send_anchor_mismatch_post_send' });
    expect(await mismatch.trigger()).toBe(false);
    expect(mismatch.asked.find((m) => m.type === 'mcp_barrier_delivery_ack')).toMatchObject({
      type: 'mcp_barrier_delivery_ack',
      resultRevision: mismatch.resultRevision,
      clicked: true,
      sent: false,
      reason: 'source_assistant_anchor_mismatch'
    });

    // (b) Valid happy path: freshly observed post-Send connected anchors & SHA-256 sent on positive ACK!
    const happy = createRealBarrierDomReceiptHarness({ scenario: 'happy_path' });
    expect(await happy.trigger()).toBe(true);
    const intent = happy.asked.find((m) => m.type === 'mcp_barrier_delivery_intent');
    const ack = happy.asked.find((m) => m.type === 'mcp_barrier_delivery_ack');
    expect(intent.resultRevision).toBe(happy.resultRevision);
    expect(ack).toMatchObject({
      type: 'mcp_barrier_delivery_ack',
      barrierId: 'barrier-fa05-1',
      conversationId: happy.conv,
      deliveryAttemptId: intent.deliveryAttemptId,
      resultRevision: happy.resultRevision,
      clicked: true,
      sent: true,
      acceptedUserMessageId: 'u-delivered-fa05',
      observedPriorUserRowId: 'u-prior-fa05',
      observedPriorAssistantId: 'a-prior-fa05',
      ambiguousManualDuplicate: false
    });
    expect(ack.observedPayloadSha256).toBe(canonicalBarrierPayloadSha256(happy.inserted[0]!));
  });
});

// ============================================================================
// SECTION 6 — FA-06: Backend Reconciliation Completeness
// ============================================================================

describe('FA-06: Backend Reconciliation Completeness', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir, endpoint);
    dir = null;
    endpoint = null;
  });

  it('FA-06.1: reconcileOperatorPendingConsumptionsNow() returns completed: false, blocker: ambiguous_custody_unresolved when remaining === 0 yet ambiguousCustodyCount > 0', async () => {
    const rt = await initTempRuntime('gf-fa06-1-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fa06000000000001';
    const b = await createReadyBarrier(boot.base, boot.headers, conv, 91, 'a-fa06-1');
    const claim = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot.headers);
    const payloadText = claim.body.canonicalDeliveryText as string;
    const rev = claim.body.resultRevision as string;
    expect(
      (
        await httpJson(
          `${boot.base}/mcp-bridge/barrier/delivery-intent`,
          'POST',
          {
            barrierId: b.barrierId,
            conversationId: conv,
            deliveryAttemptId: 'att-fa06-1',
            payloadText,
            resultRevision: rev,
            priorRowAnchorId: 'a-fa06-1',
            observedPriorAssistantId: 'a-fa06-1',
            source: b.prime.source
          },
          boot.headers
        )
      ).status
    ).toBe(200);

    setMcpBridgeLedgerWriteFaultHookForTests(async (_rev, keys) => {
      if (keys.has(b.parentKey)) throw new Error('EIO: force ambiguous custody overlay');
    });
    expect(
      (
        await httpJson(
          `${boot.base}/mcp-bridge/barrier/delivery-ack`,
          'POST',
          {
            barrierId: b.barrierId,
            conversationId: conv,
            deliveryAttemptId: 'att-fa06-1',
            resultRevision: rev,
            sent: true,
            acceptedUserMessageId: 'u-fa06-1',
            observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
            observedPriorAssistantId: 'a-fa06-1',
            observedPriorUserRowId: 'a-fa06-1',
            source: b.prime.source
          },
          boot.headers
        )
      ).status
    ).toBe(503);
    setMcpBridgeLedgerWriteFaultHookForTests(null);

    const recon = await reconcileOperatorPendingConsumptionsNow();
    expect(recon).toMatchObject({
      reconciled: 0,
      remaining: 0,
      committedPendingRemaining: 0,
      ambiguousCustodyCount: 1,
      allAuthoritativeStoresHealthy: false,
      completed: false,
      blocker: 'ambiguous_custody_unresolved'
    });
    expect(recon.prerequisites).toBeTruthy();
  });

  it('FA-06.2: reconcileOperatorPendingConsumptionsNow() returns completed: false, blocker: authoritative_stores_unhealthy when any required store is unhealthy', async () => {
    const rt = await initTempRuntime('gf-fa06-2-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    // Warm clean baseline first:
    expect(await reconcileOperatorPendingConsumptionsNow()).toMatchObject({
      completed: true,
      blocker: null,
      allAuthoritativeStoresHealthy: true
    });

    // Mark a required authoritative store (`goalSendIntents`) `persistence_ambiguous` (`healthy: false`) with 0 ambiguous custody:
    setGoalSendIntentStoreHealthForTests('persistence_ambiguous', 'goal_intent_fsync_ambiguous');
    const reconGoal = await reconcileOperatorPendingConsumptionsNow();
    expect(reconGoal).toMatchObject({
      reconciled: 0,
      remaining: 0,
      committedPendingRemaining: 0,
      pendingCustodyCount: 0,
      ambiguousCustodyCount: 0,
      allAuthoritativeStoresHealthy: false,
      completed: false,
      blocker: 'authoritative_stores_unhealthy'
    });
    expect(reconGoal.prerequisites).toContain('persistence_ambiguous');

    // Also verify `admissionFence` unhealthy blocks completion honestly:
    setGoalSendIntentStoreHealthForTests('loaded_valid', null);
    setAdmissionFenceStoreHealthForTests('persistence_ambiguous', 'fence_fsync_ambiguous');
    const reconFence = await reconcileOperatorPendingConsumptionsNow();
    expect(reconFence).toMatchObject({
      completed: false,
      blocker: 'authoritative_stores_unhealthy',
      allAuthoritativeStoresHealthy: false
    });
    expect(reconFence.prerequisites).toContain('admissionFence');
  });

  it('FA-06.3: reconcileOperatorPendingConsumptionsNow() returns completed: true, blocker: null ONLY when committed pending, provisional custody, and ambiguous custody are all 0 and all stores are healthy', async () => {
    const rt = await initTempRuntime('gf-fa06-3-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fa06000000000003';
    const b = await createReadyBarrier(boot.base, boot.headers, conv, 93, 'a-fa06-3');
    const claim = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot.headers);
    const payloadText = claim.body.canonicalDeliveryText as string;
    const rev = claim.body.resultRevision as string;
    expect(
      (
        await httpJson(
          `${boot.base}/mcp-bridge/barrier/delivery-intent`,
          'POST',
          {
            barrierId: b.barrierId,
            conversationId: conv,
            deliveryAttemptId: 'att-fa06-3',
            payloadText,
            resultRevision: rev,
            priorRowAnchorId: 'a-fa06-3',
            observedPriorAssistantId: 'a-fa06-3',
            source: b.prime.source
          },
          boot.headers
        )
      ).status
    ).toBe(200);

    // 1. Hold parent fsync mid-flight -> provisional custody (`pendingCustodyCount === 1`) -> `completed: false`, `blocker: 'pending_custody_in_flight'`!
    let entered!: () => void;
    let release!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let hooked = false;
    setMcpBridgeLedgerWriteFaultHookForTests(async (_r, keys) => {
      if (!hooked && keys.has(b.parentKey)) {
        hooked = true;
        entered();
        await gate;
      }
    });
    // Also fail Stage 2 Swarm persist so after Stage 1 commits, committed pending (`remaining: 1`) remains!
    onSwarmPersistNow(async () => {
      throw new Error('EIO: stage 2 swarm down');
    });

    const ackPromise = httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId: b.barrierId,
        conversationId: conv,
        deliveryAttemptId: 'att-fa06-3',
        resultRevision: rev,
        sent: true,
        acceptedUserMessageId: 'u-fa06-3',
        observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
        observedPriorAssistantId: 'a-fa06-3',
        observedPriorUserRowId: 'a-fa06-3',
        source: b.prime.source
      },
      boot.headers
    );
    await enteredPromise;

    try {
      const reconProvisional = await reconcileOperatorPendingConsumptionsNow();
      expect(reconProvisional).toMatchObject({
        reconciled: 0,
        remaining: 0,
        pendingCustodyCount: 1,
        ambiguousCustodyCount: 0,
        allAuthoritativeStoresHealthy: true,
        completed: false,
        blocker: 'pending_custody_in_flight'
      });
    } finally {
      release();
    }
    const ackRes = await ackPromise;
    setMcpBridgeLedgerWriteFaultHookForTests(null);
    expect(ackRes.status).toBe(200);
    expect(ackRes.body.reconciliationPending).toBe(true);

    // 2. Committed pending (`remaining: 1`) still blocked while Swarm offline -> `completed: false`!
    const reconCommittedPending = await reconcileOperatorPendingConsumptionsNow();
    expect(reconCommittedPending).toMatchObject({
      reconciled: 0,
      remaining: 1,
      committedPendingRemaining: 1,
      pendingCustodyCount: 0,
      ambiguousCustodyCount: 0,
      completed: false
    });
    expect(reconCommittedPending.blocker).toBeTruthy();

    // 3. Restore Swarm persist -> all committed pending, provisional custody, and ambiguous custody clear to 0
    //    AND all authoritative stores are healthy -> ONLY NOW `completed: true, blocker: null`!
    onSwarmPersistNow((snapshot) => writeDurableNow('swarm', snapshot, { sync: true }));
    const reconDone = await reconcileOperatorPendingConsumptionsNow();
    expect(reconDone).toEqual({
      reconciled: 1,
      remaining: 0,
      committedPendingRemaining: 0,
      pendingCustodyCount: 0,
      ambiguousCustodyCount: 0,
      allAuthoritativeStoresHealthy: true,
      completed: true,
      blocker: null,
      prerequisites: null
    });
  });
});
