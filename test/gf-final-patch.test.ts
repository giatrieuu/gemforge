/**
 * GEMFORGE FINAL PATCH — Comprehensive Acceptance & Fault-Injection Suite
 * (Gates FP-A, FP-B, FP-C, FP-D, FP-E1/E2; Gate FP-E3 usage bounds live in `test/gf-final-patch-usage.test.ts`).
 *
 * Production-path verification against REAL production modules (zero toy replicas, zero weakened assertions):
 *   - Gate FP-A (LC-01 / FP-01): 10 cases — Native delivery witness custody, provisional/ambiguous suppression,
 *     overlay promotion ONLY after durable commit, zero premature consumption, restart custody, Stage 2+3 pin release,
 *     idempotent duplicate ACK vs conflicting ACK, and concurrent ACK vs cancellation arbitration.
 *   - Gate FP-B (LC-02, LC-03 / FP-02): 14 cases — Canonical payload verification, missing pinned prior output,
 *     authorized vs unauthorized archived representation & omitted-report preservation, positive `sent: true` proof,
 *     receipt hash/anchor/source-turn rejection, `resultRevision` validation, queued & mid-fsync authority revocation
 *     with non-recursive unlocked pre-click abort (zero deadlock!), queued stop/compaction rejection, feature disable
 *     vs arm race, ACK vs cancel race, ambiguous pre-click abort fail-closed classification, retry vs cancel_ambiguous
 *     distinction, and strict document reproof.
 *   - Gate FP-C (LC-04 / FP-03): 14 cases — Goal `WAITING` short-circuit, offline `templates`, invalid pre-dispatch,
 *     2 Loop attempts sharing `lineageCommandId`, Reviewer `queued` vs `accepted`, app-dispatched Prime/Worker lineage,
 *     recorder `canonicalTurnId` join without double-count, `manual_turn` separation, failed/stopped/unknown outcomes,
 *     replay dedup vs genuine retries, restart within dedup horizon, honest `getTelemetryDurabilityStatus()`,
 *     idempotent `reconcileTelemetryFromDurableEvents()`, and combined storage budget enforcement.
 *   - Gate FP-D (LC-06 / FP-04): 13 cases — 512-to-513 watermark overflow, 32-to-33 Prime/unscoped command-ID overflow,
 *     safe worker generation compaction, zero torn state on capacity failure, concurrent retirement vs Pass-4 pruning,
 *     cold restart fence preservation, old authority replay after restoration, Compact & Resume replay protection,
 *     same old `callId` under newer command, ambiguous retirement persistence pinning, existing admitted headroom
 *     reservation at ceiling, read-only functionality during exhaustion, and watermark diagnostics.
 *   - Gate FP-E1/E2 (LC-05 / FP-05): 10 cases — Malformed & unreadable fail-closed non-destructive health across all
 *     5 authoritative stores (`mcp-bridge-calls`, `mcp-bridge-barriers`, `admission-fence`, `goal-send-intents`,
 *     `swarm`/`retired-workers`), `not_loaded` boot gate, cross-file parent/sidecar mismatch, concurrent mutating
 *     admission vs durable pause, unresolved `call_outcome_unknown` preservation & quiescence block, and
 *     pending/ambiguous witness with zero active barriers blocking quiescence.
 */
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import { recordLoopMcpProof } from './goal-mcp-proof.js';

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
    },
    on: vi.fn(),
    removeListener: vi.fn()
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
  nativeTheme: { themeSource: 'system', shouldUseDarkColors: false, on: vi.fn(), off: vi.fn() }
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
import { initSecretsPath, setSecret } from '../src/main/secrets.js';
import {
  flushDurable,
  hasPendingDurableWrite,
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
  rebindSession,
  resetSessionStoreForTests
} from '../src/main/session/store.js';
import { resetRecorderForTests } from '../src/main/session/recorder.js';
import {
  configureInputDelivery,
  enqueueInput,
  resetInputForTests
} from '../src/main/session/input.js';
import {
  openLocalHistoryResumeNow,
  resetContinuationsForTests
} from '../src/main/session/continuation.js';
import { resetCorrelationRegistryForTests } from '../src/main/session/correlation.js';
import { resetRequestTracesForTests } from '../src/main/session/request-trace.js';
import { resetConnectorIdentityForTests } from '../src/main/connector-identity.js';
import { observeUsage, resetGeminiUsageForTests } from '../src/main/session/usage.js';
import {
  MAX_SEEN_INVOCATION_KEYS,
  MAX_TELEMETRY_BYTES,
  MAX_TELEMETRY_EVENTS,
  TCASE_TELEMETRY_STATE,
  flushTelemetryObserver,
  getInvocationLifecycleSummary,
  getTelemetryDurabilityStatus,
  recordInvocationLifecycle,
  reconcileTelemetryFromDurableEvents,
  resetTelemetryObserverForTests,
  restoreTelemetryObserver,
  telemetrySnapshot,
  type TelemetryInvocationEvent
} from '../src/main/session/telemetry-observer.js';
import {
  ADMISSION_FENCE_STATE,
  getAdmissionFenceStoreHealth,
  isAdmissionsPaused,
  isAdmissionsPausedDurable,
  resetAdmissionFenceForTests,
  restoreAdmissionFenceNow,
  setAdmissionFenceStoreHealthForTests,
  setAdmissionFenceWriteFaultHookForTests,
  setAdmissionsPausedNow
} from '../src/main/admission-fence.js';
import {
  bindConversation,
  completeWorkerGenerationClosureDurable,
  fenceWorkerGenerationAdmission,
  getSwarmAuthorityStoreHealth,
  hasOfferableAgentMessages,
  listRevivableWorkerConversations,
  offerMessagesForCaller,
  onRetiredWorkersPersistNow,
  onSwarmPersistNow,
  peekOfferableAgentMessages,
  persistCriticalSwarmNow,
  persistRetiredWorkersNow,
  releaseQuiescentRun,
  requestWorkerRevivals,
  resetAgentsForTests,
  restoreSwarm,
  restoreSwarmAuthorityNow,
  reviewerFor,
  spawn as spawnAgents,
  stageFinishAgent,
  stageMessages,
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
  getAllAuthoritativeStoreHealth,
  getOperatorRecoverySnapshot,
  getParentLedgerStoreHealth,
  getSystemQuiescenceStatus,
  getWatermarkCapacityDiagnostics,
  makeCanonicalCommandBoundCallId,
  pendingCommands,
  reconcileOperatorPendingConsumptionsNow,
  resetBridgeForTests,
  restoreCommands,
  retireGeminiAuthorityGenerationNow,
  setBrowserOpener,
  setMcpBridgeLedgerWriteFaultHookForTests,
  setOperatorAdmissionsPausedNow,
  setParentLedgerStoreHealthForTests,
  shutdownBridge,
  startBridge
} from '../src/main/bridge.js';
import {
  MCP_BRIDGE_BARRIERS_STATE,
  abortBarrierDeliveryPreClickNow,
  activeBarrierCount,
  armBarrierDeliveryIntentNow,
  cancelBarrierForConversationNow,
  canonicalBarrierPayloadSha256,
  getBarrierById,
  getBarrierSidecarStoreHealth,
  isMcpBridgeKeyPinnedByBarrier,
  listOperatorRecoveryBarriers,
  markBarrierDeliveryUnknownNow,
  reconcileAllPendingDeliveryWitnessesNow,
  reproveBarrierDocumentNow,
  resetBarriersForTests,
  resolveUnknownBarrierByUserNow,
  setBarrierSidecarStoreHealthForTests,
  setBarrierWriteFaultHookForTests,
  setDurableWaitBarriersEnabled,
  withBarrierOpFence
} from '../src/main/mcp-bridge-barriers.js';
import { resetApprovalWaits } from '../src/main/approval-wait.js';
import { resetBlockedChatsForTests, setChatBlocked } from '../src/main/session/blocked-chats.js';
import {
  GOAL_SEND_INTENTS_STATE,
  armGoalSendIntentNow,
  beginGoalDraft,
  getGoalSendIntentStoreHealth,
  goalSendRecordFor,
  goalViewFor,
  hashGoalSendPrompt,
  resetGoalStateForTests,
  restoreGoalSendIntentsNow,
  setGoalAdmissionPausedChecker,
  setGoalSendIntentStoreHealthForTests,
  setGoalSwitchNow,
  startGoalDraft
} from '../src/main/goal.js';
import {
  cancelStepReview,
  observeReviewerAccepted,
  resetStepReviewsForTests,
  reviewForDraft,
  startStepReview,
  type StepReviewDeps
} from '../src/main/goal-reviewer.js';
import { clearConversationReadLedger } from '../src/main/session/local-intelligence.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';
import type { ToolContext } from '../src/main/mcp/tools.js';

(DEFAULT_PORTS as unknown as number[]).splice(0, DEFAULT_PORTS.length, 0);

const EXTENSION_ORIGIN = 'chrome-extension://fedcbafedcbafedcbafedcbafedcbafe';
const SLOT_A = 'slot-fpalpha00001';

const noopDeliveryHooks = {
  applyAutomation: async () => undefined,
  changed: () => undefined
};

function mcpCallKey(conversation: string, callId: string): string {
  return createHash('sha256').update(`${conversation}\0${callId}`).digest('hex');
}

function mcpRequestId(conversation: string, callId: string): string {
  return `cosmcp_${createHash('sha256').update(`req:${conversation}:${callId}`).digest('hex')}`;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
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
  await fs.writeFile(path.join(workspaceDir, 'seed.txt'), 'FINAL_PATCH_SEED_CONTENT\n', 'utf8');
  electronMocks.getPath.mockImplementation(() => dir);
  electronMocks.getAppPath.mockImplementation(() => process.cwd());
  electronMocks.ipcHandlers.clear();
  initConfigPath(dir);
  initSecretsPath(dir);
  initDurableStore(dir);
  initSessionStore(dir);
  onSwarmPersistNow((snapshot) => writeDurableNow('swarm', snapshot, { sync: true }));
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

async function startPairedBridgeWithMcp(
  dir: string,
  workspaceDir: string
): Promise<{
  base: string;
  listeningPort: number;
  bridgeToken: string;
  slot: EnrolledSlot;
  headers: Record<string, string>;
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
  existingSource?: { tab: number; documentId: string; navigationEpoch: number }
) {
  const source = existingSource ?? { tab, documentId: `doc-fp-${tab}-${randomUUID().slice(0, 6)}`, navigationEpoch: 1 };
  const inputId = randomUUID();
  const text = 'Execute orchestrated Final Patch workflow';
  const messageId = `u-prime-${randomUUID().slice(0, 8)}`;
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
  options: {
    workerSummaries?: string[];
    priorBatchCallIds?: string[];
  } = {}
): Promise<{
  sessionId: string;
  prime: Awaited<ReturnType<typeof mintGeminiPrime>>;
  barrierId: string;
  callId: string;
  parentKey: string;
  runId: string;
  reportIds: string[];
  caller: Caller;
}> {
  const summaries = options.workerSummaries ?? [`Verified worker output for ${conv}`];
  const session = await createSession({
    conversationId: conv,
    provider: 'gemini',
    title: `Prime ${conv}`,
    geminiSlotId: SLOT_A,
    geminiConversationSlots: { [conv]: SLOT_A }
  });
  const prime = await mintGeminiPrime(base, headers, session.id, conv, tab);
  const caller: Caller = { requestId: null, conversationId: conv, sessionId: session.id };

  const priorBatchCallIds = options.priorBatchCallIds ?? [];
  for (const priorId of priorBatchCallIds) {
    const priorRes = await httpJson(
      `${base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: priorId,
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/workspace/seed.txt'] }
      },
      headers
    );
    expect(priorRes.status).toBe(200);
  }

  const spawned = spawnAgents({
    caller,
    workers: summaries.map((_, i) => ({ task: `Task ${i + 1} for ${conv}`, provider: 'chatgpt' }))
  });
  const workerConvs: string[] = [];
  for (let i = 0; i < spawned.created.length; i++) {
    const wc = randomUUID();
    expect(bindConversation(spawned.created[i]!.id, wc, spawned.runId)).toBe(true);
    workerConvs.push(wc);
  }
  const callId = `wait-${tab}-${randomUUID().slice(0, 6)}`;
  const waitRes = await httpJson(
    `${base}/mcp-bridge/call`,
    'POST',
    {
      ...prime.authority,
      callId,
      surface: 'core',
      name: 'agents',
      arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
      capabilities: { durableWaitBarrier: 1 },
      fastPathMs: 10,
      ...(priorBatchCallIds.length > 0 ? { priorBatchCallIds } : {}),
      sourceAssistantTurn: { messageId: sourceAssistantId, turnId: `t-${tab}`, blocksSignature: `sig-${tab}` }
    },
    headers
  );
  expect(waitRes.status).toBe(202);
  const barrierId = waitRes.body.barrierId as string;

  const reportIds: string[] = [];
  for (let i = 0; i < workerConvs.length; i++) {
    const done = await finishWorkerCleanly(workerConvs[i]!, spawned.runId, summaries[i]!);
    reportIds.push(done.reportId);
  }
  await vi.waitFor(() => expect(getBarrierById(barrierId)?.phase).toBe('result_ready'), { timeout: 4_000, interval: 15 });

  return {
    sessionId: session.id,
    prime,
    barrierId,
    callId,
    parentKey: mcpCallKey(conv, callId),
    runId: spawned.runId,
    reportIds,
    caller: { ...caller, runId: spawned.runId }
  };
}

function makeMutatingLedgerRecord(opts: {
  conversationId: string;
  sessionId: string;
  callId: string;
  agentCommandId: string;
  authorityGenerationSeq: number;
  completedAt?: number;
  status?: number;
  body?: Record<string, unknown>;
}) {
  return {
    key: mcpCallKey(opts.conversationId, opts.callId),
    fingerprint: sha256Hex(`fp:${opts.conversationId}:${opts.callId}:${opts.agentCommandId}`),
    callId: opts.callId,
    requestId: mcpRequestId(opts.conversationId, opts.callId),
    state: 'completed' as const,
    conversationId: opts.conversationId,
    sessionId: opts.sessionId,
    slotId: SLOT_A,
    agentCommandId: opts.agentCommandId,
    authorityGenerationSeq: opts.authorityGenerationSeq,
    mutating: true,
    requestFingerprint: sha256Hex(`rfp:${opts.callId}`),
    completedAt: opts.completedAt ?? Date.now() - 300_000,
    response: { status: opts.status ?? 200, body: opts.body ?? { ok: true } }
  };
}

// ============================================================================
// GATE FP-A (LC-01 / FP-01) — 10 Acceptance Cases
// ============================================================================

describe('Gate FP-A (LC-01 / FP-01): Native Delivery Witness Custody & Deferred Consumption', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir, endpoint);
    dir = null;
    endpoint = null;
  });

  it('FP-A1: native delivery witness pending before parent commit holds mcpBridgePendingCompletions custody without exposing committed recovery item', async () => {
    const rt = await initTempRuntime('gf-fpa-01-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fa01000000000001';
    const b = await createReadyBarrier(boot.base, boot.headers, conv, 11, 'a-fpa1');
    const claim = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot.headers);
    expect(claim.status).toBe(200);
    const payloadText = claim.body.canonicalDeliveryText as string;
    const rev = claim.body.resultRevision as string;
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpa1', payloadText, resultRevision: rev,
      priorRowAnchorId: 'a-fpa1', observedPriorAssistantId: 'a-fpa1', source: b.prime.source
    }, boot.headers)).status).toBe(200);

    let releaseWrite!: () => void;
    let enteredWrite!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { enteredWrite = resolve; });
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    let hooked = false;
    setMcpBridgeLedgerWriteFaultHookForTests(async (_rev, keys) => {
      if (!hooked && keys.has(b.parentKey)) {
        hooked = true;
        enteredWrite();
        await writeGate;
      }
    });

    const ackPromise = httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpa1', resultRevision: rev,
      sent: true, acceptedUserMessageId: 'u-fpa1-ok', observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
      observedPriorAssistantId: 'a-fpa1', observedPriorUserRowId: 'a-fpa1', source: b.prime.source
    }, boot.headers);
    await enteredPromise;

    // Parent on disk is STILL `admitted`; pending completion flight is active; recovery snapshot exposes 0 committed pending witnesses!
    const diskMid = await readDurable<{ calls: any[] }>('mcp-bridge-calls');
    expect(diskMid?.calls.find((c) => c.key === b.parentKey)?.state).toBe('admitted');
    expect(getSystemQuiescenceStatus().pendingCompletionFlights).toBeGreaterThanOrEqual(1);
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);
    expect(getOperatorRecoverySnapshot().pendingConsumptions).toHaveLength(0);

    setMcpBridgeLedgerWriteFaultHookForTests(null);
    releaseWrite();
    const ackRes = await ackPromise;
    expect(ackRes.status).toBe(200);
    expect(ackRes.body).toMatchObject({ ok: true, phase: 'completed', consumedMessages: 1 });
  });

  it('FP-A2: suppresses report re-offer while parent ledger fsync is held at persistence gate', async () => {
    const rt = await initTempRuntime('gf-fpa-02-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fa02000000000001';
    const b = await createReadyBarrier(boot.base, boot.headers, conv, 12, 'a-fpa2', {
      workerSummaries: ['Deliverable alpha', 'Deliverable beta']
    });
    expect(peekOfferableAgentMessages(b.caller)).toHaveLength(2);
    const claim = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot.headers);
    const payloadText = claim.body.canonicalDeliveryText as string;
    const rev = claim.body.resultRevision as string;
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpa2', payloadText, resultRevision: rev,
      priorRowAnchorId: 'a-fpa2', observedPriorAssistantId: 'a-fpa2', source: b.prime.source
    }, boot.headers)).status).toBe(200);

    let releaseWrite!: () => void;
    let enteredWrite!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { enteredWrite = resolve; });
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    let hooked = false;
    setMcpBridgeLedgerWriteFaultHookForTests(async (_rev, keys) => {
      if (!hooked && keys.has(b.parentKey)) {
        hooked = true;
        enteredWrite();
        await writeGate;
      }
    });

    const ackPromise = httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpa2', resultRevision: rev,
      sent: true, acceptedUserMessageId: 'u-fpa2-ok', observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
      observedPriorAssistantId: 'a-fpa2', observedPriorUserRowId: 'a-fpa2', source: b.prime.source
    }, boot.headers);
    await enteredPromise;

    // Strictly suppressed during held parent fsync:
    expect(peekOfferableAgentMessages(b.caller)).toHaveLength(0);

    setMcpBridgeLedgerWriteFaultHookForTests(null);
    releaseWrite();
    const ackRes = await ackPromise;
    expect(ackRes.status).toBe(200);
    expect(ackRes.body.consumedMessages).toBe(2);
    expect(peekOfferableAgentMessages(b.caller)).toHaveLength(0);
  });

  it('FP-A3: parent write failure creates mcpBridgeAmbiguousCompletionOverlays keeping report suppressed, prior pins held, and quiescent === false', async () => {
    const rt = await initTempRuntime('gf-fpa-03-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fa03000000000001';
    const b = await createReadyBarrier(boot.base, boot.headers, conv, 13, 'a-fpa3', {
      priorBatchCallIds: ['prior-fpa3']
    });
    const priorKey = mcpCallKey(conv, 'prior-fpa3');
    const claim = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot.headers);
    const payloadText = claim.body.canonicalDeliveryText as string;
    const rev = claim.body.resultRevision as string;
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpa3', payloadText, resultRevision: rev,
      priorRowAnchorId: 'a-fpa3', observedPriorAssistantId: 'a-fpa3', source: b.prime.source
    }, boot.headers)).status).toBe(200);

    setMcpBridgeLedgerWriteFaultHookForTests(async (_rev, keys) => {
      if (keys.has(b.parentKey)) throw new Error('EIO: simulated ambiguous parent write');
    });
    const ackRes = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpa3', resultRevision: rev,
      sent: true, acceptedUserMessageId: 'u-fpa3-ambig', observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
      observedPriorAssistantId: 'a-fpa3', observedPriorUserRowId: 'a-fpa3', source: b.prime.source
    }, boot.headers);
    setMcpBridgeLedgerWriteFaultHookForTests(null);

    expect(ackRes.status).toBe(503);
    expect(getParentLedgerStoreHealth().status).toBe('persistence_ambiguous');
    expect(peekOfferableAgentMessages(b.caller)).toHaveLength(0);
    expect(isMcpBridgeKeyPinnedByBarrier(priorKey)).toBe(true);
    expect(getBarrierById(b.barrierId)).not.toBeNull();
    const q = getSystemQuiescenceStatus();
    expect(q.quiescent).toBe(false);
    expect(q.pendingCompletionFlights).toBeGreaterThanOrEqual(1);
    expect(q.allAuthoritativeStoresHealthy).toBe(false);
  });

  it('FP-A4: unrelated ledger commit containing an ambiguous overlay promotes it to committed consumption authority ONLY after that revision commits', async () => {
    const rt = await initTempRuntime('gf-fpa-04-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fa04000000000001';
    const b = await createReadyBarrier(boot.base, boot.headers, conv, 14, 'a-fpa4', { priorBatchCallIds: ['prior-fpa4'] });
    const priorKey = mcpCallKey(conv, 'prior-fpa4');
    const claim = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot.headers);
    const payloadText = claim.body.canonicalDeliveryText as string;
    const rev = claim.body.resultRevision as string;
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpa4', payloadText, resultRevision: rev,
      priorRowAnchorId: 'a-fpa4', observedPriorAssistantId: 'a-fpa4', source: b.prime.source
    }, boot.headers)).status).toBe(200);

    setMcpBridgeLedgerWriteFaultHookForTests(async (_rev, keys) => {
      if (keys.has(b.parentKey)) throw new Error('EIO: ambiguous parent write');
    });
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpa4', resultRevision: rev,
      sent: true, acceptedUserMessageId: 'u-fpa4-ambig', observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
      observedPriorAssistantId: 'a-fpa4', observedPriorUserRowId: 'a-fpa4', source: b.prime.source
    }, boot.headers)).status).toBe(503);
    setMcpBridgeLedgerWriteFaultHookForTests(null);

    // BEFORE unrelated commit: ambiguous overlay is NOT committed consumption authority!
    expect(getOperatorRecoverySnapshot().pendingConsumptions).toHaveLength(0);
    expect(await reconcileOperatorPendingConsumptionsNow()).toMatchObject({
      reconciled: 0,
      remaining: 0,
      ambiguousCustodyCount: 1,
      allAuthoritativeStoresHealthy: false,
      completed: false,
      blocker: 'ambiguous_custody_unresolved'
    });
    expect(isMcpBridgeKeyPinnedByBarrier(priorKey)).toBe(true);

    // Unrelated parent ledger commit writes a fresh revision including the ambiguous overlay -> promotes to committed authority!
    await retireGeminiAuthorityGenerationNow('sess-fpa4-unrelated', 'fa04000000000099', 'prime', 2, 'cmd-fpa4-unrelated');
    expect(getParentLedgerStoreHealth().status).toBe('loaded_valid');
    expect(getOperatorRecoverySnapshot().pendingConsumptions).toHaveLength(1);
    expect(getOperatorRecoverySnapshot().pendingConsumptions[0]!.barrierId).toBe(b.barrierId);

    // ONLY NOW does consumption reconciliation succeed and release sidecar + prior pins!
    expect(await reconcileOperatorPendingConsumptionsNow()).toMatchObject({
      reconciled: 1,
      remaining: 0,
      committedPendingRemaining: 0,
      pendingCustodyCount: 0,
      ambiguousCustodyCount: 0,
      allAuthoritativeStoresHealthy: true,
      completed: true,
      blocker: null
    });
    expect(getBarrierById(b.barrierId)).toBeNull();
    expect(isMcpBridgeKeyPinnedByBarrier(priorKey)).toBe(false);
  });

  it('FP-A5: reconcileAllPendingDeliveryWitnessesNow & reconcileOperatorPendingConsumptionsNow NEVER prematurely consume provisional or ambiguous entries', async () => {
    const rt = await initTempRuntime('gf-fpa-05-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fa05000000000001';
    const b = await createReadyBarrier(boot.base, boot.headers, conv, 15, 'a-fpa5');
    const claim = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot.headers);
    const payloadText = claim.body.canonicalDeliveryText as string;
    const rev = claim.body.resultRevision as string;

    // 1. Armed `delivery_intent`: suppressed from peek, NEVER consumed by reconcilers!
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpa5-1', payloadText, resultRevision: rev,
      priorRowAnchorId: 'a-fpa5', observedPriorAssistantId: 'a-fpa5', source: b.prime.source
    }, boot.headers)).status).toBe(200);
    expect(peekOfferableAgentMessages(b.caller)).toHaveLength(0);
    expect((await reconcileAllPendingDeliveryWitnessesNow()).total).toBe(0);
    expect(await reconcileOperatorPendingConsumptionsNow()).toMatchObject({
      reconciled: 0,
      remaining: 0,
      pendingCustodyCount: 0,
      ambiguousCustodyCount: 0,
      allAuthoritativeStoresHealthy: true,
      completed: true,
      blocker: null
    });
    // Pre-click abort proves report was NEVER consumed during delivery_intent!
    expect(await abortBarrierDeliveryPreClickNow(b.barrierId, 'att-fpa5-1')).toBe(true);
    expect(peekOfferableAgentMessages(b.caller)).toHaveLength(1);

    // Re-arm and hold at parent fsync (provisional `mcpBridgePendingCompletions`), then fail into `mcpBridgeAmbiguousCompletionOverlays`:
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpa5-2', payloadText, resultRevision: rev,
      priorRowAnchorId: 'a-fpa5', observedPriorAssistantId: 'a-fpa5', source: b.prime.source
    }, boot.headers)).status).toBe(200);

    let failGate!: () => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { failGate = resolve; });
    let hooked = false;
    setMcpBridgeLedgerWriteFaultHookForTests(async (_rev, keys) => {
      if (!hooked && keys.has(b.parentKey)) {
        hooked = true;
        entered();
        await gate;
        throw new Error('EIO: force ambiguous overlay');
      }
    });

    const ackPromise = httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpa5-2', resultRevision: rev,
      sent: true, acceptedUserMessageId: 'u-fpa5-ok', observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
      observedPriorAssistantId: 'a-fpa5', observedPriorUserRowId: 'a-fpa5', source: b.prime.source
    }, boot.headers);
    await enteredPromise;

    // 2. Provisional pending completion: reconcilers MUST return 0!
    expect((await reconcileAllPendingDeliveryWitnessesNow()).total).toBe(0);
    expect(await reconcileOperatorPendingConsumptionsNow()).toMatchObject({
      reconciled: 0,
      remaining: 0,
      pendingCustodyCount: 1,
      ambiguousCustodyCount: 0,
      allAuthoritativeStoresHealthy: true,
      completed: false,
      blocker: 'pending_custody_in_flight'
    });

    failGate();
    expect((await ackPromise).status).toBe(503);
    setMcpBridgeLedgerWriteFaultHookForTests(null);

    // 3. Ambiguous overlay: reconcilers MUST STILL return 0!
    expect((await reconcileAllPendingDeliveryWitnessesNow()).total).toBe(0);
    expect(await reconcileOperatorPendingConsumptionsNow()).toMatchObject({
      reconciled: 0,
      remaining: 0,
      ambiguousCustodyCount: 1,
      allAuthoritativeStoresHealthy: false,
      completed: false,
      blocker: 'ambiguous_custody_unresolved'
    });

    // 4. After unrelated revision commits overlay -> reconciler finally consumes it (`consumedNow === 1` proves it was NOT consumed earlier!)
    await retireGeminiAuthorityGenerationNow('sess-fpa5-promo', 'fa05000000000099', 'prime', 2, 'cmd-fpa5-promo');
    const finalRec = await reconcileAllPendingDeliveryWitnessesNow();
    expect(finalRec.total).toBe(1);
    expect(finalRec.reconciled).toBe(1);
    expect(finalRec.results[0]!.outcome.consumedNow).toBe(1);
  });

  it('FP-A6: cold restart before ordinary report offer establishes custody suppression first', async () => {
    const rt = await initTempRuntime('gf-fpa-06-');
    dir = rt.dir;
    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;

    const conv = 'fa06000000000001';
    const b = await createReadyBarrier(boot1.base, boot1.headers, conv, 16, 'a-fpa6');
    const claim = await httpJson(`${boot1.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot1.headers);
    const payloadText = claim.body.canonicalDeliveryText as string;
    const rev = claim.body.resultRevision as string;
    expect((await httpJson(`${boot1.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpa6', payloadText, resultRevision: rev,
      priorRowAnchorId: 'a-fpa6', observedPriorAssistantId: 'a-fpa6', source: b.prime.source
    }, boot1.headers)).status).toBe(200);

    // Commit Stage 1 witness while failing Stage 2 Swarm persist so witness stays `pending` across cold restart!
    onSwarmPersistNow(async () => { throw new Error('EIO: swarm persist offline'); });
    const ackRes = await httpJson(`${boot1.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpa6', resultRevision: rev,
      sent: true, acceptedUserMessageId: 'u-fpa6-ok', observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
      observedPriorAssistantId: 'a-fpa6', observedPriorUserRowId: 'a-fpa6', source: b.prime.source
    }, boot1.headers);
    expect(ackRes.status).toBe(200);
    expect(ackRes.body.reconciliationPending).toBe(true);

    const savedSwarm = await readDurable<any>('swarm');
    expect(savedSwarm).not.toBeNull();
    await flushSessions();

    // Cold restart keeping Swarm persist offline so witness stays `pending` after boot load!
    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, boot1.slot, endpoint, async () => {
      resetAgentsForTests();
      restoreSwarm(savedSwarm);
      onSwarmPersistNow(async () => { throw new Error('EIO: swarm persist still offline on boot'); });
    });
    endpoint = boot2.endpoint;

    // Trigger ledger restore (which installs custody suppression before any offer runs)
    const reconAttempt = await reconcileOperatorPendingConsumptionsNow();
    expect(reconAttempt).toMatchObject({
      reconciled: 0,
      remaining: 1,
      committedPendingRemaining: 1,
      ambiguousCustodyCount: 0,
      completed: false
    });
    // Ordinary report peek MUST see 0 offerable messages (suppressed immediately after restart)!
    expect(peekOfferableAgentMessages(b.caller)).toHaveLength(0);
  });

  it('FP-A7: reconciliation after committed witness recovery succeeds cleanly and releases pins ONLY after Stage 2 + Stage 3 complete', async () => {
    const rt = await initTempRuntime('gf-fpa-07-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fa07000000000001';
    const b = await createReadyBarrier(boot.base, boot.headers, conv, 17, 'a-fpa7', { priorBatchCallIds: ['prior-fpa7'] });
    const priorKey = mcpCallKey(conv, 'prior-fpa7');
    const claim = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot.headers);
    const payloadText = claim.body.canonicalDeliveryText as string;
    const rev = claim.body.resultRevision as string;
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpa7', payloadText, resultRevision: rev,
      priorRowAnchorId: 'a-fpa7', observedPriorAssistantId: 'a-fpa7', source: b.prime.source
    }, boot.headers)).status).toBe(200);

    // Fail Stage 2 first:
    onSwarmPersistNow(async () => { throw new Error('EIO: stage 2 down'); });
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpa7', resultRevision: rev,
      sent: true, acceptedUserMessageId: 'u-fpa7-ok', observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
      observedPriorAssistantId: 'a-fpa7', observedPriorUserRowId: 'a-fpa7', source: b.prime.source
    }, boot.headers)).body.reconciliationPending).toBe(true);
    expect(isMcpBridgeKeyPinnedByBarrier(priorKey)).toBe(true);
    expect(getBarrierById(b.barrierId)?.phase).toBe('awaiting_consumption');

    // Restore Stage 2 (Swarm persist) BUT fail Stage 3 (Parent ledger mark reconciled) -> pins MUST STILL stay held!
    onSwarmPersistNow((snapshot) => writeDurableNow('swarm', snapshot, { sync: true }));
    setMcpBridgeLedgerWriteFaultHookForTests(async () => { throw new Error('EIO: stage 3 parent mark failed'); });
    expect(await reconcileOperatorPendingConsumptionsNow()).toMatchObject({
      reconciled: 0,
      remaining: 1,
      committedPendingRemaining: 1,
      allAuthoritativeStoresHealthy: false,
      completed: false
    });
    expect(isMcpBridgeKeyPinnedByBarrier(priorKey)).toBe(true);
    expect(getBarrierById(b.barrierId)?.phase).toBe('awaiting_consumption');

    // Clear Stage 3 fault -> Stage 2+3 succeed and ONLY NOW are pins & sidecar released!
    setMcpBridgeLedgerWriteFaultHookForTests(null);
    expect(await reconcileOperatorPendingConsumptionsNow()).toMatchObject({
      reconciled: 1,
      remaining: 0,
      committedPendingRemaining: 0,
      pendingCustodyCount: 0,
      ambiguousCustodyCount: 0,
      allAuthoritativeStoresHealthy: true,
      completed: true,
      blocker: null
    });
    expect(isMcpBridgeKeyPinnedByBarrier(priorKey)).toBe(false);
    expect(getBarrierById(b.barrierId)).toBeNull();
    const disk = await readDurable<{ calls: any[] }>('mcp-bridge-calls');
    expect(disk?.calls.find((c) => c.key === b.parentKey)?.consumptionReconciliation?.status).toBe('reconciled');
  });

  it('FP-A8: failed consumption persistence retains witness, pins, and unresolved status without declaring cleanup complete', async () => {
    const rt = await initTempRuntime('gf-fpa-08-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fa08000000000001';
    const b = await createReadyBarrier(boot.base, boot.headers, conv, 18, 'a-fpa8', { priorBatchCallIds: ['prior-fpa8'] });
    const priorKey = mcpCallKey(conv, 'prior-fpa8');
    const claim = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot.headers);
    const payloadText = claim.body.canonicalDeliveryText as string;
    const rev = claim.body.resultRevision as string;
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpa8', payloadText, resultRevision: rev,
      priorRowAnchorId: 'a-fpa8', observedPriorAssistantId: 'a-fpa8', source: b.prime.source
    }, boot.headers)).status).toBe(200);

    onSwarmPersistNow(async () => { throw new Error('EIO: swarm persist failed'); });
    const ackRes = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpa8', resultRevision: rev,
      sent: true, acceptedUserMessageId: 'u-fpa8-ok', observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
      observedPriorAssistantId: 'a-fpa8', observedPriorUserRowId: 'a-fpa8', source: b.prime.source
    }, boot.headers);
    expect(ackRes.status).toBe(200);
    expect(ackRes.body.reconciliationPending).toBe(true);

    const disk = await readDurable<{ calls: any[] }>('mcp-bridge-calls');
    const row = disk?.calls.find((c) => c.key === b.parentKey);
    expect(row?.deliveryWitness?.deliveredReportIds).toEqual(b.reportIds);
    expect(row?.consumptionReconciliation?.status).toBe('pending');
    expect(isMcpBridgeKeyPinnedByBarrier(priorKey)).toBe(true);
    expect(getBarrierById(b.barrierId)?.phase).toBe('awaiting_consumption');
    expect(getSystemQuiescenceStatus().pendingConsumptionReconciliations).toBe(1);
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);
    expect(await reconcileOperatorPendingConsumptionsNow()).toMatchObject({
      reconciled: 0,
      remaining: 1,
      committedPendingRemaining: 1,
      ambiguousCustodyCount: 0,
      completed: false
    });
  });

  it('FP-A9: duplicate ACK is idempotent while conflicting ACK / competing completion is rejected', async () => {
    const rt = await initTempRuntime('gf-fpa-09-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    // (a) Idempotent duplicate ACK when Stage 4 sidecar cleanup failed on first ACK:
    const convDup = 'fa09000000000001';
    const bDup = await createReadyBarrier(boot.base, boot.headers, convDup, 19, 'a-fpa9-dup');
    const cDup = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: bDup.barrierId, conversationId: convDup, source: bDup.prime.source }, boot.headers);
    const pDup = cDup.body.canonicalDeliveryText as string;
    const revDup = cDup.body.resultRevision as string;
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: bDup.barrierId, conversationId: convDup, deliveryAttemptId: 'att-fpa9-dup', payloadText: pDup, resultRevision: revDup,
      priorRowAnchorId: 'a-fpa9-dup', observedPriorAssistantId: 'a-fpa9-dup', source: bDup.prime.source
    }, boot.headers)).status).toBe(200);

    setBarrierWriteFaultHookForTests((stage) => {
      if (stage === 'cleanup') throw new Error('EIO: defer cleanup to test duplicate ACK');
    });
    const firstAck = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: bDup.barrierId, conversationId: convDup, deliveryAttemptId: 'att-fpa9-dup', resultRevision: revDup,
      sent: true, acceptedUserMessageId: 'u-fpa9-dup', observedPayloadSha256: canonicalBarrierPayloadSha256(pDup),
      observedPriorAssistantId: 'a-fpa9-dup', observedPriorUserRowId: 'a-fpa9-dup', source: bDup.prime.source
    }, boot.headers);
    expect(firstAck.status).toBe(200);
    expect(firstAck.body.consumedMessages).toBe(1);
    setBarrierWriteFaultHookForTests(null);

    const dupAck = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: bDup.barrierId, conversationId: convDup, deliveryAttemptId: 'att-fpa9-dup', resultRevision: revDup,
      sent: true, acceptedUserMessageId: 'u-fpa9-dup', observedPayloadSha256: canonicalBarrierPayloadSha256(pDup),
      observedPriorAssistantId: 'a-fpa9-dup', observedPriorUserRowId: 'a-fpa9-dup', source: bDup.prime.source
    }, boot.headers);
    expect(dupAck.status).toBe(200);
    expect(dupAck.body).toMatchObject({ ok: true, phase: 'completed', consumedMessages: 0 });
    expect(getBarrierById(bDup.barrierId)).toBeNull();

    // (b) Conflicting ACK (`deliveryAttemptId` mismatch) and conflicting cancel dismiss both rejected:
    const convConf = 'fa09000000000002';
    const bConf = await createReadyBarrier(boot.base, boot.headers, convConf, 20, 'a-fpa9-conf');
    const cConf = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: bConf.barrierId, conversationId: convConf, source: bConf.prime.source }, boot.headers);
    const pConf = cConf.body.canonicalDeliveryText as string;
    const revConf = cConf.body.resultRevision as string;
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: bConf.barrierId, conversationId: convConf, deliveryAttemptId: 'att-fpa9-conf', payloadText: pConf, resultRevision: revConf,
      priorRowAnchorId: 'a-fpa9-conf', observedPriorAssistantId: 'a-fpa9-conf', source: bConf.prime.source
    }, boot.headers)).status).toBe(200);

    const wrongAttemptAck = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: bConf.barrierId, conversationId: convConf, deliveryAttemptId: 'att-fpa9-DIFFERENT', resultRevision: revConf,
      sent: true, acceptedUserMessageId: 'u-fpa9-wrong', observedPayloadSha256: canonicalBarrierPayloadSha256(pConf),
      observedPriorAssistantId: 'a-fpa9-conf', observedPriorUserRowId: 'a-fpa9-conf', source: bConf.prime.source
    }, boot.headers);
    expect(wrongAttemptAck.status).toBe(409);
    expect(wrongAttemptAck.body.error).toBe('delivery_attempt_mismatch');
  });

  it('FP-A10: concurrent ACK versus cancellation arbitrates deterministically without torn state', async () => {
    const rt = await initTempRuntime('gf-fpa-10-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fa10000000000001';
    const b = await createReadyBarrier(boot.base, boot.headers, conv, 21, 'a-fpa10');
    const claim = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot.headers);
    const payloadText = claim.body.canonicalDeliveryText as string;
    const rev = claim.body.resultRevision as string;
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpa10', payloadText, resultRevision: rev,
      priorRowAnchorId: 'a-fpa10', observedPriorAssistantId: 'a-fpa10', source: b.prime.source
    }, boot.headers)).status).toBe(200);

    let releaseWrite!: () => void;
    let enteredWrite!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { enteredWrite = resolve; });
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    let hooked = false;
    setMcpBridgeLedgerWriteFaultHookForTests(async (_rev, keys) => {
      if (!hooked && keys.has(b.parentKey)) {
        hooked = true;
        enteredWrite();
        await writeGate;
      }
    });

    const ackPromise = httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpa10', resultRevision: rev,
      sent: true, acceptedUserMessageId: 'u-fpa10-ack', observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
      observedPriorAssistantId: 'a-fpa10', observedPriorUserRowId: 'a-fpa10', source: b.prime.source
    }, boot.headers);
    await enteredPromise;

    let cancelFinishedEarly = false;
    const cancelPromise = cancelBarrierForConversationNow(conv, 'stop', 'concurrent_stop_fpa10').then((r) => {
      cancelFinishedEarly = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(cancelFinishedEarly).toBe(false);

    setMcpBridgeLedgerWriteFaultHookForTests(null);
    releaseWrite();
    const [ackRes, cancelRes] = await Promise.all([ackPromise, cancelPromise]);
    expect(ackRes.status).toBe(200);
    expect(ackRes.body).toMatchObject({ ok: true, phase: 'completed', consumedMessages: 1 });
    expect(cancelRes.cancelled).toBe(false);
    expect(getBarrierById(b.barrierId)).toBeNull();
    const disk = await readDurable<{ calls: any[] }>('mcp-bridge-calls');
    const row = disk?.calls.find((c) => c.key === b.parentKey);
    expect(row?.state).toBe('completed');
    expect(row?.deliveryWitness?.acceptedUserMessageId).toBe('u-fpa10-ack');
  });
});

// ============================================================================
// GATE FP-B (LC-02, LC-03 / FP-02) — 14 Acceptance Cases
// ============================================================================

describe('Gate FP-B (LC-02, LC-03 / FP-02): Canonical Delivery, Positive Proof & Non-Recursive Authority Fence', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir, endpoint);
    dir = null;
    endpoint = null;
  });

  it('FP-B1: rejects incorrect canonical payload on Arm (canonical_payload_hash_mismatch) even when client echoes matching hash', async () => {
    const rt = await initTempRuntime('gf-fpb-01-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fb01000000000001';
    const b = await createReadyBarrier(boot.base, boot.headers, conv, 31, 'a-fpb1');
    const claim = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot.headers);
    expect(claim.status).toBe(200);
    const rev = claim.body.resultRevision as string;

    // 1. Tampered payload with client self-echoing tampered hash -> MUST reject 409 canonical_payload_hash_mismatch!
    const tampered = '```cos-mcp-result\n{"callId":"fake","ok":true,"result":"tampered"}\n```';
    const tamperedRes = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpb1-tamp',
      payloadText: tampered, expectedCanonicalPayloadSha256: canonicalBarrierPayloadSha256(tampered),
      resultRevision: rev, priorRowAnchorId: 'a-fpb1', observedPriorAssistantId: 'a-fpb1', source: b.prime.source
    }, boot.headers);
    expect(tamperedRes.status).toBe(409);
    expect(tamperedRes.body).toMatchObject({ authorized: false, error: 'canonical_payload_hash_mismatch' });

    // 2. Raw unwrapped content[0].text (not canonical cos-mcp-result envelope) -> MUST reject 409!
    const rawRes = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpb1-raw',
      payloadText: claim.body.result.content[0].text,
      resultRevision: rev, priorRowAnchorId: 'a-fpb1', observedPriorAssistantId: 'a-fpb1', source: b.prime.source
    }, boot.headers);
    expect(rawRes.status).toBe(409);
    expect(rawRes.body).toMatchObject({ authorized: false, error: 'canonical_payload_hash_mismatch' });
    expect(getBarrierById(b.barrierId)?.phase).toBe('result_ready');
  });

  it('FP-B2: rejects missing/compacted pinned prior output on Claim and Arm without ever fabricating output', async () => {
    const rt = await initTempRuntime('gf-fpb-02-');
    dir = rt.dir;
    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;

    const conv = 'fb02000000000001';
    const b = await createReadyBarrier(boot1.base, boot1.headers, conv, 32, 'a-fpb2', { priorBatchCallIds: ['prior-fpb2'] });
    const priorKey = mcpCallKey(conv, 'prior-fpb2');
    const claimBefore = await httpJson(`${boot1.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot1.headers);
    expect(claimBefore.status).toBe(200);
    const canonicalText = claimBefore.body.canonicalDeliveryText as string;
    const rev = claimBefore.body.resultRevision as string;

    // Simulate missing/compacted prior output on disk and cold-restart keeping disk:
    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, boot1.slot, endpoint, async () => {
      const ledger = await readDurable<{ version: 1; calls: any[] }>('mcp-bridge-calls');
      const priorRow = ledger!.calls.find((c) => c.key === priorKey);
      expect(priorRow).toBeTruthy();
      priorRow.responseCompacted = true;
      priorRow.response = { status: 200, body: { compacted: true } };
      await writeDurableNow('mcp-bridge-calls', ledger, { sync: true });
    });
    endpoint = boot2.endpoint;

    const claimAfter = await httpJson(`${boot2.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot2.headers);
    expect(claimAfter.status).toBe(409);
    expect(claimAfter.body.error).toBe('pinned_prior_outputs_missing');

    const armAfter = await httpJson(`${boot2.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpb2-missing',
      payloadText: canonicalText, resultRevision: rev,
      priorRowAnchorId: 'a-fpb2', observedPriorAssistantId: 'a-fpb2', source: b.prime.source
    }, boot2.headers);
    expect(armAfter.status).toBe(409);
    expect(armAfter.body.error).toBe('pinned_prior_outputs_missing');
  });

  it('FP-B3: rejects unauthorized archived delivery, permits verified archived delivery with matching artifact, and NEVER consumes omitted report IDs', async () => {
    const rt = await initTempRuntime('gf-fpb-03-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    // (a) Small inline barrier has NO archivedDelivery -> requesting `deliveryMode: 'archived'` fails closed!
    const convInline = 'fb03000000000001';
    const bInline = await createReadyBarrier(boot.base, boot.headers, convInline, 33, 'a-fpb3-inline');
    const cInline = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: bInline.barrierId, conversationId: convInline, source: bInline.prime.source }, boot.headers);
    expect(cInline.body.archivedDelivery).toBeUndefined();
    const unauthArch = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: bInline.barrierId, conversationId: convInline, deliveryAttemptId: 'att-fpb3-unauth',
      deliveryMode: 'archived', payloadText: cInline.body.canonicalDeliveryText, resultRevision: cInline.body.resultRevision,
      priorRowAnchorId: 'a-fpb3-inline', observedPriorAssistantId: 'a-fpb3-inline', source: bInline.prime.source
    }, boot.headers);
    expect(unauthArch.status).toBe(409);
    expect(unauthArch.body).toMatchObject({ authorized: false, error: 'unauthorized_archived_delivery' });

    // (b) Oversized barrier (>24,000 chars via pinned prior outputs + worker reports) builds a server-verified
    //     `archivedDelivery`; with `any_terminal` waking on worker #1 while worker #2 finishes right after,
    //     confirming archived delivery consumes ONLY worker #1's archived report ID and NEVER consumes worker #2!
    const bigSeed = Array.from({ length: 140 }, (_, i) => `LINE_${String(i).padStart(3, '0')}_${'X'.repeat(110)}`).join('\n');
    await fs.writeFile(path.join(rt.workspaceDir, 'seed.txt'), bigSeed, 'utf8');

    const convArch = 'fb03000000000002';
    const sessArch = await createSession({
      conversationId: convArch,
      provider: 'gemini',
      title: 'Archived Delivery Barrier',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convArch]: SLOT_A }
    });
    const primeArch = await mintGeminiPrime(boot.base, boot.headers, sessArch.id, convArch, 34);
    for (const priorId of ['prior-arch-1', 'prior-arch-2']) {
      expect((await httpJson(`${boot.base}/mcp-bridge/call`, 'POST', {
        ...primeArch.authority, callId: priorId, surface: 'core', name: 'read', arguments: { paths: ['/workspace/seed.txt'] }
      }, boot.headers)).status).toBe(200);
    }
    const callerArchBase: Caller = { requestId: null, conversationId: convArch, sessionId: sessArch.id };
    const spawnedArch = spawnAgents({
      caller: callerArchBase,
      workers: [{ task: 'Archived worker 1', provider: 'chatgpt' }, { task: 'Archived worker 2', provider: 'chatgpt' }]
    });
    const wcArch1 = randomUUID();
    const wcArch2 = randomUUID();
    expect(bindConversation(spawnedArch.created[0]!.id, wcArch1, spawnedArch.runId)).toBe(true);
    expect(bindConversation(spawnedArch.created[1]!.id, wcArch2, spawnedArch.runId)).toBe(true);

    const waitArch = await httpJson(`${boot.base}/mcp-bridge/call`, 'POST', {
      ...primeArch.authority,
      callId: 'wait-fpb3-arch',
      surface: 'core',
      name: 'agents',
      arguments: { action: 'wait', mode: 'any', timeout_ms: 60_000 },
      capabilities: { durableWaitBarrier: 1 },
      fastPathMs: 10,
      priorBatchCallIds: ['prior-arch-1', 'prior-arch-2'],
      sourceAssistantTurn: { messageId: 'a-fpb3-arch', turnId: 't-34', blocksSignature: 'sig-34' }
    }, boot.headers);
    expect(waitArch.status).toBe(202);
    const archBarrierId = waitArch.body.barrierId as string;

    // Finish worker #1 -> barrier enters `result_ready` with `archivedDelivery.archivedReportIds === [keptReportId]`:
    const done1 = await finishWorkerCleanly(wcArch1, spawnedArch.runId, 'ARCHIVED_REPORT_ONE_INCLUDED');
    await vi.waitFor(() => expect(getBarrierById(archBarrierId)?.phase).toBe('result_ready'), { timeout: 4_000, interval: 15 });
    // Now finish worker #2 AFTER result assembly -> report #2 is in Prime inbox, OMITTED from `archivedReportIds`!
    const done2 = await finishWorkerCleanly(wcArch2, spawnedArch.runId, 'REPORT_TWO_OMITTED_FROM_ARCHIVE');
    const keptReportId = done1.reportId;
    const omittedReportId = done2.reportId;

    const cArch = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: archBarrierId, conversationId: convArch, source: primeArch.source }, boot.headers);
    expect(cArch.status).toBe(200);
    expect(cArch.body.archivedDelivery).toBeTruthy();
    const archived = cArch.body.archivedDelivery as {
      deliveryText: string;
      payloadSha256: string;
      archivedArtifactPath: string;
      archivedReportIds: string[];
      preservedPriorBatchKeys: string[];
    };
    expect(archived.archivedReportIds).toEqual([keptReportId]);
    expect(archived.preservedPriorBatchKeys).toHaveLength(2);

    // Tampered archived text -> rejected 409 canonical_payload_hash_mismatch!
    const badArchText = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: archBarrierId, conversationId: convArch, deliveryAttemptId: 'att-fpb3-badtext',
      deliveryMode: 'archived', payloadText: `${archived.deliveryText}\nTAMPERED`, resultRevision: cArch.body.resultRevision,
      priorRowAnchorId: 'a-fpb3-arch', observedPriorAssistantId: 'a-fpb3-arch', source: primeArch.source
    }, boot.headers);
    expect(badArchText.status).toBe(409);
    expect(badArchText.body.error).toBe('canonical_payload_hash_mismatch');

    const okArchArm = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: archBarrierId, conversationId: convArch, deliveryAttemptId: 'att-fpb3-ok',
      deliveryMode: 'archived', payloadText: archived.deliveryText, resultRevision: cArch.body.resultRevision,
      priorRowAnchorId: 'a-fpb3-arch', observedPriorAssistantId: 'a-fpb3-arch', source: primeArch.source
    }, boot.headers);
    expect(okArchArm.status).toBe(200);
    expect(okArchArm.body.deliveryMode).toBe('archived');

    const okArchAck = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: archBarrierId, conversationId: convArch, deliveryAttemptId: 'att-fpb3-ok',
      resultRevision: cArch.body.resultRevision, sent: true, acceptedUserMessageId: 'u-fpb3-arch-sent',
      observedPayloadSha256: archived.payloadSha256, observedPriorAssistantId: 'a-fpb3-arch',
      observedPriorUserRowId: 'a-fpb3-arch', source: primeArch.source
    }, boot.headers);
    expect(okArchAck.status).toBe(200);
    expect(okArchAck.body.consumedMessages).toBe(1);
    // Omitted report #2 MUST still be unconsumed & offerable!
    const remaining = peekOfferableAgentMessages({ ...callerArchBase, runId: spawnedArch.runId });
    expect(remaining.map((m) => m.id)).toEqual([omittedReportId]);

    // (c) Broken archived artifact (deleted/missing backing artifact file on disk) MUST fail closed `409 unauthorized_archived_delivery`!
    const convBroken = 'fb03000000000003';
    const bBroken = await createReadyBarrier(boot.base, boot.headers, convBroken, 35, 'a-fpb3-broken', {
      priorBatchCallIds: ['prior-broken-1', 'prior-broken-2'],
      workerSummaries: ['BROKEN_ARCH_REPORT']
    });
    const cBroken = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: bBroken.barrierId, conversationId: convBroken, source: bBroken.prime.source }, boot.headers);
    expect(cBroken.body.archivedDelivery).toBeTruthy();
    const brokenAttachId = cBroken.body.archivedDelivery.archivedArtifactPath as string;
    // Physically delete the backing archived attachment file from disk!
    async function deleteAttachmentFiles(root: string, needle: string): Promise<number> {
      let deleted = 0;
      const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const full = path.join(root, entry.name);
        if (entry.isDirectory()) {
          deleted += await deleteAttachmentFiles(full, needle);
        } else if (entry.name.includes(needle)) {
          await fs.unlink(full);
          deleted += 1;
        }
      }
      return deleted;
    }
    expect(await deleteAttachmentFiles(path.join(rt.dir, 'sessions'), brokenAttachId)).toBeGreaterThanOrEqual(1);

    const brokenArchArm = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: bBroken.barrierId, conversationId: convBroken, deliveryAttemptId: 'att-fpb3-broken',
      deliveryMode: 'archived', payloadText: cBroken.body.archivedDelivery.deliveryText, resultRevision: cBroken.body.resultRevision,
      priorRowAnchorId: 'a-fpb3-broken', observedPriorAssistantId: 'a-fpb3-broken', source: bBroken.prime.source
    }, boot.headers);
    expect(brokenArchArm.status).toBe(409);
    expect(brokenArchArm.body).toMatchObject({ authorized: false, error: 'unauthorized_archived_delivery' });
  });

  it('FP-B4: missing or sent:false on /delivery-ack fails closed, and clicked:true + sent:false transitions to delivery_unknown without consuming reports', async () => {
    const rt = await initTempRuntime('gf-fpb-04-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fb04000000000001';
    const b = await createReadyBarrier(boot.base, boot.headers, conv, 36, 'a-fpb4');
    const claim = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot.headers);
    const payloadText = claim.body.canonicalDeliveryText as string;
    const rev = claim.body.resultRevision as string;
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpb4', payloadText, resultRevision: rev,
      priorRowAnchorId: 'a-fpb4', observedPriorAssistantId: 'a-fpb4', source: b.prime.source
    }, boot.headers)).status).toBe(200);

    // 1. Omitting `sent` -> 409 positive_send_proof_required
    const omitSent = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpb4', resultRevision: rev,
      acceptedUserMessageId: 'u-fpb4-omit', observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
      observedPriorAssistantId: 'a-fpb4', observedPriorUserRowId: 'a-fpb4', source: b.prime.source
    }, boot.headers);
    expect(omitSent.status).toBe(409);
    expect(omitSent.body.error).toBe('positive_send_proof_required');
    expect(getBarrierById(b.barrierId)?.phase).toBe('delivery_intent');

    // 2. `sent: false, clicked: false` -> 409 positive_send_proof_required
    const falseNoClick = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpb4', sent: false, clicked: false
    }, boot.headers);
    expect(falseNoClick.status).toBe(409);
    expect(falseNoClick.body.error).toBe('positive_send_proof_required');

    // 3. `clicked: true, sent: false` -> transitions to `delivery_unknown` WITHOUT consuming reports!
    const clickedUnconfirmed = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpb4', clicked: true, sent: false, reason: 'dom_timeout'
    }, boot.headers);
    expect(clickedUnconfirmed.status).toBe(200);
    expect(clickedUnconfirmed.body).toEqual({ ok: false, outcome: 'delivery_unknown' });
    expect(getBarrierById(b.barrierId)?.phase).toBe('delivery_unknown');
    // Dismiss proves report was NOT consumed:
    expect(await resolveUnknownBarrierByUserNow({ barrierId: b.barrierId, action: 'dismiss' })).toEqual({ ok: true });
    expect(peekOfferableAgentMessages(b.caller)).toHaveLength(1);
  });

  it('FP-B5: rejects incorrect receipt hash, prior row anchor, or source assistant turn on /delivery-ack', async () => {
    const rt = await initTempRuntime('gf-fpb-05-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const cases = [
      { conv: 'fb05000000000001', tab: 37, expectedError: 'payload_hash_mismatch', patch: { observedPayloadSha256: 'f'.repeat(64) } },
      { conv: 'fb05000000000002', tab: 38, expectedError: 'prior_row_anchor_mismatch', patch: { observedPriorUserRowId: 'a-WRONG-ANCHOR' } },
      { conv: 'fb05000000000003', tab: 39, expectedError: 'source_assistant_turn_mismatch', patch: { observedPriorAssistantId: 'a-WRONG-ASSISTANT' } }
    ] as const;

    for (const c of cases) {
      const anchor = `a-fpb5-${c.tab}`;
      const b = await createReadyBarrier(boot.base, boot.headers, c.conv, c.tab, anchor);
      const claim = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: c.conv, source: b.prime.source }, boot.headers);
      const payloadText = claim.body.canonicalDeliveryText as string;
      const rev = claim.body.resultRevision as string;
      expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
        barrierId: b.barrierId, conversationId: c.conv, deliveryAttemptId: `att-${c.tab}`, payloadText, resultRevision: rev,
        priorRowAnchorId: anchor, observedPriorAssistantId: anchor, source: b.prime.source
      }, boot.headers)).status).toBe(200);

      const ackRes = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
        barrierId: b.barrierId, conversationId: c.conv, deliveryAttemptId: `att-${c.tab}`, resultRevision: rev,
        sent: true, acceptedUserMessageId: `u-bad-${c.tab}`,
        observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
        observedPriorAssistantId: anchor, observedPriorUserRowId: anchor, source: b.prime.source,
        ...c.patch
      }, boot.headers);
      expect(ackRes.status).toBe(409);
      expect(ackRes.body.error).toBe(c.expectedError);
      expect(getBarrierById(b.barrierId)?.phase).toBe('delivery_unknown');
    }
  });

  it('FP-B6: rejects changed or missing canonical resultRevision between Claim, Arm, and ACK', async () => {
    const rt = await initTempRuntime('gf-fpb-06-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fb06000000000001';
    const b = await createReadyBarrier(boot.base, boot.headers, conv, 40, 'a-fpb6');
    const claim = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot.headers);
    const payloadText = claim.body.canonicalDeliveryText as string;
    const rev = claim.body.resultRevision as string;

    // `/mcp-bridge/barrier/arm` requires explicit `resultRevision`:
    const missingRev = await httpJson(`${boot.base}/mcp-bridge/barrier/arm`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpb6-missing', payloadText,
      priorRowAnchorId: 'a-fpb6', observedPriorAssistantId: 'a-fpb6', source: b.prime.source
    }, boot.headers);
    expect(missingRev.status).toBe(409);
    expect(missingRev.body.error).toBe('missing_result_revision');

    // Stale/wrong `resultRevision` rejected on arm:
    const wrongRev = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpb6-wrong', payloadText,
      resultRevision: 'rev-stale-999999', priorRowAnchorId: 'a-fpb6', observedPriorAssistantId: 'a-fpb6', source: b.prime.source
    }, boot.headers);
    expect(wrongRev.status).toBe(409);
    expect(wrongRev.body.error).toBe('result_revision_mismatch');

    // Valid arm succeeds, then wrong `resultRevision` on ACK rejected -> delivery_unknown:
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/arm`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpb6-ok', payloadText,
      resultRevision: rev, priorRowAnchorId: 'a-fpb6', observedPriorAssistantId: 'a-fpb6', source: b.prime.source
    }, boot.headers)).status).toBe(200);

    const wrongAckRev = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpb6-ok',
      resultRevision: 'rev-changed-on-ack', sent: true, acceptedUserMessageId: 'u-fpb6-bad',
      observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
      observedPriorAssistantId: 'a-fpb6', observedPriorUserRowId: 'a-fpb6', source: b.prime.source
    }, boot.headers);
    expect(wrongAckRev.status).toBe(409);
    expect(wrongAckRev.body.error).toBe('result_revision_mismatch');
    expect(getBarrierById(b.barrierId)?.phase).toBe('delivery_unknown');
  });

  it('FP-B7: authority revocation (slotGeneration bump) while queued behind another barrier op is rejected BEFORE writing delivery_intent', async () => {
    const rt = await initTempRuntime('gf-fpb-07-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fb07000000000001';
    const b = await createReadyBarrier(boot.base, boot.headers, conv, 41, 'a-fpb7');
    const claim = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot.headers);
    const payloadText = claim.body.canonicalDeliveryText as string;
    const rev = claim.body.resultRevision as string;

    let intentWriteCalls = 0;
    setBarrierWriteFaultHookForTests((stage) => {
      if (stage === 'delivery_intent') intentWriteCalls += 1;
    });

    // Hold `withBarrierOpFence(b.parentKey)` with a prior operation while queueing Arm behind it:
    let releaseFence!: () => void;
    let enteredFence!: () => void;
    const fenceEntered = new Promise<void>((resolve) => { enteredFence = resolve; });
    const fenceGate = new Promise<void>((resolve) => { releaseFence = resolve; });
    const blocker = withBarrierOpFence(b.parentKey, async () => {
      enteredFence();
      await fenceGate;
    });
    await fenceEntered;

    const armPromise = armBarrierDeliveryIntentNow({
      barrierId: b.barrierId,
      conversationId: conv,
      slotId: boot.slot.slotId,
      slotGeneration: boot.slot.slotGeneration,
      document: { browserId: boot.slot.browserId, ...b.prime.source },
      deliveryAttemptId: 'att-fpb7-queued',
      payloadText,
      resultRevision: rev,
      priorRowAnchorId: 'a-fpb7',
      observedPriorAssistantId: 'a-fpb7'
    });

    // While Arm is queued behind the op fence, revoke & re-enroll Slot A (bumping slotGeneration 1 -> 2!):
    mainGeminiBrowserOwner.revoke(boot.slot.slotId);
    const reEnrolled = await enrollSyntheticGeminiSlot(rt.dir, SLOT_A, 'pro', true, boot.slot.browserId);
    expect(reEnrolled.slotGeneration).toBeGreaterThan(boot.slot.slotGeneration);

    releaseFence();
    await blocker;
    const armRes = await armPromise;
    expect(armRes).toEqual({ authorized: false, reason: 'gemini_slot_revoked' });
    // Rejected strictly BEFORE any `delivery_intent` write!
    expect(intentWriteCalls).toBe(0);
    expect(getBarrierById(b.barrierId)?.phase).toBe('result_ready');
  });

  it('FP-B8: authority revocation DURING delivery_intent fsync triggers non-recursive unlocked pre-click abort inside held withBarrierOpFence (zero deadlock!)', async () => {
    const rt = await initTempRuntime('gf-fpb-08-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fb08000000000001';
    const b = await createReadyBarrier(boot.base, boot.headers, conv, 42, 'a-fpb8');
    const claim = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot.headers);
    const payloadText = claim.body.canonicalDeliveryText as string;
    const rev = claim.body.resultRevision as string;

    let revokedDuringFsync = false;
    let abortWriteSeen = false;
    setBarrierWriteFaultHookForTests((stage) => {
      if (stage === 'delivery_intent' && !revokedDuringFsync) {
        revokedDuringFsync = true;
        // Revoke Slot A right inside the `delivery_intent` fsync while `withBarrierOpFence` is HELD!
        mainGeminiBrowserOwner.revoke(boot.slot.slotId);
      } else if (stage === 'delivery_intent_abort') {
        abortWriteSeen = true;
      }
    });

    const t0 = Date.now();
    const armRes = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpb8-midfsync', payloadText, resultRevision: rev,
      priorRowAnchorId: 'a-fpb8', observedPriorAssistantId: 'a-fpb8', source: b.prime.source
    }, boot.headers);
    const elapsedMs = Date.now() - t0;

    expect(revokedDuringFsync).toBe(true);
    expect(abortWriteSeen).toBe(true);
    expect(elapsedMs).toBeLessThan(5_000); // Zero self-deadlock inside `withBarrierOpFence`!
    expect(armRes.status).toBe(403);
    expect(armRes.body).toMatchObject({ authorized: false, error: 'gemini_slot_revoked' });
    // Cleanly rolled back to `result_ready` with receipt cleared!
    expect(getBarrierById(b.barrierId)?.phase).toBe('result_ready');
    expect(getBarrierById(b.barrierId)?.deliveryReceipt).toBeUndefined();
  });

  it('FP-B9: stop or compaction while queued behind barrier op fence rejects Arm before intent write', async () => {
    const rt = await initTempRuntime('gf-fpb-09-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    // (a) Stop/block while queued:
    const convStop = 'fb09000000000001';
    const bStop = await createReadyBarrier(boot.base, boot.headers, convStop, 43, 'a-fpb9-stop');
    const cStop = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: bStop.barrierId, conversationId: convStop, source: bStop.prime.source }, boot.headers);
    let intentWritesStop = 0;
    setBarrierWriteFaultHookForTests((stage) => { if (stage === 'delivery_intent') intentWritesStop += 1; });

    let releaseStopFence!: () => void;
    let enteredStopFence!: () => void;
    const stopEntered = new Promise<void>((r) => { enteredStopFence = r; });
    const stopGate = new Promise<void>((r) => { releaseStopFence = r; });
    const stopBlocker = withBarrierOpFence(bStop.parentKey, async () => { enteredStopFence(); await stopGate; });
    await stopEntered;

    const armStopPromise = armBarrierDeliveryIntentNow({
      barrierId: bStop.barrierId, conversationId: convStop, slotId: boot.slot.slotId, slotGeneration: boot.slot.slotGeneration,
      document: { browserId: boot.slot.browserId, ...bStop.prime.source }, deliveryAttemptId: 'att-fpb9-stop',
      payloadText: cStop.body.canonicalDeliveryText, resultRevision: cStop.body.resultRevision,
      priorRowAnchorId: 'a-fpb9-stop', observedPriorAssistantId: 'a-fpb9-stop'
    });
    setChatBlocked(convStop, true);
    releaseStopFence();
    await stopBlocker;
    expect(await armStopPromise).toEqual({ authorized: false, reason: 'barrier_delivery_blocked' });
    expect(intentWritesStop).toBe(0);

    // (b) Compaction while queued:
    const convComp = 'fb09000000000002';
    const bComp = await createReadyBarrier(boot.base, boot.headers, convComp, 44, 'a-fpb9-comp');
    const cComp = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: bComp.barrierId, conversationId: convComp, source: bComp.prime.source }, boot.headers);
    let intentWritesComp = 0;
    setBarrierWriteFaultHookForTests((stage) => { if (stage === 'delivery_intent') intentWritesComp += 1; });

    let releaseCompFence!: () => void;
    let enteredCompFence!: () => void;
    const compEntered = new Promise<void>((r) => { enteredCompFence = r; });
    const compGate = new Promise<void>((r) => { releaseCompFence = r; });
    const compBlocker = withBarrierOpFence(bComp.parentKey, async () => { enteredCompFence(); await compGate; });
    await compEntered;

    const armCompPromise = armBarrierDeliveryIntentNow({
      barrierId: bComp.barrierId, conversationId: convComp, slotId: boot.slot.slotId, slotGeneration: boot.slot.slotGeneration,
      document: { browserId: boot.slot.browserId, ...bComp.prime.source }, deliveryAttemptId: 'att-fpb9-comp',
      payloadText: cComp.body.canonicalDeliveryText, resultRevision: cComp.body.resultRevision,
      priorRowAnchorId: 'a-fpb9-comp', observedPriorAssistantId: 'a-fpb9-comp'
    });
    expect(await openLocalHistoryResumeNow(bComp.sessionId, { targetSlotId: SLOT_A })).not.toBeNull();
    releaseCompFence();
    await compBlocker;
    expect(await armCompPromise).toEqual({ authorized: false, reason: 'barrier_delivery_compacting' });
    expect(intentWritesComp).toBe(0);
  });

  it('FP-B10: feature disable versus Arm race arbitrates cleanly without clobbering armed intent or losing early wake', async () => {
    const rt = await initTempRuntime('gf-fpb-10-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const convArm = 'fb10000000000001';
    const bArm = await createReadyBarrier(boot.base, boot.headers, convArm, 45, 'a-fpb10-arm');
    const cArm = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: bArm.barrierId, conversationId: convArm, source: bArm.prime.source }, boot.headers);

    // Companion actively suspended barrier:
    const convSusp = 'fb10000000000002';
    const sessSusp = await createSession({ conversationId: convSusp, provider: 'gemini', title: 'FPB10 Susp', geminiSlotId: SLOT_A, geminiConversationSlots: { [convSusp]: SLOT_A } });
    const primeSusp = await mintGeminiPrime(boot.base, boot.headers, sessSusp.id, convSusp, 46);
    const sp = spawnAgents({ caller: { requestId: null, conversationId: convSusp, sessionId: sessSusp.id }, workers: [{ task: 'Keep running', provider: 'chatgpt' }] });
    expect(bindConversation(sp.created[0]!.id, randomUUID(), sp.runId)).toBe(true);
    const waitSusp = await httpJson(`${boot.base}/mcp-bridge/call`, 'POST', {
      ...primeSusp.authority, callId: 'wait-fpb10-susp', surface: 'core', name: 'agents',
      arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 }, capabilities: { durableWaitBarrier: 1 }, fastPathMs: 10
    }, boot.headers);
    expect(waitSusp.status).toBe(202);
    const suspBarrierId = waitSusp.body.barrierId as string;

    let releaseWrite!: () => void;
    let enteredWrite!: () => void;
    const entered = new Promise<void>((r) => { enteredWrite = r; });
    const gate = new Promise<void>((r) => { releaseWrite = r; });
    let hooked = false;
    setBarrierWriteFaultHookForTests(async (stage) => {
      if (stage === 'delivery_intent' && !hooked) { hooked = true; enteredWrite(); await gate; }
    });

    const armPromise = httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: bArm.barrierId, conversationId: convArm, deliveryAttemptId: 'att-fpb10',
      payloadText: cArm.body.canonicalDeliveryText, resultRevision: cArm.body.resultRevision,
      priorRowAnchorId: 'a-fpb10-arm', observedPriorAssistantId: 'a-fpb10-arm', source: bArm.prime.source
    }, boot.headers);
    await entered;

    const disablePromise = setDurableWaitBarriersEnabled(false);
    await new Promise((r) => setTimeout(r, 20));
    setBarrierWriteFaultHookForTests(null);
    releaseWrite();

    const [armRes] = await Promise.all([armPromise, disablePromise]);
    expect(armRes.status).toBe(200);
    expect(getBarrierById(bArm.barrierId)?.phase).toBe('delivery_intent');
    expect(getBarrierById(suspBarrierId)?.phase).toBe('result_ready');
    expect(getBarrierById(suspBarrierId)?.resultPayload?.wakeReason).toBe('feature_disabled_early_wake');
  });

  it('FP-B11: ACK versus cancel race arbitrates cleanly via per-barrier op fence', async () => {
    const rt = await initTempRuntime('gf-fpb-11-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fb11000000000001';
    const b = await createReadyBarrier(boot.base, boot.headers, conv, 47, 'a-fpb11');
    const claim = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot.headers);
    const payloadText = claim.body.canonicalDeliveryText as string;
    const rev = claim.body.resultRevision as string;
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpb11', payloadText, resultRevision: rev,
      priorRowAnchorId: 'a-fpb11', observedPriorAssistantId: 'a-fpb11', source: b.prime.source
    }, boot.headers)).status).toBe(200);

    let releaseWrite!: () => void;
    let enteredWrite!: () => void;
    const entered = new Promise<void>((r) => { enteredWrite = r; });
    const gate = new Promise<void>((r) => { releaseWrite = r; });
    let hooked = false;
    setMcpBridgeLedgerWriteFaultHookForTests(async (_rev, keys) => {
      if (!hooked && keys.has(b.parentKey)) { hooked = true; enteredWrite(); await gate; }
    });

    const ackPromise = httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpb11', resultRevision: rev,
      sent: true, acceptedUserMessageId: 'u-fpb11-sent', observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
      observedPriorAssistantId: 'a-fpb11', observedPriorUserRowId: 'a-fpb11', source: b.prime.source
    }, boot.headers);
    await entered;

    const cancelHttpPromise = httpJson(`${boot.base}/mcp-bridge/barrier/cancel`, 'POST', {
      conversationId: conv, kind: 'stop', reason: 'fpb11_stop_race'
    }, boot.headers);
    await new Promise((r) => setTimeout(r, 20));
    setMcpBridgeLedgerWriteFaultHookForTests(null);
    releaseWrite();

    const [ackRes, cancelRes] = await Promise.all([ackPromise, cancelHttpPromise]);
    expect(ackRes.status).toBe(200);
    expect(ackRes.body).toMatchObject({ ok: true, phase: 'completed', consumedMessages: 1 });
    expect(cancelRes.body.cancelled).toBe(false);
    expect(getBarrierById(b.barrierId)).toBeNull();
  });

  it('FP-B12: ambiguous pre-click abort persistence during post-write revocation remains fail-closed (delivery_unknown, cancelAmbiguous:true, canRetryWithDuplicateRisk:false, NEVER result_ready, zero ghost retry, survives cold restart)', async () => {
    const rt = await initTempRuntime('gf-fpb-12-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fb12000000000001';
    const b = await createReadyBarrier(boot.base, boot.headers, conv, 48, 'a-fpb12');
    const claim = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot.headers);
    const payloadText = claim.body.canonicalDeliveryText as string;
    const rev = claim.body.resultRevision as string;

    // Inject a REAL `fs.open` failure inside `writeDurableNow(..., { sync: true })` ONLY for the
    // `delivery_intent_abort` write (allowing `delivery_intent` to land and disk to recover immediately
    // for the subsequent `markBarrierDeliveryUnknownUnlocked` durable write).
    let revokedMidWrite = false;
    let failNextSidecarOpen = false;
    let failedAbortOpenCount = 0;
    const realFsOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (filePath: any, flags?: any, mode?: any) => {
      if (failNextSidecarOpen && String(filePath).includes(`${MCP_BRIDGE_BARRIERS_STATE}.json`)) {
        failNextSidecarOpen = false;
        failedAbortOpenCount += 1;
        const err = new Error('ENOSPC: real fs.open failure during delivery_intent_abort') as NodeJS.ErrnoException;
        err.code = 'ENOSPC';
        throw err;
      }
      return realFsOpen(filePath, flags, mode);
    }) as typeof fs.open);

    setBarrierWriteFaultHookForTests((stage) => {
      if (stage === 'delivery_intent' && !revokedMidWrite) {
        revokedMidWrite = true;
        mainGeminiBrowserOwner.revoke(boot.slot.slotId);
      } else if (stage === 'delivery_intent_abort') {
        failNextSidecarOpen = true;
      }
    });

    const armRes = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpb12-ambig', payloadText, resultRevision: rev,
      priorRowAnchorId: 'a-fpb12', observedPriorAssistantId: 'a-fpb12', source: b.prime.source
    }, boot.headers);
    setBarrierWriteFaultHookForTests(null);
    openSpy.mockRestore();

    expect(revokedMidWrite).toBe(true);
    expect(failedAbortOpenCount).toBe(1);
    expect(armRes.status).toBe(403);
    expect(armRes.body).toMatchObject({ authorized: false, error: 'gemini_slot_revoked' });

    // Failed `{ sync: true }` abort MUST NOT schedule a background durable retry timer!
    expect(hasPendingDurableWrite(MCP_BRIDGE_BARRIERS_STATE)).toBe(false);

    const live = getBarrierById(b.barrierId);
    expect(live?.phase).toBe('delivery_unknown'); // NEVER restored to `result_ready`!
    expect(live?.cancelAmbiguous).toBe(true);

    // Wait >700ms (past `WRITE_DELAY_MS` + first retry delay) to prove NO ghost retry reverts disk to `result_ready`:
    await new Promise((resolve) => setTimeout(resolve, 750));
    expect(hasPendingDurableWrite(MCP_BRIDGE_BARRIERS_STATE)).toBe(false);
    const diskAfterWait = await readDurable<{ barriers: Array<{ barrierId: string; phase: string; cancelAmbiguous?: boolean }> }>(
      MCP_BRIDGE_BARRIERS_STATE
    );
    const diskRec = diskAfterWait?.barriers.find((x) => x.barrierId === b.barrierId);
    expect(diskRec?.phase).toBe('delivery_unknown');
    expect(diskRec?.cancelAmbiguous).toBe(true);

    const recoveryItem = listOperatorRecoveryBarriers().find((i) => i.barrierId === b.barrierId);
    expect(recoveryItem?.canRetryWithDuplicateRisk).toBe(false);
    expect(
      await resolveUnknownBarrierByUserNow({ barrierId: b.barrierId, action: 'retry', userConfirmedDuplicateRisk: true })
    ).toEqual({ ok: false, reason: 'cancel_outcome_ambiguous' });

    // Re-enroll Slot A so cold restart can restore snapshots, then prove `delivery_unknown` + `cancelAmbiguous: true` survives cold restart!
    const reEnrolled = await enrollSyntheticGeminiSlot(rt.dir, SLOT_A, 'pro', true, boot.slot.browserId);
    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, reEnrolled, endpoint);
    endpoint = boot2.endpoint;
    await reconcileOperatorPendingConsumptionsNow();

    const afterRestart = getBarrierById(b.barrierId);
    expect(afterRestart?.phase).toBe('delivery_unknown');
    expect(afterRestart?.cancelAmbiguous).toBe(true);
    const restartRecoveryItem = listOperatorRecoveryBarriers().find((i) => i.barrierId === b.barrierId);
    expect(restartRecoveryItem?.canRetryWithDuplicateRisk).toBe(false);
    expect(
      await resolveUnknownBarrierByUserNow({ barrierId: b.barrierId, action: 'retry', userConfirmedDuplicateRisk: true })
    ).toEqual({ ok: false, reason: 'cancel_outcome_ambiguous' });
  });

  it('FP-B13: stopped/cancelled delivery_unknown has canRetryWithDuplicateRisk:false while pure ACK-lost delivery_unknown allows retry ONLY with userConfirmedDuplicateRisk:true and fresh attemptId', async () => {
    const rt = await initTempRuntime('gf-fpb-13-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    // 1. Pure ACK-lost `delivery_unknown` (`clicked: true, sent: false`):
    const convLost = 'fb13000000000001';
    const bLost = await createReadyBarrier(boot.base, boot.headers, convLost, 49, 'a-fpb13-lost');
    const cLost = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: bLost.barrierId, conversationId: convLost, source: bLost.prime.source }, boot.headers);
    const pLost = cLost.body.canonicalDeliveryText as string;
    const revLost = cLost.body.resultRevision as string;
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: bLost.barrierId, conversationId: convLost, deliveryAttemptId: 'att-fpb13-lost-1', payloadText: pLost, resultRevision: revLost,
      priorRowAnchorId: 'a-fpb13-lost', observedPriorAssistantId: 'a-fpb13-lost', source: bLost.prime.source
    }, boot.headers)).status).toBe(200);
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: bLost.barrierId, conversationId: convLost, deliveryAttemptId: 'att-fpb13-lost-1', clicked: true, sent: false
    }, boot.headers)).body).toEqual({ ok: false, outcome: 'delivery_unknown' });

    const lostItem = listOperatorRecoveryBarriers().find((i) => i.barrierId === bLost.barrierId);
    expect(lostItem?.canRetryWithDuplicateRisk).toBe(true);
    expect(await resolveUnknownBarrierByUserNow({ barrierId: bLost.barrierId, action: 'retry' })).toEqual({
      ok: false, reason: 'duplicate_risk_confirmation_required'
    });
    expect(await resolveUnknownBarrierByUserNow({ barrierId: bLost.barrierId, action: 'retry', userConfirmedDuplicateRisk: true })).toEqual({ ok: true });
    // Retry succeeds cleanly with a FRESH deliveryAttemptId:
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: bLost.barrierId, conversationId: convLost, deliveryAttemptId: 'att-fpb13-lost-2-fresh', payloadText: pLost, resultRevision: revLost,
      priorRowAnchorId: 'a-fpb13-lost', observedPriorAssistantId: 'a-fpb13-lost', source: bLost.prime.source
    }, boot.headers)).status).toBe(200);
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: bLost.barrierId, conversationId: convLost, deliveryAttemptId: 'att-fpb13-lost-2-fresh', resultRevision: revLost,
      sent: true, acceptedUserMessageId: 'u-fpb13-retried', observedPayloadSha256: canonicalBarrierPayloadSha256(pLost),
      observedPriorAssistantId: 'a-fpb13-lost', observedPriorUserRowId: 'a-fpb13-lost', source: bLost.prime.source
    }, boot.headers)).status).toBe(200);

    // 2. Stopped/cancelled `delivery_unknown` (`stop` during `delivery_intent`):
    const convStop = 'fb13000000000002';
    const bStop = await createReadyBarrier(boot.base, boot.headers, convStop, 50, 'a-fpb13-stop');
    const cStop = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: bStop.barrierId, conversationId: convStop, source: bStop.prime.source }, boot.headers);
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: bStop.barrierId, conversationId: convStop, deliveryAttemptId: 'att-fpb13-stop-1',
      payloadText: cStop.body.canonicalDeliveryText, resultRevision: cStop.body.resultRevision,
      priorRowAnchorId: 'a-fpb13-stop', observedPriorAssistantId: 'a-fpb13-stop', source: bStop.prime.source
    }, boot.headers)).status).toBe(200);
    const stopRes = await cancelBarrierForConversationNow(convStop, 'stop', 'user_stopped_mid_delivery');
    expect(stopRes.cancelled).toBe(false);
    expect(stopRes.blockedByPhase).toBe('delivery_unknown');

    const stopItem = listOperatorRecoveryBarriers().find((i) => i.barrierId === bStop.barrierId);
    expect(stopItem?.cancelAmbiguous).toBe(true);
    expect(stopItem?.canRetryWithDuplicateRisk).toBe(false);
    expect(await resolveUnknownBarrierByUserNow({ barrierId: bStop.barrierId, action: 'retry', userConfirmedDuplicateRisk: true })).toEqual({
      ok: false, reason: 'cancel_outcome_ambiguous'
    });
    expect(await resolveUnknownBarrierByUserNow({ barrierId: bStop.barrierId, action: 'dismiss' })).toEqual({ ok: true });
    expect(peekOfferableAgentMessages(bStop.caller)).toHaveLength(1);
  });

  it('FP-B14: spoofed client reprovedDocument:true is rejected, while server-authorized reproveBarrierDocumentNow updates document provenance cleanly', async () => {
    const rt = await initTempRuntime('gf-fpb-14-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fb14000000000001';
    const b = await createReadyBarrier(boot.base, boot.headers, conv, 51, 'a-fpb14');
    const claim = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot.headers);
    const newDoc = { ...b.prime.source, navigationEpoch: 2 };

    // Client spoof with `reprovedDocument: true` rejected:
    const spoofArm = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: b.barrierId, conversationId: conv, deliveryAttemptId: 'att-fpb14-spoof',
      payloadText: claim.body.canonicalDeliveryText, resultRevision: claim.body.resultRevision,
      priorRowAnchorId: 'a-fpb14', observedPriorAssistantId: 'a-fpb14', source: newDoc, reprovedDocument: true
    }, boot.headers);
    expect(spoofArm.status).toBe(409);
    expect(spoofArm.body.error).toBe('document_provenance_mismatch');

    // Legitimate server-side reproof updates document provenance:
    const reproved = await reproveBarrierDocumentNow({
      barrierId: b.barrierId, conversationId: conv, slotId: boot.slot.slotId, slotGeneration: boot.slot.slotGeneration,
      document: { browserId: boot.slot.browserId, ...newDoc }
    });
    expect(reproved.ok).toBe(true);
    expect(getBarrierById(b.barrierId)?.document.navigationEpoch).toBe(2);
  });
});


// ============================================================================
// GATE FP-C (LC-04 / FP-03) — 14 Acceptance Cases
// ============================================================================

describe('Gate FP-C (LC-04 / FP-03): Honest Invocation Lifecycle, Lineage, Dedup & Durability Telemetry', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir, endpoint);
    dir = null;
    endpoint = null;
  });

  it('FP-C1: Goal WAITING deterministic pre-check produces 0 Judge invocations and records goal_waiting_short_circuit', async () => {
    const rt = await initTempRuntime('gf-fpc-01-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    await setSecret('openRouterApiKey', 'sk-or-test-fpc1');
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'api', model: 'z-ai/glm-5.3', reasoning: 'high' }
    });
    const fetchSpy = vi.fn(async () =>
      Response.json({ choices: [{ message: { content: '{"action":"continue","reply":"Should never be called"}' } }] })
    );
    vi.stubGlobal('fetch', fetchSpy);

    const conv = 'fc01000000000001';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'Goal WAITING Pre-Check',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const prime = await mintGeminiPrime(boot.base, boot.headers, session.id, conv, 61);
    const caller: Caller = { requestId: null, conversationId: conv, sessionId: session.id };
    const spawned = spawnAgents({ caller, workers: [{ task: 'Long running worker', provider: 'chatgpt' }] });
    expect(bindConversation(spawned.created[0]!.id, randomUUID(), spawned.runId)).toBe(true);

    // Park Prime in a REAL suspended durable wait barrier:
    const waitRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'wait-fpc1',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 10,
        sourceAssistantTurn: { messageId: 'a-fpc1', turnId: 't-fpc1', blocksSignature: 'sig-fpc1' }
      },
      boot.headers
    );
    expect(waitRes.status).toBe(202);
    expect(getBarrierById(waitRes.body.barrierId)?.phase).toBe('suspended');

    await appendEvent(session.id, {
      time: Date.now() - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-fpc1',
      messageId: 'u-fpc1',
      message: { text: 'Coordinate worker and finish when done.', chars: 39, truncated: false }
    });
    await appendEvent(session.id, {
      time: Date.now() - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-fpc1',
      messageId: 'a-fpc1',
      final: true,
      message: { text: 'Waiting for spawned worker to complete.', chars: 39, truncated: false }
    });
    await flushSessions();

    // Clear Prime dispatch telemetry so we observe Goal Judge cleanly:
    resetTelemetryObserverForTests();
    startGoalDraft({ sessionId: session.id, conversationId: conv, turnId: 't-fpc1' });
    await vi.waitFor(() => {
      expect(goalViewFor(conv)?.stage).toBe('no-reply');
    });

    expect(fetchSpy).toHaveBeenCalledTimes(0);
    const summary = getInvocationLifecycleSummary();
    expect(summary.byRole.goal_judge).toBe(0);
    expect(summary.totalUniqueInvocations).toBe(0);
    expect(summary.decisionCounts.goal_waiting_short_circuit).toBe(1);
    expect(
      telemetrySnapshot().orchestrationDecisions.some((d) => d.decisionKind === 'goal_waiting_short_circuit')
    ).toBe(true);
  });

  it('FP-C2: offline templates backend produces 0 Judge invocations and records goal_offline_template', async () => {
    const rt = await initTempRuntime('gf-fpc-02-');
    dir = rt.dir;
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'templates' }
    });

    const conv = randomUUID();
    const session = await createSession({ conversationId: conv, provider: 'gemini', title: 'Templates Goal' });
    await appendEvent(session.id, {
      time: Date.now() - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-fpc2',
      messageId: 'u-fpc2',
      message: { text: 'Continue building.', chars: 18, truncated: false }
    });
    await appendEvent(session.id, {
      time: Date.now() - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-fpc2',
      messageId: 'a-fpc2',
      final: true,
      message: { text: 'Step 1 done.\n[[COS_GOAL:CONTINUE]]', chars: 34, truncated: false }
    });
    await flushSessions();

    startGoalDraft({ sessionId: session.id, conversationId: conv, turnId: 't-fpc2' });
    await vi.waitFor(() => {
      const v = goalViewFor(conv);
      expect(v && (v.stage === 'ready' || v.stage === 'no-reply')).toBe(true);
    });

    const summary = getInvocationLifecycleSummary();
    expect(summary.byRole.goal_judge).toBe(0);
    expect(summary.totalUniqueInvocations).toBe(0);
    expect(summary.decisionCounts.goal_offline_template).toBe(1);
  });

  it('FP-C3: invalid pre-dispatch inputs (no_api_key and no_conversation) produce 0 provider attempts and record goal_pre_dispatch_rejected', async () => {
    const rt = await initTempRuntime('gf-fpc-03-');
    dir = rt.dir;
    await setSecret('openRouterApiKey', '');
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'api', model: 'z-ai/glm-5.3', reasoning: 'high' }
    });
    const fetchSpy = vi.fn(async () => {
      throw new Error('fetch MUST NOT be invoked for invalid pre-dispatch');
    });
    vi.stubGlobal('fetch', fetchSpy);

    // Case 1: no_api_key
    const convNoKey = randomUUID();
    const sessNoKey = await createSession({ conversationId: convNoKey, provider: 'gemini', title: 'No API Key' });
    await appendEvent(sessNoKey.id, {
      time: Date.now() - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-nokey',
      messageId: 'u-nokey',
      message: { text: 'Do task', chars: 7, truncated: false }
    });
    await flushSessions();

    startGoalDraft({ sessionId: sessNoKey.id, conversationId: convNoKey, turnId: 't-nokey' });
    await vi.waitFor(() => {
      expect(goalViewFor(convNoKey)?.stage).toBe('failed');
      expect(goalViewFor(convNoKey)?.error).toBe('no_api_key');
    });

    // Case 2: no_conversation (key set, but session has 0 user messages)
    await setSecret('openRouterApiKey', 'sk-or-test-fpc3');
    const convEmpty = randomUUID();
    const sessEmpty = await createSession({ conversationId: convEmpty, provider: 'gemini', title: 'Empty Conv' });
    await appendEvent(sessEmpty.id, {
      time: Date.now() - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-empty',
      messageId: 'a-empty',
      final: true,
      message: { text: 'Assistant only row without user anchor.', chars: 39, truncated: false }
    });
    await flushSessions();

    startGoalDraft({ sessionId: sessEmpty.id, conversationId: convEmpty, turnId: 't-empty' });
    await vi.waitFor(() => {
      expect(goalViewFor(convEmpty)?.stage).toBe('failed');
      expect(goalViewFor(convEmpty)?.error).toBe('no_conversation');
    });

    expect(fetchSpy).toHaveBeenCalledTimes(0);
    const summary = getInvocationLifecycleSummary();
    expect(summary.byRole.goal_judge).toBe(0);
    expect(summary.totalUniqueInvocations).toBe(0);
    expect(summary.decisionCounts.goal_pre_dispatch_rejected).toBe(2);
    const reasons = telemetrySnapshot().orchestrationDecisions
      .filter((d) => d.decisionKind === 'goal_pre_dispatch_rejected')
      .map((d) => d.reasonCode);
    expect(reasons).toContain('no_api_key');
    expect(reasons).toContain('no_conversation');
  });

  it('FP-C4: two actual Loop attempts produce 2 distinct invocationAttemptIds sharing the same lineageCommandId', async () => {
    const rt = await initTempRuntime('gf-fpc-04-');
    dir = rt.dir;
    await setSecret('openRouterApiKey', 'sk-or-test-fpc4');
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'loop', backend: 'api', loopBackend: 'api', model: 'z-ai/glm-5.3', reasoning: 'high' }
    });

    let calls = 0;
    const fetchSpy = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return Response.json({ choices: [{ message: { content: '{"action":"stop","reply":""}' } }] });
      }
      return Response.json({ choices: [{ message: { content: '{"action":"continue","reply":"Polish edge cases now."}' } }] });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const conv = randomUUID();
    const session = await createSession({ conversationId: conv, provider: 'gemini', title: 'Loop 2 Attempts' });
    await appendEvent(session.id, {
      time: Date.now() - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-loop-c4',
      messageId: 'u-loop-c4',
      message: { text: 'Iteratively improve geometry.', chars: 29, truncated: false }
    });
    await appendEvent(session.id, {
      time: Date.now() - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-loop-c4',
      messageId: 'a-loop-c4',
      final: true,
      message: { text: 'Applied pass 1 refinements.', chars: 27, truncated: false }
    });
    await flushSessions();

    await setGoalSwitchNow(conv, 'loop', true, true);
    await recordLoopMcpProof(session.id, 't-loop-c4');
    startGoalDraft({ sessionId: session.id, conversationId: conv, turnId: 't-loop-c4' });

    await vi.waitFor(() => {
      expect(goalViewFor(conv)?.stage).toBe('ready');
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const summary = getInvocationLifecycleSummary();
    expect(summary.byRole.goal_judge).toBe(2);
    expect(summary.totalUniqueInvocations).toBe(2);

    const judgeEvents = telemetrySnapshot().events.filter(
      (e): e is TelemetryInvocationEvent => e.kind === 'invocation' && e.role === 'goal_judge'
    );
    expect(judgeEvents).toHaveLength(2);
    expect(judgeEvents[0]!.attemptIdHash).toBeTruthy();
    expect(judgeEvents[1]!.attemptIdHash).toBeTruthy();
    expect(judgeEvents[0]!.attemptIdHash).not.toBe(judgeEvents[1]!.attemptIdHash);
    expect(judgeEvents[0]!.lineageCommandIdHash).toBeTruthy();
    expect(judgeEvents[0]!.lineageCommandIdHash).toBe(judgeEvents[1]!.lineageCommandIdHash);
    expect(judgeEvents[0]!.isRetry).not.toBe(true);
    expect(judgeEvents[1]!.isRetry).toBe(true);
  });

  it('FP-C5: Reviewer broker spawn/wake emits queued (NOT accepted); accepted emitted ONLY on observable progress', async () => {
    const rt = await initTempRuntime('gf-fpc-05-');
    dir = rt.dir;
    const conv = randomUUID();
    const session = await createSession({ conversationId: conv, provider: 'gemini', title: 'Reviewer Queued vs Accepted' });

    let nowVal = Date.now();
    let reviewerInfo: any = null;
    let wokeCount = 0;
    const makeDeps = (): StepReviewDeps => ({
      settings: () => ({ reviewerModel: 'gpt-6-thinking', workersOn: true, profileId: 'default' }),
      mode: () => 'goal',
      objective: () => 'Verify reviewer queued vs accepted',
      facts: async () => ({
        files: [{ path: 'src/main/demo.ts', state: 'edited', added: 4, removed: 1, approximate: false, edits: 1, diff: '@@ -1 +1 @@\n-a\n+b', unavailable: null }],
        more: 0,
        step: 'Edit demo',
        firstRequest: 'Build demo',
        chatModel: 'neon'
      }),
      offered: () => [{ id: 'gpt-6-thinking', name: 'GPT-6 Thinking', efforts: ['high', 'xhigh'], supportsReasoning: true, pro: false } as any],
      reviewer: () => reviewerInfo,
      spawn: async () => {
        reviewerInfo = { id: 'rev-c5', runId: 'run-c5', role: 'worker', provider: 'chatgpt', state: 'starting', model: 'gpt-6-thinking', reasoningEffort: 'xhigh', result: null };
        return 'rev-c5';
      },
      wake: async () => {
        wokeCount += 1;
        reviewerInfo = {
          ...reviewerInfo,
          state: 'starting',
          assignmentSeq: 2,
          activeCommandId: 'cmd-rev-c5-2',
          result: null
        };
      },
      cancel: async () => undefined,
      now: () => (nowVal += 500),
      wait: async () => undefined,
      provider: () => 'gemini'
    });
    const deps = makeDeps();

    // 1. Spawn emits `queued`, NOT `accepted`!
    expect(await startStepReview({ conversationId: conv, sessionId: session.id, turnId: 't-rev-1' }, deps)).toBe('asked');
    let sum = getInvocationLifecycleSummary();
    expect(sum.byState.queued).toBe(1);
    expect(sum.byState.accepted).toBe(0);
    expect(sum.byRole.reviewer).toBe(0);

    // 2. Observable acceptance via `observeReviewerAccepted` transitions queued -> accepted:
    expect(observeReviewerAccepted(conv, 'rev-c5', { observedModel: 'gpt-6-thinking', observedEffort: 'xhigh' })).toBe(true);
    sum = getInvocationLifecycleSummary();
    expect(sum.byState.queued).toBe(0);
    expect(sum.byState.accepted).toBe(1);
    expect(sum.byRole.reviewer).toBe(1);

    // 3. Complete turn 1:
    reviewerInfo = { ...reviewerInfo, state: 'sleeping', sleptAt: nowVal + 500, result: 'RESULT: Clean.' };
    expect(reviewForDraft(conv, 't-rev-1', deps)).toEqual({ text: 'Clean.' });
    expect(getInvocationLifecycleSummary().byState.terminal).toBe(1);

    // 4. Wake sleeping reviewer for turn 2 -> ALSO emits `queued` (NOT `accepted`) until active progress is observed!
    expect(await startStepReview({ conversationId: conv, sessionId: session.id, turnId: 't-rev-2' }, deps)).toBe('asked');
    expect(wokeCount).toBe(1);
    sum = getInvocationLifecycleSummary();
    expect(sum.byState.queued).toBe(1);
    expect(sum.byState.accepted).toBe(0);
    expect(sum.byRole.reviewer).toBe(1); // still only turn 1!

    // R03: Bare `state: 'active'` alone MUST NOT certify provider acceptance on polling:
    reviewerInfo = { ...reviewerInfo, state: 'active' };
    expect(reviewForDraft(conv, 't-rev-2', deps)).toEqual({ pending: true });
    sum = getInvocationLifecycleSummary();
    expect(sum.byState.queued).toBe(1);
    expect(sum.byState.accepted).toBe(0);
    expect(sum.byRole.reviewer).toBe(1);

    // Positive current-assignment acceptance proof (`lastRevivalCommandId === activeCommandId`) transitions queued -> accepted:
    reviewerInfo = { ...reviewerInfo, lastRevivalCommandId: 'cmd-rev-c5-2' };
    expect(reviewForDraft(conv, 't-rev-2', deps)).toEqual({ pending: true });
    sum = getInvocationLifecycleSummary();
    expect(sum.byState.queued).toBe(0);
    expect(sum.byState.accepted).toBe(1);
    expect(sum.byRole.reviewer).toBe(2);
  });

  it('FP-C6: app-dispatched Prime and Gemini worker sends emit distinct per-attempt lineage (attemptIdHash + lineageCommandIdHash)', async () => {
    const rt = await initTempRuntime('gf-fpc-06-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const convPrime = 'fc06000000000001';
    const session = await createSession({
      conversationId: convPrime,
      provider: 'gemini',
      title: 'Prime + Worker Lineage',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convPrime]: SLOT_A }
    });
    const prime = await mintGeminiPrime(boot.base, boot.headers, session.id, convPrime, 66);

    // Spawn a Gemini worker via real agents broker and drive its `/commands` claim -> `/commands/ack`:
    const caller: Caller = { requestId: null, conversationId: convPrime, sessionId: session.id };
    const spawned = spawnAgents({
      caller,
      workers: [{ task: 'Run targeted Gemini worker check', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }]
    });
    expect(spawned.created).toHaveLength(1);
    const workerId = spawned.created[0]!.id;
    const workerConv = 'fc06000000000002';

    const openCmd = pendingCommands().find(
      (c) => c.what.includes(workerId)
    );
    expect(openCmd).toBeTruthy();

    const workerSource = { tab: 67, documentId: `doc-w-${workerConv}`, navigationEpoch: 1 };
    const redeemCmd = await httpJson(
      `${boot.base}/commands/redeem`,
      'POST',
      { id: openCmd!.id, client: 'ext-c6', provider: 'gemini', geminiWorkerIntent: true, source: workerSource },
      boot.headers
    );
    expect(redeemCmd.status).toBe(200);

    const stepCmd = await httpJson(
      `${boot.base}/commands/step`,
      'POST',
      { id: openCmd!.id, client: 'ext-c6', step: 'gemini-worker-send-intent', source: workerSource },
      boot.headers
    );
    expect(stepCmd.status).toBe(200);

    const ackCmd = await httpJson(
      `${boot.base}/commands/ack`,
      'POST',
      {
        id: openCmd!.id,
        client: 'ext-c6',
        provider: 'gemini',
        status: 'sent',
        conversationId: workerConv,
        source: workerSource
      },
      boot.headers
    );
    expect(ackCmd.status).toBe(200);

    const invEvents = telemetrySnapshot().events.filter(
      (e): e is TelemetryInvocationEvent => e.kind === 'invocation'
    );
    const primeEv = invEvents.find((e) => e.role === 'prime');
    const workerEv = invEvents.find((e) => e.role === 'gemini_worker');
    expect(primeEv).toBeDefined();
    expect(workerEv).toBeDefined();
    expect(primeEv!.origin).toBe('app_dispatch');
    expect(workerEv!.origin).toBe('app_dispatch');
    expect(primeEv!.attemptIdHash).toBeTruthy();
    expect(workerEv!.attemptIdHash).toBeTruthy();
    expect(primeEv!.attemptIdHash).not.toBe(workerEv!.attemptIdHash);
    expect(primeEv!.lineageCommandIdHash).toBeTruthy();
    expect(workerEv!.lineageCommandIdHash).toBeTruthy();
    expect(primeEv!.lineageCommandIdHash).not.toBe(workerEv!.lineageCommandIdHash);
    expect(prime.inputId).toBeTruthy();
  });

  it('FP-C7: recorder accepted/terminal event with REAL extension authoredNow:true matching an app-dispatched Prime attempt joins via canonicalTurnId with ZERO double-count', async () => {
    const rt = await initTempRuntime('gf-fpc-07-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fc07000000000001';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'Recorder Join Prime',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const prime = await mintGeminiPrime(boot.base, boot.headers, session.id, conv, 68);

    // Before `/events`: 1 app-dispatched Prime attempt is active (unsettled):
    const before = getInvocationLifecycleSummary();
    expect(before.byRole.prime).toBe(1);
    expect(before.byOrigin.app_dispatch).toBe(1);
    expect(before.byOrigin.manual_turn).toBe(0);
    expect(before.totalUniqueInvocations).toBe(1);

    // Post REAL extension-shaped recorder events WITH `authoredNow: true` (as `extension/content.js::rememberUserSend` emits):
    const now = Date.now();
    const turnId = 'turn-join-fpc7';
    const evRes = await httpJson(
      `${boot.base}/events`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        events: [
          {
            kind: 'user_message',
            authoredNow: true,
            time: now - 3_000,
            turnId,
            messageId: prime.messageId,
            text: prime.text,
            model: 'neon',
            reasoningEffort: 'high'
          },
          { kind: 'assistant_message', time: now - 2_000, turnId, messageId: 'a-fpc7', text: 'Completed.', resolvedModel: 'neon' },
          { kind: 'turn_end', time: now - 1_000, turnId, outcome: 'completed', model: 'neon', reasoningEffort: 'high' }
        ]
      },
      boot.headers
    );
    expect(evRes.status).toBe(200);

    // MUST still be 1 unique invocation (joined onto the same attemptIdHash + canonicalTurnIdHash, ZERO manual_turn double-count)!
    const after = getInvocationLifecycleSummary();
    expect(after.totalUniqueInvocations).toBe(1);
    expect(after.byRole.prime).toBe(1);
    expect(after.byOrigin.app_dispatch).toBe(1);
    expect(after.byOrigin.manual_turn).toBe(0);
    expect(after.byState.terminal).toBe(1);

    const primeEvents = telemetrySnapshot().events.filter(
      (e): e is TelemetryInvocationEvent => e.kind === 'invocation' && e.role === 'prime'
    );
    expect(primeEvents).toHaveLength(1);
    expect(primeEvents[0]!.origin).toBe('app_dispatch');
    expect(primeEvents[0]!.attemptIdHash).toBeTruthy();
    expect(primeEvents[0]!.canonicalTurnIdHash).toBeTruthy();
    expect(primeEvents[0]!.observedModel).toBe('neon');
    expect(primeEvents[0]!.lifecycleState).toBe('terminal');
  });

  it('FP-C8: manual user turn remains cleanly distinguished (origin: manual_turn, no app attemptIdHash)', async () => {
    const rt = await initTempRuntime('gf-fpc-08-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fc08000000000001';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'Manual Turn Separation',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    // Even if an unsettled app dispatch existed earlier, a live manual user interjection (`authoredNow: true`)
    // clears it so the manual turn is NEVER mis-joined onto the app attempt!
    await mintGeminiPrime(boot.base, boot.headers, session.id, conv, 69);

    const now = Date.now();
    const turnId = 'turn-manual-fpc8';
    const evRes = await httpJson(
      `${boot.base}/events`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        events: [
          { kind: 'user_message', authoredNow: true, time: now - 3_000, turnId, messageId: 'u-man-8', text: 'User typed this manually' },
          { kind: 'assistant_message', time: now - 2_000, turnId, messageId: 'a-man-8', text: 'Manual reply.', resolvedModel: 'hydrogen' },
          { kind: 'turn_end', time: now - 1_000, turnId, outcome: 'completed', model: 'hydrogen', reasoningEffort: 'low' }
        ]
      },
      boot.headers
    );
    expect(evRes.status).toBe(200);

    const summary = getInvocationLifecycleSummary();
    expect(summary.byOrigin.app_dispatch).toBe(1);
    expect(summary.byOrigin.manual_turn).toBe(1);
    expect(summary.totalUniqueInvocations).toBe(2);

    const manualEv = telemetrySnapshot().events.find(
      (e): e is TelemetryInvocationEvent => e.kind === 'invocation' && e.origin === 'manual_turn'
    );
    expect(manualEv).toBeDefined();
    expect(manualEv!.canonicalTurnIdHash).toBeTruthy();
    expect(manualEv!.attemptIdHash).toBeUndefined();
    expect(manualEv!.observedModel).toBe('hydrogen');
  });

  it('FP-C9: failed, stopped, and unknown outcomes are recorded distinctly and progress monotonically', async () => {
    const rt = await initTempRuntime('gf-fpc-09-');
    dir = rt.dir;
    const t0 = Date.now() - 1_000;

    // 1. Real Goal API HTTP 500 -> `failed`
    await setSecret('openRouterApiKey', 'sk-or-test-fpc9');
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'api', model: 'z-ai/glm-5.3', reasoning: 'high' }
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('upstream boom', { status: 500 })));
    const convFail = randomUUID();
    const sessFail = await createSession({ conversationId: convFail, provider: 'gemini', title: 'Failed Goal' });
    await appendEvent(sessFail.id, {
      time: Date.now() - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-fail-9',
      messageId: 'u-fail-9',
      message: { text: 'Task', chars: 4, truncated: false }
    });
    await flushSessions();
    startGoalDraft({ sessionId: sessFail.id, conversationId: convFail, turnId: 't-fail-9' });
    await vi.waitFor(() => {
      expect(goalViewFor(convFail)?.stage).toBe('failed');
    });

    // 2. Real Reviewer cancelStepReview -> `stopped`
    const convStop = randomUUID();
    let reviewerInfo: any = null;
    const reviewDeps: StepReviewDeps = {
      settings: () => ({ reviewerModel: 'gpt-6-thinking', workersOn: true, profileId: 'default' }),
      mode: () => 'goal',
      objective: () => 'Cancel test',
      facts: async () => ({
        files: [{ path: 'src/main/x.ts', state: 'edited', added: 2, removed: 0, approximate: false, edits: 1, diff: '@@ -1 +1 @@\n+x', unavailable: null }],
        more: 0,
        step: 'Edit x',
        firstRequest: 'Do x',
        chatModel: 'neon'
      }),
      offered: () => [{ id: 'gpt-6-thinking', name: 'GPT-6 Thinking', efforts: ['high'], supportsReasoning: true, pro: false } as any],
      reviewer: () => reviewerInfo,
      spawn: async () => {
        reviewerInfo = { id: 'rev-c9', runId: 'run-c9', role: 'worker', provider: 'chatgpt', state: 'active', model: 'gpt-6-thinking', reasoningEffort: 'high', result: null };
        return 'rev-c9';
      },
      wake: async () => undefined,
      cancel: async () => { reviewerInfo = { ...reviewerInfo, state: 'stopped' }; },
      now: () => Date.now(),
      wait: async () => undefined,
      provider: () => 'gemini'
    };
    expect(await startStepReview({ conversationId: convStop, sessionId: 's-stop-9', turnId: 't-stop-9' }, reviewDeps)).toBe('asked');
    expect(observeReviewerAccepted(convStop, 'rev-c9')).toBe(true);
    await cancelStepReview(convStop, reviewDeps);

    // 3. `unknown` outcome (monotonic check: unknown cannot regress to pre-acceptance `dispatched`;
    //    N4-T3 / A02 explicitly permits late exact `accepted` to resolve `unknown`, while `stopped`/`failed`/`terminal` never regress)
    recordInvocationLifecycle({
      role: 'prime',
      provider: 'gemini',
      scopeId: 'conv-unk-9',
      invocationAttemptId: 'att-unk-9',
      state: 'unknown',
      observedAt: t0
    }, t0);
    const regressed = recordInvocationLifecycle({
      role: 'prime',
      provider: 'gemini',
      scopeId: 'conv-unk-9',
      invocationAttemptId: 'att-unk-9',
      state: 'dispatched',
      observedAt: t0 + 100
    }, t0 + 100);
    expect(regressed?.lifecycleState).toBe('unknown');

    const summary = getInvocationLifecycleSummary();
    expect(summary.byState.failed).toBe(1);
    expect(summary.byState.stopped).toBe(1);
    expect(summary.byState.unknown).toBe(1);
    expect(summary.totalUniqueInvocations).toBe(3);
  });

  it('FP-C10: duplicate event and journal replay are deduplicated without collapsing genuine retries sharing lineageCommandId', async () => {
    const rt = await initTempRuntime('gf-fpc-10-');
    dir = rt.dir;
    const t0 = 1_766_200_000_000;

    // Attempt 1 (emitted twice via replay -> must count as 1!)
    for (let dup = 0; dup < 3; dup++) {
      recordInvocationLifecycle({
        role: 'prime',
        provider: 'gemini',
        scopeId: 'conv-c10',
        invocationAttemptId: 'att-c10-1',
        lineageCommandId: 'cmd-c10-shared',
        state: dup === 0 ? 'dispatched' : 'failed',
        observedAt: t0 + dup * 100
      }, t0 + dup * 100);
    }

    // Genuine retry attempt 2 sharing the SAME `lineageCommandId` (also replayed twice -> must count as 2nd unique!)
    for (let dup = 0; dup < 2; dup++) {
      recordInvocationLifecycle({
        role: 'prime',
        provider: 'gemini',
        scopeId: 'conv-c10',
        invocationAttemptId: 'att-c10-2',
        lineageCommandId: 'cmd-c10-shared',
        isRetry: true,
        state: 'terminal',
        observedAt: t0 + 1_000 + dup * 100
      }, t0 + 1_000 + dup * 100);
    }

    const summary = getInvocationLifecycleSummary(t0 + 2_000);
    expect(summary.totalUniqueInvocations).toBe(2);
    expect(summary.byState.failed).toBe(1);
    expect(summary.byState.terminal).toBe(1);
    const retries = telemetrySnapshot(t0 + 2_000).events.filter(
      (e): e is TelemetryInvocationEvent => e.kind === 'invocation' && e.isRetry === true
    );
    expect(retries).toHaveLength(1);
  });

  it('FP-C11: cold restart within retained dedup horizon prevents double-counting on replay', async () => {
    const rt = await initTempRuntime('gf-fpc-11-');
    dir = rt.dir;
    const t0 = 1_766_300_000_000;

    recordInvocationLifecycle({
      role: 'gpt_worker',
      provider: 'chatgpt',
      scopeId: 'worker-c11',
      invocationAttemptId: 'att-c11-1',
      lineageCommandId: 'cmd-c11-1',
      state: 'terminal',
      observedModel: 'gpt-6-thinking',
      observedEffort: 'xhigh',
      observedAt: t0
    }, t0);
    await flushTelemetryObserver(t0 + 500);

    // Cold restart:
    resetTelemetryObserverForTests();
    await restoreTelemetryObserver(t0 + 1_000);
    expect(getInvocationLifecycleSummary(t0 + 1_000).totalUniqueInvocations).toBe(1);

    // Replay the exact same invocation after restart -> ZERO double-count!
    recordInvocationLifecycle({
      role: 'gpt_worker',
      provider: 'chatgpt',
      scopeId: 'worker-c11',
      invocationAttemptId: 'att-c11-1',
      lineageCommandId: 'cmd-c11-1',
      state: 'terminal',
      observedModel: 'gpt-6-thinking',
      observedEffort: 'xhigh',
      observedAt: t0 + 1_200
    }, t0 + 1_200);

    const summary = getInvocationLifecycleSummary(t0 + 1_500);
    expect(summary.totalUniqueInvocations).toBe(1);
    expect(summary.byRole.gpt_worker).toBe(1);
  });

  it('FP-C12: persistence failure and unflushed backlog surface honestly in getTelemetryDurabilityStatus()', async () => {
    const rt = await initTempRuntime('gf-fpc-12-');
    dir = rt.dir;
    const t0 = 1_766_400_000_000;

    recordInvocationLifecycle({
      role: 'prime',
      provider: 'gemini',
      scopeId: 'conv-c12',
      invocationAttemptId: 'att-c12-1',
      state: 'accepted',
      observedAt: t0
    }, t0);

    const beforeFlush = getTelemetryDurabilityStatus();
    expect(beforeFlush.normalFlushTargetMs).toBe(300);
    expect(beforeFlush.normalFlushTargetIsHardCrashBound).toBe(false);
    expect(beforeFlush.pendingUnflushedCount).toBeGreaterThanOrEqual(1);
    expect(beforeFlush.persistenceFailureCount).toBe(0);

    // Force `fs.writeFile` to fail once for the telemetry state file:
    const realWriteFile = fs.writeFile.bind(fs);
    const spy = vi.spyOn(fs, 'writeFile').mockImplementation((async (filePath: any, data: any, options?: any) => {
      if (String(filePath).includes(TCASE_TELEMETRY_STATE)) {
        const err = new Error('ENOSPC: no space left on device') as NodeJS.ErrnoException;
        err.code = 'ENOSPC';
        throw err;
      }
      return realWriteFile(filePath, data, options);
    }) as typeof fs.writeFile);

    await expect(flushTelemetryObserver(t0 + 100)).rejects.toThrow('ENOSPC');
    spy.mockRestore();

    const afterFail = getTelemetryDurabilityStatus();
    expect(afterFail.normalFlushTargetMs).toBe(300);
    expect(afterFail.normalFlushTargetIsHardCrashBound).toBe(false);
    expect(afterFail.persistenceFailureCount).toBeGreaterThanOrEqual(1);
    expect(afterFail.pendingUnflushedCount).toBeGreaterThanOrEqual(1);
    expect(afterFail.incompleteObservation).toBe(true);
    expect(afterFail.incompleteReasons).toContain('persistence_failures');

    // Subsequent successful flush clears unflushed backlog and advances persistedRevision:
    await flushTelemetryObserver(t0 + 300);
    const afterRecover = getTelemetryDurabilityStatus();
    expect(afterRecover.persistedRevision).toBeGreaterThanOrEqual(1);
    expect(afterRecover.lastPersistedAt).not.toBeNull();
    expect(afterRecover.pendingUnflushedCount).toBe(0);
  });

  it('FP-C13: idempotent reconciliation via reconcileTelemetryFromDurableEvents() works without double-counting', async () => {
    const rt = await initTempRuntime('gf-fpc-13-');
    dir = rt.dir;
    const t0 = 1_766_500_000_000;

    const durableBatch = [
      {
        role: 'prime' as const,
        provider: 'gemini' as const,
        conversationId: 'conv-rec-1',
        canonicalTurnId: 'turn-rec-1',
        state: 'accepted' as const,
        observedModel: 'neon',
        observedEffort: 'high',
        observedAt: t0
      },
      {
        role: 'gemini_worker' as const,
        provider: 'gemini' as const,
        scopeId: 'w-rec-2',
        invocationAttemptId: 'att-rec-2',
        lineageCommandId: 'cmd-rec-2',
        state: 'terminal' as const,
        observedModel: 'hydrogen',
        observedEffort: 'medium',
        observedAt: t0 + 100
      }
    ];

    // Pass 1: reconciles both events
    const p1 = reconcileTelemetryFromDurableEvents(durableBatch, t0 + 200);
    expect(p1).toEqual({ reconciled: 2, skippedDuplicates: 0 });
    expect(getInvocationLifecycleSummary(t0 + 200).totalUniqueInvocations).toBe(2);

    // Pass 2: exact same durable batch -> 0 reconciled, 2 skippedDuplicates!
    const p2 = reconcileTelemetryFromDurableEvents(durableBatch, t0 + 300);
    expect(p2).toEqual({ reconciled: 0, skippedDuplicates: 2 });
    expect(getInvocationLifecycleSummary(t0 + 300).totalUniqueInvocations).toBe(2);

    // Pass 3: state upgrade (accepted -> terminal) on turn-rec-1 updates monotonically with 0 double-count!
    const p3 = reconcileTelemetryFromDurableEvents(
      [{ ...durableBatch[0]!, state: 'terminal', observedAt: t0 + 400 }, durableBatch[1]!],
      t0 + 500
    );
    expect(p3).toEqual({ reconciled: 1, skippedDuplicates: 1 });
    const sum = getInvocationLifecycleSummary(t0 + 500);
    expect(sum.totalUniqueInvocations).toBe(2);
    expect(sum.byState.terminal).toBe(2);
  });

  it('FP-C14: combined storage-budget enforcement (MAX_TELEMETRY_EVENTS, MAX_TELEMETRY_BYTES, MAX_SEEN_INVOCATION_KEYS) flags incompleteObservation', async () => {
    const rt = await initTempRuntime('gf-fpc-14-');
    dir = rt.dir;
    const now = 1_766_600_000_000;
    const total = MAX_SEEN_INVOCATION_KEYS + 300;
    const startTs = now - total * 1_000;

    for (let i = 0; i < total; i++) {
      recordInvocationLifecycle({
        role: i % 2 === 0 ? 'prime' : 'gemini_worker',
        provider: 'gemini',
        tier: 'pro',
        slotId: `slot-c14-${i % 4}`,
        sessionId: `sess-c14-${i}`,
        taskId: `task-c14-${i}`,
        workerId: `worker-c14-${i}`,
        scopeId: `scope-c14-${i}`,
        invocationAttemptId: `att-c14-${i}`,
        lineageCommandId: `cmd-c14-${i}`,
        state: 'terminal',
        configuredModel: 'gemini-flagship',
        configuredEffort: 'high',
        observedModel: 'neon',
        observedEffort: 'high',
        contextBytes: 80_000,
        observedAt: startTs + i * 1_000
      }, now);
    }

    await flushTelemetryObserver(now);
    const snap = telemetrySnapshot(now);
    const durability = getTelemetryDurabilityStatus();
    const diskBytes = Buffer.byteLength(
      await fs.readFile(path.join(rt.dir, 'state', `${TCASE_TELEMETRY_STATE}.json`), 'utf8'),
      'utf8'
    );

    expect(snap.events.length).toBeLessThanOrEqual(MAX_TELEMETRY_EVENTS);
    expect(snap.retainedSeenKeysCount).toBeLessThanOrEqual(MAX_SEEN_INVOCATION_KEYS);
    expect(snap.estimatedSerializedBytes).toBeLessThanOrEqual(MAX_TELEMETRY_BYTES);
    expect(diskBytes).toBeLessThanOrEqual(MAX_TELEMETRY_BYTES);
    expect(snap.dedupHorizonTruncated).toBe(true);
    expect(durability.incompleteObservation).toBe(true);
    expect(durability.incompleteReasons).toEqual(expect.arrayContaining(['dedup_horizon_truncated', 'event_ring_evicted']));
    expect(durability.retentionLimits).toMatchObject({
      maxEvents: MAX_TELEMETRY_EVENTS,
      maxBytes: MAX_TELEMETRY_BYTES,
      maxSeenInvocationKeys: MAX_SEEN_INVOCATION_KEYS
    });
  });
});


// ============================================================================
// GATE FP-D (LC-06 / FP-04) — 13 Acceptance Cases
// ============================================================================

describe('Gate FP-D (LC-06 / FP-04): Bounded Fail-Closed Authority Watermarks & Pass-4 Pruning Safety', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir, endpoint);
    dir = null;
    endpoint = null;
  });

  function buildSeedWatermarks(count: number, prefix: string, authorityKind: 'prime' | 'worker' = 'prime'): Record<string, any> {
    const out: Record<string, any> = {};
    const now = Date.now() - 60_000;
    for (let i = 0; i < count; i++) {
      const conv = `${prefix}-${String(i).padStart(4, '0')}`;
      out[`${authorityKind}:${conv}`] = {
        sessionId: `sess-${conv}`,
        conversationId: conv,
        authorityKind,
        retiredBeforeGenerationSeq: 2,
        retiredCommandIds: [`cmd-${conv}-1`],
        updatedAt: now + i
      };
    }
    return out;
  }

  it('FP-D1: 512-to-513 watermark overflow returns 503 idempotency_capacity_exhausted with ZERO eviction of existing watermarks', async () => {
    const rt = await initTempRuntime('gf-fpd-01-');
    dir = rt.dir;
    const seededWms = buildSeedWatermarks(512, 'fd01wm');
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [], retiredAuthorityWatermarks: seededWms }, { sync: true });

    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv513 = 'fd01000000000513';
    const session = await createSession({
      conversationId: conv513,
      provider: 'gemini',
      title: 'Overflow 513',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv513]: SLOT_A }
    });
    const prime = await mintGeminiPrime(boot.base, boot.headers, session.id, conv513, 71);

    // 1. Mutating admission requiring watermark #513 MUST fail closed 503:
    const callRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-fpd1-513',
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/fpd1.txt\n+blocked\n*** End Patch' }
      },
      boot.headers
    );
    expect(callRes.status).toBe(503);
    expect(callRes.body).toMatchObject({
      error: 'idempotency_capacity_exhausted',
      reason: 'watermark_table_capacity_exhausted',
      executed: false
    });

    // 2. Direct retirement attempting slot #513 MUST reject with zero eviction:
    await expect(
      retireGeminiAuthorityGenerationNow(session.id, conv513, 'prime', 2, prime.inputId)
    ).rejects.toThrow(/idempotency_capacity_exhausted.*watermark_table_capacity_exhausted/);

    // 3. All 512 original watermarks remain intact (ZERO eviction!):
    const diag = getWatermarkCapacityDiagnostics();
    expect(diag.watermarkCount).toBe(512);
    const disk = await readDurable<{ retiredAuthorityWatermarks: Record<string, any> }>('mcp-bridge-calls');
    expect(Object.keys(disk?.retiredAuthorityWatermarks ?? {})).toHaveLength(512);
    expect(disk?.retiredAuthorityWatermarks?.['prime:fd01wm-0000']).toBeDefined();
    expect(disk?.retiredAuthorityWatermarks?.['prime:fd01wm-0511']).toBeDefined();
    expect(disk?.retiredAuthorityWatermarks?.[`prime:${conv513}`]).toBeUndefined();
  });

  it('FP-D2: per-watermark command-ID overflow (32-to-33 Prime/unscoped command IDs) returns 503 idempotency_capacity_exhausted with ZERO eviction', async () => {
    const rt = await initTempRuntime('gf-fpd-02-');
    dir = rt.dir;
    const conv = 'fd02000000000001';
    const thirtyTwoCmds = Array.from({ length: 32 }, (_, i) => `cmd-fpd2-${String(i).padStart(2, '0')}`);
    await writeDurableNow(
      'mcp-bridge-calls',
      {
        version: 1,
        calls: [],
        retiredAuthorityWatermarks: {
          [`prime:${conv}`]: {
            sessionId: 'sess-fpd2',
            conversationId: conv,
            authorityKind: 'prime',
            retiredBeforeGenerationSeq: 1,
            retiredCommandIds: thirtyTwoCmds,
            updatedAt: Date.now() - 10_000
          }
        }
      },
      { sync: true }
    );

    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'Per-Watermark 33rd Cmd',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const prime = await mintGeminiPrime(boot.base, boot.headers, session.id, conv, 72);

    const callRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-fpd2-33',
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/fpd2.txt\n+blocked\n*** End Patch' }
      },
      boot.headers
    );
    expect(callRes.status).toBe(503);
    expect(callRes.body).toMatchObject({
      error: 'idempotency_capacity_exhausted',
      reason: 'watermark_command_id_capacity_exhausted',
      executed: false
    });

    await expect(
      retireGeminiAuthorityGenerationNow(session.id, conv, 'prime', 34, 'cmd-fpd2-32-overflow')
    ).rejects.toThrow(/watermark_command_id_capacity_exhausted/);

    // Verify all 32 original command IDs remain untouched (ZERO slicing/eviction!):
    const disk = await readDurable<{ retiredAuthorityWatermarks: Record<string, { retiredCommandIds: string[] }> }>('mcp-bridge-calls');
    expect(disk?.retiredAuthorityWatermarks?.[`prime:${conv}`]?.retiredCommandIds).toEqual(thirtyTwoCmds);
  });

  it('FP-D3: safe replacement fence compacts worker generation-scoped command IDs < retiredBeforeGenerationSeq while NEVER dropping unscoped IDs', async () => {
    const rt = await initTempRuntime('gf-fpd-03-');
    dir = rt.dir;
    const workerConv = 'fd03000000000001';
    const scopedCmds = Array.from({ length: 30 }, (_, i) => `cmd-w-gen-${i + 1}`);
    const unscopedCmds = ['cmd-w-unscoped-a', 'cmd-w-unscoped-b'];
    const retiredCommandGenerations: Record<string, number> = {};
    scopedCmds.forEach((id, i) => {
      retiredCommandGenerations[id] = i + 1;
    });

    await writeDurableNow(
      'mcp-bridge-calls',
      {
        version: 1,
        calls: [],
        retiredAuthorityWatermarks: {
          [`worker:${workerConv}`]: {
            sessionId: 'sess-fpd3',
            conversationId: workerConv,
            authorityKind: 'worker',
            retiredBeforeGenerationSeq: 1, // None of seq 1..30 are strictly `< 1` yet!
            retiredCommandIds: [...scopedCmds, ...unscopedCmds],
            retiredCommandGenerations,
            updatedAt: Date.now() - 10_000
          }
        }
      },
      { sync: true }
    );

    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    // 1. Without advancing `retiredBeforeGenerationSeq` past 1..30, adding 33rd command MUST fail closed:
    await expect(
      retireGeminiAuthorityGenerationNow('sess-fpd3', workerConv, 'worker', 1, 'cmd-w-gen-31', null, 31)
    ).rejects.toThrow(/watermark_command_id_capacity_exhausted/);

    // 2. Advancing generation fence to `31` safely compacts all 30 scoped IDs (< 31) while keeping both unscoped IDs + cmd-w-gen-31:
    await retireGeminiAuthorityGenerationNow('sess-fpd3', workerConv, 'worker', 31, 'cmd-w-gen-31', null, 31);

    const disk = await readDurable<{
      retiredAuthorityWatermarks: Record<string, { retiredBeforeGenerationSeq: number; retiredCommandIds: string[]; retiredCommandGenerations?: Record<string, number> }>;
    }>('mcp-bridge-calls');
    const wm = disk?.retiredAuthorityWatermarks?.[`worker:${workerConv}`];
    expect(wm).toBeDefined();
    expect(wm!.retiredBeforeGenerationSeq).toBe(31);
    expect(wm!.retiredCommandIds).toEqual(['cmd-w-unscoped-a', 'cmd-w-unscoped-b', 'cmd-w-gen-31']);
    expect(wm!.retiredCommandGenerations).toEqual({ 'cmd-w-gen-31': 31 });
  });

  it('FP-D4: capacity failure leaves ZERO torn authority state (no file mutation, no orphaned admitted row, store healthy)', async () => {
    const rt = await initTempRuntime('gf-fpd-04-');
    dir = rt.dir;
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [], retiredAuthorityWatermarks: buildSeedWatermarks(512, 'fd04wm') }, { sync: true });

    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;
    const conv = 'fd04000000000513';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'Zero Torn State',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const prime = await mintGeminiPrime(boot.base, boot.headers, session.id, conv, 74);

    const res = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-fpd4-blocked',
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/must-not-exist-fpd4.txt\n+torn\n*** End Patch' }
      },
      boot.headers
    );
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: 'idempotency_capacity_exhausted', executed: false });

    await expect(fs.stat(path.join(rt.workspaceDir, 'must-not-exist-fpd4.txt'))).rejects.toThrow();
    const disk = await readDurable<{ calls: any[] }>('mcp-bridge-calls');
    expect(disk?.calls).toHaveLength(0);
    expect(getParentLedgerStoreHealth().healthy).toBe(true);
    const paused = await setOperatorAdmissionsPausedNow(true, 'fpd4_quiescence_check');
    expect(paused.quiescence.admittedParentRecords).toBe(0);
    expect(paused.quiescence.inFlightAuthorityOperations).toBe(0);
    expect(paused.quiescence.allAuthoritativeStoresHealthy).toBe(true);
    expect(paused.quiescence.quiescent).toBe(true);
  });

  it('FP-D5: concurrent retirement vs Pass-4 receipt pruning — receipt CANNOT be pruned before replacement watermark is durably fsynced', async () => {
    const rt = await initTempRuntime('gf-fpd-05-');
    dir = rt.dir;
    const convOld = 'fd05000000000001';
    const records = Array.from({ length: 10_000 }, (_, i) =>
      makeMutatingLedgerRecord({
        conversationId: convOld,
        sessionId: 'sess-old-d5',
        callId: makeCanonicalCommandBoundCallId('cmd-old-d5', `d5-${i}`),
        agentCommandId: 'cmd-old-d5',
        authorityGenerationSeq: 1
      })
    );
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: records }, { sync: true });

    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;
    const convActive = 'fd05000000000002';
    const activeSession = await createSession({
      conversationId: convActive,
      provider: 'gemini',
      title: 'Pass 4 Gate',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convActive]: SLOT_A }
    });
    const prime = await mintGeminiPrime(boot.base, boot.headers, activeSession.id, convActive, 75);

    // Hold `retireGeminiAuthorityGenerationNow` mid-fsync so watermark is in memory ONLY (not yet in `persistedRetiredAuthorityWatermarks`):
    let entered!: () => void;
    let release!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    const releasePromise = new Promise<void>((resolve) => { release = resolve; });
    let hooked = false;
    setMcpBridgeLedgerWriteFaultHookForTests(async () => {
      if (!hooked) {
        hooked = true;
        entered();
        await releasePromise;
      }
    });

    const retirePromise = retireGeminiAuthorityGenerationNow('sess-old-d5', convOld, 'prime', 2, 'cmd-old-d5');
    await enteredPromise;

    // While retirement fsync is HELD, Pass 4 MUST NOT prune `convOld` receipts -> returns 503!
    const blockedRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-d5-while-held',
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/d5-held.txt\n+no\n*** End Patch' }
      },
      boot.headers
    );
    expect(blockedRes.status).toBe(503);
    expect(blockedRes.body).toMatchObject({ error: 'idempotency_capacity_exhausted', executed: false });

    // Release fsync -> durable retirement watermark commits -> Pass 4 now prunes safely and admits new call!
    release();
    await retirePromise;
    setMcpBridgeLedgerWriteFaultHookForTests(null);

    const okRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-d5-after-fsync',
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/d5-ok.txt\n+yes\n*** End Patch' }
      },
      boot.headers
    );
    expect(okRes.status).toBe(200);
    expect(await fs.readFile(path.join(rt.workspaceDir, 'd5-ok.txt'), 'utf8')).toContain('yes');
  }, 30_000);

  it('FP-D6: cold restart after Pass-4 receipt eviction preserves durable retirement fence (old command still rejected)', async () => {
    const rt = await initTempRuntime('gf-fpd-06-');
    dir = rt.dir;
    const convOld = 'fd06000000000001';
    const boundD6CallId = (i: number) => makeCanonicalCommandBoundCallId('cmd-old-d6', `d6-${i}`);
    const records = Array.from({ length: 10_000 }, (_, i) =>
      makeMutatingLedgerRecord({
        conversationId: convOld,
        sessionId: 'sess-old-d6',
        callId: boundD6CallId(i),
        agentCommandId: 'cmd-old-d6',
        authorityGenerationSeq: 1
      })
    );
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: records }, { sync: true });

    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;

    await retireGeminiAuthorityGenerationNow('sess-old-d6', convOld, 'prime', 2, 'cmd-old-d6');

    const convActive = 'fd06000000000002';
    const activeSession = await createSession({
      conversationId: convActive,
      provider: 'gemini',
      title: 'Active Trigger Evict',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convActive]: SLOT_A }
    });
    const prime = await mintGeminiPrime(boot1.base, boot1.headers, activeSession.id, convActive, 76);

    // Admit new mutating call -> triggers Pass-4 eviction of oldest retired receipt (`call-d6-0`):
    const triggerRes = await httpJson(
      `${boot1.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-d6-trigger',
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/d6-ok.txt\n+evicted\n*** End Patch' }
      },
      boot1.headers
    );
    expect(triggerRes.status).toBe(200);

    const diskBeforeRestart = await readDurable<{ calls: Array<{ callId: string }>; retiredAuthorityWatermarks: Record<string, any> }>('mcp-bridge-calls');
    expect(diskBeforeRestart?.calls.some((c) => c.callId === boundD6CallId(0))).toBe(false);
    expect(diskBeforeRestart?.retiredAuthorityWatermarks?.[`prime:${convOld}`]?.retiredCommandIds).toContain('cmd-old-d6');

    // Cold restart keeping disk:
    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, boot1.slot, endpoint);
    endpoint = boot2.endpoint;

    // Replay old command (`cmd-old-d6`) whose receipt was evicted -> MUST still be rejected by durable watermark!
    const replayRes = await httpJson(
      `${boot2.base}/mcp-bridge/call`,
      'POST',
      {
        provider: 'gemini',
        conversationId: convOld,
        agentCommandId: 'cmd-old-d6',
        source: { tab: 70, documentId: 'doc-old-d6', navigationEpoch: 1 },
        callId: boundD6CallId(0),
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/d6-replay.txt\n+bad\n*** End Patch' }
      },
      boot2.headers
    );
    expect([403, 409]).toContain(replayRes.status);
    expect(replayRes.body?.executed).not.toBe(true);
    await expect(fs.stat(path.join(rt.workspaceDir, 'd6-replay.txt'))).rejects.toThrow();
  }, 30_000);

  it('FP-D7: old authority replay is rejected after legitimate conversation restoration while newer restored lease succeeds', async () => {
    const rt = await initTempRuntime('gf-fpd-07-');
    dir = rt.dir;
    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;

    const conv = 'fd07000000000001';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'Supersede + Restore',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const prime1 = await mintGeminiPrime(boot1.base, boot1.headers, session.id, conv, 77);
    await new Promise((resolve) => setTimeout(resolve, 15));
    // Mint newer Prime Lease #2 on the SAME conversation -> supersedes and durably retires Lease #1!
    const prime2 = await mintGeminiPrime(boot1.base, boot1.headers, session.id, conv, 78);
    expect(prime2.inputId).not.toBe(prime1.inputId);

    // Cold restart (runs `restoreCommands()`):
    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, boot1.slot, endpoint);
    endpoint = boot2.endpoint;

    // 1. Old superseded authority Lease #1 MUST be rejected:
    const oldRes = await httpJson(
      `${boot2.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime1.authority,
        callId: 'call-d7-old',
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/d7-old.txt\n+old\n*** End Patch' }
      },
      boot2.headers
    );
    expect([403, 409]).toContain(oldRes.status);
    await expect(fs.stat(path.join(rt.workspaceDir, 'd7-old.txt'))).rejects.toThrow();

    // 2. Restored legitimate Lease #2 succeeds cleanly:
    const newRes = await httpJson(
      `${boot2.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime2.authority,
        callId: 'call-d7-new',
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/d7-new.txt\n+fresh\n*** End Patch' }
      },
      boot2.headers
    );
    expect(newRes.status).toBe(200);
    expect(await fs.readFile(path.join(rt.workspaceDir, 'd7-new.txt'), 'utf8')).toContain('fresh');
  });

  it('FP-D8: Compact & Resume replay protection is preserved across source -> destination conversation rebind', async () => {
    const rt = await initTempRuntime('gf-fpd-08-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const convSrc = 'fd08000000000001';
    const convDst = 'fd08000000000002';
    const session = await createSession({
      conversationId: convSrc,
      provider: 'gemini',
      title: 'Compact & Resume Replay',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convSrc]: SLOT_A }
    });
    const primeSrc = await mintGeminiPrime(boot.base, boot.headers, session.id, convSrc, 79);

    const patchOnce = '*** Begin Patch\n*** Add File: /workspace/cr-once.txt\n+created once\n*** End Patch';
    const first = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      { ...primeSrc.authority, callId: 'call-cr-replay-1', surface: 'core', name: 'apply_patch', arguments: { patch: patchOnce } },
      boot.headers
    );
    expect(first.status).toBe(200);

    // Compact & Resume: rebind session to `convDst` and mint destination Prime lease:
    expect(await rebindSession(session.id, convSrc, convDst, 'handoff-cr-fpd8')).toBe(true);
    const primeDst = await mintGeminiPrime(boot.base, boot.headers, session.id, convDst, 80);

    // 1. Replaying SAME `callId` with identical args on `convDst` returns cached result WITHOUT re-executing (even though file already exists, `Add File` would fail if re-executed!):
    const replaySame = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      { ...primeDst.authority, callId: 'call-cr-replay-1', surface: 'core', name: 'apply_patch', arguments: { patch: patchOnce } },
      boot.headers
    );
    expect(replaySame.status).toBe(200);
    expect(replaySame.body?.isError).not.toBe(true);

    // 2. Replaying SAME `callId` with DIFFERENT args on `convDst` -> 409 `call_id_conflict` (`executed: false`)!
    const replayConflict = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeDst.authority,
        callId: 'call-cr-replay-1',
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/cr-conflict.txt\n+bad\n*** End Patch' }
      },
      boot.headers
    );
    expect(replayConflict.status).toBe(409);
    expect(replayConflict.body).toMatchObject({ error: 'call_id_conflict', executed: false });
    await expect(fs.stat(path.join(rt.workspaceDir, 'cr-conflict.txt'))).rejects.toThrow();
  });

  it('FP-D9: same old callId presented under a legitimate newer command on same conversation is rejected 409 call_id_conflict (no false conflation)', async () => {
    const rt = await initTempRuntime('gf-fpd-09-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fd09000000000001';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'Old CallId Newer Cmd',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const prime1 = await mintGeminiPrime(boot.base, boot.headers, session.id, conv, 81);
    const patchA = '*** Begin Patch\n*** Add File: /workspace/d9-a.txt\n+first\n*** End Patch';
    expect((await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      { ...prime1.authority, callId: 'call-shared-d9', surface: 'core', name: 'apply_patch', arguments: { patch: patchA } },
      boot.headers
    )).status).toBe(200);

    await new Promise((resolve) => setTimeout(resolve, 15));
    const prime2 = await mintGeminiPrime(boot.base, boot.headers, session.id, conv, 82);
    expect(prime2.inputId).not.toBe(prime1.inputId);

    // 1. Same callId under newer command with different args -> 409 `call_id_conflict`:
    const diffArgs = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime2.authority,
        callId: 'call-shared-d9',
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/d9-b.txt\n+second\n*** End Patch' }
      },
      boot.headers
    );
    expect(diffArgs.status).toBe(409);
    expect(diffArgs.body).toMatchObject({ error: 'call_id_conflict', executed: false });
    await expect(fs.stat(path.join(rt.workspaceDir, 'd9-b.txt'))).rejects.toThrow();

    // 2. Same callId under newer command with identical args -> STILL 409 `call_id_conflict` (commandId is bound in fingerprint!):
    const sameArgs = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      { ...prime2.authority, callId: 'call-shared-d9', surface: 'core', name: 'apply_patch', arguments: { patch: patchA } },
      boot.headers
    );
    expect(sameArgs.status).toBe(409);
    expect(sameArgs.body).toMatchObject({ error: 'call_id_conflict', executed: false });
  });

  it('FP-D10: ambiguous retirement persistence keeps receipts pinned conservatively (never evicted on Pass-4 or after cold restart)', async () => {
    const rt = await initTempRuntime('gf-fpd-10-');
    dir = rt.dir;
    const convOld = 'fd10000000000001';
    const records = Array.from({ length: 10_000 }, (_, i) =>
      makeMutatingLedgerRecord({
        conversationId: convOld,
        sessionId: 'sess-old-d10',
        callId: `call-d10-${i}`,
        agentCommandId: 'cmd-old-d10',
        authorityGenerationSeq: 1
      })
    );
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: records }, { sync: true });

    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;

    // Force EIO on retirement persist:
    setMcpBridgeLedgerWriteFaultHookForTests(async () => {
      throw new Error('EIO: retirement persist ambiguous');
    });
    await expect(
      retireGeminiAuthorityGenerationNow('sess-old-d10', convOld, 'prime', 2, 'cmd-old-d10')
    ).rejects.toThrow('EIO');
    setMcpBridgeLedgerWriteFaultHookForTests(null);
    expect(getParentLedgerStoreHealth().status).toBe('persistence_ambiguous');

    // Cold restart from disk -> failed retirement is NOT on disk -> all 10,000 receipts remain conservatively pinned!
    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, boot1.slot, endpoint);
    endpoint = boot2.endpoint;

    const convActive = 'fd10000000000002';
    const activeSession = await createSession({
      conversationId: convActive,
      provider: 'gemini',
      title: 'Conservative Pin Check',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convActive]: SLOT_A }
    });
    const prime = await mintGeminiPrime(boot2.base, boot2.headers, activeSession.id, convActive, 83);

    const overflow = await httpJson(
      `${boot2.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-d10-new',
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/d10.txt\n+no\n*** End Patch' }
      },
      boot2.headers
    );
    expect(overflow.status).toBe(503);
    expect(overflow.body).toMatchObject({ error: 'idempotency_capacity_exhausted', executed: false });
    const disk = await readDurable<{ calls: any[] }>('mcp-bridge-calls');
    expect(disk?.calls).toHaveLength(10_000);
  }, 30_000);

  it('FP-D11: existing admitted work can still finish and safely retire even when new admissions hit the 512-watermark ceiling', async () => {
    const rt = await initTempRuntime('gf-fpd-11-');
    dir = rt.dir;
    // Seed 511 watermarks so exactly 1 headroom slot (#512) remains for `convExisting`:
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [], retiredAuthorityWatermarks: buildSeedWatermarks(511, 'fd11wm') }, { sync: true });

    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    // 1. Existing admitted barrier on `convExisting` reserves slot #512:
    const convExisting = 'fd11000000000512';
    const existingBarrier = await createReadyBarrier(boot.base, boot.headers, convExisting, 84, 'a-fpd11');
    const claim = await httpJson(
      `${boot.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId: existingBarrier.barrierId, conversationId: convExisting, source: existingBarrier.prime.source },
      boot.headers
    );
    expect(claim.status).toBe(200);

    // 2. A brand-new conversation `convNew513` trying a new mutating admission hits the 512-watermark ceiling (`511 + 1 reserved + 1 > 512`):
    const convNew513 = 'fd11000000000513';
    const sess513 = await createSession({
      conversationId: convNew513,
      provider: 'gemini',
      title: 'New Blocked 513',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convNew513]: SLOT_A }
    });
    const prime513 = await mintGeminiPrime(boot.base, boot.headers, sess513.id, convNew513, 85);
    const blocked513 = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime513.authority,
        callId: 'call-d11-513',
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/d11-blocked.txt\n+no\n*** End Patch' }
      },
      boot.headers
    );
    expect(blocked513.status).toBe(503);
    expect(blocked513.body).toMatchObject({
      error: 'idempotency_capacity_exhausted',
      reason: 'watermark_table_capacity_exhausted',
      executed: false
    });

    // 3. Meanwhile, ALREADY-ADMITTED `convExisting` finishes its barrier delivery end-to-end AND safely retires into slot #512!
    const payloadText = claim.body.canonicalDeliveryText as string;
    const rev = claim.body.resultRevision as string;
    expect((await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: existingBarrier.barrierId, conversationId: convExisting, deliveryAttemptId: 'att-fpd11-ok',
      payloadText, resultRevision: rev, priorRowAnchorId: 'a-fpd11', observedPriorAssistantId: 'a-fpd11',
      source: existingBarrier.prime.source
    }, boot.headers)).status).toBe(200);
    const ackRes = await httpJson(`${boot.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: existingBarrier.barrierId, conversationId: convExisting, deliveryAttemptId: 'att-fpd11-ok',
      resultRevision: rev, sent: true, acceptedUserMessageId: 'u-fpd11-ok',
      observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
      observedPriorAssistantId: 'a-fpd11', observedPriorUserRowId: 'a-fpd11', source: existingBarrier.prime.source
    }, boot.headers);
    expect(ackRes.status).toBe(200);
    expect(ackRes.body.consumedMessages).toBe(1);

    await retireGeminiAuthorityGenerationNow(existingBarrier.sessionId, convExisting, 'prime', 2, existingBarrier.prime.inputId);
    expect(getWatermarkCapacityDiagnostics().watermarkCount).toBe(512);
  });

  it('FP-D12: unrelated valid read-only and non-authoritative operations remain functional when watermark capacity is exhausted', async () => {
    const rt = await initTempRuntime('gf-fpd-12-');
    dir = rt.dir;
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [], retiredAuthorityWatermarks: buildSeedWatermarks(512, 'fd12wm') }, { sync: true });

    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;
    const conv = 'fd12000000000513';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'Read Only During Exhaustion',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const prime = await mintGeminiPrime(boot.base, boot.headers, session.id, conv, 86);

    // Mutating call blocked 503:
    expect((await httpJson(`${boot.base}/mcp-bridge/call`, 'POST', {
      ...prime.authority, callId: 'call-d12-mut', surface: 'core', name: 'apply_patch',
      arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/d12-no.txt\n+no\n*** End Patch' }
    }, boot.headers)).status).toBe(503);

    // Non-authoritative GET /status works 200:
    expect((await httpJson(`${boot.base}/status`, 'GET', undefined, boot.headers)).status).toBe(200);

    // Valid read-only MCP call (`core.read`) STILL succeeds 200!
    const readRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-d12-read',
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/workspace/seed.txt'] }
      },
      boot.headers
    );
    expect(readRes.status).toBe(200);
    expect(JSON.stringify(readRes.body)).toContain('FINAL_PATCH_SEED_CONTENT');
  });

  it('FP-D13: getWatermarkCapacityDiagnostics() and getOperatorRecoverySnapshot().watermarkCapacity accurately report counts, exhaustion, and safe prerequisites', async () => {
    const rt = await initTempRuntime('gf-fpd-13-');
    dir = rt.dir;
    const wms = buildSeedWatermarks(512, 'fd13wm');
    wms['prime:fd13wm-0000'].retiredCommandIds = Array.from({ length: 32 }, (_, i) => `cmd-full-${i}`);
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [], retiredAuthorityWatermarks: wms }, { sync: true });

    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;
    // Trigger ledger load via read-only status/reconcile:
    await reconcileOperatorPendingConsumptionsNow();

    const diag = getWatermarkCapacityDiagnostics();
    const snap = getOperatorRecoverySnapshot();
    expect(snap.watermarkCapacity).toEqual(diag);
    expect(diag.watermarkCount).toBe(512);
    expect(diag.watermarkLimit).toBe(512);
    expect(diag.commandIdLimitPerWatermark).toBe(32);
    expect(diag.maxCommandIdsInAnyWatermark).toBe(32);
    expect(diag.capacityExhausted).toBe(true);
    expect(diag.exhaustedReason).toBe('watermark_table_and_command_id_capacity_exhausted');
    expect(diag.compactionUnavailableReason).toMatch(/unsafe eviction is forbidden/i);
    expect(diag.recoveryPrerequisites).toMatch(/Pause admissions/i);
    expect(diag.recoveryPrerequisites).toMatch(/quiescence/i);
    expect(diag.recoveryPrerequisites).toMatch(/Never reset or clear live replay ledgers/i);
  });
});


// ============================================================================
// GATE FP-E1/E2 (LC-05 / FP-05) — 10 Acceptance Cases
// ============================================================================

describe('Gate FP-E1/E2 (LC-05 / FP-05): Fail-Closed Authoritative Store Health & Quiescence Integrity', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir, endpoint);
    dir = null;
    endpoint = null;
  });

  function stateFilePath(rootDir: string, stateName: string): string {
    return path.join(rootDir, 'state', `${stateName}.json`);
  }

  it('FP-E1: malformed AND unreadable parent ledger (mcp-bridge-calls.json) fails closed, NEVER overwrites disk, and blocks quiescence', async () => {
    const rt = await initTempRuntime('gf-fpe-01-');
    dir = rt.dir;
    const ledgerPath = stateFilePath(rt.dir, 'mcp-bridge-calls');
    await fs.mkdir(path.dirname(ledgerPath), { recursive: true });
    const corruptRaw = '{malformed-parent-ledger-do-not-overwrite';
    await fs.writeFile(ledgerPath, corruptRaw, 'utf8');

    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;
    const conv = 'fe01000000000001';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'Corrupt Parent Ledger',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const prime = await mintGeminiPrime(boot.base, boot.headers, session.id, conv, 91);

    // Part A: Malformed JSON -> fails closed 503, NEVER overwrites corrupt file, unhealthy + non-quiescent!
    const callMalformed = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      { ...prime.authority, callId: 'call-e1-mal', surface: 'core', name: 'read', arguments: { paths: ['/workspace/seed.txt'] } },
      boot.headers
    );
    expect(callMalformed.status).toBe(503);
    expect(getParentLedgerStoreHealth().status).toBe('malformed');
    expect(getParentLedgerStoreHealth().healthy).toBe(false);
    const qMal = getSystemQuiescenceStatus();
    expect(qMal.allAuthoritativeStoresHealthy).toBe(false);
    expect(qMal.quiescent).toBe(false);
    expect(await fs.readFile(ledgerPath, 'utf8')).toBe(corruptRaw);

    // Part B: Unreadable file (`EACCES`) -> status `'unreadable'`, fails closed 503, NEVER overwrites disk!
    const validRaw = JSON.stringify({ version: 1, calls: [] });
    await fs.writeFile(ledgerPath, validRaw, 'utf8');
    setParentLedgerStoreHealthForTests('not_loaded');
    const realReadFile = fs.readFile.bind(fs);
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (p: any, opts?: any) => {
      if (String(p).includes('mcp-bridge-calls.json')) {
        const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return realReadFile(p, opts);
    }) as typeof fs.readFile);

    const callUnreadable = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      { ...prime.authority, callId: 'call-e1-unr', surface: 'core', name: 'read', arguments: { paths: ['/workspace/seed.txt'] } },
      boot.headers
    );
    readSpy.mockRestore();

    expect(callUnreadable.status).toBe(503);
    expect(getParentLedgerStoreHealth().status).toBe('unreadable');
    expect(getParentLedgerStoreHealth().healthy).toBe(false);
    expect(getSystemQuiescenceStatus().allAuthoritativeStoresHealthy).toBe(false);
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);
    expect(await fs.readFile(ledgerPath, 'utf8')).toBe(validRaw);
  });

  it('FP-E2: malformed AND unreadable barrier sidecar (mcp-bridge-barriers.json) fails closed, NEVER overwrites disk, and blocks quiescence', async () => {
    const rt = await initTempRuntime('gf-fpe-02-');
    dir = rt.dir;
    const sidecarPath = stateFilePath(rt.dir, MCP_BRIDGE_BARRIERS_STATE);
    await fs.mkdir(path.dirname(sidecarPath), { recursive: true });
    const corruptRaw = '{malformed-barrier-sidecar-keep-intact';
    await fs.writeFile(sidecarPath, corruptRaw, 'utf8');

    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;
    const conv = 'fe02000000000001';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'Corrupt Sidecar',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const prime = await mintGeminiPrime(boot.base, boot.headers, session.id, conv, 92);

    // Part A: Malformed barrier sidecar:
    const callMal = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      { ...prime.authority, callId: 'call-e2-mal', surface: 'core', name: 'read', arguments: { paths: ['/workspace/seed.txt'] } },
      boot.headers
    );
    expect(callMal.status).toBe(503);
    expect(getBarrierSidecarStoreHealth().status).toBe('malformed');
    expect(getBarrierSidecarStoreHealth().healthy).toBe(false);
    expect(getSystemQuiescenceStatus().allAuthoritativeStoresHealthy).toBe(false);
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);
    expect(await fs.readFile(sidecarPath, 'utf8')).toBe(corruptRaw);

    // Part B: Unreadable barrier sidecar (`EACCES`):
    const validRaw = JSON.stringify({ version: 1, savedAt: Date.now(), barriers: [] });
    await fs.writeFile(sidecarPath, validRaw, 'utf8');
    setParentLedgerStoreHealthForTests('not_loaded');
    resetBarriersForTests({ notLoaded: true });

    const realReadFile = fs.readFile.bind(fs);
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (p: any, opts?: any) => {
      if (String(p).includes(`${MCP_BRIDGE_BARRIERS_STATE}.json`)) {
        const err = new Error('EACCES: sidecar unreadable') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return realReadFile(p, opts);
    }) as typeof fs.readFile);

    const callUnr = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      { ...prime.authority, callId: 'call-e2-unr', surface: 'core', name: 'read', arguments: { paths: ['/workspace/seed.txt'] } },
      boot.headers
    );
    readSpy.mockRestore();

    expect(callUnr.status).toBe(503);
    expect(getBarrierSidecarStoreHealth().status).toBe('unreadable');
    expect(getSystemQuiescenceStatus().allAuthoritativeStoresHealthy).toBe(false);
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);
    expect(await fs.readFile(sidecarPath, 'utf8')).toBe(validRaw);
  });

  it('FP-E3: malformed AND unreadable admission fence (admission-fence.json) fails closed (isAdmissionsPaused===true), NEVER overwrites disk, and blocks quiescence', async () => {
    const rt = await initTempRuntime('gf-fpe-03-');
    dir = rt.dir;
    const fencePath = stateFilePath(rt.dir, ADMISSION_FENCE_STATE);
    await fs.mkdir(path.dirname(fencePath), { recursive: true });
    const corruptRaw = '{corrupt-admission-fence-preserve';
    await fs.writeFile(fencePath, corruptRaw, 'utf8');

    // Part A: Malformed JSON
    resetAdmissionFenceForTests({ notLoaded: true });
    await restoreAdmissionFenceNow();
    expect(getAdmissionFenceStoreHealth().status).toBe('malformed');
    expect(getAdmissionFenceStoreHealth().healthy).toBe(false);
    expect(isAdmissionsPaused()).toBe(true);
    expect(isAdmissionsPausedDurable()).toBe(false);
    await expect(setAdmissionsPausedNow(false)).rejects.toThrow(/admission_fence_store_unhealthy/i);
    expect(getSystemQuiescenceStatus().allAuthoritativeStoresHealthy).toBe(false);
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);
    expect(await fs.readFile(fencePath, 'utf8')).toBe(corruptRaw);

    // Part B: Unreadable (`EACCES`)
    const validRaw = JSON.stringify({ version: 1, admissionsPaused: false, updatedAt: Date.now() });
    await fs.writeFile(fencePath, validRaw, 'utf8');
    resetAdmissionFenceForTests({ notLoaded: true });
    const realReadFile = fs.readFile.bind(fs);
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (p: any, opts?: any) => {
      if (String(p).includes(`${ADMISSION_FENCE_STATE}.json`)) {
        const err = new Error('EACCES: admission fence unreadable') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return realReadFile(p, opts);
    }) as typeof fs.readFile);

    await restoreAdmissionFenceNow();
    readSpy.mockRestore();

    expect(getAdmissionFenceStoreHealth().status).toBe('unreadable');
    expect(isAdmissionsPaused()).toBe(true);
    expect(isAdmissionsPausedDurable()).toBe(false);
    expect(getSystemQuiescenceStatus().allAuthoritativeStoresHealthy).toBe(false);
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);
    expect(await fs.readFile(fencePath, 'utf8')).toBe(validRaw);
  });

  it('FP-E4: malformed AND unreadable Goal Send Intent (goal-send-intents.json) fails closed on armGoalSendIntentNow & /goal/intent, NEVER overwrites disk, and blocks quiescence', async () => {
    const rt = await initTempRuntime('gf-fpe-04-');
    dir = rt.dir;
    const intentPath = stateFilePath(rt.dir, GOAL_SEND_INTENTS_STATE);
    await fs.mkdir(path.dirname(intentPath), { recursive: true });
    const corruptRaw = '{malformed-goal-send-intents-keep';
    await fs.writeFile(intentPath, corruptRaw, 'utf8');

    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;
    const conv = 'fe04000000000001';
    await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'Corrupt Goal Intents',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });

    // Part A: Malformed JSON
    setGoalSendIntentStoreHealthForTests('not_loaded');
    await restoreGoalSendIntentsNow();
    expect(getGoalSendIntentStoreHealth().status).toBe('malformed');
    expect(getGoalSendIntentStoreHealth().healthy).toBe(false);
    expect(await armGoalSendIntentNow({ conversationId: conv, token: 'tok-e4', sendAttemptId: 'att-e4' })).toEqual({
      authorized: false,
      reason: 'goal_send_intent_store_unhealthy'
    });
    const httpIntent = await httpJson(
      `${boot.base}/goal/intent`,
      'POST',
      { conversationId: conv, token: 'tok-e4', sendAttemptId: 'att-e4', provider: 'gemini' },
      boot.headers
    );
    expect(httpIntent.status).toBe(503);
    expect(httpIntent.body).toMatchObject({ authorized: false, error: 'authoritative_store_unhealthy' });
    expect(getSystemQuiescenceStatus().allAuthoritativeStoresHealthy).toBe(false);
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);
    expect(await fs.readFile(intentPath, 'utf8')).toBe(corruptRaw);

    // Part B: Unreadable (`EACCES`)
    const validRaw = JSON.stringify({ version: 1, savedAt: Date.now(), intents: [] });
    await fs.writeFile(intentPath, validRaw, 'utf8');
    setGoalSendIntentStoreHealthForTests('not_loaded');
    const realReadFile = fs.readFile.bind(fs);
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (p: any, opts?: any) => {
      if (String(p).includes(`${GOAL_SEND_INTENTS_STATE}.json`)) {
        const err = new Error('EACCES: goal intents unreadable') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return realReadFile(p, opts);
    }) as typeof fs.readFile);

    await restoreGoalSendIntentsNow();
    readSpy.mockRestore();

    expect(getGoalSendIntentStoreHealth().status).toBe('unreadable');
    expect(await armGoalSendIntentNow({ conversationId: conv, token: 'tok-e4-2', sendAttemptId: 'att-e4-2' })).toEqual({
      authorized: false,
      reason: 'goal_send_intent_store_unhealthy'
    });
    expect(getSystemQuiescenceStatus().allAuthoritativeStoresHealthy).toBe(false);
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);
    expect(await fs.readFile(intentPath, 'utf8')).toBe(validRaw);
  });

  it('FP-E5: corrupt swarm.json AND unreadable retired-workers.json fail closed on admissions, NEVER overwrite disk, and block quiescence', async () => {
    const rt = await initTempRuntime('gf-fpe-05-');
    dir = rt.dir;
    const swarmPath = stateFilePath(rt.dir, 'swarm');
    const retiredPath = stateFilePath(rt.dir, 'retired-workers');
    await fs.mkdir(path.dirname(swarmPath), { recursive: true });
    const corruptSwarm = '{malformed-swarm-state-preserve';
    await fs.writeFile(swarmPath, corruptSwarm, 'utf8');

    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;
    const conv = 'fe05000000000001';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'Corrupt Swarm Authority',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const prime = await mintGeminiPrime(boot.base, boot.headers, session.id, conv, 93);

    // Part A: Malformed `swarm.json`
    resetAgentsForTests({ notLoaded: true });
    await restoreSwarmAuthorityNow();
    expect(getSwarmAuthorityStoreHealth().status).toBe('malformed');
    expect(getSwarmAuthorityStoreHealth().healthy).toBe(false);

    const callMal = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      { ...prime.authority, callId: 'call-e5-mal', surface: 'core', name: 'read', arguments: { paths: ['/workspace/seed.txt'] } },
      boot.headers
    );
    expect(callMal.status).toBe(503);
    expect(callMal.body.error).toBe('authoritative_store_unhealthy');
    expect(getSystemQuiescenceStatus().allAuthoritativeStoresHealthy).toBe(false);
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);
    expect(await fs.readFile(swarmPath, 'utf8')).toBe(corruptSwarm);

    // Part B: Unreadable `retired-workers.json` (`EACCES`)
    await fs.unlink(swarmPath);
    const validRetired = JSON.stringify({ version: 1, savedAt: Date.now(), workers: [] });
    await fs.writeFile(retiredPath, validRetired, 'utf8');
    resetAgentsForTests({ notLoaded: true });
    const realReadFile = fs.readFile.bind(fs);
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (p: any, opts?: any) => {
      if (String(p).includes('retired-workers.json')) {
        const err = new Error('EACCES: retired-workers unreadable') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return realReadFile(p, opts);
    }) as typeof fs.readFile);

    await restoreSwarmAuthorityNow();
    const callUnr = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      { ...prime.authority, callId: 'call-e5-unr', surface: 'core', name: 'read', arguments: { paths: ['/workspace/seed.txt'] } },
      boot.headers
    );
    readSpy.mockRestore();

    expect(getSwarmAuthorityStoreHealth().status).toBe('unreadable');
    expect(callUnr.status).toBe(503);
    expect(getSystemQuiescenceStatus().allAuthoritativeStoresHealthy).toBe(false);
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);
    expect(await fs.readFile(retiredPath, 'utf8')).toBe(validRetired);
  });

  it('FP-E6: boot initialization not complete (not_loaded on ANY of the 5 authoritative stores) reports allAuthoritativeStoresHealthy:false and quiescent:false', async () => {
    const rt = await initTempRuntime('gf-fpe-06-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;
    // Load all 5 stores cleanly and durably pause admissions first to establish healthy quiescent baseline:
    await setOperatorAdmissionsPausedNow(true, 'fpe6_baseline');
    expect(getSystemQuiescenceStatus().allAuthoritativeStoresHealthy).toBe(true);
    expect(getSystemQuiescenceStatus().quiescent).toBe(true);

    // 1. parentLedger = not_loaded
    setParentLedgerStoreHealthForTests('not_loaded');
    expect(getAllAuthoritativeStoreHealth().parentLedger.status).toBe('not_loaded');
    expect(getSystemQuiescenceStatus().allAuthoritativeStoresHealthy).toBe(false);
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);
    setParentLedgerStoreHealthForTests('absent_empty');

    // 2. barrierSidecar = not_loaded
    resetBarriersForTests({ notLoaded: true });
    expect(getAllAuthoritativeStoreHealth().barrierSidecar.status).toBe('not_loaded');
    expect(getSystemQuiescenceStatus().allAuthoritativeStoresHealthy).toBe(false);
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);
    resetBarriersForTests();

    // 3. admissionFence = not_loaded
    resetAdmissionFenceForTests({ notLoaded: true });
    expect(getAllAuthoritativeStoreHealth().admissionFence.status).toBe('not_loaded');
    expect(getSystemQuiescenceStatus().allAuthoritativeStoresHealthy).toBe(false);
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);
    resetAdmissionFenceForTests();

    // 4. goalSendIntents = not_loaded
    setGoalSendIntentStoreHealthForTests('not_loaded');
    expect(getAllAuthoritativeStoreHealth().goalSendIntents.status).toBe('not_loaded');
    expect(getSystemQuiescenceStatus().allAuthoritativeStoresHealthy).toBe(false);
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);
    setGoalSendIntentStoreHealthForTests('absent_empty');

    // 5. swarmAuthority = not_loaded
    resetAgentsForTests({ notLoaded: true });
    expect(getAllAuthoritativeStoreHealth().swarmAuthority.status).toBe('not_loaded');
    expect(getSystemQuiescenceStatus().allAuthoritativeStoresHealthy).toBe(false);
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);
  });

  it('FP-E7: cross-file parent/sidecar mismatches (missing parent with active sidecar barriers, and missing sidecar with admitted parent carrying barrierId) mark unhealthy and fail closed', async () => {
    const rt = await initTempRuntime('gf-fpe-07-');
    dir = rt.dir;
    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;

    // Create a genuine durable barrier written by production code:
    const conv = 'fe07000000000001';
    const b = await createReadyBarrier(boot1.base, boot1.headers, conv, 94, 'a-fpe7');
    const parentPath = stateFilePath(rt.dir, 'mcp-bridge-calls');
    const sidecarPath = stateFilePath(rt.dir, MCP_BRIDGE_BARRIERS_STATE);
    const parentRaw = await fs.readFile(parentPath, 'utf8');
    const sidecarRaw = await fs.readFile(sidecarPath, 'utf8');
    expect(b.barrierId).toBeTruthy();

    // Part A: Parent ledger MISSING while sidecar has active barrier -> cross_file_parent_missing_with_active_barriers!
    await fs.unlink(parentPath);
    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, boot1.slot, endpoint);
    endpoint = boot2.endpoint;
    const callA = await httpJson(
      `${boot2.base}/mcp-bridge/call`,
      'POST',
      { ...b.prime.authority, callId: 'call-e7-a', surface: 'core', name: 'read', arguments: { paths: ['/workspace/seed.txt'] } },
      boot2.headers
    );
    expect(callA.status).toBe(503);
    expect(getParentLedgerStoreHealth().status).toBe('malformed');
    expect(getBarrierSidecarStoreHealth().status).toBe('malformed');
    expect(getParentLedgerStoreHealth().reason).toContain('cross_file_parent_missing_with_active_barriers');
    expect(getSystemQuiescenceStatus().allAuthoritativeStoresHealthy).toBe(false);
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);
    expect(await fs.readFile(sidecarPath, 'utf8')).toBe(sidecarRaw);

    // Part B: Sidecar MISSING while parent ledger has admitted row with `barrierId` -> cross_file_sidecar_missing_with_parent_barrier!
    await fs.writeFile(parentPath, parentRaw, 'utf8');
    await fs.unlink(sidecarPath);
    const boot3 = await restartBridgeKeepingDisk(rt.workspaceDir, boot2.slot, endpoint);
    endpoint = boot3.endpoint;
    const callB = await httpJson(
      `${boot3.base}/mcp-bridge/call`,
      'POST',
      { ...b.prime.authority, callId: 'call-e7-b', surface: 'core', name: 'read', arguments: { paths: ['/workspace/seed.txt'] } },
      boot3.headers
    );
    expect(callB.status).toBe(503);
    expect(getParentLedgerStoreHealth().status).toBe('malformed');
    expect(getBarrierSidecarStoreHealth().status).toBe('malformed');
    expect(getParentLedgerStoreHealth().reason).toContain('cross_file_sidecar_missing_with_parent_barrier');
    expect(getSystemQuiescenceStatus().allAuthoritativeStoresHealthy).toBe(false);
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);
    expect(await fs.readFile(parentPath, 'utf8')).toBe(parentRaw);
  });

  it('FP-E8: concurrent mutating admission versus durable pause (setOperatorAdmissionsPausedNow(true)) gated at real persistence boundaries', async () => {
    const rt = await initTempRuntime('gf-fpe-08-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'fe08000000000001';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'Concurrent Pause Race',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const prime = await mintGeminiPrime(boot.base, boot.headers, session.id, conv, 95);

    // Direction 1: Hold mutating call admission at parent ledger fsync while pause lands durably:
    let admitEntered!: () => void;
    let admitRelease!: () => void;
    const admitEnteredP = new Promise<void>((resolve) => { admitEntered = resolve; });
    const admitReleaseP = new Promise<void>((resolve) => { admitRelease = resolve; });
    let hooked = false;
    setMcpBridgeLedgerWriteFaultHookForTests(async () => {
      if (!hooked) {
        hooked = true;
        admitEntered();
        await admitReleaseP;
      }
    });

    const raceCall = httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-e8-race-1',
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/e8-blocked.txt\n+nope\n*** End Patch' }
      },
      boot.headers
    );
    await admitEnteredP;

    const pauseRes = await setOperatorAdmissionsPausedNow(true);
    expect(pauseRes.quiescence.admissionsPaused).toBe(true);
    expect(isAdmissionsPausedDurable()).toBe(true);

    // Subsequent mutating admission while paused -> immediately 503 admissions_paused:
    const blockedAfterPause = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-e8-after-pause',
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/e8-blocked2.txt\n+nope\n*** End Patch' }
      },
      boot.headers
    );
    expect(blockedAfterPause.status).toBe(503);
    expect(blockedAfterPause.body).toMatchObject({ error: 'admissions_paused', executed: false });

    admitRelease();
    setMcpBridgeLedgerWriteFaultHookForTests(null);
    const raceSettled = await raceCall;
    // Defense-in-depth inside Core MCP blocked the mutation after pause landed:
    expect(raceSettled.status).toBe(200);
    expect(raceSettled.body?.isError).toBe(true);
    await expect(fs.stat(path.join(rt.workspaceDir, 'e8-blocked.txt'))).rejects.toThrow();
    await vi.waitFor(() => {
      expect(getSystemQuiescenceStatus().quiescent).toBe(true);
    });

    // Direction 2: Resume, then hold `admission-fence.json` fsync while a mutating call races:
    await setOperatorAdmissionsPausedNow(false);
    let fenceEntered!: () => void;
    let fenceRelease!: () => void;
    const fenceEnteredP = new Promise<void>((resolve) => { fenceEntered = resolve; });
    const fenceReleaseP = new Promise<void>((resolve) => { fenceRelease = resolve; });
    setAdmissionFenceWriteFaultHookForTests(async () => {
      fenceEntered();
      await fenceReleaseP;
    });

    const pauseInFlight = setOperatorAdmissionsPausedNow(true);
    await fenceEnteredP;
    expect(isAdmissionsPaused()).toBe(false);

    const preFenceCall = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-e8-before-fence',
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/e8-ok.txt\n+allowed before fence\n*** End Patch' }
      },
      boot.headers
    );
    expect(preFenceCall.status).toBe(200);
    expect(await fs.readFile(path.join(rt.workspaceDir, 'e8-ok.txt'), 'utf8')).toContain('allowed before fence');

    fenceRelease();
    setAdmissionFenceWriteFaultHookForTests(null);
    expect((await pauseInFlight).quiescence.admissionsPaused).toBe(true);
    expect(isAdmissionsPausedDurable()).toBe(true);

    const postFenceCall = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-e8-post-fence',
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/e8-post.txt\n+no\n*** End Patch' }
      },
      boot.headers
    );
    expect(postFenceCall.status).toBe(503);
    expect(postFenceCall.body).toMatchObject({ error: 'admissions_paused', executed: false });
  });

  it('FP-E9: unresolved parent call_outcome_unknown with 0 active barriers is preserved uncompacted across compaction & restart AND blocks quiescent:false', async () => {
    const rt = await initTempRuntime('gf-fpe-09-');
    dir = rt.dir;
    const conv = 'fe09000000000001';
    const tenDaysAgo = Date.now() - 10 * 86_400_000;
    const unkRecord = makeMutatingLedgerRecord({
      conversationId: conv,
      sessionId: 'sess-e9',
      callId: 'call-unk-e9',
      agentCommandId: 'cmd-e9-1',
      authorityGenerationSeq: 1,
      completedAt: tenDaysAgo,
      status: 409,
      body: { error: 'call_outcome_unknown', callId: 'call-unk-e9' }
    });
    const oldNormalRecord = makeMutatingLedgerRecord({
      conversationId: conv,
      sessionId: 'sess-e9',
      callId: 'call-old-normal-e9',
      agentCommandId: 'cmd-e9-1',
      authorityGenerationSeq: 1,
      completedAt: tenDaysAgo,
      status: 200,
      body: { ok: true, payload: 'X'.repeat(500) }
    });
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [unkRecord, oldNormalRecord] }, { sync: true });

    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;
    // Trigger ledger restore + hot-TTL compaction pass and durably pause admissions so
    // `unresolvedCallOutcomeUnknowns === 1` is isolated as the sole blocker of quiescence!
    await setOperatorAdmissionsPausedNow(true, 'fpe9_check');
    await flushDurable();

    expect(activeBarrierCount()).toBe(0);
    const q1 = getSystemQuiescenceStatus();
    expect(q1.admissionsPausedDurable).toBe(true);
    expect(q1.allAuthoritativeStoresHealthy).toBe(true);
    expect(q1.unresolvedCallOutcomeUnknowns).toBe(1);
    expect(q1.quiescent).toBe(false);

    const disk1 = await readDurable<{ calls: any[] }>('mcp-bridge-calls');
    const diskUnk1 = disk1?.calls.find((c) => c.callId === 'call-unk-e9');
    const diskNorm1 = disk1?.calls.find((c) => c.callId === 'call-old-normal-e9');
    expect(diskUnk1?.responseCompacted).toBeUndefined();
    expect(diskUnk1?.response).toEqual({ status: 409, body: { error: 'call_outcome_unknown', callId: 'call-unk-e9' } });
    expect(diskNorm1?.responseCompacted).toBe(true);

    // Cold restart preserves durable pause + unresolved `call_outcome_unknown` uncompacted and STILL blocks quiescence!
    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, boot1.slot, endpoint);
    endpoint = boot2.endpoint;
    await reconcileOperatorPendingConsumptionsNow();

    expect(activeBarrierCount()).toBe(0);
    const q2 = getSystemQuiescenceStatus();
    expect(q2.admissionsPausedDurable).toBe(true);
    expect(q2.allAuthoritativeStoresHealthy).toBe(true);
    expect(q2.unresolvedCallOutcomeUnknowns).toBe(1);
    expect(q2.quiescent).toBe(false);
    const disk2 = await readDurable<{ calls: any[] }>('mcp-bridge-calls');
    expect(disk2?.calls.find((c) => c.callId === 'call-unk-e9')?.response).toEqual({
      status: 409,
      body: { error: 'call_outcome_unknown', callId: 'call-unk-e9' }
    });
  });

  it('FP-E10: pending AND ambiguous delivery witnesses with 0 active barriers both block quiescent:false', async () => {
    const rt = await initTempRuntime('gf-fpe-10-');
    dir = rt.dir;

    // Part A: Genuine committed pending delivery witness with 0 active barriers (sidecar cleared after Stage 1 commit):
    const boot0 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot0.endpoint;
    const convPending = 'fe10000000000001';
    const bPend = await createReadyBarrier(boot0.base, boot0.headers, convPending, 95, 'a-fpe10-pend');
    const cPend = await httpJson(`${boot0.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: bPend.barrierId, conversationId: convPending, source: bPend.prime.source }, boot0.headers);
    const pPend = cPend.body.canonicalDeliveryText as string;
    const revPend = cPend.body.resultRevision as string;
    expect((await httpJson(`${boot0.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: bPend.barrierId, conversationId: convPending, deliveryAttemptId: 'att-fpe10-pend',
      payloadText: pPend, resultRevision: revPend, priorRowAnchorId: 'a-fpe10-pend', observedPriorAssistantId: 'a-fpe10-pend',
      source: bPend.prime.source
    }, boot0.headers)).status).toBe(200);

    // Commit Stage 1 witness while failing Stage 2 Swarm persist:
    onSwarmPersistNow(async () => { throw new Error('EIO: swarm offline'); });
    const ackPend = await httpJson(`${boot0.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: bPend.barrierId, conversationId: convPending, deliveryAttemptId: 'att-fpe10-pend',
      resultRevision: revPend, sent: true, acceptedUserMessageId: 'u-fpe10-pend',
      observedPayloadSha256: canonicalBarrierPayloadSha256(pPend),
      observedPriorAssistantId: 'a-fpe10-pend', observedPriorUserRowId: 'a-fpe10-pend', source: bPend.prime.source
    }, boot0.headers);
    expect(ackPend.status).toBe(200);
    expect(ackPend.body.reconciliationPending).toBe(true);

    // Keep the consistent `awaiting_consumption` sidecar intact (PR-03 forbids missing pending-consumption sidecars)
    // and temporarily move `swarm.json` aside so `swarmAuthority` loads cleanly as `absent_empty` (`healthy: true`)
    // while `pendingConsumptionReconciliations === 1` stays unresolved with 0 active suspended/ready/intent/unknown barriers!
    const savedSwarm = await readDurable<any>('swarm');
    await fs.unlink(stateFilePath(rt.dir, 'swarm')).catch(() => undefined);
    const boot1 = await restartBridgeKeepingDisk(rt.workspaceDir, boot0.slot, endpoint, async () => {
      resetAgentsForTests();
      onSwarmPersistNow((snapshot) => writeDurableNow('swarm', snapshot, { sync: true }));
    });
    endpoint = boot1.endpoint;
    await setOperatorAdmissionsPausedNow(true, 'fpe10_pending_check');

    const qPending = getSystemQuiescenceStatus();
    expect(qPending.admissionsPausedDurable).toBe(true);
    expect(qPending.allAuthoritativeStoresHealthy).toBe(true);
    expect(qPending.activeSuspended).toBe(0);
    expect(qPending.pendingDeliveries).toBe(0);
    expect(qPending.deliveryIntents).toBe(0);
    expect(qPending.unknownBarrierOutcomes).toBe(0);
    expect(qPending.pendingConsumptionReconciliations).toBe(1);
    expect(qPending.quiescent).toBe(false);

    // Restore Swarm & reconcile pending witness -> quiescent becomes true; then unpause to test Part B (ambiguous overlay with 0 active barriers):
    restoreSwarm(savedSwarm);
    expect(await reconcileOperatorPendingConsumptionsNow()).toMatchObject({
      reconciled: 1,
      remaining: 0,
      committedPendingRemaining: 0,
      pendingCustodyCount: 0,
      ambiguousCustodyCount: 0,
      allAuthoritativeStoresHealthy: true,
      completed: true,
      blocker: null
    });
    expect(getSystemQuiescenceStatus().quiescent).toBe(true);
    await setOperatorAdmissionsPausedNow(false);

    const convAmbig = 'fe10000000000002';
    const b = await createReadyBarrier(boot1.base, boot1.headers, convAmbig, 96, 'a-fpe10');
    const claim = await httpJson(`${boot1.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: convAmbig, source: b.prime.source }, boot1.headers);
    const payloadText = claim.body.canonicalDeliveryText as string;
    const rev = claim.body.resultRevision as string;
    expect((await httpJson(`${boot1.base}/mcp-bridge/barrier/delivery-intent`, 'POST', {
      barrierId: b.barrierId, conversationId: convAmbig, deliveryAttemptId: 'att-fpe10-ambig',
      payloadText, resultRevision: rev, priorRowAnchorId: 'a-fpe10', observedPriorAssistantId: 'a-fpe10',
      source: b.prime.source
    }, boot1.headers)).status).toBe(200);

    setMcpBridgeLedgerWriteFaultHookForTests(async (_rev, keys) => {
      if (keys.has(b.parentKey)) throw new Error('EIO: ambiguous overlay');
    });
    expect((await httpJson(`${boot1.base}/mcp-bridge/barrier/delivery-ack`, 'POST', {
      barrierId: b.barrierId, conversationId: convAmbig, deliveryAttemptId: 'att-fpe10-ambig',
      resultRevision: rev, sent: true, acceptedUserMessageId: 'u-fpe10-ambig',
      observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
      observedPriorAssistantId: 'a-fpe10', observedPriorUserRowId: 'a-fpe10', source: b.prime.source
    }, boot1.headers)).status).toBe(503);
    setMcpBridgeLedgerWriteFaultHookForTests(null);

    // Attempting to dismiss while `mcpBridgeAmbiguousCompletionOverlays` holds an ambiguous delivery witness
    // rightly fails closed (`dismiss_failed` — cannot overwrite ambiguous delivery witness!).
    expect(await markBarrierDeliveryUnknownNow(b.barrierId, 'att-fpe10-ambig', 'ack_ambiguous')).toBe(true);
    expect(await resolveUnknownBarrierByUserNow({ barrierId: b.barrierId, action: 'dismiss' })).toEqual({
      ok: false,
      reason: 'dismiss_failed'
    });
    // Even if sidecar has 0 active barriers, the unresolved ambiguous witness in `bridge.ts` STILL blocks `quiescent:false`!
    resetBarriersForTests();
    expect(activeBarrierCount()).toBe(0);
    await setOperatorAdmissionsPausedNow(true, 'fpe10_ambig_check');

    const qAmbig = getSystemQuiescenceStatus();
    expect(qAmbig.admissionsPausedDurable).toBe(true);
    expect(qAmbig.pendingCompletionFlights).toBeGreaterThanOrEqual(1);
    expect(qAmbig.quiescent).toBe(false);
  });
});


// ============================================================================
// RED-TEAM AUDIT REGRESSION LOCKS (P0-1, P0-2, P1-1..4, P2-1..3, P3-1..3)
// ============================================================================

describe('Red-Team Audit Regression Locks (RT-P0-1 .. RT-P3-3)', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir, endpoint);
    dir = null;
    endpoint = null;
  });

  function stateFilePath(rootDir: string, stateName: string): string {
    return path.join(rootDir, 'state', `${stateName}.json`);
  }

  function buildSeedWatermarks(
    count: number,
    prefix: string,
    authorityKind: 'prime' | 'worker' = 'prime'
  ): Record<string, any> {
    const out: Record<string, any> = {};
    const now = Date.now() - 60_000;
    for (let i = 0; i < count; i++) {
      const conv = `${prefix}-${String(i).padStart(4, '0')}`;
      out[`${authorityKind}:${conv}`] = {
        sessionId: `sess-${conv}`,
        conversationId: conv,
        authorityKind,
        retiredBeforeGenerationSeq: 2,
        retiredCommandIds: [`cmd-${conv}-1`],
        updatedAt: now + i
      };
    }
    return out;
  }

  async function readyTemplateGoalDraft(
    conversationId: string,
    provider: 'gemini' | 'chatgpt',
    turnId: string,
    opts: { clientId?: string; source?: { tab: number; documentId: string; navigationEpoch: number; browserId: string; slotId?: string | null } } = {}
  ) {
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'templates' }
    });
    const session = await createSession({
      conversationId,
      provider,
      title: `RT Goal ${conversationId}`,
      ...(provider === 'gemini'
        ? { geminiSlotId: SLOT_A, geminiConversationSlots: { [conversationId]: SLOT_A } }
        : {})
    });
    await appendEvent(session.id, {
      time: Date.now() - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId,
      messageId: `u-init-${turnId}`,
      message: { text: 'Continue implementing the task.', chars: 31, truncated: false }
    });
    await appendEvent(session.id, {
      time: Date.now() - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId,
      messageId: `a-init-${turnId}`,
      final: true,
      message: { text: 'Completed step 1.\n[[COS_GOAL:CONTINUE]]', chars: 39, truncated: false }
    });
    await flushSessions();
    const clientId = opts.clientId ?? `client-${turnId}`;
    startGoalDraft({
      sessionId: session.id,
      conversationId,
      turnId,
      clientId,
      ...(opts.source ? { source: opts.source } : {})
    });
    await vi.waitFor(() => {
      const view = goalViewFor(conversationId, clientId);
      expect(view?.stage).toBe('ready');
      expect(view?.reply.length).toBeGreaterThan(0);
    });
    const draft = goalViewFor(conversationId, clientId)!;
    return { session, draft, clientId };
  }

  it('RT-P0-1: real fs.open failure during post-write abort in armBarrierDeliveryIntentNow never schedules background retry to result_ready, and persists delivery_unknown + cancelAmbiguous:true across cold restart when disk recovers', async () => {
    const rt = await initTempRuntime('gf-rt-p01-');
    dir = rt.dir;
    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;

    // Part A: Sustained real `fs.open` ENOSPC across BOTH `delivery_intent_abort` and `delivery_unknown` writes.
    // Even after disk recovers and >700ms elapses, ZERO ghost retry timer fires to revert disk to `result_ready`!
    const convA = 'a001000000000001';
    const bA = await createReadyBarrier(boot1.base, boot1.headers, convA, 101, 'a-rtp01-a');
    const claimA = await httpJson(
      `${boot1.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId: bA.barrierId, conversationId: convA, source: bA.prime.source },
      boot1.headers
    );
    const payloadA = claimA.body.canonicalDeliveryText as string;
    const revA = claimA.body.resultRevision as string;

    const realFsOpen = fs.open.bind(fs);
    let sidecarOpensSeenA = 0;
    let failedAbortWritesA = 0;
    const openSpyA = vi.spyOn(fs, 'open').mockImplementation((async (filePath: any, flags?: any, mode?: any) => {
      if (String(filePath).includes(`${MCP_BRIDGE_BARRIERS_STATE}.json`)) {
        sidecarOpensSeenA += 1;
        if (sidecarOpensSeenA === 1) {
          // Allow the `delivery_intent` fsync to succeed, while revoking Slot A right during the write!
          mainGeminiBrowserOwner.revoke(boot1.slot.slotId);
          return realFsOpen(filePath, flags, mode);
        }
        // Fail EVERY subsequent sidecar write (both `delivery_intent_abort` AND `delivery_unknown`) with real ENOSPC:
        failedAbortWritesA += 1;
        const err = new Error('ENOSPC: sustained real fs.open failure on sidecar') as NodeJS.ErrnoException;
        err.code = 'ENOSPC';
        throw err;
      }
      return realFsOpen(filePath, flags, mode);
    }) as typeof fs.open);

    const armResA = await armBarrierDeliveryIntentNow({
      barrierId: bA.barrierId,
      conversationId: convA,
      slotId: boot1.slot.slotId,
      slotGeneration: boot1.slot.slotGeneration,
      document: { browserId: boot1.slot.browserId, ...bA.prime.source },
      deliveryAttemptId: 'att-rtp01-sustained',
      payloadText: payloadA,
      resultRevision: revA,
      priorRowAnchorId: 'a-rtp01-a',
      observedPriorAssistantId: 'a-rtp01-a'
    });
    openSpyA.mockRestore();

    expect(failedAbortWritesA).toBeGreaterThanOrEqual(2);
    expect(armResA).toEqual({ authorized: false, reason: 'gemini_slot_revoked' });
    expect(hasPendingDurableWrite(MCP_BRIDGE_BARRIERS_STATE)).toBe(false);
    expect(getBarrierById(bA.barrierId)?.phase).toBe('delivery_unknown');
    expect(getBarrierById(bA.barrierId)?.cancelAmbiguous).toBe(true);

    // Wait >700ms with disk now healthy: NO ghost retry may ever revert `mcp-bridge-barriers.json` to `result_ready`!
    await new Promise((resolve) => setTimeout(resolve, 750));
    expect(hasPendingDurableWrite(MCP_BRIDGE_BARRIERS_STATE)).toBe(false);
    const diskA = await readDurable<{ barriers: Array<{ barrierId: string; phase: string }> }>(MCP_BRIDGE_BARRIERS_STATE);
    const recA = diskA?.barriers.find((x) => x.barrierId === bA.barrierId);
    expect(recA?.phase).toBe('delivery_intent');
    expect(recA?.phase).not.toBe('result_ready');

    // Part B: Fresh clean runtime -> inject a 1-shot real `fs.open` EIO strictly on `delivery_intent_abort`
    // so disk recovers right before `markBarrierDeliveryUnknownUnlocked`. Verify `delivery_unknown` +
    // `cancelAmbiguous: true` is persisted to disk, never reverts after >700ms, and survives cold restart!
    await teardownTempRuntime(dir, endpoint);
    dir = null;
    endpoint = null;

    const rtB = await initTempRuntime('gf-rt-p01b-');
    dir = rtB.dir;
    const bootB = await startPairedBridgeWithMcp(rtB.dir, rtB.workspaceDir);
    endpoint = bootB.endpoint;
    const slotB = bootB.slot;
    const headersB = bootB.headers;
    const convB = 'a001000000000002';
    const bB = await createReadyBarrier(bootB.base, headersB, convB, 102, 'a-rtp01-b');
    const claimB = await httpJson(
      `${bootB.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId: bB.barrierId, conversationId: convB, source: bB.prime.source },
      headersB
    );
    const payloadB = claimB.body.canonicalDeliveryText as string;
    const revB = claimB.body.resultRevision as string;

    let sidecarOpensSeenB = 0;
    let abortFailedOnce = false;
    const openSpyB = vi.spyOn(fs, 'open').mockImplementation((async (filePath: any, flags?: any, mode?: any) => {
      if (String(filePath).includes(`${MCP_BRIDGE_BARRIERS_STATE}.json`)) {
        sidecarOpensSeenB += 1;
        if (sidecarOpensSeenB === 1) {
          mainGeminiBrowserOwner.revoke(slotB.slotId);
          return realFsOpen(filePath, flags, mode);
        }
        if (sidecarOpensSeenB === 2) {
          abortFailedOnce = true;
          const err = new Error('EIO: transient real fs.open failure on delivery_intent_abort') as NodeJS.ErrnoException;
          err.code = 'EIO';
          throw err;
        }
      }
      return realFsOpen(filePath, flags, mode);
    }) as typeof fs.open);

    const armResB = await armBarrierDeliveryIntentNow({
      barrierId: bB.barrierId,
      conversationId: convB,
      slotId: slotB.slotId,
      slotGeneration: slotB.slotGeneration,
      document: { browserId: slotB.browserId, ...bB.prime.source },
      deliveryAttemptId: 'att-rtp01-transient',
      payloadText: payloadB,
      resultRevision: revB,
      priorRowAnchorId: 'a-rtp01-b',
      observedPriorAssistantId: 'a-rtp01-b'
    });
    openSpyB.mockRestore();

    expect(abortFailedOnce).toBe(true);
    expect(armResB).toEqual({ authorized: false, reason: 'gemini_slot_revoked' });
    expect(hasPendingDurableWrite(MCP_BRIDGE_BARRIERS_STATE)).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 750));
    expect(hasPendingDurableWrite(MCP_BRIDGE_BARRIERS_STATE)).toBe(false);
    const diskB = await readDurable<{ barriers: Array<{ barrierId: string; phase: string; cancelAmbiguous?: boolean }> }>(
      MCP_BRIDGE_BARRIERS_STATE
    );
    const recB = diskB?.barriers.find((x) => x.barrierId === bB.barrierId);
    expect(recB?.phase).toBe('delivery_unknown');
    expect(recB?.cancelAmbiguous).toBe(true);

    // Cold restart with Slot A re-enrolled: `delivery_unknown` + `cancelAmbiguous: true` + `canRetryWithDuplicateRisk: false` MUST survive!
    const slotRestart = await enrollSyntheticGeminiSlot(rtB.dir, SLOT_A, 'pro', true, slotB.browserId);
    const boot2 = await restartBridgeKeepingDisk(rtB.workspaceDir, slotRestart, endpoint);
    endpoint = boot2.endpoint;
    await reconcileOperatorPendingConsumptionsNow();

    const restoredB = getBarrierById(bB.barrierId);
    expect(restoredB?.phase).toBe('delivery_unknown');
    expect(restoredB?.cancelAmbiguous).toBe(true);
    const recItemB = listOperatorRecoveryBarriers().find((item) => item.barrierId === bB.barrierId);
    expect(recItemB?.canRetryWithDuplicateRisk).toBe(false);
    expect(
      await resolveUnknownBarrierByUserNow({ barrierId: bB.barrierId, action: 'retry', userConfirmedDuplicateRisk: true })
    ).toEqual({ ok: false, reason: 'cancel_outcome_ambiguous' });
  });

  it('RT-P0-2: REAL extension authoredNow:true user_message echoes join app-dispatched Prime input, Gemini Goal, ChatGPT Goal, and Worker command turns with ZERO double-count while distinct manual messages still record manual_turn', async () => {
    const rt = await initTempRuntime('gf-rt-p02-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;
    const now = Date.now();

    // 1. App-dispatched Prime input (`/input/claim` -> `/input/ack` -> `/events` with `authoredNow: true`)
    const convPrime = 'a002000000000001';
    const sessPrime = await createSession({
      conversationId: convPrime,
      provider: 'gemini',
      title: 'RT-P0-2 Prime Input',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convPrime]: SLOT_A }
    });
    resetTelemetryObserverForTests();
    const prime = await mintGeminiPrime(boot.base, boot.headers, sessPrime.id, convPrime, 103);
    expect(
      (
        await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: convPrime,
            provider: 'gemini',
            events: [
              { kind: 'user_message', authoredNow: true, time: now - 3_000, turnId: 't-p02-prime', messageId: prime.messageId, text: prime.text },
              { kind: 'assistant_message', time: now - 2_000, turnId: 't-p02-prime', messageId: 'a-p02-prime', text: 'Prime done', resolvedModel: 'neon' },
              { kind: 'turn_end', time: now - 1_000, turnId: 't-p02-prime', outcome: 'completed', model: 'neon', reasoningEffort: 'high' }
            ]
          },
          boot.headers
        )
      ).status
    ).toBe(200);
    expect(getInvocationLifecycleSummary()).toMatchObject({
      totalUniqueInvocations: 1,
      byRole: { prime: 1 },
      byOrigin: { app_dispatch: 1, manual_turn: 0 },
      byState: { terminal: 1 }
    });

    // 2. Gemini Goal send (`/goal/intent` -> `/goal/ack` `sent:true` -> `/events` with `authoredNow: true`)
    const convGemGoal = 'a002000000000002';
    const gemSource = { tab: 104, documentId: 'doc-rtp02-gemgoal', navigationEpoch: 1, browserId: boot.slot.browserId, slotId: SLOT_A };
    const gemGoal = await readyTemplateGoalDraft(convGemGoal, 'gemini', 't-p02-gg-0', { clientId: '104', source: gemSource });
    resetTelemetryObserverForTests();
    expect(
      (
        await httpJson(
          `${boot.base}/goal/intent`,
          'POST',
          {
            conversationId: convGemGoal,
            token: gemGoal.draft.token,
            clientId: gemGoal.clientId,
            sendAttemptId: 'att-p02-gemgoal',
            provider: 'gemini',
            priorRowAnchorId: 'a-init-t-p02-gg-0',
            source: { tab: gemSource.tab, documentId: gemSource.documentId, navigationEpoch: gemSource.navigationEpoch }
          },
          boot.headers
        )
      ).status
    ).toBe(200);
    const gemAck = await httpJson(
      `${boot.base}/goal/ack`,
      'POST',
      {
        conversationId: convGemGoal,
        token: gemGoal.draft.token,
        clientId: gemGoal.clientId,
        sendAttemptId: 'att-p02-gemgoal',
        provider: 'gemini',
        sent: true,
        clicked: true,
        messageId: 'u-p02-gemgoal',
        reply: gemGoal.draft.reply,
        sourceTurnId: 't-p02-gg-0',
        priorRowAnchorId: 'a-init-t-p02-gg-0',
        sentAt: now,
        source: { tab: gemSource.tab, documentId: gemSource.documentId, navigationEpoch: gemSource.navigationEpoch }
      },
      boot.headers
    );
    expect(gemAck.status).toBe(200);
    expect(gemAck.body.authorityOutcome).toBe('granted');
    expect(
      (
        await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: convGemGoal,
            provider: 'gemini',
            events: [
              { kind: 'user_message', authoredNow: true, time: now + 100, turnId: 't-p02-gg-1', messageId: 'u-p02-gemgoal', text: gemGoal.draft.reply },
              { kind: 'assistant_message', time: now + 200, turnId: 't-p02-gg-1', messageId: 'a-p02-gg-1', text: 'Goal step done', resolvedModel: 'neon' },
              { kind: 'turn_end', time: now + 300, turnId: 't-p02-gg-1', outcome: 'completed', model: 'neon', reasoningEffort: 'high' }
            ]
          },
          boot.headers
        )
      ).status
    ).toBe(200);
    expect(getInvocationLifecycleSummary()).toMatchObject({
      totalUniqueInvocations: 1,
      byRole: { prime: 1 },
      byOrigin: { app_dispatch: 1, manual_turn: 0 },
      byState: { terminal: 1 }
    });

    // 3. ChatGPT Goal send (`/goal/intent` -> `/goal/ack` `sent:true`, `provider:'chatgpt'` -> `/events` with `authoredNow: true`)
    const convGptGoal = randomUUID();
    const gptGoal = await readyTemplateGoalDraft(convGptGoal, 'chatgpt', 't-p02-gptg-0', { clientId: '105' });
    resetTelemetryObserverForTests();
    expect(
      (
        await httpJson(
          `${boot.base}/goal/intent`,
          'POST',
          {
            conversationId: convGptGoal,
            token: gptGoal.draft.token,
            clientId: gptGoal.clientId,
            sendAttemptId: 'att-p02-gptgoal',
            provider: 'chatgpt',
            priorRowAnchorId: 'a-init-t-p02-gptg-0'
          },
          boot.headers
        )
      ).status
    ).toBe(200);
    const gptAck = await httpJson(
      `${boot.base}/goal/ack`,
      'POST',
      {
        conversationId: convGptGoal,
        token: gptGoal.draft.token,
        clientId: gptGoal.clientId,
        sendAttemptId: 'att-p02-gptgoal',
        provider: 'chatgpt',
        sent: true,
        clicked: true,
        messageId: 'u-p02-gptgoal',
        reply: gptGoal.draft.reply,
        sentAt: now
      },
      boot.headers
    );
    expect(gptAck.status).toBe(200);
    expect(
      (
        await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: convGptGoal,
            provider: 'chatgpt',
            events: [
              { kind: 'user_message', authoredNow: true, time: now + 100, turnId: 't-p02-gptg-1', messageId: 'u-p02-gptgoal', text: gptGoal.draft.reply },
              { kind: 'assistant_message', time: now + 200, turnId: 't-p02-gptg-1', messageId: 'a-p02-gptg-1', text: 'ChatGPT goal reply', resolvedModel: 'gpt-6-thinking' },
              { kind: 'turn_end', time: now + 300, turnId: 't-p02-gptg-1', outcome: 'completed', model: 'gpt-6-thinking', reasoningEffort: 'xhigh' }
            ]
          },
          boot.headers
        )
      ).status
    ).toBe(200);
    expect(getInvocationLifecycleSummary()).toMatchObject({
      totalUniqueInvocations: 1,
      byRole: { prime: 1 },
      byOrigin: { app_dispatch: 1, manual_turn: 0 },
      byState: { terminal: 1 }
    });

    // 4. Worker command turn (`/commands/redeem` -> `/commands/step` -> `/commands/ack` -> `/events` with `authoredNow: true` matching via `dispatchedPromptSha256`)
    resetTelemetryObserverForTests();
    const spawned = spawnAgents({
      caller: { requestId: null, conversationId: convPrime, sessionId: sessPrime.id },
      workers: [{ task: 'Execute RT-P0-2 worker verification', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }]
    });
    const workerId = spawned.created[0]!.id;
    const workerConv = 'a002000000000003';
    const openCmd = pendingCommands().find((c) => c.what.includes(workerId))!;
    expect(openCmd).toBeTruthy();
    const workerSource = { tab: 106, documentId: `doc-w-${workerConv}`, navigationEpoch: 1 };
    const redeemRes = await httpJson(
      `${boot.base}/commands/redeem`,
      'POST',
      { id: openCmd.id, client: 'ext-p02-w', provider: 'gemini', geminiWorkerIntent: true, source: workerSource },
      boot.headers
    );
    expect(redeemRes.status).toBe(200);
    const workerPromptText = redeemRes.body.command.text as string;
    expect(workerPromptText.length).toBeGreaterThan(0);
    expect(
      (
        await httpJson(
          `${boot.base}/commands/step`,
          'POST',
          { id: openCmd.id, client: 'ext-p02-w', step: 'gemini-worker-send-intent', source: workerSource },
          boot.headers
        )
      ).status
    ).toBe(200);
    expect(
      (
        await httpJson(
          `${boot.base}/commands/ack`,
          'POST',
          { id: openCmd.id, client: 'ext-p02-w', provider: 'gemini', status: 'sent', conversationId: workerConv, source: workerSource },
          boot.headers
        )
      ).status
    ).toBe(200);
    expect(
      (
        await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: workerConv,
            provider: 'gemini',
            events: [
              // Extension emits `authoredNow: true` with the exact dispatched prompt text and a page-generated messageId!
              { kind: 'user_message', authoredNow: true, time: now + 400, turnId: 't-p02-w1', messageId: 'u-p02-w1-dom', text: workerPromptText },
              { kind: 'assistant_message', time: now + 500, turnId: 't-p02-w1', messageId: 'a-p02-w1', text: 'Worker completed.', resolvedModel: 'neon' },
              { kind: 'turn_end', time: now + 600, turnId: 't-p02-w1', outcome: 'completed', model: 'neon', reasoningEffort: 'high' }
            ]
          },
          boot.headers
        )
      ).status
    ).toBe(200);
    expect(getInvocationLifecycleSummary()).toMatchObject({
      totalUniqueInvocations: 1,
      byRole: { gemini_worker: 1 },
      byOrigin: { app_dispatch: 1, manual_turn: 0 },
      byState: { terminal: 1 }
    });

    // 5. Distinct manual user message (`authoredNow: true`, different messageId AND different text)
    //    clears an unsettled app attempt and creates a separate `origin === 'manual_turn'` invocation!
    const convManual = 'a002000000000004';
    const sessManual = await createSession({
      conversationId: convManual,
      provider: 'gemini',
      title: 'RT-P0-2 Manual Distinction',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convManual]: SLOT_A }
    });
    resetTelemetryObserverForTests();
    await mintGeminiPrime(boot.base, boot.headers, sessManual.id, convManual, 107);
    expect(
      (
        await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: convManual,
            provider: 'gemini',
            events: [
              { kind: 'user_message', authoredNow: true, time: now + 700, turnId: 't-p02-man', messageId: 'u-p02-manual-distinct', text: 'Wait, stop that and do something completely different manually.' },
              { kind: 'assistant_message', time: now + 800, turnId: 't-p02-man', messageId: 'a-p02-man', text: 'Manual handled.', resolvedModel: 'hydrogen' },
              { kind: 'turn_end', time: now + 900, turnId: 't-p02-man', outcome: 'completed', model: 'hydrogen', reasoningEffort: 'low' }
            ]
          },
          boot.headers
        )
      ).status
    ).toBe(200);
    const manualSummary = getInvocationLifecycleSummary();
    expect(manualSummary.totalUniqueInvocations).toBe(2);
    expect(manualSummary.byOrigin.app_dispatch).toBe(1);
    expect(manualSummary.byOrigin.manual_turn).toBe(1);
    const manualEv = telemetrySnapshot().events.find(
      (e): e is TelemetryInvocationEvent => e.kind === 'invocation' && e.origin === 'manual_turn'
    );
    expect(manualEv).toBeDefined();
    expect(manualEv!.attemptIdHash).toBeUndefined();
    expect(manualEv!.lifecycleState).toBe('terminal');
  });

  it('RT-P3-3: Gemini Goal send with denied Prime authority AND ChatGPT Goal send both register app_dispatch telemetry so authoredNow:true /events join with zero double-count', async () => {
    const rt = await initTempRuntime('gf-rt-p33-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;
    const now = Date.now();

    // Case A: Gemini Goal send whose Prime lease is DENIED (`authorityOutcome: 'denied'`, e.g. missing `sourceTurnId` proof)
    const convDenied = 'a303000000000001';
    const deniedSource = { tab: 108, documentId: 'doc-rtp33-denied', navigationEpoch: 1, browserId: boot.slot.browserId, slotId: SLOT_A };
    const deniedGoal = await readyTemplateGoalDraft(convDenied, 'gemini', 't-p33-d-0', { clientId: '108', source: deniedSource });
    resetTelemetryObserverForTests();

    expect(
      (
        await httpJson(
          `${boot.base}/goal/intent`,
          'POST',
          {
            conversationId: convDenied,
            token: deniedGoal.draft.token,
            clientId: deniedGoal.clientId,
            sendAttemptId: 'att-p33-gem-denied',
            provider: 'gemini',
            priorRowAnchorId: 'a-init-t-p33-d-0',
            source: { tab: deniedSource.tab, documentId: deniedSource.documentId, navigationEpoch: deniedSource.navigationEpoch }
          },
          boot.headers
        )
      ).status
    ).toBe(200);

    // Omit `sourceTurnId` so `sentProof` is undefined -> `ackGoalDraftForSendNow` retires draft with `authorityOutcome: 'denied'`.
    const deniedAck = await httpJson(
      `${boot.base}/goal/ack`,
      'POST',
      {
        conversationId: convDenied,
        token: deniedGoal.draft.token,
        clientId: deniedGoal.clientId,
        sendAttemptId: 'att-p33-gem-denied',
        provider: 'gemini',
        sent: true,
        clicked: true,
        messageId: 'u-p33-gem-denied',
        reply: deniedGoal.draft.reply,
        sentAt: now,
        source: { tab: deniedSource.tab, documentId: deniedSource.documentId, navigationEpoch: deniedSource.navigationEpoch }
      },
      boot.headers
    );
    expect(deniedAck.status).toBe(200);
    expect(deniedAck.body.acknowledged).toBe(true);
    expect(deniedAck.body.authorityOutcome).toBe('denied');

    // Echoed `user_message` with `authoredNow: true` MUST join onto the single `app_dispatch` attempt!
    expect(
      (
        await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: convDenied,
            provider: 'gemini',
            events: [
              { kind: 'user_message', authoredNow: true, time: now + 100, turnId: 't-p33-d-1', messageId: 'u-p33-gem-denied', text: deniedGoal.draft.reply },
              { kind: 'assistant_message', time: now + 200, turnId: 't-p33-d-1', messageId: 'a-p33-d-1', text: 'Replied after denied lease.', resolvedModel: 'neon' },
              { kind: 'turn_end', time: now + 300, turnId: 't-p33-d-1', outcome: 'completed', model: 'neon', reasoningEffort: 'high' }
            ]
          },
          boot.headers
        )
      ).status
    ).toBe(200);
    expect(getInvocationLifecycleSummary()).toMatchObject({
      totalUniqueInvocations: 1,
      byRole: { prime: 1 },
      byOrigin: { app_dispatch: 1, manual_turn: 0 },
      byState: { terminal: 1 }
    });

    // Case B: ChatGPT Goal send (positive `sent: true` confirms Send per C01; unarmed omitted-sent ACK no longer fabricates app provenance)
    const convChatGpt = randomUUID();
    const gptGoal = await readyTemplateGoalDraft(convChatGpt, 'chatgpt', 't-p33-c-0', { clientId: '109' });
    resetTelemetryObserverForTests();

    const gptAck = await httpJson(
      `${boot.base}/goal/ack`,
      'POST',
      {
        conversationId: convChatGpt,
        token: gptGoal.draft.token,
        clientId: gptGoal.clientId,
        provider: 'chatgpt',
        sent: true,
        reply: gptGoal.draft.reply
      },
      boot.headers
    );
    expect(gptAck.status).toBe(200);
    expect(gptAck.body.acknowledged).toBe(true);

    expect(
      (
        await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: convChatGpt,
            provider: 'chatgpt',
            events: [
              { kind: 'user_message', authoredNow: true, time: now + 400, turnId: 't-p33-c-1', messageId: 'u-p33-gpt-echo', text: gptGoal.draft.reply },
              { kind: 'assistant_message', time: now + 500, turnId: 't-p33-c-1', messageId: 'a-p33-c-1', text: 'ChatGPT continued.', resolvedModel: 'gpt-6-thinking' },
              { kind: 'turn_end', time: now + 600, turnId: 't-p33-c-1', outcome: 'completed', model: 'gpt-6-thinking', reasoningEffort: 'xhigh' }
            ]
          },
          boot.headers
        )
      ).status
    ).toBe(200);
    expect(getInvocationLifecycleSummary()).toMatchObject({
      totalUniqueInvocations: 1,
      byRole: { prime: 1 },
      byOrigin: { app_dispatch: 1, manual_turn: 0 },
      byState: { terminal: 1 }
    });
  });

  it('RT-P1-1: restoreSwarmAuthorityNow() strictly rejects corrupt/unreadable swarm.json and retired-workers.json without overwriting disk, and not_loaded blocks persistCriticalSwarmNow / persistRetiredWorkersNow', async () => {
    const rt = await initTempRuntime('gf-rt-p11-');
    dir = rt.dir;
    onSwarmPersistNow((snapshot) => writeDurableNow('swarm', snapshot, { sync: true }));
    onRetiredWorkersPersistNow((snapshot) => writeDurableNow('retired-workers', snapshot, { sync: true }));

    const swarmPath = stateFilePath(rt.dir, 'swarm');
    const retiredPath = stateFilePath(rt.dir, 'retired-workers');

    // Seed legitimate persisted swarm.json and retired-workers.json on disk:
    const conv = 'a101000000000001';
    const caller: Caller = { requestId: null, conversationId: conv, sessionId: 'sess-p11' };
    const spawned = spawnAgents({ caller, workers: [{ task: 'Keep swarm authority durable', provider: 'chatgpt' }] });
    expect(bindConversation(spawned.created[0]!.id, randomUUID(), spawned.runId)).toBe(true);
    expect(await persistCriticalSwarmNow()).toBe(true);
    expect(await persistRetiredWorkersNow()).toBe(true);
    const validSwarmRaw = await fs.readFile(swarmPath, 'utf8');
    const validRetiredRaw = await fs.readFile(retiredPath, 'utf8');

    // 1. `not_loaded` MUST block BOTH `persistCriticalSwarmNow()` AND `persistRetiredWorkersNow()` without clobbering disk!
    resetAgentsForTests({ notLoaded: true });
    onSwarmPersistNow((snapshot) => writeDurableNow('swarm', snapshot, { sync: true }));
    onRetiredWorkersPersistNow((snapshot) => writeDurableNow('retired-workers', snapshot, { sync: true }));
    expect(getSwarmAuthorityStoreHealth().status).toBe('not_loaded');
    await expect(persistCriticalSwarmNow()).rejects.toThrow(/swarm_authority_store_unhealthy.*not_loaded/i);
    await expect(persistRetiredWorkersNow()).rejects.toThrow(/swarm_authority_store_unhealthy.*not_loaded/i);
    expect(await fs.readFile(swarmPath, 'utf8')).toBe(validSwarmRaw);
    expect(await fs.readFile(retiredPath, 'utf8')).toBe(validRetiredRaw);

    // 2. Restore cleanly first to prove live in-memory authority is preserved across subsequent corrupt reads:
    const healthyRes = await restoreSwarmAuthorityNow();
    expect(healthyRes.status).toBe('loaded_valid');
    expect(healthyRes.healthy).toBe(true);

    // 3. Corrupt JSON `swarm.json` -> `malformed`, NEVER overwrites disk, blocks writes:
    const corruptSwarm = '{corrupt-swarm-json-p11';
    await fs.writeFile(swarmPath, corruptSwarm, 'utf8');
    const hCorruptSwarm = await restoreSwarmAuthorityNow();
    expect(hCorruptSwarm.status).toBe('malformed');
    expect(hCorruptSwarm.healthy).toBe(false);
    expect(await fs.readFile(swarmPath, 'utf8')).toBe(corruptSwarm);
    await expect(persistCriticalSwarmNow()).rejects.toThrow(/swarm_authority_store_unhealthy.*malformed/i);
    await expect(persistRetiredWorkersNow()).rejects.toThrow(/swarm_authority_store_unhealthy.*malformed/i);

    // 4. Invalid schema `swarm.json` -> `malformed`, disk untouched:
    const badSchemaSwarm = JSON.stringify({ version: 999, runs: 'invalid' });
    await fs.writeFile(swarmPath, badSchemaSwarm, 'utf8');
    const hBadSwarm = await restoreSwarmAuthorityNow();
    expect(hBadSwarm.status).toBe('malformed');
    expect(await fs.readFile(swarmPath, 'utf8')).toBe(badSchemaSwarm);

    // 5. Unreadable `swarm.json` (`EACCES`) -> `unreadable`, disk untouched:
    await fs.writeFile(swarmPath, validSwarmRaw, 'utf8');
    const realReadFile = fs.readFile.bind(fs);
    const spySwarmRead = vi.spyOn(fs, 'readFile').mockImplementation((async (p: any, opts?: any) => {
      if (String(p).includes('swarm.json')) {
        const err = new Error('EACCES: swarm unreadable') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return realReadFile(p, opts);
    }) as typeof fs.readFile);
    const hUnrSwarm = await restoreSwarmAuthorityNow();
    spySwarmRead.mockRestore();
    expect(hUnrSwarm.status).toBe('unreadable');
    expect(hUnrSwarm.healthy).toBe(false);
    expect(await fs.readFile(swarmPath, 'utf8')).toBe(validSwarmRaw);

    // 6. Corrupt JSON & invalid schema & unreadable `retired-workers.json` -> rejected without overwriting disk!
    const corruptRetired = '{corrupt-retired-workers-p11';
    await fs.writeFile(retiredPath, corruptRetired, 'utf8');
    const hCorruptRet = await restoreSwarmAuthorityNow();
    expect(hCorruptRet.status).toBe('malformed');
    expect(await fs.readFile(retiredPath, 'utf8')).toBe(corruptRetired);
    await expect(persistRetiredWorkersNow()).rejects.toThrow(/swarm_authority_store_unhealthy.*malformed/i);

    const badSchemaRetired = JSON.stringify({ version: 999, workers: 'invalid' });
    await fs.writeFile(retiredPath, badSchemaRetired, 'utf8');
    const hBadRet = await restoreSwarmAuthorityNow();
    expect(hBadRet.status).toBe('malformed');
    expect(await fs.readFile(retiredPath, 'utf8')).toBe(badSchemaRetired);

    await fs.writeFile(retiredPath, validRetiredRaw, 'utf8');
    const spyRetRead = vi.spyOn(fs, 'readFile').mockImplementation((async (p: any, opts?: any) => {
      if (String(p).includes('retired-workers.json')) {
        const err = new Error('EACCES: retired-workers unreadable') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return realReadFile(p, opts);
    }) as typeof fs.readFile);
    const hUnrRet = await restoreSwarmAuthorityNow();
    spyRetRead.mockRestore();
    expect(hUnrRet.status).toBe('unreadable');
    expect(await fs.readFile(retiredPath, 'utf8')).toBe(validRetiredRaw);
  });

  it('RT-P1-2: restoreGoalSendIntentsNow() preserves in-memory goalSendIntents on corrupt/unreadable disk, not_loaded fails closed on startGoalDraft/beginGoalDraft/armGoalSendIntentNow, and writeDurableNow failure sets persistence_ambiguous', async () => {
    const rt = await initTempRuntime('gf-rt-p12-');
    dir = rt.dir;
    const intentPath = stateFilePath(rt.dir, GOAL_SEND_INTENTS_STATE);

    // 1. `not_loaded` fails closed on `startGoalDraft`, `beginGoalDraft`, and `armGoalSendIntentNow`:
    expect(await restoreGoalSendIntentsNow()).toMatchObject({ status: 'absent_empty', healthy: true });
    const convGate = 'a102000000000001';
    const sessGate = await createSession({ conversationId: convGate, provider: 'gemini', title: 'P1-2 Gate' });
    await saveConfig({ ...getConfig(), goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'templates' } });
    // Create a deferred draft while healthy so we can test `beginGoalDraft` failing closed on `not_loaded`:
    const deferred = startGoalDraft({
      sessionId: sessGate.id,
      conversationId: convGate,
      turnId: 't-p12-defer',
      clientId: 'c-p12',
      deferStart: true
    });
    setGoalSendIntentStoreHealthForTests('not_loaded');
    expect(() =>
      startGoalDraft({ sessionId: sessGate.id, conversationId: 'a102000000000099', turnId: 't-p12-blocked' })
    ).toThrow('goal_send_intent_store_unhealthy');
    expect(beginGoalDraft(convGate, deferred.token)).toBe(false);
    expect(
      await armGoalSendIntentNow({ conversationId: convGate, token: deferred.token, sendAttemptId: 'att-p12-nl' })
    ).toEqual({ authorized: false, reason: 'goal_send_intent_store_unhealthy' });

    // 2. Reconcile healthy, arm a live send_intent, then prove `restoreGoalSendIntentsNow()` on corrupt/invalid/unreadable disk
    //    NEVER clears live in-memory `goalSendIntents` and NEVER overwrites disk!
    expect((await restoreGoalSendIntentsNow()).healthy).toBe(true);
    const convLive = 'a102000000000002';
    const liveDraft = await readyTemplateGoalDraft(convLive, 'gemini', 't-p12-live', { clientId: 'c-p12-live' });
    const armedLive = await armGoalSendIntentNow({
      conversationId: convLive,
      token: liveDraft.draft.token,
      clientId: liveDraft.clientId,
      sendAttemptId: 'att-p12-live',
      priorRowAnchorId: 'a-init-t-p12-live'
    });
    expect(armedLive).toMatchObject({
      authorized: true,
      sendAttemptId: 'att-p12-live',
      normalizedPromptHash: hashGoalSendPrompt(liveDraft.draft.reply)
    });
    expect(goalSendRecordFor(convLive)).toMatchObject({ state: 'send_intent', sendAttemptId: 'att-p12-live' });

    // 2a. Corrupt JSON on disk:
    const corruptRaw = '{corrupt-goal-intents-p12';
    await fs.writeFile(intentPath, corruptRaw, 'utf8');
    const hMal = await restoreGoalSendIntentsNow();
    expect(hMal.status).toBe('malformed');
    expect(hMal.healthy).toBe(false);
    expect(goalSendRecordFor(convLive)).toMatchObject({ state: 'send_intent', sendAttemptId: 'att-p12-live' });
    expect(await fs.readFile(intentPath, 'utf8')).toBe(corruptRaw);

    // 2b. Invalid schema on disk:
    const badSchemaRaw = JSON.stringify({ version: 1, records: 'not-an-array' });
    await fs.writeFile(intentPath, badSchemaRaw, 'utf8');
    const hSchema = await restoreGoalSendIntentsNow();
    expect(hSchema.status).toBe('malformed');
    expect(goalSendRecordFor(convLive)).toMatchObject({ state: 'send_intent', sendAttemptId: 'att-p12-live' });
    expect(await fs.readFile(intentPath, 'utf8')).toBe(badSchemaRaw);

    // 2c. Unreadable (`EACCES`) on disk:
    const validEmptyRaw = JSON.stringify({ version: 1, savedAt: Date.now(), records: [] });
    await fs.writeFile(intentPath, validEmptyRaw, 'utf8');
    const realReadFile = fs.readFile.bind(fs);
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (p: any, opts?: any) => {
      if (String(p).includes(`${GOAL_SEND_INTENTS_STATE}.json`)) {
        const err = new Error('EACCES: goal intents unreadable') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return realReadFile(p, opts);
    }) as typeof fs.readFile);
    const hUnr = await restoreGoalSendIntentsNow();
    readSpy.mockRestore();
    expect(hUnr.status).toBe('unreadable');
    expect(hUnr.healthy).toBe(false);
    expect(goalSendRecordFor(convLive)).toMatchObject({ state: 'send_intent', sendAttemptId: 'att-p12-live' });
    expect(await fs.readFile(intentPath, 'utf8')).toBe(validEmptyRaw);

    // 3. Real `fs.open` ENOSPC inside `writeDurableNow` transitions health to `persistence_ambiguous`:
    expect((await restoreGoalSendIntentsNow()).healthy).toBe(true);
    const convWriteFail = 'a102000000000003';
    const failDraft = await readyTemplateGoalDraft(convWriteFail, 'gemini', 't-p12-wf', { clientId: 'c-p12-wf' });
    const realFsOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (p: any, flags?: any, mode?: any) => {
      if (String(p).includes(`${GOAL_SEND_INTENTS_STATE}.json`)) {
        const err = new Error('ENOSPC: goal send intent sync write failed') as NodeJS.ErrnoException;
        err.code = 'ENOSPC';
        throw err;
      }
      return realFsOpen(p, flags, mode);
    }) as typeof fs.open);
    const armFail = await armGoalSendIntentNow({
      conversationId: convWriteFail,
      token: failDraft.draft.token,
      clientId: failDraft.clientId,
      sendAttemptId: 'att-p12-enospc'
    });
    openSpy.mockRestore();

    expect(armFail).toEqual({ authorized: false, reason: 'send_intent_not_durable' });
    expect(getGoalSendIntentStoreHealth().status).toBe('persistence_ambiguous');
    expect(getGoalSendIntentStoreHealth().healthy).toBe(false);
    expect(
      await armGoalSendIntentNow({
        conversationId: convWriteFail,
        token: failDraft.draft.token,
        clientId: failDraft.clientId,
        sendAttemptId: 'att-p12-before-reconcile'
      })
    ).toEqual({ authorized: false, reason: 'goal_send_intent_store_unhealthy' });

    // Reconcile healthy disk state -> subsequent arm succeeds:
    expect((await restoreGoalSendIntentsNow()).healthy).toBe(true);
    expect(
      await armGoalSendIntentNow({
        conversationId: convWriteFail,
        token: failDraft.draft.token,
        clientId: failDraft.clientId,
        sendAttemptId: 'att-p12-after-reconcile'
      })
    ).toMatchObject({ authorized: true, sendAttemptId: 'att-p12-after-reconcile' });
  });

  it('RT-P1-3: dismiss and compact_handoff on a cancelAmbiguous barrier whose parent promoted a pending consumption witness transition to awaiting_consumption WITHOUT deleting sidecar or releasing pinnedPriorBatchKeys / workerGenerations pins', async () => {
    const rt = await initTempRuntime('gf-rt-p13-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    async function setupPromotedPendingOnCancelAmbiguous(conv: string, tab: number, priorCallId: string) {
      const b = await createReadyBarrier(boot.base, boot.headers, conv, tab, `a-p13-${tab}`, {
        priorBatchCallIds: [priorCallId],
        workerSummaries: [`Worker output for ${conv}`]
      });
      const priorKey = mcpCallKey(conv, priorCallId);
      expect(isMcpBridgeKeyPinnedByBarrier(priorKey)).toBe(true);
      const beforeWorkerGens = structuredClone(getBarrierById(b.barrierId)!.workerGenerations);
      expect(Object.keys(beforeWorkerGens)).toHaveLength(1);

      const claim = await httpJson(
        `${boot.base}/mcp-bridge/barrier/claim`,
        'POST',
        { barrierId: b.barrierId, conversationId: conv, source: b.prime.source },
        boot.headers
      );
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
              deliveryAttemptId: `att-p13-${tab}`,
              payloadText,
              resultRevision: rev,
              priorRowAnchorId: `a-p13-${tab}`,
              observedPriorAssistantId: `a-p13-${tab}`,
              source: b.prime.source
            },
            boot.headers
          )
        ).status
      ).toBe(200);

      // Fail Stage 1 parent ledger commit ambiguously AND keep Stage 2 Swarm persistence offline:
      onSwarmPersistNow(async () => {
        throw new Error('EIO: swarm offline during RT-P1-3');
      });
      setMcpBridgeLedgerWriteFaultHookForTests(async (_rev, keys) => {
        if (keys.has(b.parentKey)) throw new Error('EIO: ambiguous parent commit');
      });
      const ackRes = await httpJson(
        `${boot.base}/mcp-bridge/barrier/delivery-ack`,
        'POST',
        {
          barrierId: b.barrierId,
          conversationId: conv,
          deliveryAttemptId: `att-p13-${tab}`,
          resultRevision: rev,
          sent: true,
          acceptedUserMessageId: `u-p13-${tab}`,
          observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
          observedPriorAssistantId: `a-p13-${tab}`,
          observedPriorUserRowId: `a-p13-${tab}`,
          source: b.prime.source
        },
        boot.headers
      );
      expect(ackRes.status).toBe(503);
      setMcpBridgeLedgerWriteFaultHookForTests(null);

      // Stop arrives while sidecar is still `delivery_intent` -> sidecar enters `delivery_unknown` + `cancelAmbiguous: true`:
      const stopRes = await cancelBarrierForConversationNow(conv, 'stop', `stop_p13_${tab}`);
      expect(stopRes).toMatchObject({ cancelled: false, blockedByPhase: 'delivery_unknown' });
      expect(getBarrierById(b.barrierId)?.phase).toBe('delivery_unknown');
      expect(getBarrierById(b.barrierId)?.cancelAmbiguous).toBe(true);

      // An unrelated parent ledger write succeeds and PROMOTES the ambiguous overlay into committed pending consumption!
      await retireGeminiAuthorityGenerationNow(`sess-promote-${tab}`, `ff13000000000${tab}`, 'prime', 2, `cmd-promote-${tab}`);

      return { b, priorKey, beforeWorkerGens };
    }

    // 1. Test `resolveUnknownBarrierByUserNow({ action: 'dismiss' })`:
    const convDismiss = 'a103000000000001';
    const d1 = await setupPromotedPendingOnCancelAmbiguous(convDismiss, 111, 'prior-p13-dismiss');
    const dismissRes = await resolveUnknownBarrierByUserNow({ barrierId: d1.b.barrierId, action: 'dismiss' });
    expect(dismissRes).toEqual({ ok: false, reason: 'dismiss_failed' });

    const liveDismiss = getBarrierById(d1.b.barrierId);
    expect(liveDismiss).not.toBeNull();
    expect(liveDismiss?.phase).toBe('awaiting_consumption');
    expect(liveDismiss?.cancelAmbiguous).toBeUndefined();
    expect(liveDismiss?.deliveredReportIds).toEqual(d1.b.reportIds);
    expect(liveDismiss?.pinnedPriorBatchKeys).toContain(d1.priorKey);
    expect(liveDismiss?.workerGenerations).toEqual(d1.beforeWorkerGens);
    expect(isMcpBridgeKeyPinnedByBarrier(d1.priorKey)).toBe(true);

    // 2. Test `cancelBarrierForConversationNow(..., 'compact_handoff', ...)`:
    onSwarmPersistNow((snapshot) => writeDurableNow('swarm', snapshot, { sync: true }));
    const convHandoff = 'a103000000000002';
    const d2 = await setupPromotedPendingOnCancelAmbiguous(convHandoff, 112, 'prior-p13-handoff');
    const handoffRes = await cancelBarrierForConversationNow(convHandoff, 'compact_handoff', 'handoff_p13');
    expect(handoffRes).toMatchObject({
      cancelled: false,
      barrierId: d2.b.barrierId,
      blockedByPhase: 'awaiting_consumption'
    });

    const liveHandoff = getBarrierById(d2.b.barrierId);
    expect(liveHandoff).not.toBeNull();
    expect(liveHandoff?.phase).toBe('awaiting_consumption');
    expect(liveHandoff?.cancelAmbiguous).toBeUndefined();
    expect(liveHandoff?.deliveredReportIds).toEqual(d2.b.reportIds);
    expect(liveHandoff?.pinnedPriorBatchKeys).toContain(d2.priorKey);
    expect(liveHandoff?.workerGenerations).toEqual(d2.beforeWorkerGens);
    expect(isMcpBridgeKeyPinnedByBarrier(d2.priorKey)).toBe(true);

    // Verify BOTH `awaiting_consumption` sidecars + pins are durably persisted on disk!
    const sidecarDisk = await readDurable<{ barriers: Array<{ barrierId: string; phase: string; pinnedPriorBatchKeys: string[]; workerGenerations: Record<string, unknown> }> }>(
      MCP_BRIDGE_BARRIERS_STATE
    );
    expect(sidecarDisk?.barriers.find((x) => x.barrierId === d1.b.barrierId)).toMatchObject({
      phase: 'awaiting_consumption',
      pinnedPriorBatchKeys: [d1.priorKey],
      workerGenerations: d1.beforeWorkerGens
    });
    expect(sidecarDisk?.barriers.find((x) => x.barrierId === d2.b.barrierId)).toMatchObject({
      phase: 'awaiting_consumption',
      pinnedPriorBatchKeys: [d2.priorKey],
      workerGenerations: d2.beforeWorkerGens
    });

    // Once Swarm persistence recovers and reconciliation completes, sidecars clean up and pins release:
    onSwarmPersistNow((snapshot) => writeDurableNow('swarm', snapshot, { sync: true }));
    expect(await reconcileOperatorPendingConsumptionsNow()).toMatchObject({
      reconciled: 2,
      remaining: 0,
      committedPendingRemaining: 0,
      pendingCustodyCount: 0,
      ambiguousCustodyCount: 0,
      allAuthoritativeStoresHealthy: true,
      completed: true,
      blocker: null
    });
    expect(getBarrierById(d1.b.barrierId)).toBeNull();
    expect(getBarrierById(d2.b.barrierId)).toBeNull();
    expect(isMcpBridgeKeyPinnedByBarrier(d1.priorKey)).toBe(false);
    expect(isMcpBridgeKeyPinnedByBarrier(d2.priorKey)).toBe(false);
  });

  it('RT-P1-4: Goal step reviewer worker (reviewer:true) receiving /commands/ack + /events (acceptedTurnEnds) emits EXACTLY 1 reviewer invocation and 0 gpt_worker / gemini_worker invocations', async () => {
    const rt = await initTempRuntime('gf-rt-p14-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;
    const now = Date.now();

    function makeRealReviewerDeps(provider: 'gemini' | 'chatgpt', modelId: string): StepReviewDeps {
      let clock = now;
      return {
        settings: () => ({ reviewerModel: modelId, workersOn: true, profileId: 'default' }),
        mode: () => 'goal',
        objective: () => `Verify reviewer single-count (${provider})`,
        facts: async () => ({
          files: [
            {
              path: 'src/main/bridge.ts',
              state: 'edited',
              added: 3,
              removed: 1,
              approximate: false,
              edits: 1,
              diff: '@@ -1 +1 @@\n-old\n+new',
              unavailable: null
            }
          ],
          more: 0,
          step: 'Fix telemetry attribution',
          firstRequest: 'Audit reviewer telemetry',
          chatModel: 'neon'
        }),
        offered: () => [
          {
            id: modelId,
            name: modelId,
            efforts: ['high', 'xhigh'],
            supportsReasoning: true,
            pro: false
          } as any
        ],
        reviewer: (conversationId) => reviewerFor(conversationId),
        spawn: async (caller, brief, model) => {
          const res = spawnAgents({
            caller,
            workers: [
              {
                label: 'Reviewer',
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

    // 1. Gemini reviewer worker (`provider: 'gemini'`, `reviewer: true`):
    const convGemPrime = 'a104000000000001';
    const sessGemPrime = await createSession({
      conversationId: convGemPrime,
      provider: 'gemini',
      title: 'RT-P1-4 Gemini Reviewer Prime',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convGemPrime]: SLOT_A }
    });
    resetTelemetryObserverForTests();
    const gemDeps = makeRealReviewerDeps('gemini', 'neon');
    expect(await startStepReview({ conversationId: convGemPrime, sessionId: sessGemPrime.id, turnId: 't-p14-gem' }, gemDeps)).toBe('asked');
    expect(getInvocationLifecycleSummary()).toMatchObject({
      byState: { queued: 1, accepted: 0 },
      byRole: { reviewer: 0, gemini_worker: 0, gpt_worker: 0 }
    });

    const gemReviewer = reviewerFor(convGemPrime)!;
    expect(gemReviewer?.reviewer).toBe(true);
    const gemCmd = pendingCommands().find((c) => c.what.includes(gemReviewer.id))!;
    expect(gemCmd).toBeTruthy();
    const gemWorkerConv = 'a104000000000002';
    const gemWorkerSource = { tab: 114, documentId: `doc-rev-${gemWorkerConv}`, navigationEpoch: 1 };

    expect(
      (
        await httpJson(
          `${boot.base}/commands/redeem`,
          'POST',
          { id: gemCmd.id, client: 'ext-p14-gem', provider: 'gemini', geminiWorkerIntent: true, source: gemWorkerSource },
          boot.headers
        )
      ).status
    ).toBe(200);
    expect(
      (
        await httpJson(
          `${boot.base}/commands/step`,
          'POST',
          { id: gemCmd.id, client: 'ext-p14-gem', step: 'gemini-worker-send-intent', source: gemWorkerSource },
          boot.headers
        )
      ).status
    ).toBe(200);
    expect(
      (
        await httpJson(
          `${boot.base}/commands/ack`,
          'POST',
          { id: gemCmd.id, client: 'ext-p14-gem', provider: 'gemini', status: 'sent', conversationId: gemWorkerConv, source: gemWorkerSource },
          boot.headers
        )
      ).status
    ).toBe(200);

    // `/commands/ack` for a reviewer worker MUST emit 0 `gemini_worker` / `gpt_worker` invocations!
    expect(getInvocationLifecycleSummary().byRole.gemini_worker).toBe(0);
    expect(getInvocationLifecycleSummary().byRole.gpt_worker).toBe(0);

    // `/events` with `acceptedTurnEnds` MUST route ONLY through `observeReviewerAccepted` -> 1 reviewer, 0 worker!
    expect(
      (
        await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: gemWorkerConv,
            provider: 'gemini',
            events: [
              { kind: 'user_message', time: now + 100, turnId: 't-rev-gem-1', messageId: 'u-rev-gem-1', text: 'Review diff' },
              { kind: 'assistant_message', time: now + 200, turnId: 't-rev-gem-1', messageId: 'a-rev-gem-1', text: 'RESULT: Clean.', resolvedModel: 'neon', resolvedEffort: 'high' },
              { kind: 'turn_end', time: now + 300, turnId: 't-rev-gem-1', outcome: 'completed', model: 'neon', resolvedEffort: 'high' }
            ]
          },
          boot.headers
        )
      ).status
    ).toBe(200);

    const gemSum = getInvocationLifecycleSummary();
    expect(gemSum.totalUniqueInvocations).toBe(1);
    expect(gemSum.byRole.reviewer).toBe(1);
    expect(gemSum.byRole.gemini_worker).toBe(0);
    expect(gemSum.byRole.gpt_worker).toBe(0);
    const gemRevEvent = telemetrySnapshot().events.find(
      (e): e is TelemetryInvocationEvent => e.kind === 'invocation' && e.role === 'reviewer'
    );
    expect(gemRevEvent).toBeDefined();
    expect(gemRevEvent!.observedModel).toBe('neon');
    // Bridge `/events` only surfaces server-observed `resolvedModel` and never copies configured effort into `observedEffort`.
    expect(gemRevEvent!.observedEffort).toBe('unknown');
    expect(gemRevEvent!.canonicalTurnIdHash).toBeTruthy();

    // 2. ChatGPT reviewer worker (`provider: 'chatgpt'`, `reviewer: true`):
    const convGptPrime = randomUUID();
    const sessGptPrime = await createSession({ conversationId: convGptPrime, provider: 'chatgpt', title: 'RT-P1-4 GPT Reviewer Prime' });
    resetTelemetryObserverForTests();
    const gptDeps = makeRealReviewerDeps('chatgpt', 'gpt-6-thinking');
    expect(await startStepReview({ conversationId: convGptPrime, sessionId: sessGptPrime.id, turnId: 't-p14-gpt' }, gptDeps)).toBe('asked');
    const gptReviewer = reviewerFor(convGptPrime)!;
    expect(gptReviewer?.reviewer).toBe(true);
    const gptCmd = pendingCommands().find((c) => c.what.includes(gptReviewer.id))!;
    expect(gptCmd).toBeTruthy();
    const gptWorkerConv = randomUUID();

    expect(
      (
        await httpJson(
          `${boot.base}/commands/redeem`,
          'POST',
          { id: gptCmd.id, client: 'ext-p14-gpt', provider: 'chatgpt' },
          boot.headers
        )
      ).status
    ).toBe(200);
    expect(
      (
        await httpJson(
          `${boot.base}/commands/ack`,
          'POST',
          { id: gptCmd.id, client: 'ext-p14-gpt', provider: 'chatgpt', status: 'sent', conversationId: gptWorkerConv },
          boot.headers
        )
      ).status
    ).toBe(200);
    expect(
      (
        await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: gptWorkerConv,
            provider: 'chatgpt',
            events: [
              { kind: 'user_message', time: now + 400, turnId: 't-rev-gpt-1', messageId: 'u-rev-gpt-1', text: 'Review diff' },
              { kind: 'assistant_message', time: now + 500, turnId: 't-rev-gpt-1', messageId: 'a-rev-gpt-1', text: 'RESULT: Approved.', resolvedModel: 'gpt-6-thinking', resolvedEffort: 'xhigh' },
              { kind: 'turn_end', time: now + 600, turnId: 't-rev-gpt-1', outcome: 'completed', model: 'gpt-6-thinking', resolvedEffort: 'xhigh' }
            ]
          },
          boot.headers
        )
      ).status
    ).toBe(200);

    const gptSum = getInvocationLifecycleSummary();
    expect(gptSum.totalUniqueInvocations).toBe(1);
    expect(gptSum.byRole.reviewer).toBe(1);
    expect(gptSum.byRole.gpt_worker).toBe(0);
    expect(gptSum.byRole.gemini_worker).toBe(0);
  });

  it('RT-P2-1: deterministic pre-write rejection in kickMcpBridgeLedgerDrain does NOT wedge mcpBridgeAmbiguousCompletionKeys or permanently block getSystemQuiescenceStatus().quiescent', async () => {
    const rt = await initTempRuntime('gf-rt-p21-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'a201000000000001';
    const b = await createReadyBarrier(boot.base, boot.headers, conv, 115, 'a-rtp21');

    // Trigger deterministic pre-write rejection (`writeAttempted === false`) inside `kickMcpBridgeLedgerDrain`
    // for BOTH `'malformed'` and `'unreadable'` parent ledger health!
    for (const badStatus of ['malformed', 'unreadable'] as const) {
      setParentLedgerStoreHealthForTests(badStatus);
      const cancelRejected = await cancelBarrierForConversationNow(conv, 'stop', `p21_prewrite_${badStatus}`);
      expect(cancelRejected.cancelled).toBe(false);
      // Pre-write rejection MUST NOT taint `parentLedgerStoreHealth` to `persistence_ambiguous`,
      // MUST NOT taint the barrier as `cancelAmbiguous`/`delivery_unknown`, and MUST NOT add to `mcpBridgeAmbiguousCompletionKeys`!
      expect(getParentLedgerStoreHealth().status).toBe(badStatus);
      expect(getBarrierById(b.barrierId)?.phase).toBe('result_ready');
      expect(getBarrierById(b.barrierId)?.cancelAmbiguous).toBeUndefined();
      expect(getSystemQuiescenceStatus().pendingCompletionFlights).toBe(0);
    }

    // Restore healthy parent ledger -> cancel barrier cleanly & pause admissions -> system MUST reach `quiescent: true`!
    setParentLedgerStoreHealthForTests('loaded_valid');
    const cancelClean = await cancelBarrierForConversationNow(conv, 'stop', 'p21_clean_cancel');
    expect(cancelClean.cancelled).toBe(true);
    expect(getBarrierById(b.barrierId)).toBeNull();

    const paused = await setOperatorAdmissionsPausedNow(true, 'rt_p21_quiescence');
    expect(paused.quiescence.pendingCompletionFlights).toBe(0);
    expect(paused.quiescence.allAuthoritativeStoresHealthy).toBe(true);
    expect(paused.quiescence.quiescent).toBe(true);
  });

  it('RT-P2-2: peekOfferableAgentMessages and collectOfferableMessages fail closed ([]) when parentLedger or barrierSidecar is not_loaded, unreadable, or malformed', async () => {
    const rt = await initTempRuntime('gf-rt-p22-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;
    await reconcileOperatorPendingConsumptionsNow();

    const conv = 'a202000000000001';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'RT-P2-2 Offer Custody Gate',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const callerBase: Caller = { requestId: null, conversationId: conv, sessionId: session.id };
    const spawned = spawnAgents({ caller: callerBase, workers: [{ task: 'Produce report for custody check', provider: 'chatgpt' }] });
    const workerConv = randomUUID();
    expect(bindConversation(spawned.created[0]!.id, workerConv, spawned.runId)).toBe(true);
    const done = await finishWorkerCleanly(workerConv, spawned.runId, 'RT_P22_REPORT_PAYLOAD');
    const caller: Caller = { ...callerBase, runId: spawned.runId };

    // Healthy baseline: 1 offerable unacked report.
    expect(peekOfferableAgentMessages(caller).map((m) => m.id)).toEqual([done.reportId]);
    expect(hasOfferableAgentMessages(caller, true)).toBe(true);

    // 1. All 3 unhealthy states on `parentLedger`:
    for (const status of ['not_loaded', 'unreadable', 'malformed'] as const) {
      setParentLedgerStoreHealthForTests(status);
      expect(peekOfferableAgentMessages(caller)).toEqual([]);
      expect(hasOfferableAgentMessages(caller, true)).toBe(false);
      expect(offerMessagesForCaller(caller)?.messages ?? []).toEqual([]);
    }
    setParentLedgerStoreHealthForTests('loaded_valid');
    expect(peekOfferableAgentMessages(caller).map((m) => m.id)).toEqual([done.reportId]);

    // 2. All 3 unhealthy states on `barrierSidecar`:
    for (const status of ['not_loaded', 'unreadable', 'malformed'] as const) {
      setBarrierSidecarStoreHealthForTests(status);
      expect(peekOfferableAgentMessages(caller)).toEqual([]);
      expect(hasOfferableAgentMessages(caller, true)).toBe(false);
      expect(offerMessagesForCaller(caller)?.messages ?? []).toEqual([]);
    }
    setBarrierSidecarStoreHealthForTests('loaded_valid');

    // Report remained completely untouched (`offeredAt === null`) while custody was unhealthy!
    const restoredReports = peekOfferableAgentMessages(caller);
    expect(restoredReports).toHaveLength(1);
    expect(restoredReports[0]!.id).toBe(done.reportId);
    expect(restoredReports[0]!.offeredAt).toBeNull();
  });

  it('RT-P2-3: watermark capacity exhaustion fails closed on Prime rotation and worker revival /commands/ack without dropping watermarks, and listRevivableWorkerConversations() reserves headroom for dormant revivable workers', async () => {
    const rt = await initTempRuntime('gf-rt-p23-');
    dir = rt.dir;

    // --- Part A & B: 512/512 watermarks exhausted -> Prime rotation & Gemini worker revival /commands/ack fail closed! ---
    const fullWms = buildSeedWatermarks(512, 'rtp23f');
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [], retiredAuthorityWatermarks: fullWms }, { sync: true });

    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;
    await reconcileOperatorPendingConsumptionsNow();
    expect(getWatermarkCapacityDiagnostics().watermarkCount).toBe(512);

    // Part A: Prime rotation fails closed (`geminiPrime` NOT granted, new command rejected, 512 watermarks intact!)
    const convPrime = 'a203000000000513';
    const sessPrime = await createSession({
      conversationId: convPrime,
      provider: 'gemini',
      title: 'RT-P2-3 Prime Rotation Exhausted',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convPrime]: SLOT_A }
    });
    const prime1 = await mintGeminiPrime(boot1.base, boot1.headers, sessPrime.id, convPrime, 116);

    // Attempt Lease #2 rotation via `/input/claim` + `/input/ack`:
    const input2Id = randomUUID();
    const source2 = { tab: 117, documentId: `doc-p23-rot-${randomUUID().slice(0, 6)}`, navigationEpoch: 1 };
    const owner2 = `${source2.tab}:${source2.documentId}:0`;
    await enqueueInput({
      id: input2Id,
      sessionId: sessPrime.id,
      provider: 'gemini',
      text: 'Rotate Prime lease at watermark ceiling',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'neon',
      reasoningEffort: 'high'
    });
    expect(
      (
        await httpJson(
          `${boot1.base}/input/claim`,
          'POST',
          { id: input2Id, owner: owner2, conversationId: convPrime, requiresAuthorization: true, provider: 'gemini', source: source2 },
          boot1.headers
        )
      ).status
    ).toBe(200);
    expect(
      (
        await httpJson(
          `${boot1.base}/input/claim`,
          'POST',
          { id: input2Id, owner: owner2, conversationId: convPrime, authorize: true },
          boot1.headers
        )
      ).body
    ).toEqual({ ok: true });
    const ackRot = await httpJson(
      `${boot1.base}/input/ack`,
      'POST',
      { id: input2Id, owner: owner2, conversationId: convPrime, messageId: 'u-p23-rot2', provider: 'gemini', source: source2 },
      boot1.headers
    );
    expect(ackRot.status).toBe(200);
    // Rotation MUST fail closed (`mintGeminiPrimeLease` returned `false`, so `geminiPrime` is NOT granted!):
    expect(ackRot.body.geminiPrime).toBeUndefined();
    // Attempted Lease #2 authority MUST be rejected while all 512 original watermarks stay untouched:
    const callWithRot2 = await httpJson(
      `${boot1.base}/mcp-bridge/call`,
      'POST',
      {
        conversationId: convPrime,
        provider: 'gemini',
        agentCommandId: input2Id,
        source: source2,
        callId: 'call-p23-rot2-rejected',
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/workspace/seed.txt'] }
      },
      boot1.headers
    );
    expect([403, 409]).toContain(callWithRot2.status);
    const diskAfterRot = await readDurable<{ retiredAuthorityWatermarks: Record<string, any> }>('mcp-bridge-calls');
    expect(Object.keys(diskAfterRot?.retiredAuthorityWatermarks ?? {})).toHaveLength(512);
    expect(diskAfterRot?.retiredAuthorityWatermarks?.['prime:rtp23f-0000']).toBeDefined();
    expect(diskAfterRot?.retiredAuthorityWatermarks?.[`prime:${convPrime}`]).toBeUndefined();
    expect(prime1.inputId).toBeTruthy();

    // Part B: Gemini worker revival `/commands/ack` at 512/512 fails closed with `503 idempotency_capacity_exhausted`!
    const callerFull: Caller = { requestId: null, conversationId: convPrime, sessionId: sessPrime.id };
    const spFull = spawnAgents({
      caller: callerFull,
      workers: [{ task: 'Worker turn 1 before revival', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }]
    });
    const wFullId = spFull.created[0]!.id;
    const wFullConv = 'a203000000000514';
    await createSession({
      conversationId: wFullConv,
      provider: 'gemini',
      title: 'RT-P2-3 Worker Full',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [wFullConv]: SLOT_A }
    });
    const wFullCmd = pendingCommands().find((c) => c.what.includes(wFullId))!;
    const wFullSrc1 = { tab: 118, documentId: `doc-p23-w1`, navigationEpoch: 1 };
    expect((await httpJson(`${boot1.base}/commands/redeem`, 'POST', { id: wFullCmd.id, client: 'ext-p23-w1', provider: 'gemini', geminiWorkerIntent: true, source: wFullSrc1 }, boot1.headers)).status).toBe(200);
    expect((await httpJson(`${boot1.base}/commands/step`, 'POST', { id: wFullCmd.id, client: 'ext-p23-w1', step: 'gemini-worker-send-intent', source: wFullSrc1 }, boot1.headers)).status).toBe(200);
    expect((await httpJson(`${boot1.base}/commands/ack`, 'POST', { id: wFullCmd.id, client: 'ext-p23-w1', provider: 'gemini', status: 'sent', conversationId: wFullConv, source: wFullSrc1 }, boot1.headers)).status).toBe(200);

    // Finish turn 1 so worker sleeps (revivable), then stage revival message & request revival command:
    await finishWorkerCleanly(wFullConv, spFull.runId, 'Turn 1 complete');
    const reviveStage = stageMessages({ ...callerFull, runId: spFull.runId }, [{ to: wFullId, text: 'Revive turn 2 at watermark ceiling' }]);
    reviveStage.commit();
    expect(requestWorkerRevivals([wFullId], spFull.runId)).toBeGreaterThanOrEqual(1);
    const reviveCmdFull = pendingCommands().find((c) => c.what.includes(wFullId))!;
    expect(reviveCmdFull).toBeTruthy();

    const wFullSrc2 = { tab: 118, documentId: `doc-p23-w1-rev`, navigationEpoch: 2 };
    expect((await httpJson(`${boot1.base}/commands/redeem`, 'POST', { id: reviveCmdFull.id, client: 'ext-p23-w2', provider: 'gemini', geminiRevivalIntent: true, conversationId: wFullConv, source: wFullSrc2 }, boot1.headers)).status).toBe(200);
    expect((await httpJson(`${boot1.base}/commands/step`, 'POST', { id: reviveCmdFull.id, client: 'ext-p23-w2', step: 'gemini-revival-send-intent', conversationId: wFullConv, source: wFullSrc2 }, boot1.headers)).status).toBe(200);
    const reviveAckFull = await httpJson(
      `${boot1.base}/commands/ack`,
      'POST',
      { id: reviveCmdFull.id, client: 'ext-p23-w2', provider: 'gemini', status: 'sent', conversationId: wFullConv, source: wFullSrc2 },
      boot1.headers
    );
    expect(reviveAckFull.status).toBe(503);
    expect(reviveAckFull.body).toMatchObject({
      error: 'idempotency_capacity_exhausted',
      reason: 'watermark_table_capacity_exhausted',
      retryable: true
    });
    const diskAfterRevFail = await readDurable<{ retiredAuthorityWatermarks: Record<string, any> }>('mcp-bridge-calls');
    expect(Object.keys(diskAfterRevFail?.retiredAuthorityWatermarks ?? {})).toHaveLength(512);
    expect(diskAfterRevFail?.retiredAuthorityWatermarks?.[`worker:${wFullConv}`]).toBeUndefined();

    // --- Part C: Dormant revivable Gemini worker included in `listRevivableWorkerConversations()` & reserved capacity headroom! ---
    await teardownTempRuntime(dir, endpoint);
    dir = null;
    endpoint = null;

    const rt2 = await initTempRuntime('gf-rt-p23c-');
    dir = rt2.dir;
    const convDormPrime = 'a203000000000601';
    const wms511 = buildSeedWatermarks(510, 'rtp23d');
    // Include `prime:${convDormPrime}` as watermark #511 so ONLY the dormant revivable worker occupies reserved slot #512!
    wms511[`prime:${convDormPrime}`] = {
      sessionId: 'sess-dorm-prime',
      conversationId: convDormPrime,
      authorityKind: 'prime',
      retiredBeforeGenerationSeq: 1,
      retiredCommandIds: ['cmd-prior-dorm-prime'],
      updatedAt: Date.now() - 10_000
    };
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [], retiredAuthorityWatermarks: wms511 }, { sync: true });

    const boot2 = await startPairedBridgeWithMcp(rt2.dir, rt2.workspaceDir);
    endpoint = boot2.endpoint;
    await reconcileOperatorPendingConsumptionsNow();
    expect(getWatermarkCapacityDiagnostics().watermarkCount).toBe(511);

    const sessDormPrime = await createSession({
      conversationId: convDormPrime,
      provider: 'gemini',
      title: 'Dormant Worker Headroom Prime',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convDormPrime]: SLOT_A }
    });
    const dormCaller: Caller = { requestId: null, conversationId: convDormPrime, sessionId: sessDormPrime.id };
    const spDorm = spawnAgents({
      caller: dormCaller,
      workers: [{ task: 'Dormant revivable worker', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }]
    });
    const wDormId = spDorm.created[0]!.id;
    const wDormConv = 'a203000000000602';
    await createSession({
      conversationId: wDormConv,
      provider: 'gemini',
      title: 'RT-P2-3 Worker Dormant',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [wDormConv]: SLOT_A }
    });
    const wDormCmd = pendingCommands().find((c) => c.what.includes(wDormId))!;
    const wDormSrc1 = { tab: 119, documentId: 'doc-p23-dorm-1', navigationEpoch: 1 };
    expect((await httpJson(`${boot2.base}/commands/redeem`, 'POST', { id: wDormCmd.id, client: 'ext-p23-d1', provider: 'gemini', geminiWorkerIntent: true, source: wDormSrc1 }, boot2.headers)).status).toBe(200);
    expect((await httpJson(`${boot2.base}/commands/step`, 'POST', { id: wDormCmd.id, client: 'ext-p23-d1', step: 'gemini-worker-send-intent', source: wDormSrc1 }, boot2.headers)).status).toBe(200);
    expect((await httpJson(`${boot2.base}/commands/ack`, 'POST', { id: wDormCmd.id, client: 'ext-p23-d1', provider: 'gemini', status: 'sent', conversationId: wDormConv, source: wDormSrc1 }, boot2.headers)).status).toBe(200);
    await finishWorkerCleanly(wDormConv, spDorm.runId, 'Dormant worker finished turn 1');

    // Park the run into `dormantRuns` -> sleeping revivable worker MUST STILL appear in `listRevivableWorkerConversations()`!
    expect(releaseQuiescentRun({}, spDorm.runId)).toBe(true);
    const revivableList = listRevivableWorkerConversations();
    expect(revivableList).toContainEqual(
      expect.objectContaining({ conversationId: wDormConv, provider: 'gemini' })
    );

    // Brand-new conversation #513 MUST fail closed `503 watermark_table_capacity_exhausted` because
    // the dormant revivable worker holds reserved headroom slot #512 (`511 + 1 reserved + 1 > 512`)!
    const convNew513 = 'a203000000000603';
    const sessNew513 = await createSession({
      conversationId: convNew513,
      provider: 'gemini',
      title: 'Blocked By Dormant Headroom',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convNew513]: SLOT_A }
    });
    const primeNew513 = await mintGeminiPrime(boot2.base, boot2.headers, sessNew513.id, convNew513, 120);
    const blockedByDormant = await httpJson(
      `${boot2.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeNew513.authority,
        callId: 'call-p23-blocked-by-dormant',
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/p23-blocked.txt\n+no\n*** End Patch' }
      },
      boot2.headers
    );
    expect(blockedByDormant.status).toBe(503);
    expect(blockedByDormant.body).toMatchObject({
      error: 'idempotency_capacity_exhausted',
      reason: 'watermark_table_capacity_exhausted',
      executed: false
    });

    // Meanwhile, the DORMANT revivable worker itself CAN still revive and safely claim slot #512!
    const dormRevStage = stageMessages({ ...dormCaller, runId: spDorm.runId }, [{ to: wDormId, text: 'Revive from dormant into slot 512' }]);
    dormRevStage.commit();
    expect(requestWorkerRevivals([wDormId], dormRevStage.runId)).toBeGreaterThanOrEqual(1);
    const dormRevCmd = pendingCommands().find((c) => c.what.includes(wDormId))!;
    const wDormSrc2 = { tab: 119, documentId: 'doc-p23-dorm-2', navigationEpoch: 2 };
    expect((await httpJson(`${boot2.base}/commands/redeem`, 'POST', { id: dormRevCmd.id, client: 'ext-p23-d2', provider: 'gemini', geminiRevivalIntent: true, conversationId: wDormConv, source: wDormSrc2 }, boot2.headers)).status).toBe(200);
    expect((await httpJson(`${boot2.base}/commands/step`, 'POST', { id: dormRevCmd.id, client: 'ext-p23-d2', step: 'gemini-revival-send-intent', conversationId: wDormConv, source: wDormSrc2 }, boot2.headers)).status).toBe(200);
    const dormRevAck = await httpJson(
      `${boot2.base}/commands/ack`,
      'POST',
      { id: dormRevCmd.id, client: 'ext-p23-d2', provider: 'gemini', status: 'sent', conversationId: wDormConv, source: wDormSrc2 },
      boot2.headers
    );
    expect(dormRevAck.status).toBe(200);
    expect(getWatermarkCapacityDiagnostics().watermarkCount).toBe(512);
  });

  it('RT-P3-1: awaiting_consumption on archived-mode barrier suppresses ONLY deliveredReportIds (NEVER omitted unarchived reports), both live and after cold restart', async () => {
    const rt = await initTempRuntime('gf-rt-p31-');
    dir = rt.dir;
    // Large seed (>24KB across 2 prior reads) triggers server-verified `archivedDelivery`.
    const bigSeed = Array.from({ length: 140 }, (_, i) => `P31_LINE_${String(i).padStart(3, '0')}_${'Y'.repeat(110)}`).join('\n');
    await fs.writeFile(path.join(rt.workspaceDir, 'seed.txt'), bigSeed, 'utf8');

    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;

    const conv = 'a301000000000001';
    const b = await createReadyBarrier(boot1.base, boot1.headers, conv, 121, 'a-rtp31', {
      priorBatchCallIds: ['prior-p31-1', 'prior-p31-2'],
      workerSummaries: ['P31_ARCHIVED_KEPT_REPORT', 'P31_OMITTED_UNARCHIVED_REPORT']
    });
    expect(b.reportIds).toHaveLength(2);
    const [keptReportId, omittedReportId] = b.reportIds as [string, string];

    // Claim builds the real verified archived artifact on disk:
    const claim = await httpJson(
      `${boot1.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId: b.barrierId, conversationId: conv, source: b.prime.source },
      boot1.headers
    );
    expect(claim.status).toBe(200);
    expect(claim.body.archivedDelivery).toBeTruthy();

    // Narrow `archivedDelivery.archivedReportIds` to ONLY `[keptReportId]` while keeping BOTH
    // `[keptReportId, omittedReportId]` inside `resultPayload.peekedMessageIds` AND `canonicalReportIds`
    // so this test locks the exact P3-1 regression (omitted report inside `peekedMessageIds` MUST NOT be suppressed!).
    const diskBefore = await readDurable<{ version: 1; savedAt: number; barriers: any[] }>(MCP_BRIDGE_BARRIERS_STATE);
    expect(diskBefore).toBeTruthy();
    const diskBarrier = diskBefore!.barriers.find((x) => x.barrierId === b.barrierId);
    expect(diskBarrier?.resultPayload?.peekedMessageIds).toEqual([keptReportId, omittedReportId]);
    expect(diskBarrier?.resultPayload?.archivedDelivery?.archivedReportIds).toEqual([keptReportId, omittedReportId]);
    diskBarrier.resultPayload.archivedDelivery.archivedReportIds = [keptReportId];
    await writeDurableNow(MCP_BRIDGE_BARRIERS_STATE, diskBefore, { sync: true });

    // Cold restart so production code loads that exact sidecar from disk:
    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, boot1.slot, endpoint);
    endpoint = boot2.endpoint;
    await reconcileOperatorPendingConsumptionsNow();

    const archived = claim.body.archivedDelivery as { deliveryText: string; payloadSha256: string };
    const rev = claim.body.resultRevision as string;
    const armRes = await httpJson(
      `${boot2.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId: b.barrierId,
        conversationId: conv,
        deliveryAttemptId: 'att-p31-arch',
        deliveryMode: 'archived',
        payloadText: archived.deliveryText,
        resultRevision: rev,
        priorRowAnchorId: 'a-rtp31',
        observedPriorAssistantId: 'a-rtp31',
        source: b.prime.source
      },
      boot2.headers
    );
    expect(armRes.status).toBe(200);
    expect(armRes.body.deliveryMode).toBe('archived');

    // Make Stage 2 Swarm persist fail during `/delivery-ack` so barrier transitions into `awaiting_consumption`
    // with `deliveryReceipt` cleared and `deliveredReportIds: [keptReportId]`:
    onSwarmPersistNow(async () => {
      throw new Error('EIO: swarm offline during RT-P3-1');
    });
    const ackRes = await httpJson(
      `${boot2.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId: b.barrierId,
        conversationId: conv,
        deliveryAttemptId: 'att-p31-arch',
        resultRevision: rev,
        sent: true,
        acceptedUserMessageId: 'u-p31-arch',
        observedPayloadSha256: archived.payloadSha256,
        observedPriorAssistantId: 'a-rtp31',
        observedPriorUserRowId: 'a-rtp31',
        source: b.prime.source
      },
      boot2.headers
    );
    expect(ackRes.status).toBe(200);
    expect(ackRes.body.reconciliationPending).toBe(true);

    const awaiting = getBarrierById(b.barrierId);
    expect(awaiting?.phase).toBe('awaiting_consumption');
    expect(awaiting?.deliveryReceipt).toBeUndefined();
    expect(awaiting?.deliveredReportIds).toEqual([keptReportId]);
    expect(awaiting?.resultPayload?.peekedMessageIds).toEqual([keptReportId, omittedReportId]);

    // CRITICAL P3-1 ASSERTION: `keptReportId` is suppressed, while `omittedReportId` REMAINS OFFERABLE!
    expect(peekOfferableAgentMessages(b.caller).map((m) => m.id)).toEqual([omittedReportId]);

    // Cold restart while still `awaiting_consumption` (Swarm still offline during boot reconciliation):
    const boot3 = await restartBridgeKeepingDisk(rt.workspaceDir, boot2.slot, endpoint);
    endpoint = boot3.endpoint;
    await reconcileOperatorPendingConsumptionsNow();
    expect(getBarrierById(b.barrierId)?.phase).toBe('awaiting_consumption');
    expect(getBarrierById(b.barrierId)?.deliveredReportIds).toEqual([keptReportId]);
    expect(peekOfferableAgentMessages(b.caller).map((m) => m.id)).toEqual([omittedReportId]);
  });

  it('RT-P3-2: setAdmissionsPausedNow(false) blocks fail-closed on strict not_loaded without overwriting persisted pause on disk', async () => {
    const rt = await initTempRuntime('gf-rt-p32-');
    dir = rt.dir;
    const fencePath = stateFilePath(rt.dir, ADMISSION_FENCE_STATE);
    await fs.mkdir(path.dirname(fencePath), { recursive: true });
    const persistedPaused = JSON.stringify({
      version: 1,
      admissionsPaused: true,
      updatedAt: Date.now() - 5_000,
      reason: 'rt_p32_operator_pause'
    });
    await fs.writeFile(fencePath, persistedPaused, 'utf8');

    // 1. Strict `not_loaded` via `resetAdmissionFenceForTests({ notLoaded: true })`:
    resetAdmissionFenceForTests({ notLoaded: true });
    expect(getAdmissionFenceStoreHealth().status).toBe('not_loaded');
    expect(isAdmissionsPaused()).toBe(true);
    expect(isAdmissionsPausedDurable()).toBe(false);
    await expect(setAdmissionsPausedNow(false)).rejects.toThrow(/admission_fence_store_unhealthy.*not_loaded/i);
    expect(getAdmissionFenceStoreHealth().status).toBe('not_loaded');
    expect(await fs.readFile(fencePath, 'utf8')).toBe(persistedPaused);

    // 2. Restore cleanly -> unpause now succeeds -> pause again so `durableRevision(ADMISSION_FENCE_STATE) > 0`:
    expect(await restoreAdmissionFenceNow()).toBe(true);
    expect(getAdmissionFenceStoreHealth().status).toBe('loaded_valid');
    expect(isAdmissionsPausedDurable()).toBe(true);
    const resumed = await setAdmissionsPausedNow(false);
    expect(resumed.admissionsPaused).toBe(false);
    const pausedAgain = await setAdmissionsPausedNow(true, 'rt_p32_second_pause');
    expect(pausedAgain.admissionsPausedDurable).toBe(true);
    const diskPausedAgain = await fs.readFile(fencePath, 'utf8');

    // 3. Strict `not_loaded` via `setAdmissionFenceStoreHealthForTests('not_loaded')` (with `durableRevision > 0`):
    setAdmissionFenceStoreHealthForTests('not_loaded');
    expect(isAdmissionsPaused()).toBe(true);
    await expect(setAdmissionsPausedNow(false)).rejects.toThrow(/admission_fence_store_unhealthy.*not_loaded/i);
    expect(await fs.readFile(fencePath, 'utf8')).toBe(diskPausedAgain);
  });
});
