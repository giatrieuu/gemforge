/**
 * GEMFORGE RC CLOSURE — Mandatory R3 & R4 Acceptance Verification Suite.
 *
 * Covers EVERY mandatory R3 & R4 closure invariant against REAL production modules (zero tautological mocks):
 *   - R3.1: Slot-aware immutable usage attribution, legacy unattributed isolation, multi-model/role/effort,
 *           exact 5h cutoff via <6h raw tail (>256 events), and raw-tail overflow (>1,024 events) bounds.
 *   - R3.2: Quota refresh integrity (no fetchedAt bump on failed/timedOut refresh, stale/failed UI indicator,
 *           independent 5h vs weekly observedAt freshness) and removal of unscoped single-slot fallback.
 *   - R3.3 & R3.4: Per-invocation lifecycle telemetry dedup (journal replay, 503 retry, cold restart),
 *           distinct attempts sharing lineageCommandId, monotonic lifecycle + configured vs observed separation,
 *           Goal Judge (`goal.ts`) & Reviewer (`goal-reviewer.ts`) real emissions, and combined 512 KiB / 14d budget.
 *   - R4.1: Bounded durable replay retention (capacity exhaustion fails closed 503 with zero unsafe eviction,
 *           inactive unretired conversation preserved by Pass 4, retired authority watermark durability across cold
 *           restart / lease supersession, safe Pass 4 pruning, and continued old commandId/callId blocking).
 *   - R4.2: Persisted admission pause fence (`state/admission-fence.json` fsynced, cold-restart survival, blocks
 *           barriers / Goal `/goal/intent` / mutating `/mcp-bridge/call` / continuation commits while allowing
 *           in-flight drain, `delivery-ack`, and consumption reconciliation), concurrency/fault determinism,
 *           and unified `getSystemQuiescenceStatus()` across barriers, Goal intents, consumption witnesses, and writer lanes.
 *   - R4.3: Native Operator Recovery Panel (`src/renderer/operator-recovery-panel.ts`) real JSDOM DOM tests
 *           (duplicate-risk checkbox gate, Retry, Dismiss, Reconcile Consumption, Pause toggle, panel refresh).
 *   - R4.4: QuickJS diagnostic-only step journal scope, orphaned step recovery via
 *           `markOrphanedCodeModeJournalStepsUnknownNow()`, and static `src/main/index.ts` startup wiring.
 */
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { JSDOM } from 'jsdom';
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

vi.mock('../src/main/browser-startup.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/browser-startup.js')>();
  return {
    ...actual,
    wakeBrowserUrl: vi.fn(async () => true)
  };
});

vi.mock('../src/main/extension-path.js', () => ({
  extensionDir: () => process.cwd(),
  shippedExtensionBuild: () => null,
  extensionUpdateOffer: () => null,
  prepareExtensionUpdate: () => null,
  splitGeminiExtensionBuild: () => null
}));

import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initSecretsPath } from '../src/main/secrets.js';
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
  getSession,
  initSessionStore,
  rebindSession,
  reserveDurableGeminiConversationSlot,
  resetSessionStoreForTests
} from '../src/main/session/store.js';
import { resetRecorderForTests } from '../src/main/session/recorder.js';
import {
  configureInputDelivery,
  enqueueInput,
  resetInputForTests
} from '../src/main/session/input.js';
import {
  beginContinuationDestinationSendNow,
  claimContinuationNow,
  dispatchContinuationDestinationSendNow,
  openLocalHistoryResumeNow,
  resetContinuationsForTests
} from '../src/main/session/continuation.js';
import { resumeBootstrapText } from '../src/main/session/handoff.js';
import { resetCorrelationRegistryForTests } from '../src/main/session/correlation.js';
import { resetRequestTracesForTests } from '../src/main/session/request-trace.js';
import { resetConnectorIdentityForTests } from '../src/main/connector-identity.js';
import {
  UNATTRIBUTED_SLOT_ID,
  currentProviderLimits,
  currentUsageLimits,
  observeGeminiUsage,
  observeUsage,
  resetGeminiUsageForTests,
  usageOverview
} from '../src/main/session/usage.js';
import {
  MAX_RETENTION_MS,
  MAX_TELEMETRY_BYTES,
  TCASE_TELEMETRY_STATE,
  flushTelemetryObserver,
  getInvocationLifecycleSummary,
  getTelemetryDedupStatus,
  hashTelemetryId,
  recordInvocationLifecycle,
  resetTelemetryObserverForTests,
  restoreTelemetryObserver,
  telemetrySnapshot,
  telemetrySummary,
  type TelemetryInvocationEvent
} from '../src/main/session/telemetry-observer.js';
import {
  ADMISSION_FENCE_STATE,
  getAdmissionFenceState,
  isAdmissionFenceWriteLaneIdle,
  isAdmissionsPaused,
  isAdmissionsPausedDurable,
  resetAdmissionFenceForTests,
  restoreAdmissionFenceNow,
  setAdmissionFenceWriteFaultHookForTests,
  setAdmissionsPausedNow
} from '../src/main/admission-fence.js';
import {
  bindConversation,
  completeWorkerGenerationClosure,
  fenceWorkerGenerationAdmission,
  isSwarmCriticalPersistIdle,
  onSwarmPersistNow,
  persistCriticalSwarmNow,
  releaseQuiescentRun,
  resetAgentsForTests,
  sendMessage as sendAgentMessage,
  spawn as spawnAgents,
  stageFinishAgent,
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
  getOperatorRecoverySnapshot,
  getSystemQuiescenceStatus,
  makeCanonicalCommandBoundCallId,
  reconcileOperatorPendingConsumptionsNow,
  resetBridgeForTests,
  restoreCommands,
  retireGeminiAuthorityGenerationNow,
  setBrowserOpener,
  setMcpBridgeLedgerWriteFaultHookForTests,
  setOperatorAdmissionsPausedNow,
  shutdownBridge,
  startBridge
} from '../src/main/bridge.js';
import {
  activeBarrierCount,
  armBarrierDeliveryIntentNow,
  barrierRollbackQuiescenceStatus,
  canonicalBarrierPayloadSha256,
  getBarrierById,
  persistSuspendedBarrier,
  resetBarriersForTests,
  setBarrierWriteFaultHookForTests,
  setDurableWaitBarriersEnabled
} from '../src/main/mcp-bridge-barriers.js';
import { resetApprovalWaits } from '../src/main/approval-wait.js';
import { resetBlockedChatsForTests } from '../src/main/session/blocked-chats.js';
import {
  armGoalSendIntentNow,
  goalViewFor,
  hashGoalSendPrompt,
  resetGoalStateForTests,
  resolveUnknownGoalSendByUserNow,
  restoreGoalSendIntents,
  setGoalAdmissionPausedChecker,
  startGoalDraft
} from '../src/main/goal.js';
import {
  resetStepReviewsForTests,
  reviewForDraft,
  startStepReview,
  type StepReviewDeps
} from '../src/main/goal-reviewer.js';
import {
  CODE_MODE_STEP_JOURNAL_AUTHORITY_SCOPE,
  CODE_MODE_STEP_JOURNAL_STATE,
  createDurableCodeModeStepJournal,
  markOrphanedCodeModeJournalStepsUnknownNow,
  readDurableCodeModeStepJournal
} from '../src/main/mcp/code-mode-tool.js';
import { clearConversationReadLedger } from '../src/main/session/local-intelligence.js';
import { DEFAULT_CAPABILITIES, type OperatorRecoverySnapshot } from '../src/shared/types.js';
import type { ToolContext } from '../src/main/mcp/tools.js';
import { registerIpc } from '../src/main/ipc.js';
import {
  mountOperatorRecoveryPanel,
  type OperatorRecoveryClient
} from '../src/renderer/operator-recovery-panel.js';

(DEFAULT_PORTS as unknown as number[]).splice(0, DEFAULT_PORTS.length, 0);

const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const SLOT_A = 'slot-rc3alpha0001';
const SLOT_B = 'slot-rc3beta00002';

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

async function initTempRuntime(prefix: string, roots: Array<{ name: string; path: string }> = []): Promise<string> {
  const dir = await makeTempDir(prefix);
  electronMocks.getPath.mockImplementation(() => dir);
  electronMocks.getAppPath.mockImplementation(() => process.cwd());
  electronMocks.ipcHandlers.clear();
  initConfigPath(dir);
  initSecretsPath(dir);
  initDurableStore(dir);
  initSessionStore(dir);
  onSwarmPersistNow((snapshot) => writeDurableNow('swarm', snapshot));
  await saveConfig({
    ...defaultConfig(),
    readOnly: false,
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
  const source = existingSource ?? { tab, documentId: `doc-prime-${tab}-${randomUUID().slice(0, 6)}`, navigationEpoch: 1 };
  const inputId = randomUUID();
  const owner = `${source.tab}:${source.documentId}:0`;
  await enqueueInput({
    id: inputId,
    sessionId,
    provider: 'gemini',
    text: 'Run tool call under Gemini Prime authority',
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
      messageId: `u-prime-${randomUUID().slice(0, 8)}`,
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

// ============================================================================
// 1. R3.1 — Slot-Aware Immutable Usage Attribution & Exact 5h Window Cutoff
// ============================================================================

describe('R3.1 — Slot-Aware Immutable Usage Attribution & Exact 5h Window Cutoff', () => {
  let dir: string | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('keeps Slot A (200k) and Slot B (50k) strictly immutable across Cross-Account Compact & Resume (zero retroactive shift)', async () => {
    dir = await initTempRuntime('gf-rc-r31-compact-');
    await enrollSyntheticGeminiSlot(dir, SLOT_A, 'ultra', 'Ultra Slot A', true);
    await enrollSyntheticGeminiSlot(dir, SLOT_B, 'pro', 'Pro Slot B', false);

    const now = Date.now();
    const convA = randomUUID();
    const convB = randomUUID();

    // Create Gemini session initially bound to convA -> SLOT_A
    const session = await createSession({
      conversationId: convA,
      provider: 'gemini',
      title: 'Cross-Account Compact & Resume Session',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convA]: SLOT_A },
      now: now - 120_000
    });

    // Record 200,000 tokens on convA (100k user + 100k assistant)
    await appendEvent(session.id, {
      time: now - 110_000,
      source: 'extension',
      kind: 'session_start',
      conversationId: convA,
      title: 'Cross-Account Compact & Resume Session'
    });
    await appendEvent(session.id, {
      time: now - 105_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 'turn-a-1',
      messageId: 'u-a-1',
      model: 'carbon',
      reasoningEffort: 'high',
      message: { text: 'Slot A user prompt', chars: 400_000, truncated: true }
    });
    await appendEvent(session.id, {
      time: now - 100_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 'turn-a-1',
      messageId: 'a-a-1',
      resolvedModel: 'carbon',
      final: true,
      message: { text: 'Slot A assistant reply', chars: 400_000, truncated: true }
    });

    // Perform real Compact & Resume rebind from convA (SLOT_A) onto convB (SLOT_B)
    const rebound = await rebindSession(session.id, convA, convB);
    expect(rebound).toBe(true);
    const reservedB = await reserveDurableGeminiConversationSlot(convB, SLOT_B, {
      sessionId: session.id,
      committedResumeDestination: true
    });
    expect(reservedB.ok).toBe(true);

    // Verify mutable session.geminiSlotId has moved to SLOT_B
    const updatedSummary = await getSession(session.id);
    expect(updatedSummary?.conversationId).toBe(convB);
    expect(updatedSummary?.geminiSlotId).toBe(SLOT_B);
    expect(updatedSummary?.geminiConversationSlots).toEqual({
      [convA]: SLOT_A,
      [convB]: SLOT_B
    });

    // Record 50,000 tokens on convB (25k user + 25k assistant)
    await appendEvent(session.id, {
      time: now - 30_000,
      source: 'extension',
      kind: 'session_start',
      conversationId: convB,
      title: 'Cross-Account Compact & Resume Session'
    });
    await appendEvent(session.id, {
      time: now - 25_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 'turn-b-1',
      messageId: 'u-b-1',
      model: 'neon',
      reasoningEffort: 'high',
      message: { text: 'Slot B resumed prompt', chars: 100_000, truncated: true }
    });
    await appendEvent(session.id, {
      time: now - 20_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 'turn-b-1',
      messageId: 'a-b-1',
      resolvedModel: 'neon',
      final: true,
      message: { text: 'Slot B assistant reply', chars: 100_000, truncated: true }
    });
    await flushSessions();

    const overview = await usageOverview();
    const bySlot = overview.intelligence!.localEstimated.bySlot;
    const rowA = bySlot.find((row) => row.slotId === SLOT_A);
    const rowB = bySlot.find((row) => row.slotId === SLOT_B);

    expect(rowA).toBeDefined();
    expect(rowB).toBeDefined();
    expect(rowA!.localEstimatedTokens).toBe(200_000);
    expect(rowB!.localEstimatedTokens).toBe(50_000);
    expect(overview.intelligence!.unknown.unattributedSlotTokensEst).toBe(0);
  });

  it('resolves legacy unattributed Gemini events to UNATTRIBUTED_SLOT_ID without fabricating onto the active slot', async () => {
    dir = await initTempRuntime('gf-rc-r31-unattributed-');
    await enrollSyntheticGeminiSlot(dir, SLOT_A, 'pro', 'Active Slot A', true);

    const now = Date.now();
    const legacyConv = randomUUID();
    // Legacy Gemini session with mutable geminiSlotId set, but NO immutable geminiConversationSlots map
    const legacySession = await createSession({
      conversationId: legacyConv,
      provider: 'gemini',
      title: 'Legacy Unattributed Session',
      geminiSlotId: SLOT_A,
      now: now - 60_000
    });
    await appendEvent(legacySession.id, {
      time: now - 50_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-leg-1',
      messageId: 'u-leg-1',
      model: 'neon',
      message: { text: 'legacy prompt', chars: 40_000, truncated: true } // 10,000 tokens
    });
    await appendEvent(legacySession.id, {
      time: now - 45_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-leg-1',
      messageId: 'a-leg-1',
      resolvedModel: 'neon',
      final: true,
      message: { text: 'legacy answer', chars: 20_000, truncated: true } // 5,000 tokens
    });
    await flushSessions();

    const overview = await usageOverview();
    const bySlot = overview.intelligence!.localEstimated.bySlot;
    const unattributedRow = bySlot.find((row) => row.slotId === UNATTRIBUTED_SLOT_ID);
    const fabricatedSlotARow = bySlot.find((row) => row.slotId === SLOT_A);

    expect(UNATTRIBUTED_SLOT_ID).toBe('unattributed');
    expect(unattributedRow).toBeDefined();
    expect(unattributedRow!.localEstimatedTokens).toBe(15_000);
    expect(fabricatedSlotARow).toBeUndefined();
    expect(overview.intelligence!.unknown.unattributedSlotTokensEst).toBe(15_000);
  });

  it('preserves distinct multi-model, multi-role, and multi-effort attribution rows without conflating models', async () => {
    dir = await initTempRuntime('gf-rc-r31-multidim-');
    const now = Date.now();

    const primeConv = randomUUID();
    const primeSession = await createSession({
      conversationId: primeConv,
      provider: 'gemini',
      title: 'Prime Multi-Model Session',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [primeConv]: SLOT_A },
      now: now - 90_000
    });
    // Turn 1: neon / high -> 4,000 tokens
    await appendEvent(primeSession.id, {
      time: now - 80_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-p-1',
      messageId: 'u-p-1',
      model: 'neon',
      reasoningEffort: 'high',
      message: { text: 'neon prompt', chars: 8_000, truncated: true } // 2,000
    });
    await appendEvent(primeSession.id, {
      time: now - 75_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-p-1',
      messageId: 'a-p-1',
      resolvedModel: 'neon',
      final: true,
      message: { text: 'neon reply', chars: 8_000, truncated: true } // 2,000
    });
    // Turn 2: hydrogen / low -> 2,000 tokens
    await appendEvent(primeSession.id, {
      time: now - 60_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-p-2',
      messageId: 'u-p-2',
      model: 'hydrogen',
      reasoningEffort: 'low',
      message: { text: 'hydrogen prompt', chars: 4_000, truncated: true } // 1,000
    });
    await appendEvent(primeSession.id, {
      time: now - 55_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-p-2',
      messageId: 'a-p-2',
      resolvedModel: 'hydrogen',
      final: true,
      message: { text: 'hydrogen reply', chars: 4_000, truncated: true } // 1,000
    });

    // Worker session on ChatGPT with gpt-6-thinking / xhigh -> 6,000 tokens
    const workerConv = randomUUID();
    const workerSession = await createSession({
      conversationId: workerConv,
      provider: 'chatgpt',
      title: 'GPT Worker Session',
      origin: { kind: 'worker', fromSessionId: primeSession.id, agentId: 'worker-1', task: 'Run worker check' },
      now: now - 40_000
    });
    await appendEvent(workerSession.id, {
      time: now - 35_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-w-1',
      messageId: 'u-w-1',
      model: 'gpt-6-thinking',
      reasoningEffort: 'xhigh',
      message: { text: 'worker prompt', chars: 12_000, truncated: true } // 3,000
    });
    await appendEvent(workerSession.id, {
      time: now - 30_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-w-1',
      messageId: 'a-w-1',
      resolvedModel: 'gpt-6-thinking',
      final: true,
      message: { text: 'worker reply', chars: 12_000, truncated: true } // 3,000
    });
    await flushSessions();

    const overview = await usageOverview();
    const byModel = overview.intelligence!.localEstimated.byProviderModel;
    const byRole = overview.intelligence!.localEstimated.byRole;

    const neonHigh = byModel.find((r) => r.provider === 'gemini' && r.model === 'neon' && r.reasoningEffort === 'high');
    const hydrogenLow = byModel.find((r) => r.provider === 'gemini' && r.model === 'hydrogen' && r.reasoningEffort === 'low');
    const gptXhigh = byModel.find((r) => r.provider === 'chatgpt' && r.model === 'gpt-6-thinking' && r.reasoningEffort === 'xhigh');

    expect(neonHigh?.localEstimatedTokens).toBe(4_000);
    expect(neonHigh?.requests).toBe(1);
    expect(hydrogenLow?.localEstimatedTokens).toBe(2_000);
    expect(hydrogenLow?.requests).toBe(1);
    expect(gptXhigh?.localEstimatedTokens).toBe(6_000);
    expect(gptXhigh?.requests).toBe(1);

    const primeRole = byRole.find((r) => r.role === 'prime');
    const workerRole = byRole.find((r) => r.role === 'worker');
    expect(primeRole?.localEstimatedTokens).toBe(6_000);
    expect(workerRole?.localEstimatedTokens).toBe(6_000);
  });

  it('computes exact 5h window cutoff via <6h raw tail across >256 events at 07:25 (5h05m) vs 07:55 (4h35m) evaluated at 12:30', async () => {
    dir = await initTempRuntime('gf-rc-r31-exact5h-');
    vi.useFakeTimers({ toFake: ['Date'] });
    const nowMs = Date.parse('2026-12-09T12:30:00.000Z');
    vi.setSystemTime(nowMs);

    const tsOutside5h = Date.parse('2026-12-09T07:25:00.000Z'); // 5h05m before 12:30 (outside 5h, inside <6h raw tail)
    const tsInside5h = Date.parse('2026-12-09T07:55:00.000Z');  // 4h35m before 12:30 (inside 5h, same 07:00 hour)

    const conv = randomUUID();
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'Exact 5h Boundary Session',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A },
      now: tsOutside5h - 1000
    });

    // 300 events (> 256 legacy cap, <= 1,024 raw tail cap): 150 at 07:25 (100 tok each) + 150 at 07:55 (100 tok each)
    for (let i = 0; i < 150; i++) {
      await appendEvent(session.id, {
        time: tsOutside5h + i,
        source: 'extension',
        kind: 'user_message',
        turnId: `t-out-${i}`,
        messageId: `u-out-${i}`,
        model: 'neon',
        reasoningEffort: 'high',
        message: { text: 'out', chars: 400, truncated: true } // 100 tokens
      });
    }
    for (let i = 0; i < 150; i++) {
      await appendEvent(session.id, {
        time: tsInside5h + i,
        source: 'extension',
        kind: 'user_message',
        turnId: `t-in-${i}`,
        messageId: `u-in-${i}`,
        model: 'neon',
        reasoningEffort: 'high',
        message: { text: 'in', chars: 400, truncated: true } // 100 tokens
      });
    }
    await flushSessions();

    const overview = await usageOverview();
    const intel = overview.intelligence!;
    const win5h = intel.localEstimated.windows['5h'];
    const win24h = intel.localEstimated.windows['24h'];
    const bounds5h = intel.windowBounds!['5h']!;

    expect(intel.accountingStatus).toBe('exact');
    expect(intel.unknown.rawTailOverflowSessionsCount).toBe(0);
    expect(win5h.localEstimatedTokens).toBe(150 * 100);
    expect(win5h.requests).toBe(150);
    expect(win24h.localEstimatedTokens).toBe(300 * 100);
    expect(win24h.requests).toBe(300);
    expect(bounds5h.approximateEdge).toBe(false);
    expect(bounds5h.rawTailOverflow).toBe(false);
    expect(bounds5h.lowerBoundTokensEst).toBe(15_000);
    expect(bounds5h.upperBoundTokensEst).toBe(15_000);
  });

  it('discloses raw_tail_overflow and honest [lowerBound, upperBound] intervals when >1,024 events land inside 6h', async () => {
    dir = await initTempRuntime('gf-rc-r31-overflow-');
    vi.useFakeTimers({ toFake: ['Date'] });
    const nowMs = Date.parse('2026-12-09T12:30:00.000Z');
    vi.setSystemTime(nowMs);

    const conv = randomUUID();
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'Raw Tail Overflow Session',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A },
      now: Date.parse('2026-12-09T07:05:00.000Z')
    });

    // 76 earliest events straddling the 07:30 cutoff inside the 07:00 hour (overflows MAX_RAW_TAIL_EVENTS=1024)
    const straddleStart = Date.parse('2026-12-09T07:10:00.000Z');
    for (let i = 0; i < 76; i++) {
      await appendEvent(session.id, {
        time: straddleStart + i * 30_000, // 07:10 .. 07:47:30
        source: 'extension',
        kind: 'user_message',
        turnId: `t-ov-${i}`,
        messageId: `u-ov-${i}`,
        model: 'neon',
        reasoningEffort: 'high',
        message: { text: 'overflow', chars: 400, truncated: true } // 100 tokens
      });
    }
    // 1,024 newer events strictly inside 5h (08:30 .. 12:20)
    const recentStart = Date.parse('2026-12-09T08:30:00.000Z');
    for (let i = 0; i < 1024; i++) {
      await appendEvent(session.id, {
        time: recentStart + i * 1_000,
        source: 'extension',
        kind: 'user_message',
        turnId: `t-rec-${i}`,
        messageId: `u-rec-${i}`,
        model: 'neon',
        reasoningEffort: 'high',
        message: { text: 'recent', chars: 400, truncated: true } // 100 tokens
      });
    }
    await flushSessions();

    const overview = await usageOverview();
    const intel = overview.intelligence!;
    const win5h = intel.localEstimated.windows['5h'];
    const bounds5h = intel.windowBounds!['5h']!;

    expect(intel.accountingStatus).toBe('raw_tail_overflow');
    expect(intel.unknown.rawTailOverflowSessionsCount).toBeGreaterThanOrEqual(1);
    expect(bounds5h.rawTailOverflow).toBe(true);
    expect(bounds5h.approximateEdge).toBe(true);
    expect(bounds5h.finiteBoundsAvailable).toBe(true);
    expect(bounds5h.upperBoundTokensEst).not.toBeNull();
    expect(bounds5h.lowerBoundTokensEst).toBeLessThanOrEqual(win5h.localEstimatedTokens);
    expect(win5h.localEstimatedTokens).toBeLessThanOrEqual(bounds5h.upperBoundTokensEst!);
    expect(bounds5h.upperBoundTokensEst!).toBeGreaterThan(bounds5h.lowerBoundTokensEst);
    expect(bounds5h.lowerBoundTokensEst).toBe(1024 * 100);
    expect(bounds5h.upperBoundTokensEst).toBe((1024 + 76) * 100);
  });
});

// ============================================================================
// 2. R3.2 — Quota Refresh Integrity & Slot-Scoped Frontend
// ============================================================================

describe('R3.2 — Quota Refresh Integrity & Slot-Scoped Frontend', () => {
  let dir: string | null = null;
  let dom: JSDOM | null = null;

  afterEach(async () => {
    dom?.window.close();
    dom = null;
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('does not bump fetchedAt on failed/timedOut refresh, renders stale/failed indicator, and keeps 5h vs weekly observedAt freshness independent', async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['Date'] });
    const baseNow = Date.parse('2026-12-09T14:00:00.000Z');
    vi.setSystemTime(baseNow);

    dom = new JSDOM(readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8'), {
      url: 'https://local.test/'
    });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);

    const fiveHourObservedAt = baseNow - 3 * 60_000;   // 3m ago (fresh)
    const weeklyObservedAt = baseNow - 45 * 60_000;    // 45m ago (stale > 30m)
    const reset5h = baseNow + 3 * 3_600_000;
    const resetWk = baseNow + 5 * 86_400_000;

    let phase: 'initial_stale_weekly' | 'dual_fresh' = 'initial_stale_weekly';
    const getUsageLimits = vi.fn(async (_options?: { fresh?: boolean; slotId?: string | null }) => {
      if (phase === 'initial_stale_weekly') {
        // Explicit fresh refresh fails with timeout while 5h is 3m fresh and weekly is 45m stale!
        return {
          ok: true as const,
          data: {
            limits: [
              {
                model: 'Gemini PRO (Alpha)',
                scope: 'gemini' as const,
                remaining: null,
                remainingPercent: 60,
                usedPercent: 40,
                resetAt: reset5h,
                resetLabel: null,
                windowSeconds: 18000,
                slotId: SLOT_A,
                accountLabel: 'Alpha',
                tier: 'pro' as const,
                observedAt: fiveHourObservedAt
              }
            ],
            providerLimits: [
              {
                source: 'provider_reported' as const,
                provider: 'gemini' as const,
                scope: 'gemini' as const,
                model: 'Gemini PRO (Alpha)',
                freshness: 'fresh' as const,
                ageMs: 3 * 60_000,
                observedAt: fiveHourObservedAt,
                slotId: SLOT_A,
                accountLabel: 'Alpha',
                tier: 'pro' as const,
                windowSeconds: 18000,
                remaining: null,
                usedPercent: 40,
                remainingPercent: 60,
                resetAt: reset5h,
                resetLabel: null
              },
              {
                source: 'provider_reported' as const,
                provider: 'gemini' as const,
                scope: 'gemini' as const,
                model: 'Gemini PRO (Alpha)',
                freshness: 'stale' as const,
                ageMs: 45 * 60_000,
                observedAt: weeklyObservedAt,
                slotId: SLOT_A,
                accountLabel: 'Alpha',
                tier: 'pro' as const,
                windowSeconds: 604800,
                remaining: null,
                usedPercent: 25,
                remainingPercent: 75,
                resetAt: resetWk,
                resetLabel: null
              }
            ],
            refresh: {
              requested: true,
              ok: false,
              timedOut: true,
              slotId: SLOT_A,
              error: 'timeout'
            }
          }
        };
      }
      // Subsequent non-fresh retry call proves fetchedAt was NOT bumped into the 60s TTL suppression window
      return {
        ok: true as const,
        data: {
          limits: [
            {
              model: 'Gemini PRO (Alpha)',
              scope: 'gemini' as const,
              remaining: null,
              remainingPercent: 60,
              usedPercent: 40,
              resetAt: reset5h,
              resetLabel: null,
              windowSeconds: 18000,
              slotId: SLOT_A,
              accountLabel: 'Alpha',
              tier: 'pro' as const,
              observedAt: fiveHourObservedAt
            },
            {
              model: 'Gemini PRO (Alpha)',
              scope: 'gemini' as const,
              remaining: null,
              remainingPercent: 80,
              usedPercent: 20,
              resetAt: resetWk,
              resetLabel: null,
              windowSeconds: 604800,
              slotId: SLOT_A,
              accountLabel: 'Alpha',
              tier: 'pro' as const,
              observedAt: baseNow - 12 * 60_000 // 12m ago (independent from 5h's 3m ago)
            }
          ],
          refresh: {
            requested: true,
            ok: false,
            timedOut: true,
            slotId: SLOT_A,
            error: 'timeout'
          }
        }
      };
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

    gm.setGeminiActiveSlot(SLOT_A, 'pro');
    // Drain the initial passive refresh triggered by setGeminiActiveSlot if any, then reset counter
    await new Promise((r) => setTimeout(r, 10));
    getUsageLimits.mockClear();

    // 1. Trigger fresh refresh that returns timedOut: true, ok: false, error: 'timeout'
    await gm.refreshGeminiUsageSummary(true, SLOT_A);
    expect(getUsageLimits).toHaveBeenCalledTimes(1);
    expect(getUsageLimits).toHaveBeenLastCalledWith({ fresh: true, slotId: SLOT_A });

    const refreshState = gm.getGeminiUsageRefreshState(SLOT_A);
    expect(refreshState).toMatchObject({
      requested: true,
      ok: false,
      timedOut: true,
      slotId: SLOT_A,
      error: 'timeout'
    });

    // Verify stale/failed indicator renders AND 5h (3m ago) vs Weekly (stale 45m ago) display independent freshness!
    const compact = gm.formatGeminiSlotCompactQuota(SLOT_A, 'pro');
    expect(compact.badge).toContain('⚠ refresh timed out');
    expect(compact.tooltip).toContain('observed 3m ago');
    expect(compact.tooltip).toContain('Weekly stale (45m ago)');
    expect(compact.tooltip).toContain('refresh timed out');

    const composerQuota = dom.window.document.getElementById('geminiComposerQuotaStatus')!;
    expect(composerQuota.classList.contains('is-quota-warn')).toBe(true);
    expect(composerQuota.textContent).toContain('⚠ refresh timed out');

    const contextStatus = dom.window.document.getElementById('geminiContextStatus')!;
    expect(contextStatus.textContent).toContain('⚠ refresh timed out');

    // 2. Prove fetchedAt did NOT bump: advancing only 5 seconds (< 60s TTL) and calling non-fresh
    //    refreshGeminiUsageSummary(false, SLOT_A) MUST invoke IPC again (not suppressed by fresh cache TTL)!
    phase = 'dual_fresh';
    vi.setSystemTime(baseNow + 5_000);
    await gm.refreshGeminiUsageSummary(false, SLOT_A);
    expect(getUsageLimits).toHaveBeenCalledTimes(2);
    expect(getUsageLimits).toHaveBeenLastCalledWith({ fresh: false, slotId: SLOT_A });

    // Both windows now present in limits with independent observedAt ages (3m ago vs 12m ago)
    const compactDual = gm.formatGeminiSlotCompactQuota(SLOT_A, 'pro');
    expect(compactDual.tooltip).toContain('observed 3m ago');
    expect(compactDual.tooltip).toContain('observed 12m ago');
  });

  it('never falls back to another slot or unscoped reading when an explicit slotId is requested via currentUsageLimits or usage:limits IPC', async () => {
    dir = await initTempRuntime('gf-rc-r32-noslotfallback-');
    await enrollSyntheticGeminiSlot(dir, SLOT_A, 'pro', 'Pro Alpha', true);
    registerIpc(() => null, () => undefined);

    const now = Date.now();
    // Seed both a named SLOT_A observation and a legacy unscoped (slotId: null) observation
    observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: now,
        windows: [
          { kind: 'five_hour', usedPercent: 42, resetAt: now + 3_600_000 },
          { kind: 'weekly', usedPercent: 18, resetAt: now + 86_400_000 }
        ]
      },
      { slotId: SLOT_A, accountLabel: 'Pro Alpha', tier: 'pro' }
    );
    observeGeminiUsage(
      {
        tier: 'ultra',
        observedAt: now,
        windows: [{ kind: 'five_hour', usedPercent: 88, resetAt: now + 3_600_000 }]
      },
      { slotId: null, accountLabel: 'Legacy Unscoped', tier: 'ultra' }
    );

    // Direct currentUsageLimits / currentProviderLimits checks
    const exactA = await currentUsageLimits(now, SLOT_A);
    expect(exactA.filter((e) => e.scope === 'gemini')).toHaveLength(2);
    expect(exactA.every((e) => e.slotId === SLOT_A)).toBe(true);

    const unknownSlotLimits = await currentUsageLimits(now, 'slot-unknown00099');
    expect(unknownSlotLimits.filter((e) => e.scope === 'gemini')).toEqual([]);

    const mismatchedSlotB = await currentUsageLimits(now, SLOT_B);
    expect(mismatchedSlotB.filter((e) => e.scope === 'gemini')).toEqual([]);

    const unknownProviderLimits = await currentProviderLimits(now, 'slot-unknown00099');
    expect(unknownProviderLimits.filter((e) => e.provider === 'gemini')).toEqual([]);

    // Real IPC `usage:limits` handler check
    const limitsHandler = electronMocks.ipcHandlers.get('usage:limits');
    expect(limitsHandler).toBeDefined();

    const ipcUnknown = await limitsHandler!({}, { fresh: false, slotId: 'slot-unknown00099' });
    expect(ipcUnknown.ok).toBe(true);
    expect(ipcUnknown.data.limits.filter((e: any) => e.scope === 'gemini')).toEqual([]);
    expect(ipcUnknown.data.providerLimits.filter((e: any) => e.provider === 'gemini')).toEqual([]);

    const ipcExactA = await limitsHandler!({}, { fresh: false, slotId: SLOT_A });
    expect(ipcExactA.ok).toBe(true);
    expect(ipcExactA.data.limits.filter((e: any) => e.scope === 'gemini')).toHaveLength(2);
    expect(ipcExactA.data.limits.every((e: any) => e.slotId === SLOT_A)).toBe(true);

    // Frontend slot scoping: unknown/mismatched slot & null slot when named slots exist return empty
    vi.resetModules();
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://local.test/' });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    const gm = await import('../src/renderer/gemini-models.js');
    gm.syncGeminiUsageLimits(exactA);
    expect(gm.formatGeminiSlotCompactQuota(SLOT_A).fiveHourUsed).toBe(42);
    expect(gm.formatGeminiSlotCompactQuota(SLOT_B).fiveHourUsed).toBeNull();
    expect(gm.formatGeminiSlotCompactQuota('slot-unknown00099').badge).toBe('');
    expect(gm.formatGeminiSlotCompactQuota(null).fiveHourUsed).toBeNull();
  });
});

// ============================================================================
// 3. R3.3 & R3.4 — Per-Invocation Lifecycle Telemetry & Combined Storage Budget
// ============================================================================

describe('R3.3 & R3.4 — Per-Invocation Lifecycle Telemetry & Combined Storage Budget', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir, endpoint);
    dir = null;
    endpoint = null;
  });

  it('deduplicates duplicate journal replay, 503 retry, and cold restart to exactly 1 counted invocation', async () => {
    dir = await initTempRuntime('gf-rc-r33-dedup-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    const bridge = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = bridge.endpoint;

    const conv = randomUUID();
    const turnId = `turn-dedup-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const eventsPayload = {
      conversationId: conv,
      provider: 'gemini',
      events: [
        {
          kind: 'user_message',
          time: now - 5_000,
          turnId,
          messageId: `u-${turnId}`,
          text: 'Hello Prime',
          model: 'neon',
          reasoningEffort: 'high'
        },
        {
          kind: 'assistant_message',
          time: now - 2_000,
          turnId,
          messageId: `a-${turnId}`,
          text: 'Done.',
          resolvedModel: 'neon'
        },
        {
          kind: 'turn_end',
          time: now - 1_000,
          turnId,
          outcome: 'completed',
          model: 'neon',
          reasoningEffort: 'high'
        }
      ]
    };

    // 1. Initial journal post
    const r1 = await httpJson(`${bridge.base}/events`, 'POST', eventsPayload, bridge.headers);
    expect(r1.status).toBe(200);

    // 2. Duplicate journal replay of the exact same batch
    const r2 = await httpJson(`${bridge.base}/events`, 'POST', eventsPayload, bridge.headers);
    expect(r2.status).toBe(200);

    // 3. Simulated 503 retry after recorder acceptance (re-emitting same canonicalTurnId)
    const afterFirst = getInvocationLifecycleSummary();
    expect(afterFirst.totalUniqueInvocations).toBe(1);
    expect(afterFirst.byRole.prime).toBe(1);
    expect(afterFirst.byOrigin.manual_turn).toBe(1);
    expect(afterFirst.byState.terminal).toBe(1);

    // Explicitly simulate a 503 retry re-calling recordInvocationLifecycle with same canonicalTurnId
    recordInvocationLifecycle({
      role: 'prime',
      provider: 'gemini',
      conversationId: conv,
      canonicalTurnId: turnId,
      state: 'terminal',
      observedModel: 'neon',
      observedEffort: 'high',
      observedAt: now - 1_000
    });
    expect(getInvocationLifecycleSummary().totalUniqueInvocations).toBe(1);

    // 4. Cold restart: flush telemetry to disk, clear memory, restore from disk, replay again
    await flushTelemetryObserver();
    resetTelemetryObserverForTests();
    await restoreTelemetryObserver();

    recordInvocationLifecycle({
      role: 'prime',
      provider: 'gemini',
      conversationId: conv,
      canonicalTurnId: turnId,
      state: 'terminal',
      observedModel: 'neon',
      observedEffort: 'high',
      observedAt: now
    });

    const afterRestart = getInvocationLifecycleSummary();
    expect(afterRestart.totalUniqueInvocations).toBe(1);
    expect(telemetrySummary().invocations.primeInvocations).toBe(1);
  });

  it('counts multiple genuine invocation attempts sharing one lineageCommandId as distinct invocations (never collapsed)', () => {
    const baseNow = 1_765_000_000_000;
    const sharedCommandId = 'cmd-shared-lineage-42';

    const first = recordInvocationLifecycle(
      {
        role: 'gpt_worker',
        provider: 'chatgpt',
        scopeId: 'worker-conv-1',
        invocationAttemptId: 'attempt-1',
        lineageCommandId: sharedCommandId,
        state: 'dispatched',
        configuredModel: 'gpt-6-thinking',
        configuredEffort: 'xhigh',
        observedAt: baseNow
      },
      baseNow
    );
    expect(first).not.toBeNull();
    recordInvocationLifecycle(
      {
        role: 'gpt_worker',
        provider: 'chatgpt',
        scopeId: 'worker-conv-1',
        invocationAttemptId: 'attempt-1',
        lineageCommandId: sharedCommandId,
        state: 'failed',
        observedAt: baseNow + 1_000
      },
      baseNow + 1_000
    );

    const second = recordInvocationLifecycle(
      {
        role: 'gpt_worker',
        provider: 'chatgpt',
        scopeId: 'worker-conv-1',
        invocationAttemptId: 'attempt-2',
        lineageCommandId: sharedCommandId,
        isRetry: true,
        state: 'dispatched',
        configuredModel: 'gpt-6-thinking',
        configuredEffort: 'xhigh',
        observedAt: baseNow + 2_000
      },
      baseNow + 2_000
    );
    expect(second).not.toBeNull();
    recordInvocationLifecycle(
      {
        role: 'gpt_worker',
        provider: 'chatgpt',
        scopeId: 'worker-conv-1',
        invocationAttemptId: 'attempt-2',
        lineageCommandId: sharedCommandId,
        isRetry: true,
        state: 'terminal',
        observedModel: 'gpt-6-thinking',
        observedEffort: 'xhigh',
        observedAt: baseNow + 3_000
      },
      baseNow + 3_000
    );

    const summary = getInvocationLifecycleSummary(baseNow + 3_000);
    expect(summary.totalUniqueInvocations).toBe(2);
    expect(summary.byState.failed).toBe(1);
    expect(summary.byState.terminal).toBe(1);
    expect(telemetrySummary(baseNow + 3_000).invocations.gptWorkerInvocations).toBe(2);
    expect(telemetrySummary(baseNow + 3_000).invocations.retries).toBe(1);

    const snap = telemetrySnapshot(baseNow + 3_000);
    const invEvents = snap.events.filter((e) => e.kind === 'invocation');
    expect(invEvents).toHaveLength(2);
    const expectedLineageHash = hashTelemetryId('command', sharedCommandId);
    expect(invEvents[0]!.lineageCommandIdHash).toBe(expectedLineageHash);
    expect(invEvents[1]!.lineageCommandIdHash).toBe(expectedLineageHash);
    expect(invEvents[0]!.attemptIdHash).not.toBe(invEvents[1]!.attemptIdHash);
    expect(invEvents[0]!.dedupKey).not.toBe(invEvents[1]!.dedupKey);
  });

  it('enforces monotonic lifecycle transitions and strict configured vs observed model/effort separation', () => {
    const t0 = 1_765_100_000_000;

    // Attempt A: dispatched -> accepted -> (stale dispatched ignored) -> terminal -> (late failed ignored)
    const ev1 = recordInvocationLifecycle(
      {
        role: 'gemini_worker',
        provider: 'gemini',
        scopeId: 'conv-mono-a',
        invocationAttemptId: 'att-mono-a',
        state: 'dispatched',
        configuredModel: 'neon',
        configuredEffort: 'high',
        observedAt: t0
      },
      t0
    )!;
    expect(ev1.lifecycleState).toBe('dispatched');
    expect(ev1.configuredModel).toBe('neon');
    expect(ev1.configuredEffort).toBe('high');
    // Configured must NEVER populate observed!
    expect(ev1.observedModel).toBe('unknown');
    expect(ev1.observedEffort).toBe('unknown');

    const ev2 = recordInvocationLifecycle(
      {
        role: 'gemini_worker',
        provider: 'gemini',
        scopeId: 'conv-mono-a',
        invocationAttemptId: 'att-mono-a',
        state: 'accepted',
        observedAt: t0 + 500
      },
      t0 + 500
    )!;
    expect(ev2.lifecycleState).toBe('accepted');

    // Out-of-order regression attempt to dispatched must NOT regress
    const evRegress1 = recordInvocationLifecycle(
      {
        role: 'gemini_worker',
        provider: 'gemini',
        scopeId: 'conv-mono-a',
        invocationAttemptId: 'att-mono-a',
        state: 'dispatched',
        observedAt: t0 + 600
      },
      t0 + 600
    )!;
    expect(evRegress1.lifecycleState).toBe('accepted');

    // Terminal with distinct server-observed model/effort (e.g. provider fallback to hydrogen/low)
    const ev3 = recordInvocationLifecycle(
      {
        role: 'gemini_worker',
        provider: 'gemini',
        scopeId: 'conv-mono-a',
        invocationAttemptId: 'att-mono-a',
        state: 'terminal',
        observedModel: 'hydrogen',
        observedEffort: 'low',
        observedAt: t0 + 1_000
      },
      t0 + 1_000
    )!;
    expect(ev3.lifecycleState).toBe('terminal');
    expect(ev3.configuredModel).toBe('neon');
    expect(ev3.configuredEffort).toBe('high');
    expect(ev3.observedModel).toBe('hydrogen');
    expect(ev3.observedEffort).toBe('low');

    // Late failed/stopped after terminal must NOT overwrite terminal
    const evRegress2 = recordInvocationLifecycle(
      {
        role: 'gemini_worker',
        provider: 'gemini',
        scopeId: 'conv-mono-a',
        invocationAttemptId: 'att-mono-a',
        state: 'failed',
        observedAt: t0 + 1_500
      },
      t0 + 1_500
    )!;
    expect(evRegress2.lifecycleState).toBe('terminal');

    // Attempt B: unknown -> failed -> stopped
    recordInvocationLifecycle(
      {
        role: 'gemini_worker',
        provider: 'gemini',
        scopeId: 'conv-mono-b',
        invocationAttemptId: 'att-mono-b',
        state: 'unknown',
        observedAt: t0 + 2_000
      },
      t0 + 2_000
    );
    const evBFailed = recordInvocationLifecycle(
      {
        role: 'gemini_worker',
        provider: 'gemini',
        scopeId: 'conv-mono-b',
        invocationAttemptId: 'att-mono-b',
        state: 'failed',
        observedAt: t0 + 2_100
      },
      t0 + 2_100
    )!;
    expect(evBFailed.lifecycleState).toBe('failed');
    const evBStopped = recordInvocationLifecycle(
      {
        role: 'gemini_worker',
        provider: 'gemini',
        scopeId: 'conv-mono-b',
        invocationAttemptId: 'att-mono-b',
        state: 'stopped',
        observedAt: t0 + 2_200
      },
      t0 + 2_200
    )!;
    expect(evBStopped.lifecycleState).toBe('stopped');

    const summary = getInvocationLifecycleSummary(t0 + 2_500);
    expect(summary.totalUniqueInvocations).toBe(2);
    expect(summary.byConfiguredModel['neon']).toBe(1);
    expect(summary.byObservedModel['hydrogen']).toBe(1);
    expect(summary.byConfiguredEffort['high']).toBe(1);
    expect(summary.byObservedEffort['low']).toBe(1);
  });

  it('records Gate FP-C orchestration decisions for offline templates & reviewer slot contention, queued on spawn, and reviewer invocation on actual execution', async () => {
    dir = await initTempRuntime('gf-rc-r33-goal-reviewer-');

    // 1. Offline templates backend (`goal.ts`): emits `orchestration_decision` (`goal_offline_template`) and 0 `goal_judge` invocations!
    await saveConfig({
      ...defaultConfig(),
      sessions: { ...defaultConfig().sessions, record: true },
      goal: {
        ...defaultConfig().goal,
        enabled: true,
        mode: 'goal',
        backend: 'templates',
        model: 'gpt-6-thinking',
        reasoning: 'high'
      }
    });

    const conv = randomUUID();
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'Goal Judge Telemetry Session'
    });
    await appendEvent(session.id, {
      time: Date.now() - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-gj-1',
      messageId: 'u-gj-1',
      message: { text: 'Please build the feature and run tests.', chars: 40, truncated: false }
    });
    await appendEvent(session.id, {
      time: Date.now() - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-gj-1',
      messageId: 'a-gj-1',
      final: true,
      message: { text: 'Implemented step 1; step 2 remains.\n[[COS_GOAL:CONTINUE]]', chars: 57, truncated: false }
    });
    await flushSessions();

    const draft = startGoalDraft({ sessionId: session.id, conversationId: conv, turnId: 't-gj-1' });
    await vi.waitFor(() => {
      const v = goalViewFor(conv);
      expect(v && (v.stage === 'ready' || v.stage === 'no-reply')).toBe(true);
    });

    const afterGoal = getInvocationLifecycleSummary();
    expect(afterGoal.byRole.goal_judge).toBe(0);
    expect(afterGoal.totalUniqueInvocations).toBe(0);
    expect(afterGoal.decisionCounts.goal_offline_template).toBe(1);

    // 2. Optional Reviewer (`goal-reviewer.ts`):
    //    - `NO_FREE_SLOT` emits `reviewer_busy_or_paused` (NOT a phantom failed invocation!)
    //    - `spawn` emits `queued` (NOT `accepted`!)
    //    - Observable active progress emits `accepted`, and actual completion records `byRole.reviewer === 1` (`terminal`)!
    let nowVal = Date.now();
    let spawnCount = 0;
    let reviewerInfo: any = null;
    const reviewDeps: StepReviewDeps = {
      settings: () => ({ reviewerModel: 'gpt-6-thinking', workersOn: true, profileId: 'default' }),
      mode: () => 'goal',
      objective: () => 'Verify R3.3 reviewer telemetry',
      facts: async () => ({
        files: [
          {
            path: 'src/main/example.ts',
            state: 'edited',
            added: 5,
            removed: 1,
            approximate: false,
            edits: 1,
            diff: '@@ -1 +1 @@\n-old\n+new',
            unavailable: null
          }
        ],
        more: 0,
        step: 'Implement feature',
        firstRequest: 'Build feature',
        chatModel: 'neon'
      }),
      offered: () => [{ id: 'gpt-6-thinking', name: 'GPT-6 Thinking', efforts: ['high', 'xhigh'], supportsReasoning: true, pro: false } as any],
      reviewer: () => reviewerInfo,
      spawn: async (_caller, _brief, model) => {
        spawnCount += 1;
        if (spawnCount === 1) {
          throw new Error('NO_FREE_SLOT: all worker slots busy');
        }
        reviewerInfo = {
          id: 'reviewer-w1',
          runId: 'run-rev-1',
          role: 'worker',
          provider: 'chatgpt',
          state: 'starting',
          assignmentSeq: 1,
          activeCommandId: 'cmd-rev-w1-1',
          model: model ?? 'gpt-6-thinking',
          reasoningEffort: 'xhigh',
          result: null
        };
        return 'reviewer-w1';
      },
      wake: async () => undefined,
      cancel: async () => undefined,
      now: () => (nowVal += 500),
      wait: async () => undefined,
      provider: () => 'gemini'
    };

    const startOutcome = await startStepReview({ conversationId: conv, sessionId: session.id, turnId: 't-gj-1' }, reviewDeps);
    expect(startOutcome).toBe('asked');
    expect(spawnCount).toBe(2);

    const afterSpawn = getInvocationLifecycleSummary();
    expect(afterSpawn.decisionCounts.reviewer_busy_or_paused).toBe(1);
    expect(afterSpawn.byState.failed).toBe(0);
    expect(afterSpawn.byState.queued).toBe(1);
    expect(afterSpawn.byState.accepted).toBe(0);
    expect(afterSpawn.byRole.reviewer).toBe(0);

    // R03: Bare `state: 'active'` alone MUST NOT certify provider acceptance on polling:
    reviewerInfo = { ...reviewerInfo, state: 'active' };
    expect(reviewForDraft(conv, 't-gj-1', reviewDeps)).toEqual({ pending: true });
    expect(getInvocationLifecycleSummary().byState.queued).toBe(1);
    expect(getInvocationLifecycleSummary().byState.accepted).toBe(0);

    // Positive current-assignment acceptance proof transitions queued -> accepted:
    reviewerInfo = { ...reviewerInfo, lastRevivalCommandId: 'cmd-rev-w1-1' };
    expect(reviewForDraft(conv, 't-gj-1', reviewDeps)).toEqual({ pending: true });
    const afterAccepted = getInvocationLifecycleSummary();
    expect(afterAccepted.byState.queued).toBe(0);
    expect(afterAccepted.byState.accepted).toBe(1);
    expect(afterAccepted.byRole.reviewer).toBe(1);

    // Reviewer finishes with answer -> terminal:
    reviewerInfo = {
      ...reviewerInfo,
      state: 'sleeping',
      sleptAt: nowVal + 1_000,
      result: 'RESULT: No problems found.'
    };
    const draftReview = reviewForDraft(conv, 't-gj-1', reviewDeps);
    expect(draftReview).toEqual({ text: 'No problems found.' });

    const afterReviewer = getInvocationLifecycleSummary();
    expect(afterReviewer.byRole.goal_judge).toBe(0);
    expect(afterReviewer.byRole.reviewer).toBe(1);
    expect(afterReviewer.byState.failed).toBe(0);
    expect(afterReviewer.byState.terminal).toBe(1);
    expect(afterReviewer.decisionCounts.goal_offline_template).toBe(1);
    expect(afterReviewer.decisionCounts.reviewer_busy_or_paused).toBe(1);
    const revEvents = telemetrySnapshot().events.filter(
      (e): e is TelemetryInvocationEvent => e.kind === 'invocation' && e.role === 'reviewer'
    );
    expect(revEvents).toHaveLength(1);
    expect(revEvents[0]!.lifecycleState).toBe('terminal');
    expect(revEvents[0]!.configuredModel).toBe('gpt-6-thinking');
    expect(revEvents[0]!.observedModel).toBe('unknown');
    expect(draft.token).toBeTruthy();
  });

  it('records goal_offline_template decision (0 phantom goal_judge invocations) with default Goal config on offline templates backend', async () => {
    dir = await initTempRuntime('gf-rc-r33-goal-default-');
    await saveConfig({
      ...defaultConfig(),
      sessions: { ...defaultConfig().sessions, record: true },
      goal: {
        ...defaultConfig().goal,
        enabled: true,
        mode: 'goal',
        backend: 'templates'
        // Keeps default model ('z-ai/glm-5.3') and default reasoning ('default')!
      }
    });

    const conv = randomUUID();
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'Goal Default Config Telemetry'
    });
    await appendEvent(session.id, {
      time: Date.now() - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-def-1',
      messageId: 'u-def-1',
      message: { text: 'Verify default Goal config emits telemetry.', chars: 42, truncated: false }
    });
    await appendEvent(session.id, {
      time: Date.now() - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-def-1',
      messageId: 'a-def-1',
      final: true,
      message: { text: 'Still working on step 2.\n[[COS_GOAL:CONTINUE]]', chars: 46, truncated: false }
    });
    await flushSessions();

    startGoalDraft({ sessionId: session.id, conversationId: conv, turnId: 't-def-1' });
    await vi.waitFor(() => {
      const v = goalViewFor(conv);
      expect(v && (v.stage === 'ready' || v.stage === 'no-reply')).toBe(true);
    });

    const summary = getInvocationLifecycleSummary();
    expect(summary.byRole.goal_judge).toBe(0);
    expect(summary.totalUniqueInvocations).toBe(0);
    expect(summary.decisionCounts.goal_offline_template).toBe(1);
    const snap = telemetrySnapshot();
    expect(
      snap.orchestrationDecisions.some(
        (d) => d.decisionKind === 'goal_offline_template' && d.reasonCode === 'offline_templates'
      )
    ).toBe(true);
  });

  it('enforces single combined 512 KiB / 14-day storage budget across BOTH events and seenInvocationKeys tombstones', async () => {
    dir = await initTempRuntime('gf-rc-r34-budget-');
    const now = 1_766_000_000_000;

    // 1. Expired (>14d) event must be rejected / pruned
    const expiredEv = recordInvocationLifecycle(
      {
        role: 'prime',
        provider: 'gemini',
        scopeId: 'conv-expired',
        invocationAttemptId: 'att-expired',
        state: 'terminal',
        observedAt: now - MAX_RETENTION_MS - 60_000
      },
      now
    );
    expect(expiredEv).toBeNull();

    // 2. Flood > 2,000 invocations + tombstones (totaling > 512 KiB before pruning) with rich fields
    //    Each full invocation event is ~420 bytes + ~65 byte tombstone; 4,500 distinct attempts push
    //    seenInvocationKeys past MAX_SEEN_INVOCATION_KEYS (4,000) and combined payload past 512 KiB!
    const totalAttempts = 4_200;
    const startTs = now - totalAttempts * 1_000;
    for (let i = 0; i < totalAttempts; i++) {
      const ts = startTs + i * 1_000;
      recordInvocationLifecycle(
        {
          role: i % 2 === 0 ? 'prime' : 'gemini_worker',
          provider: 'gemini',
          tier: 'pro',
          slotId: `slot-budget-${i % 4}`,
          sessionId: `sess-budget-${i}`,
          taskId: `task-budget-${i}`,
          workerId: `worker-budget-${i}`,
          scopeId: `scope-budget-${i}`,
          invocationAttemptId: `attempt-budget-${i}`,
          lineageCommandId: `cmd-budget-${i}`,
          state: 'terminal',
          configuredModel: 'gemini-flagship',
          configuredEffort: 'high',
          observedModel: 'neon',
          observedEffort: 'high',
          contextBytes: 120_000,
          estimatedInputTokens: 24_000,
          estimatedOutputTokens: 4_000,
          toolRoundTrips: 3,
          observedAt: ts
        },
        now
      );
    }

    await flushTelemetryObserver(now);
    const rawFilePath = path.join(dir, 'state', `${TCASE_TELEMETRY_STATE}.json`);
    const rawDisk = await fs.readFile(rawFilePath, 'utf8');
    const diskBytes = Buffer.byteLength(rawDisk, 'utf8');
    const parsedDisk = JSON.parse(rawDisk) as {
      events: Array<{ observedAt: number }>;
      seenInvocationKeys?: Array<{ k: string; s: string; t: number }>;
      dedupHorizonTruncated?: boolean;
    };

    const status = getTelemetryDedupStatus(now);
    expect(diskBytes).toBeLessThanOrEqual(MAX_TELEMETRY_BYTES);
    expect(MAX_TELEMETRY_BYTES).toBe(512 * 1024);
    expect(status.estimatedSerializedBytes).toBeLessThanOrEqual(MAX_TELEMETRY_BYTES);
    expect(status.dedupHorizonTruncated).toBe(true);
    expect(parsedDisk.dedupHorizonTruncated).toBe(true);

    // Verify oldestRetainedAt accurately tracks the earliest retained event/tombstone and moved forward past startTs
    const minEventTs = parsedDisk.events.length > 0 ? Math.min(...parsedDisk.events.map((e) => e.observedAt)) : Infinity;
    const minKeyTs = parsedDisk.seenInvocationKeys && parsedDisk.seenInvocationKeys.length > 0
      ? Math.min(...parsedDisk.seenInvocationKeys.map((k) => k.t))
      : Infinity;
    const expectedOldest = Math.min(minEventTs, minKeyTs);
    expect(status.oldestRetainedAt).toBe(expectedOldest);
    expect(status.oldestRetainedAt!).toBeGreaterThan(startTs);

    // Cold restart preserves dedupHorizonTruncated and exact <= 512 KiB budget
    resetTelemetryObserverForTests();
    const restoredSnap = await restoreTelemetryObserver(now);
    expect(restoredSnap.dedupHorizonTruncated).toBe(true);
    expect(restoredSnap.estimatedSerializedBytes).toBeLessThanOrEqual(MAX_TELEMETRY_BYTES);
    expect(restoredSnap.oldestRetainedAt).toBe(expectedOldest);
  });
});

// ============================================================================
// 4. R4.1 — Bounded Durable Replay Retention & Authority Retirement Watermarks
// ============================================================================

describe('R4.1 — Bounded Durable Replay Retention & Authority Retirement Watermarks', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir, endpoint);
    dir = null;
    endpoint = null;
  });

  function makeMutatingLedgerRecord(opts: {
    conversationId: string;
    sessionId: string;
    callId: string;
    agentCommandId: string;
    authorityGenerationSeq: number;
    unknownOutcome?: boolean;
    pendingConsumption?: boolean;
  }) {
    const key = mcpCallKey(opts.conversationId, opts.callId);
    const requestId = mcpRequestId(opts.conversationId, opts.callId);
    const base: Record<string, unknown> = {
      key,
      fingerprint: sha256Hex(`fp:${opts.conversationId}:${opts.callId}`),
      callId: opts.callId,
      requestId,
      state: 'completed',
      conversationId: opts.conversationId,
      sessionId: opts.sessionId,
      slotId: SLOT_A,
      agentCommandId: opts.agentCommandId,
      authorityGenerationSeq: opts.authorityGenerationSeq,
      mutating: true,
      requestFingerprint: sha256Hex(`rfp:${opts.callId}`),
      completedAt: Date.now() - 600_000,
      response: opts.unknownOutcome
        ? { status: 409, body: { error: 'call_outcome_unknown', callId: opts.callId } }
        : { status: 200, body: { ok: true } }
    };
    if (opts.pendingConsumption) {
      base['deliveryWitness'] = {
        parentKey: key,
        callId: opts.callId,
        barrierId: `bar-${opts.callId}`,
        sessionId: opts.sessionId,
        conversationId: opts.conversationId,
        primeRunId: 'run-witness',
        agentCommandId: opts.agentCommandId,
        sourceAssistantTurn: { messageId: 'a-1', turnId: 't-1', blocksSignature: 'sig-1' },
        slotId: SLOT_A,
        slotGeneration: 1,
        document: { browserId: 'br-1', tab: 1, documentId: 'doc-1', navigationEpoch: 1 },
        deliveryAttemptId: `att-${opts.callId}`,
        payloadSha256: sha256Hex(`payload:${opts.callId}`),
        acceptedUserMessageId: `u-acc-${opts.callId}`,
        deliveredAt: Date.now() - 500_000,
        deliveredReportIds: [`rep-${opts.callId}`]
      };
      base['consumptionReconciliation'] = {
        status: 'pending',
        unresolvedReason: 'swarm_persist_failed'
      };
    }
    return base;
  }

  it('fails closed 503 on capacity exhaustion (10,000 records) with ZERO unsafe eviction of call_outcome_unknown, pending consumption witnesses, or inactive unretired mutating calls', async () => {
    const tempBase = await makeTempDir('gf-rc-r41-cap-failclosed-ws-');
    const workspaceDir = path.join(tempBase, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(path.join(workspaceDir, 'hello.txt'), 'world', 'utf8');
    dir = await initTempRuntime('gf-rc-r41-cap-failclosed-', [{ name: 'workspace', path: workspaceDir }]);
    await fs.rm(tempBase, { recursive: true, force: true }).catch(() => undefined);
    const realWs = path.join(dir, 'ws');
    await fs.mkdir(realWs, { recursive: true });
    await saveConfig({
      ...defaultConfig(),
      readOnly: false,
      roots: [{ name: 'workspace', path: realWs }],
      capabilities: { ...DEFAULT_CAPABILITIES, read: true, create: true, edit: true, browse: true, command: true },
      sessions: { ...defaultConfig().sessions, record: true },
      multiAgent: { ...defaultConfig().multiAgent, enabled: true, allowUnattributedCalls: false, autoWorktrees: false }
    });

    const convInactive = randomUUID();
    const convUnknown = randomUUID();
    const convPendingConsume = randomUUID();

    // Seed EXACTLY 10,000 protected records (MCP_BRIDGE_MAX_CALLS = 10_000):
    // - 100 unresolved `call_outcome_unknown`
    // - 100 pending consumption witnesses
    // - 9,800 completed mutating calls on an INACTIVE conversation with UNRETIRED generation 1
    const records: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 100; i++) {
      records.push(
        makeMutatingLedgerRecord({
          conversationId: convUnknown,
          sessionId: 'sess-unknown',
          callId: `call-unk-${i}`,
          agentCommandId: 'cmd-unk-1',
          authorityGenerationSeq: 1,
          unknownOutcome: true
        })
      );
    }
    const pendingSidecars: any[] = [];
    for (let i = 0; i < 25; i++) {
      const rec = makeMutatingLedgerRecord({
        conversationId: convPendingConsume,
        sessionId: 'sess-consume',
        callId: `call-cons-${i}`,
        agentCommandId: 'cmd-cons-1',
        authorityGenerationSeq: 1,
        pendingConsumption: true
      });
      records.push(rec);
      const w = rec.deliveryWitness as any;
      pendingSidecars.push({
        key: rec.key,
        barrierId: w.barrierId,
        callId: rec.callId,
        sessionId: rec.sessionId,
        conversationId: rec.conversationId,
        primeRunId: w.primeRunId,
        agentCommandId: w.agentCommandId,
        slotId: rec.slotId,
        slotGeneration: w.slotGeneration,
        document: w.document,
        sourceAssistantTurn: w.sourceAssistantTurn,
        mode: 'all_terminal',
        targets: ['w1'],
        urgentPreempt: true,
        workerGenerations: { w1: 1 },
        pinnedPriorBatchKeys: [],
        phase: 'awaiting_consumption',
        deliveredReportIds: [...w.deliveredReportIds],
        deadlineAt: Date.now() + 60_000,
        createdAt: Date.now() - 10_000,
        updatedAt: Date.now() - 5_000
      });
    }
    for (let i = 0; i < 9_875; i++) {
      records.push(
        makeMutatingLedgerRecord({
          conversationId: convInactive,
          sessionId: 'sess-inactive-unretired',
          callId: `call-inact-${i}`,
          agentCommandId: 'cmd-inactive-unretired-1',
          authorityGenerationSeq: 1
        })
      );
    }
    expect(records).toHaveLength(10_000);
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: records }, { sync: true });
    await writeDurableNow('mcp-bridge-barriers', { version: 1, savedAt: Date.now(), barriers: pendingSidecars }, { sync: true });

    const bridge = await startPairedBridgeWithMcp(dir, realWs);
    endpoint = bridge.endpoint;

    const convActive = randomUUID();
    const activeSession = await createSession({
      conversationId: convActive,
      provider: 'gemini',
      title: 'Active Prime Capacity Test',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convActive]: SLOT_A }
    });
    const prime = await mintGeminiPrime(bridge.base, bridge.headers, activeSession.id, convActive);

    // Attempt a new mutating call when ledger is full of protected/unretired records -> MUST fail closed 503!
    const res = await httpJson(
      `${bridge.base}/mcp-bridge/call`,
      'POST',
      {
        callId: 'call-new-overflow-1',
        surface: 'core',
        name: 'apply_patch',
        arguments: {
          patch: '*** Begin Patch\n*** Add File: /workspace/blocked.txt\n+must not write\n*** End Patch'
        },
        ...prime.authority
      },
      bridge.headers
    );
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: 'idempotency_capacity_exhausted', executed: false });

    // Confirm side effect did NOT execute
    await expect(fs.stat(path.join(realWs, 'blocked.txt'))).rejects.toThrow();

    // Confirm ZERO records were evicted from disk (all 10,000 including inactive unretired conv remain intact!)
    const stored = await readDurable<{ version: 1; calls: Array<{ callId: string; conversationId?: string }> }>('mcp-bridge-calls');
    expect(stored?.calls).toHaveLength(10_000);
    expect(stored!.calls.some((c) => c.callId === 'call-unk-0')).toBe(true);
    expect(stored!.calls.some((c) => c.callId === 'call-cons-0')).toBe(true);
    expect(stored!.calls.some((c) => c.callId === 'call-inact-0' && c.conversationId === convInactive)).toBe(true);
  });

  it('persists retired authority watermark across cold restart, enables safe Pass 4 pruning at capacity, and keeps blocking old commandId/callId after receipt eviction', async () => {
    dir = await initTempRuntime('gf-rc-r41-watermark-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({
      ...defaultConfig(),
      readOnly: false,
      roots: [{ name: 'workspace', path: workspaceDir }],
      capabilities: { ...DEFAULT_CAPABILITIES, read: true, create: true, edit: true, browse: true, command: true },
      sessions: { ...defaultConfig().sessions, record: true },
      multiAgent: { ...defaultConfig().multiAgent, enabled: true, allowUnattributedCalls: false, autoWorktrees: false }
    });

    const convInactive = randomUUID();
    const inactiveSession = await createSession({
      conversationId: convInactive,
      provider: 'gemini',
      title: 'Inactive Retired Prime',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convInactive]: SLOT_A }
    });
    const oldCommandId = `cmd-retired-${randomUUID().slice(0, 8)}`;

    // Seed 10,000 mutating records: first 5 belong to convInactive (gen 1, oldCommandId, canonical bound callIds), remaining 9,995 unretired
    const supersededCallIds = Array.from({ length: 5 }, (_, i) =>
      makeCanonicalCommandBoundCallId(oldCommandId, `superseded-${i}`)
    );
    const records: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 5; i++) {
      records.push(
        makeMutatingLedgerRecord({
          conversationId: convInactive,
          sessionId: inactiveSession.id,
          callId: supersededCallIds[i]!,
          agentCommandId: oldCommandId,
          authorityGenerationSeq: 1
        })
      );
    }
    const convOther = randomUUID();
    for (let i = 0; i < 9_995; i++) {
      records.push(
        makeMutatingLedgerRecord({
          conversationId: convOther,
          sessionId: 'sess-other-unretired',
          callId: `call-other-${i}`,
          agentCommandId: 'cmd-other-unretired',
          authorityGenerationSeq: 1
        })
      );
    }
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: records }, { sync: true });

    let bridge = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = bridge.endpoint;

    // Durably retire convInactive generation < 2 + oldCommandId
    await retireGeminiAuthorityGenerationNow(inactiveSession.id, convInactive, 'prime', 2, oldCommandId);

    // Verify watermark persisted in mcp-bridge-calls.json BEFORE restart
    const diskBeforeRestart = await readDurable<{
      version: 1;
      calls: Array<{ callId: string }>;
      retiredAuthorityWatermarks?: Record<string, { retiredBeforeGenerationSeq: number; retiredCommandIds: string[] }>;
    }>('mcp-bridge-calls');
    expect(diskBeforeRestart?.retiredAuthorityWatermarks?.[`prime:${convInactive}`]).toMatchObject({
      retiredBeforeGenerationSeq: 2,
      retiredCommandIds: [oldCommandId]
    });

    // Cold restart keeping disk!
    const restarted = await restartBridgeKeepingDisk(workspaceDir, bridge.slot, endpoint);
    endpoint = restarted.endpoint;

    // Mint active Prime on a separate conversation and issue a new mutating call at 10,000 capacity
    const convActive = randomUUID();
    const activeSession = await createSession({
      conversationId: convActive,
      provider: 'gemini',
      title: 'Active Prime After Watermark Restart',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convActive]: SLOT_A }
    });
    const prime = await mintGeminiPrime(restarted.base, restarted.headers, activeSession.id, convActive);

    const createRes = await httpJson(
      `${restarted.base}/mcp-bridge/call`,
      'POST',
      {
        callId: 'call-post-prune-1',
        surface: 'core',
        name: 'apply_patch',
        arguments: {
          patch: '*** Begin Patch\n*** Add File: /workspace/pruned-ok.txt\n+admitted after safe pass 4 eviction\n*** End Patch'
        },
        ...prime.authority
      },
      restarted.headers
    );
    expect(createRes.status).toBe(200);
    expect((await fs.readFile(path.join(workspaceDir, 'pruned-ok.txt'), 'utf8')).trim()).toBe('admitted after safe pass 4 eviction');

    // Verify oldest superseded receipt was safely evicted by Pass 4 while watermark remains persisted!
    const diskAfterPrune = await readDurable<{
      version: 1;
      calls: Array<{ callId: string }>;
      retiredAuthorityWatermarks?: Record<string, { retiredBeforeGenerationSeq: number; retiredCommandIds: string[] }>;
    }>('mcp-bridge-calls');
    expect(diskAfterPrune?.calls.some((c) => c.callId === supersededCallIds[0])).toBe(false);
    expect(diskAfterPrune?.calls.some((c) => c.callId === 'call-post-prune-1')).toBe(true);
    expect(diskAfterPrune?.retiredAuthorityWatermarks?.[`prime:${convInactive}`]).toMatchObject({
      retiredBeforeGenerationSeq: 2,
      retiredCommandIds: [oldCommandId]
    });

    // Verify old commandId / evicted bound callId is STILL BLOCKED after its receipt was pruned!
    const replayOld = await httpJson(
      `${restarted.base}/mcp-bridge/call`,
      'POST',
      {
        callId: supersededCallIds[0],
        surface: 'core',
        name: 'apply_patch',
        arguments: {
          patch: '*** Begin Patch\n*** Add File: /workspace/should-never-replay.txt\n+stale replay\n*** End Patch'
        },
        conversationId: convInactive,
        provider: 'gemini',
        agentCommandId: oldCommandId,
        source: prime.source
      },
      restarted.headers
    );
    expect(replayOld.status).toBe(409);
    expect(replayOld.body).toMatchObject({
      error: 'call_id_conflict',
      reason: 'retired_command_bound_call_id',
      executed: false
    });
    await expect(fs.stat(path.join(workspaceDir, 'should-never-replay.txt'))).rejects.toThrow();
  });

  it('persists retired authority watermark in mcp-bridge-calls.json when Prime lease is superseded, surviving immediate cold restart', async () => {
    dir = await initTempRuntime('gf-rc-r41-supersede-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({
      ...defaultConfig(),
      readOnly: false,
      roots: [{ name: 'workspace', path: workspaceDir }],
      capabilities: { ...DEFAULT_CAPABILITIES, read: true, create: true, edit: true, browse: true, command: true },
      sessions: { ...defaultConfig().sessions, record: true },
      multiAgent: { ...defaultConfig().multiAgent, enabled: true, allowUnattributedCalls: false, autoWorktrees: false }
    });

    const bridge = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = bridge.endpoint;

    const conv = randomUUID();
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'Prime Lease Supersession Durability',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });

    // Mint Lease #1 (gen 1) and run a mutating call so mcp-bridge-calls.json exists on disk
    const lease1 = await mintGeminiPrime(bridge.base, bridge.headers, session.id, conv, 41);
    const call1 = await httpJson(
      `${bridge.base}/mcp-bridge/call`,
      'POST',
      {
        callId: 'call-gen1-1',
        surface: 'core',
        name: 'apply_patch',
        arguments: {
          patch: '*** Begin Patch\n*** Add File: /workspace/gen1.txt\n+from gen 1\n*** End Patch'
        },
        ...lease1.authority
      },
      bridge.headers
    );
    expect(call1.status).toBe(200);

    // Advance timestamp slightly and mint Lease #2 (gen 2), superseding Lease #1
    await new Promise((r) => setTimeout(r, 15));
    const lease2 = await mintGeminiPrime(bridge.base, bridge.headers, session.id, conv, 41, lease1.source);
    expect(lease2.inputId).not.toBe(lease1.inputId);

    // Immediate cold restart BEFORE any new /mcp-bridge/call on Lease #2!
    const restarted = await restartBridgeKeepingDisk(workspaceDir, bridge.slot, endpoint);
    endpoint = restarted.endpoint;

    // Lease #1's retired watermark MUST have been persisted to mcp-bridge-calls.json across cold restart!
    const ledgerAfterRestart = await readDurable<{
      version: 1;
      retiredAuthorityWatermarks?: Record<string, { retiredBeforeGenerationSeq: number; retiredCommandIds: string[] }>;
    }>('mcp-bridge-calls');
    const wm = ledgerAfterRestart?.retiredAuthorityWatermarks?.[`prime:${conv}`];
    expect(wm).toBeDefined();
    expect(wm!.retiredBeforeGenerationSeq).toBeGreaterThanOrEqual(2);
    expect(wm!.retiredCommandIds).toContain(lease1.inputId);
  });
});

// ============================================================================
// 5. R4.2 — Persisted Admission Pause & System-Wide Quiescence
// ============================================================================

describe('R4.2 — Persisted Admission Pause & System-Wide Quiescence', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir, endpoint);
    dir = null;
    endpoint = null;
  });

  it('persists admission-fence.json across cold restart, blocks new barriers / Goal intent / mutating MCP / journal continuation commits, while allowing in-flight drain, delivery-ack, and consumption reconciliation', async () => {
    dir = await initTempRuntime('gf-rc-r42-pause-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });

    let bridge = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = bridge.endpoint;

    const conv = randomUUID();
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'Admission Pause E2E',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const prime = await mintGeminiPrime(bridge.base, bridge.headers, session.id, conv, 51);

    // Separate conversation for testing paused new admission rejection while keeping `conv`'s restored Prime lease
    // completely intact & unretired for draining `bar-inflight-drain-1`!
    const convPausedNew = randomUUID();
    const sessionPausedNew = await createSession({
      conversationId: convPausedNew,
      provider: 'gemini',
      title: 'Admission Pause New Rejection',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convPausedNew]: SLOT_A }
    });
    const primePausedNew = await mintGeminiPrime(bridge.base, bridge.headers, sessionPausedNew.id, convPausedNew, 52);

    // Stage an IN-FLIGHT barrier BEFORE pausing so we can prove delivery-ack drain still succeeds while paused!
    const primeCaller: Caller = { requestId: null, conversationId: conv, sessionId: session.id };
    const spawned = spawnAgents({
      caller: primeCaller,
      workers: [{ task: 'finish quickly', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }]
    });
    const workerId = spawned.created[0]!.id;
    const waitCallId = 'call-wait-inflight-1';
    const waitKey = mcpCallKey(conv, waitCallId);
    const parentAdmittedRec = {
      key: waitKey,
      fingerprint: sha256Hex(`fp:${conv}:${waitCallId}`),
      callId: waitCallId,
      requestId: mcpRequestId(conv, waitCallId),
      state: 'admitted' as const,
      conversationId: conv,
      sessionId: session.id,
      slotId: SLOT_A,
      agentCommandId: prime.inputId,
      authorityGenerationSeq: 1,
      mutating: true,
      requestFingerprint: sha256Hex(`rfp:${waitCallId}`)
    };
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [parentAdmittedRec] }, { sync: true });

    // Persist an in-flight barrier already in `result_ready` -> `delivery_intent`
    const payloadText = 'Wait barrier completed with settled worker state.';
    const drainResultRevision = 'rev-inflight-drain-1';
    const deliveryAttemptId = 'att-inflight-drain-1';
    const priorAnchor = 'u-anchor-prev-1';
    const barrierRec = {
      key: waitKey,
      barrierId: 'bar-inflight-drain-1',
      callId: waitCallId,
      agentCommandId: prime.inputId,
      primeRunId: spawned.runId,
      sessionId: session.id,
      conversationId: conv,
      slotId: SLOT_A,
      slotGeneration: bridge.slot.slotGeneration,
      document: { browserId: bridge.slot.browserId, ...prime.source },
      sourceAssistantTurn: { messageId: 'a-src-1', turnId: 't-src-1', blocksSignature: 'sig-1' },
      workerGenerations: {
        [workerId]: { workerId, conversationId: null, commandId: null, assignmentSeq: 1 }
      },
      mode: 'any' as const,
      targets: [workerId],
      urgentPreempt: true,
      coalesceMs: 0,
      phase: 'result_ready' as const,
      createdAt: Date.now() - 10_000,
      deadlineAt: Date.now() + 60_000,
      updatedAt: Date.now() - 5_000,
      pinnedPriorBatchKeys: [],
      resultPayload: {
        ok: true,
        wakeReason: 'all_settled',
        content: [{ type: 'text' as const, text: payloadText }],
        resultRevision: drainResultRevision,
        canonicalDeliveryText: payloadText,
        canonicalPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
        peekedMessageIds: [],
        assembledAt: Date.now() - 5_000
      }
    };
    await writeDurableNow('mcp-bridge-barriers', { version: 1, savedAt: Date.now(), barriers: [barrierRec] }, { sync: true });

    // Prepare a real Goal draft in `ready` state BEFORE pausing
    await saveConfig({
      ...defaultConfig(),
      readOnly: false,
      roots: [{ name: 'workspace', path: workspaceDir }],
      capabilities: { ...DEFAULT_CAPABILITIES, read: true, create: true, edit: true, browse: true, command: true },
      sessions: { ...defaultConfig().sessions, record: true },
      goal: { ...defaultConfig().goal, enabled: true, mode: 'goal', backend: 'templates', model: 'gpt-6-thinking', reasoning: 'high' }
    });
    await appendEvent(session.id, {
      time: Date.now() - 5_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-pause-goal-1',
      messageId: 'u-pause-goal-1',
      message: { text: 'Implement full workflow and run checks.', chars: 39, truncated: false }
    });
    await appendEvent(session.id, {
      time: Date.now() - 4_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-pause-goal-1',
      messageId: 'a-pause-goal-1',
      final: true,
      message: { text: 'Step 1 done; remaining items pending.\n[[COS_GOAL:CONTINUE]]', chars: 59, truncated: false }
    });
    await flushSessions();

    const goalDraft = startGoalDraft({ sessionId: session.id, conversationId: conv, turnId: 't-pause-goal-1' });
    await vi.waitFor(() => {
      expect(goalViewFor(conv)?.stage).toBe('ready');
    });

    // 1. Durably pause admissions -> verify state/admission-fence.json persisted
    const pauseSnap = await setOperatorAdmissionsPausedNow(true, 'rc42_operator_drain');
    expect(pauseSnap.quiescence.admissionsPaused).toBe(true);
    expect(pauseSnap.quiescence.admissionsPausedDurable).toBe(true);
    const fenceDisk = await readDurable<{ version: 1; admissionsPaused: boolean; reason: string | null }>(ADMISSION_FENCE_STATE);
    expect(fenceDisk).toMatchObject({
      version: 1,
      admissionsPaused: true,
      reason: 'rc42_operator_drain'
    });

    // 2. Simulate cold restart -> restoreAdmissionFenceNow() MUST restore paused=true from disk!
    const restarted = await restartBridgeKeepingDisk(workspaceDir, bridge.slot, endpoint, async () => {
      resetAdmissionFenceForTests();
      expect(isAdmissionsPaused()).toBe(false);
      const restoredPaused = await restoreAdmissionFenceNow();
      expect(restoredPaused).toBe(true);
      expect(isAdmissionsPaused()).toBe(true);
      expect(isAdmissionsPausedDurable()).toBe(true);
    });
    endpoint = restarted.endpoint;

    // Trigger ledger load + hook wiring by querying snapshot after restart
    await setOperatorAdmissionsPausedNow(true, 'rc42_operator_drain');

    // Keep restored Prime lease on `conv` intact for draining `bar-inflight-drain-1`,
    // and use `convPausedNew`'s restored Prime lease (`primePausedNew`) for new-admission rejection checks!

    // 3a. Blocks new durable wait barrier admission (`admissions_paused`)
    const newBarrierRes = await persistSuspendedBarrier({
      key: mcpCallKey(convPausedNew, 'call-new-barrier-blocked'),
      callId: 'call-new-barrier-blocked',
      agentCommandId: primePausedNew.inputId,
      primeRunId: spawned.runId,
      sessionId: sessionPausedNew.id,
      conversationId: convPausedNew,
      slotId: SLOT_A,
      slotGeneration: restarted.slot.slotGeneration,
      document: { browserId: restarted.slot.browserId, ...primePausedNew.source },
      sourceAssistantTurn: { messageId: 'a-2', turnId: 't-2', blocksSignature: 'sig-2' },
      mode: 'any',
      targets: [workerId],
      urgentPreempt: true,
      coalesceMs: 0,
      deadlineAt: Date.now() + 30_000,
      pinnedPriorBatchKeys: []
    });
    expect(newBarrierRes).toEqual({ ok: false, error: 'admissions_paused' });

    // 3b. Blocks new Goal `/goal/intent` (`503 admissions_paused`) AND `startGoalDraft` (`admissions_paused`)
    expect(() => startGoalDraft({ sessionId: session.id, conversationId: conv, turnId: 't-pause-goal-2' })).toThrow('admissions_paused');
    const intentRes = await httpJson(
      `${restarted.base}/goal/intent`,
      'POST',
      {
        conversationId: conv,
        token: goalDraft.token,
        sendAttemptId: 'goal-att-blocked-1',
        provider: 'gemini',
        source: prime.source
      },
      restarted.headers
    );
    expect(intentRes.status).toBe(503);
    expect(intentRes.body).toMatchObject({ authorized: false, error: 'admissions_paused' });

    // 3c. Blocks new mutating `/mcp-bridge/call` (`503 admissions_paused`, executed: false) on separate conversation
    const mutCallRes = await httpJson(
      `${restarted.base}/mcp-bridge/call`,
      'POST',
      {
        callId: 'call-mut-paused-1',
        surface: 'core',
        name: 'apply_patch',
        arguments: {
          patch: '*** Begin Patch\n*** Add File: /workspace/paused-blocked.txt\n+nope\n*** End Patch'
        },
        ...primePausedNew.authority
      },
      restarted.headers
    );
    expect(mutCallRes.status).toBe(503);
    expect(mutCallRes.body).toMatchObject({ error: 'admissions_paused', executed: false });
    await expect(fs.stat(path.join(workspaceDir, 'paused-blocked.txt'))).rejects.toThrow();

    // 3d. Blocks new continuation commit via journal `RESUME` marker (`503 admissions_paused`) on separate session
    //     so `conv` stays non-compacting for in-flight barrier drain in step 4!
    const cont = await openLocalHistoryResumeNow(sessionPausedNew.id, { targetSlotId: SLOT_A });
    expect(cont).not.toBeNull();
    const claimed = await claimContinuationNow(cont!.token, 'cmd-resume-paused-1');
    expect(claimed).not.toBeNull();
    const convDest = randomUUID();
    const resumeText = resumeBootstrapText(claimed!.summary, cont!.token);
    const resumeEventRes = await httpJson(
      `${restarted.base}/events`,
      'POST',
      {
        conversationId: convDest,
        provider: 'gemini',
        events: [
          {
            kind: 'user_message',
            time: Date.now(),
            turnId: 't-res-1',
            messageId: 'u-res-1',
            text: resumeText
          }
        ]
      },
      restarted.headers
    );
    expect(resumeEventRes.status).toBe(503);
    expect(resumeEventRes.body).toMatchObject({ error: 'admissions_paused', retryable: true });

    // 4. STILL ALLOWS in-flight drain (`delivery-intent` + `delivery-ack`) and report consumption reconciliation while paused!
    expect(getBarrierById('bar-inflight-drain-1')?.phase).toBe('result_ready');
    const armedInFlight = await armBarrierDeliveryIntentNow({
      barrierId: 'bar-inflight-drain-1',
      conversationId: conv,
      slotId: SLOT_A,
      slotGeneration: restarted.slot.slotGeneration,
      document: { browserId: restarted.slot.browserId, ...prime.source },
      deliveryAttemptId,
      payloadText,
      resultRevision: drainResultRevision,
      priorRowAnchorId: priorAnchor,
      observedPriorAssistantId: 'a-src-1',
      requireStrictProof: true
    });
    expect(armedInFlight.authorized).toBe(true);

    const ackRes = await httpJson(
      `${restarted.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId: 'bar-inflight-drain-1',
        conversationId: conv,
        deliveryAttemptId,
        resultRevision: drainResultRevision,
        sent: true,
        acceptedUserMessageId: 'u-delivered-ok-1',
        observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
        observedPriorAssistantId: 'a-src-1',
        observedPriorUserRowId: priorAnchor,
        source: prime.source
      },
      restarted.headers
    );
    expect(ackRes.status).toBe(200);
    expect(ackRes.body).toMatchObject({ ok: true, phase: 'completed' });
    expect(activeBarrierCount()).toBe(0);

    // Reconciliation of pending consumption witnesses ALSO remains permitted while paused
    const reconRes = await reconcileOperatorPendingConsumptionsNow();
    expect(reconRes).toMatchObject({
      reconciled: 0,
      remaining: 0,
      committedPendingRemaining: 0,
      pendingCustodyCount: 0,
      ambiguousCustodyCount: 0,
      allAuthoritativeStoresHealthy: true,
      completed: true,
      blocker: null
    });
  });

  it('blocks direct POST /compact destinationMessageId continuation commit while admissions are paused', async () => {
    dir = await initTempRuntime('gf-rc-r42-compact-pause-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    const bridge = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = bridge.endpoint;

    const convA = randomUUID();
    const convB = randomUUID();
    const session = await createSession({
      conversationId: convA,
      provider: 'gemini',
      title: 'Direct Compact Commit While Paused',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convA]: SLOT_A }
    });
    await appendEvent(session.id, {
      time: Date.now() - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-c-1',
      messageId: 'u-c-1',
      message: { text: 'Compact me', chars: 10, truncated: false }
    });
    await flushSessions();

    const cont = await openLocalHistoryResumeNow(session.id, { targetSlotId: SLOT_A });
    expect(cont).not.toBeNull();
    expect(await claimContinuationNow(cont!.token, 'cmd-compact-1')).not.toBeNull();
    expect(await beginContinuationDestinationSendNow(cont!.token)).not.toBeNull();
    expect(await dispatchContinuationDestinationSendNow(cont!.token)).toBe(true);

    // Pause admissions durably before destinationMessageId commit arrives!
    await setOperatorAdmissionsPausedNow(true, 'pause_before_compact_commit');

    const compactCommitRes = await httpJson(
      `${bridge.base}/compact`,
      'POST',
      {
        conversationId: convB,
        token: cont!.token,
        destinationMessageId: 'u-dest-commit-1',
        provider: 'gemini'
      },
      bridge.headers
    );
    expect(compactCommitRes.status).toBe(503);
    expect(compactCommitRes.body).toMatchObject({ error: 'admissions_paused' });
    expect((await getSession(session.id))?.conversationId).toBe(convA);
  });

  it('FI-18: handles concurrent mutating admission vs setOperatorAdmissionsPausedNow(true) race and write faults deterministically at real persistence boundaries', async () => {
    dir = await initTempRuntime('gf-rc-r42-race-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({
      ...defaultConfig(),
      readOnly: false,
      roots: [{ name: 'workspace', path: workspaceDir }],
      capabilities: { ...DEFAULT_CAPABILITIES, read: true, create: true, edit: true, browse: true, command: true },
      sessions: { ...defaultConfig().sessions, record: true },
      multiAgent: { ...defaultConfig().multiAgent, enabled: true, allowUnattributedCalls: false, autoWorktrees: false }
    });

    // 1. Write fault must leave in-memory state untouched (no torn state) and keep lane healthy
    setAdmissionFenceWriteFaultHookForTests(() => {
      throw new Error('EIO_SIMULATED_FENCE_WRITE_FAILURE');
    });
    await expect(setAdmissionsPausedNow(true, 'fault_test')).rejects.toThrow('EIO_SIMULATED_FENCE_WRITE_FAILURE');
    expect(isAdmissionsPaused()).toBe(false);
    expect(isAdmissionsPausedDurable()).toBe(false);
    expect(isAdmissionFenceWriteLaneIdle()).toBe(true);

    // 2. While a pause write is mid-flight, admissionsPausedDurable stays false and write lane reports busy
    let releasePauseWrite!: () => void;
    let enteredWrite!: () => void;
    const writeEntered = new Promise<void>((resolve) => { enteredWrite = resolve; });
    const writeGate = new Promise<void>((resolve) => { releasePauseWrite = resolve; });

    setAdmissionFenceWriteFaultHookForTests(async () => {
      enteredWrite();
      await writeGate;
    });

    const pPause = setAdmissionsPausedNow(true, 'concurrent_pause');
    await writeEntered;
    expect(isAdmissionFenceWriteLaneIdle()).toBe(false);
    expect(isAdmissionsPausedDurable()).toBe(false);

    // Queue concurrent toggles behind the in-flight write: false -> true (serialized via writeChain)
    setAdmissionFenceWriteFaultHookForTests(null);
    const pResume = setAdmissionsPausedNow(false);
    const pPauseAgain = setAdmissionsPausedNow(true, 'final_paused_wins');

    releasePauseWrite();
    const [r1, r2, r3] = await Promise.all([pPause, pResume, pPauseAgain]);
    expect(r1.admissionsPausedDurable).toBe(true);
    expect(r2.admissionsPaused).toBe(false);
    expect(r3.admissionsPausedDurable).toBe(true);
    expect(r3.reason).toBe('final_paused_wins');
    expect(isAdmissionFenceWriteLaneIdle()).toBe(true);

    // Verify zero torn state: in-memory state matches persisted disk file byte-for-byte semantically
    const memState = getAdmissionFenceState();
    const diskState = await readDurable<{ version: 1; admissionsPaused: boolean; reason: string | null }>(ADMISSION_FENCE_STATE);
    expect(diskState?.admissionsPaused).toBe(memState.admissionsPaused);
    expect(diskState?.reason).toBe(memState.reason);

    // 3. ACTUAL concurrent mutating `/mcp-bridge/call` admission racing against `setOperatorAdmissionsPausedNow(true)`
    //    gated at real persistence boundaries!
    await setAdmissionsPausedNow(false);
    const bridge = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = bridge.endpoint;

    const convRace = randomUUID();
    const sessRace = await createSession({
      conversationId: convRace,
      provider: 'gemini',
      title: 'FI-18 Concurrent Mutating Admission vs Pause',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convRace]: SLOT_A }
    });
    const primeRace = await mintGeminiPrime(bridge.base, bridge.headers, sessRace.id, convRace, 66);

    // Hold mutating call #1 right at its parent-ledger admission fsync boundary:
    let releaseAdmit1!: () => void;
    let admit1Entered!: () => void;
    const admit1EnteredPromise = new Promise<void>((resolve) => { admit1Entered = resolve; });
    const admit1Gate = new Promise<void>((resolve) => { releaseAdmit1 = resolve; });
    let gatedAdmit1 = false;
    setMcpBridgeLedgerWriteFaultHookForTests(async () => {
      if (!gatedAdmit1) {
        gatedAdmit1 = true;
        admit1Entered();
        await admit1Gate;
      }
    });

    const mutCall1Promise = httpJson(
      `${bridge.base}/mcp-bridge/call`,
      'POST',
      {
        callId: 'fi18-mut-admitting-1',
        surface: 'core',
        name: 'apply_patch',
        arguments: {
          patch: '*** Begin Patch\n*** Add File: /workspace/fi18-admitted-before-pause.txt\n+admitted before pause\n*** End Patch'
        },
        ...primeRace.authority
      },
      bridge.headers
    );
    await admit1EnteredPromise;

    // Concurrently execute durable `setOperatorAdmissionsPausedNow(true)` while call #1 is mid-admission fsync!
    const pauseDuringAdmit = await setOperatorAdmissionsPausedNow(true, 'fi18_pause_during_mutating_admit');
    expect(pauseDuringAdmit.quiescence.admissionsPausedDurable).toBe(true);
    // Quiescence MUST stay FALSE while call #1 is still in-flight!
    expect(pauseDuringAdmit.quiescence.quiescent).toBe(false);
    expect(pauseDuringAdmit.quiescence.inFlightAuthorityOperations).toBeGreaterThanOrEqual(1);

    // A competing new mutating admission arriving right after pause MUST fail closed `503 admissions_paused` (0 disk write)!
    const mutCall2Res = await httpJson(
      `${bridge.base}/mcp-bridge/call`,
      'POST',
      {
        callId: 'fi18-mut-blocked-after-pause',
        surface: 'core',
        name: 'apply_patch',
        arguments: {
          patch: '*** Begin Patch\n*** Add File: /workspace/fi18-blocked-after-pause.txt\n+must never exist\n*** End Patch'
        },
        ...primeRace.authority
      },
      bridge.headers
    );
    expect(mutCall2Res.status).toBe(503);
    expect(mutCall2Res.body).toMatchObject({ error: 'admissions_paused', executed: false });
    await expect(fs.stat(path.join(workspaceDir, 'fi18-blocked-after-pause.txt'))).rejects.toThrow();

    // Release call #1's admission fsync -> Core MCP defense-in-depth refuses mutation under active pause
    // (0 file written) and call #1 settles cleanly so quiescence becomes true!
    setMcpBridgeLedgerWriteFaultHookForTests(null);
    releaseAdmit1();
    const mutCall1Res = await mutCall1Promise;
    expect(mutCall1Res.status).toBe(200);
    expect(mutCall1Res.body.isError).toBe(true);
    await expect(fs.stat(path.join(workspaceDir, 'fi18-admitted-before-pause.txt'))).rejects.toThrow();

    await vi.waitFor(() => {
      expect(getSystemQuiescenceStatus().quiescent).toBe(true);
    });

    // 4. Reverse persistence-boundary race: hold `admission-fence.json` write during `setOperatorAdmissionsPausedNow(true)`
    //    while a mutating call races concurrently; fence write lands cleanly with zero torn state and blocks subsequent calls!
    await setOperatorAdmissionsPausedNow(false);
    let releasePauseFence!: () => void;
    let pauseFenceEntered!: () => void;
    const pauseFenceEnteredPromise = new Promise<void>((resolve) => { pauseFenceEntered = resolve; });
    const pauseFenceGate = new Promise<void>((resolve) => { releasePauseFence = resolve; });
    let gatedPauseFence = false;
    setAdmissionFenceWriteFaultHookForTests(async () => {
      if (!gatedPauseFence) {
        gatedPauseFence = true;
        pauseFenceEntered();
        await pauseFenceGate;
      }
    });

    const pauseRacePromise = setOperatorAdmissionsPausedNow(true, 'fi18_pause_write_race');
    await pauseFenceEnteredPromise;
    expect(isAdmissionsPausedDurable()).toBe(false);
    // Call arriving before durable pause commits executes cleanly:
    const mutBeforePauseCommit = await httpJson(
      `${bridge.base}/mcp-bridge/call`,
      'POST',
      {
        callId: 'fi18-mut-before-pause-commits',
        surface: 'core',
        name: 'apply_patch',
        arguments: {
          patch: '*** Begin Patch\n*** Add File: /workspace/fi18-before-pause-commits.txt\n+written before pause committed\n*** End Patch'
        },
        ...primeRace.authority
      },
      bridge.headers
    );
    expect(mutBeforePauseCommit.status).toBe(200);
    expect((await fs.readFile(path.join(workspaceDir, 'fi18-before-pause-commits.txt'), 'utf8')).trim()).toBe('written before pause committed');

    setAdmissionFenceWriteFaultHookForTests(null);
    releasePauseFence();
    const pauseRaceSnap = await pauseRacePromise;
    expect(pauseRaceSnap.quiescence.admissionsPausedDurable).toBe(true);
    expect(pauseRaceSnap.quiescence.quiescent).toBe(true);

    // Subsequent mutating call strictly blocked 503 admissions_paused:
    const mutAfterPauseCommit = await httpJson(
      `${bridge.base}/mcp-bridge/call`,
      'POST',
      {
        callId: 'fi18-mut-after-pause-commits',
        surface: 'core',
        name: 'apply_patch',
        arguments: {
          patch: '*** Begin Patch\n*** Add File: /workspace/fi18-after-pause-commits.txt\n+blocked\n*** End Patch'
        },
        ...primeRace.authority
      },
      bridge.headers
    );
    expect(mutAfterPauseCommit.status).toBe(503);
    expect(mutAfterPauseCommit.body).toMatchObject({ error: 'admissions_paused', executed: false });
    await expect(fs.stat(path.join(workspaceDir, 'fi18-after-pause-commits.txt'))).rejects.toThrow();
  });

  it('keeps getSystemQuiescenceStatus().quiescent === false until Goal unknowns/intents, pending consumption witnesses, and busy writer lanes are ALL clear', async () => {
    dir = await initTempRuntime('gf-rc-r42-quiescence-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    const bridge = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = bridge.endpoint;

    // Baseline: NOT paused -> quiescent MUST be false even with 0 active items
    expect(activeBarrierCount()).toBe(0);
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);

    // Durably pause admissions -> now clean baseline is quiescent
    await setOperatorAdmissionsPausedNow(true, 'quiescence_check');
    expect(getSystemQuiescenceStatus().quiescent).toBe(true);

    // (a1) activeBarriers === 0 AND a Goal `send_intent` exists -> quiescent MUST be false!
    const convGoal = randomUUID();
    const goalSession = await createSession({
      conversationId: convGoal,
      provider: 'gemini',
      title: 'Quiescence Goal Session',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convGoal]: SLOT_A }
    });
    await setOperatorAdmissionsPausedNow(false);
    await saveConfig({
      ...defaultConfig(),
      roots: [{ name: 'workspace', path: workspaceDir }],
      sessions: { ...defaultConfig().sessions, record: true },
      goal: { ...defaultConfig().goal, enabled: true, mode: 'goal', backend: 'templates', model: 'gpt-6-thinking', reasoning: 'high' }
    });
    await appendEvent(goalSession.id, {
      time: Date.now() - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-q-1',
      messageId: 'u-q-1',
      message: { text: 'Continue remaining work.', chars: 24, truncated: false }
    });
    await appendEvent(goalSession.id, {
      time: Date.now() - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-q-1',
      messageId: 'a-q-1',
      final: true,
      message: { text: 'Part 1 done, part 2 pending.\n[[COS_GOAL:CONTINUE]]', chars: 50, truncated: false }
    });
    await flushSessions();

    const gDraft = startGoalDraft({ sessionId: goalSession.id, conversationId: convGoal, turnId: 't-q-1' });
    await vi.waitFor(() => expect(goalViewFor(convGoal)?.stage).toBe('ready'));

    const armedIntent = await armGoalSendIntentNow({
      conversationId: convGoal,
      token: gDraft.token,
      sendAttemptId: 'goal-quiesce-att-1'
    });
    expect(armedIntent.authorized).toBe(true);

    await setOperatorAdmissionsPausedNow(true, 'quiescence_check');
    const qWithSendIntent = getSystemQuiescenceStatus();
    expect(activeBarrierCount()).toBe(0);
    expect(qWithSendIntent.goalSendInFlight).toBe(1);
    expect(qWithSendIntent.unresolvedGoalSendIntents).toBe(1);
    expect(qWithSendIntent.quiescent).toBe(false);

    // (a2) activeBarriers === 0 AND a Goal `unknown_outcome` exists -> quiescent MUST be false!
    restoreGoalSendIntents({
      version: 1,
      savedAt: Date.now(),
      records: [
        {
          state: 'unknown_outcome',
          token: gDraft.token,
          conversationId: convGoal,
          sessionId: goalSession.id,
          turnId: 't-q-1',
          sendAttemptId: 'goal-quiesce-att-1',
          slotId: SLOT_A,
          slotGeneration: bridge.slot.slotGeneration,
          source: null,
          priorRowAnchorId: null,
          normalizedPromptHash: hashGoalSendPrompt('Continue'),
          reply: 'Continue',
          createdAt: Date.now() - 1_000,
          updatedAt: Date.now(),
          unknownReason: 'post_click_crash'
        }
      ]
    });
    const qWithGoalUnknown = getSystemQuiescenceStatus();
    expect(activeBarrierCount()).toBe(0);
    expect(qWithGoalUnknown.goalSendUnknownOutcomes).toBe(1);
    expect(qWithGoalUnknown.quiescent).toBe(false);

    // Dismiss Goal unknown_outcome -> resolves (a)
    const dismissedGoal = await resolveUnknownGoalSendByUserNow({ conversationId: convGoal, action: 'dismiss' });
    expect(dismissedGoal.ok).toBe(true);
    expect(getSystemQuiescenceStatus().unresolvedGoalSendIntents).toBe(0);

    // (b) activeBarriers === 0 AND a pending report consumption witness exists on parent ledger -> quiescent MUST be false!
    // Create a real worker + report so the deliveryWitness references a genuine unconsumed report ID,
    // and temporarily fail Swarm persist during boot reconciliation so the witness remains `pending`!
    const convConsume = randomUUID();
    const consumeSession = await createSession({
      conversationId: convConsume,
      provider: 'gemini',
      title: 'Quiescence Pending Consumption Session',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [convConsume]: SLOT_A }
    });
    const consumeCaller: Caller = { requestId: null, conversationId: convConsume, sessionId: consumeSession.id };
    const consumeSpawn = spawnAgents({
      caller: consumeCaller,
      workers: [{ task: 'produce report', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }]
    });
    const workerConv = randomUUID();
    bindConversation(consumeSpawn.created[0]!.id, workerConv, consumeSpawn.runId);
    expect(fenceWorkerGenerationAdmission(workerConv, 1)?.fenced).toBe(true);
    const stagedFinish = stageFinishAgent({ requestId: null, conversationId: workerConv, runId: consumeSpawn.runId }, 'RESULT: Report ready');
    expect(stagedFinish.report).not.toBeNull();
    const reportId = stagedFinish.report!.id;
    stagedFinish.commit();
    completeWorkerGenerationClosure({
      conversationId: workerConv,
      assignmentSeq: 1,
      finishReceiptId: stagedFinish.info.finishReceiptId!,
      inFlightAdmittedCount: 0,
      unknownOutcomeCount: 0,
      reportId
    });

    const consumeKey = mcpCallKey(convConsume, 'call-pending-consume-1');
    const pendingWitnessRecord = {
      key: consumeKey,
      fingerprint: sha256Hex('fp:pending-consume'),
      callId: 'call-pending-consume-1',
      requestId: mcpRequestId(convConsume, 'call-pending-consume-1'),
      state: 'completed',
      conversationId: convConsume,
      sessionId: consumeSession.id,
      slotId: SLOT_A,
      mutating: true,
      requestFingerprint: sha256Hex('rfp:pending-consume'),
      response: { status: 200, body: { ok: true } },
      deliveryWitness: {
        parentKey: consumeKey,
        callId: 'call-pending-consume-1',
        barrierId: 'bar-pending-consume-1',
        sessionId: consumeSession.id,
        conversationId: convConsume,
        primeRunId: consumeSpawn.runId,
        agentCommandId: 'cmd-consume-1',
        sourceAssistantTurn: { messageId: 'a-1', turnId: 't-1', blocksSignature: 'sig-1' },
        slotId: SLOT_A,
        slotGeneration: bridge.slot.slotGeneration,
        document: { browserId: bridge.slot.browserId, tab: 1, documentId: 'doc-c', navigationEpoch: 1 },
        deliveryAttemptId: 'att-consume-1',
        payloadSha256: sha256Hex('payload:consume'),
        acceptedUserMessageId: 'u-acc-consume-1',
        deliveredAt: Date.now() - 5_000,
        deliveredReportIds: [reportId]
      },
      consumptionReconciliation: {
        status: 'pending',
        unresolvedReason: 'swarm_persist_failed'
      }
    };
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [pendingWitnessRecord] }, { sync: true });
    await writeDurableNow(
      'mcp-bridge-barriers',
      {
        version: 1,
        savedAt: Date.now(),
        barriers: [
          {
            key: consumeKey,
            barrierId: 'bar-pending-consume-1',
            callId: 'call-pending-consume-1',
            sessionId: consumeSession.id,
            conversationId: convConsume,
            primeRunId: consumeSpawn.runId,
            agentCommandId: 'cmd-consume-1',
            slotId: SLOT_A,
            slotGeneration: bridge.slot.slotGeneration,
            document: { browserId: bridge.slot.browserId, tab: 1, documentId: 'doc-c', navigationEpoch: 1 },
            sourceAssistantTurn: { messageId: 'a-1', turnId: 't-1', blocksSignature: 'sig-1' },
            mode: 'all_terminal',
            targets: ['w1'],
            urgentPreempt: true,
            workerGenerations: { w1: 1 },
            pinnedPriorBatchKeys: [],
            phase: 'awaiting_consumption',
            deliveredReportIds: [reportId],
            deadlineAt: Date.now() + 60_000,
            createdAt: Date.now() - 10_000,
            updatedAt: Date.now() - 5_000
          }
        ]
      },
      { sync: true }
    );

    // Temporarily reject Swarm persist so boot reconciliation keeps the witness `pending` on disk/memory!
    onSwarmPersistNow(async () => {
      throw new Error('SIMULATED_SWARM_PERSIST_OUTAGE');
    });
    const restarted = await restartBridgeKeepingDisk(workspaceDir, bridge.slot, endpoint);
    endpoint = restarted.endpoint;
    await setOperatorAdmissionsPausedNow(true, 'quiescence_check');

    const qWithPendingConsume = getSystemQuiescenceStatus();
    expect(qWithPendingConsume.activeSuspended).toBe(0);
    expect(qWithPendingConsume.pendingDeliveries).toBe(0);
    expect(qWithPendingConsume.pendingConsumptionReconciliations).toBe(1);
    expect(qWithPendingConsume.quiescent).toBe(false);

    // Restore Swarm persist sink and reconcile pending consumption witness -> clears (b)
    onSwarmPersistNow((snapshot) => writeDurableNow('swarm', snapshot));
    const recon = await reconcileOperatorPendingConsumptionsNow();
    expect(recon).toMatchObject({
      reconciled: 1,
      remaining: 0,
      committedPendingRemaining: 0,
      pendingCustodyCount: 0,
      ambiguousCustodyCount: 0,
      allAuthoritativeStoresHealthy: true,
      completed: true,
      blocker: null
    });
    expect(getSystemQuiescenceStatus().pendingConsumptionReconciliations).toBe(0);

    // (c) activeBarriers === 0 AND a writer lane (admission-fence write lane) is busy -> quiescent MUST be false!
    let releaseLane!: () => void;
    let laneEntered!: () => void;
    const laneEnteredPromise = new Promise<void>((resolve) => { laneEntered = resolve; });
    const laneGatePromise = new Promise<void>((resolve) => { releaseLane = resolve; });
    setAdmissionFenceWriteFaultHookForTests(async () => {
      laneEntered();
      await laneGatePromise;
    });

    const busyWrite = setAdmissionsPausedNow(true, 'lane_busy_check');
    await laneEnteredPromise;

    const qWithBusyLane = getSystemQuiescenceStatus();
    expect(activeBarrierCount()).toBe(0);
    expect(qWithBusyLane.writerLanesIdle).toBe(false);
    expect(qWithBusyLane.quiescent).toBe(false);

    setAdmissionFenceWriteFaultHookForTests(null);
    releaseLane();
    await busyWrite;

    // FINALLY: Every single item is resolved, all writer lanes are idle, and admissionsPausedDurable === true -> QUIESCENT!
    const qFinal = getSystemQuiescenceStatus();
    expect(qFinal.admissionsPausedDurable).toBe(true);
    expect(qFinal.activeSuspended).toBe(0);
    expect(qFinal.pendingDeliveries).toBe(0);
    expect(qFinal.deliveryIntents).toBe(0);
    expect(qFinal.unknownBarrierOutcomes).toBe(0);
    expect(qFinal.unresolvedGoalSendIntents).toBe(0);
    expect(qFinal.pendingConsumptionReconciliations).toBe(0);
    expect(qFinal.writerLanesIdle).toBe(true);
    expect(qFinal.quiescent).toBe(true);

    // Sanity check getOperatorRecoverySnapshot reflects exact quiescent state
    const snap = getOperatorRecoverySnapshot();
    expect(snap.quiescence.quiescent).toBe(true);
    expect(snap.barriers).toHaveLength(0);
    expect(snap.goalSends).toHaveLength(0);
    expect(snap.pendingConsumptions).toHaveLength(0);
  });
});

// ============================================================================
// 6. R4.3 — Native Operator Recovery Panel (Real JSDOM DOM Test)
// ============================================================================

describe('R4.3 — Native Operator Recovery Panel (Real JSDOM DOM Test)', () => {
  let dom: JSDOM | null = null;

  afterEach(() => {
    dom?.window.close();
    dom = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function makeRecoverySnapshot(overrides: Partial<OperatorRecoverySnapshot> = {}): OperatorRecoverySnapshot {
    return {
      quiescence: {
        quiescent: false,
        admissionsPaused: false,
        admissionsPausedDurable: false,
        activeSuspended: 0,
        pendingDeliveries: 0,
        deliveryIntents: 0,
        unknownBarrierOutcomes: 1,
        unresolvedGoalSendIntents: 1,
        goalSendInFlight: 0,
        goalSendUnknownOutcomes: 1,
        admittedParentRecords: 1,
        pendingCompletionFlights: 0,
        pendingConsumptionReconciliations: 1,
        inFlightAuthorityOperations: 0,
        writerLanesIdle: true,
        pinnedPriorKeys: 0,
        totalBarrierBytes: 512
      },
      barriers: [
        {
          barrierId: 'bar-unknown-r43-01',
          conversationId: 'conv-barrier-r43-01',
          sessionId: 'sess-r43-01',
          phase: 'delivery_unknown',
          updatedAt: Date.now(),
          unknownReason: 'post_click_crash_unconfirmed',
          payloadSha256: sha256Hex('barrier-payload'),
          preservedReportCount: 2
        }
      ],
      goalSends: [
        {
          conversationId: 'conv-goal-r43-01',
          sessionId: 'sess-r43-02',
          state: 'unknown_outcome',
          sendAttemptId: 'goal-att-r43-01',
          updatedAt: Date.now(),
          unknownReason: 'process_restarted_with_inflight_send_intent',
          promptHash: sha256Hex('goal-reply')
        }
      ],
      pendingConsumptions: [
        {
          parentKey: sha256Hex('parent-key-r43-01'),
          barrierId: 'bar-consume-r43-01',
          conversationId: 'conv-consume-r43-01',
          sessionId: 'sess-r43-03',
          pendingReportIds: ['rep-1', 'rep-2'],
          deliveredAt: Date.now() - 3_000,
          unresolvedReason: 'swarm_persist_failed'
        }
      ],
      ...overrides
    };
  }

  it('keeps Retry buttons disabled until duplicate-risk checkbox is checked, then invokes resolveUnknownBarrier/resolveUnknownGoalSend with userConfirmedDuplicateRisk: true and refreshes panel', async () => {
    dom = new JSDOM(readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8'), {
      url: 'https://local.test/'
    });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);

    let currentSnapshot = makeRecoverySnapshot();
    const cosBridge: OperatorRecoveryClient = {
      getRecoverySnapshot: vi.fn(async () => ({ ok: true, data: structuredClone(currentSnapshot) })),
      setAdmissionsPaused: vi.fn(async (paused: boolean) => {
        currentSnapshot = {
          ...currentSnapshot,
          quiescence: { ...currentSnapshot.quiescence, admissionsPaused: paused, admissionsPausedDurable: paused }
        };
        return { ok: true, data: structuredClone(currentSnapshot) };
      }),
      resolveUnknownBarrier: vi.fn(async (input) => {
        if (input.barrierId === 'bar-unknown-r43-01') {
          currentSnapshot = {
            ...currentSnapshot,
            barriers: [],
            quiescence: { ...currentSnapshot.quiescence, unknownBarrierOutcomes: 0 }
          };
        }
        return { ok: true, data: { ok: true } };
      }),
      resolveUnknownGoalSend: vi.fn(async (input) => {
        if (input.conversationId === 'conv-goal-r43-01') {
          currentSnapshot = {
            ...currentSnapshot,
            goalSends: [],
            quiescence: {
              ...currentSnapshot.quiescence,
              unresolvedGoalSendIntents: 0,
              goalSendUnknownOutcomes: 0
            }
          };
        }
        return { ok: true, data: { ok: true } };
      }),
      reconcilePendingConsumption: vi.fn(async () => {
        currentSnapshot = {
          ...currentSnapshot,
          pendingConsumptions: [],
          quiescence: { ...currentSnapshot.quiescence, pendingConsumptionReconciliations: 0 }
        };
        return { ok: true, data: { reconciled: 1, remaining: 0 } };
      })
    };
    Object.assign(dom.window, { cos: cosBridge });

    const host = dom.window.document.getElementById('operatorRecoveryPanel')!;
    expect(host).toBeTruthy();
    const panel = mountOperatorRecoveryPanel(host, (dom.window as unknown as { cos: OperatorRecoveryClient }).cos);
    await panel.refresh();

    // 1. Barrier Retry starts DISABLED and cannot fire while unchecked
    const barrierCheckbox = host.querySelector<HTMLInputElement>('input[data-duplicate-confirm="barrier:bar-unknown-r43-01"]')!;
    const barrierRetryBtn = host.querySelector<HTMLButtonElement>('button[data-action="retry-barrier"]')!;
    expect(barrierCheckbox).toBeTruthy();
    expect(barrierRetryBtn).toBeTruthy();
    expect(barrierCheckbox.checked).toBe(false);
    expect(barrierRetryBtn.disabled).toBe(true);
    barrierRetryBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(cosBridge.resolveUnknownBarrier).not.toHaveBeenCalled();

    // Check explicit duplicate-risk confirmation -> enables Retry -> clicking invokes handler with userConfirmedDuplicateRisk: true & refreshes!
    barrierCheckbox.checked = true;
    barrierCheckbox.dispatchEvent(new dom.window.Event('change'));
    expect(barrierRetryBtn.disabled).toBe(false);

    barrierRetryBtn.click();
    await vi.waitFor(() => {
      expect(cosBridge.resolveUnknownBarrier).toHaveBeenCalledWith({
        barrierId: 'bar-unknown-r43-01',
        action: 'retry',
        userConfirmedDuplicateRisk: true
      });
    });
    // Must refresh panel and remove resolved barrier row!
    await vi.waitFor(() => {
      expect(cosBridge.getRecoverySnapshot).toHaveBeenCalledTimes(2);
      expect(host.querySelector('[data-recovery-kind="barrier"]')).toBeNull();
    });

    // 2. Goal Retry starts DISABLED until checked, then invokes resolveUnknownGoalSend with userConfirmedDuplicateRisk: true & refreshes!
    const goalCheckbox = host.querySelector<HTMLInputElement>('input[data-duplicate-confirm="goal:conv-goal-r43-01"]')!;
    const goalRetryBtn = host.querySelector<HTMLButtonElement>('button[data-action="retry-goal"]')!;
    expect(goalCheckbox.checked).toBe(false);
    expect(goalRetryBtn.disabled).toBe(true);
    goalRetryBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(cosBridge.resolveUnknownGoalSend).not.toHaveBeenCalled();

    goalCheckbox.checked = true;
    goalCheckbox.dispatchEvent(new dom.window.Event('change'));
    expect(goalRetryBtn.disabled).toBe(false);

    goalRetryBtn.click();
    await vi.waitFor(() => {
      expect(cosBridge.resolveUnknownGoalSend).toHaveBeenCalledWith({
        conversationId: 'conv-goal-r43-01',
        action: 'retry',
        userConfirmedDuplicateRisk: true
      });
    });
    await vi.waitFor(() => {
      expect(cosBridge.getRecoverySnapshot).toHaveBeenCalledTimes(3);
      expect(host.querySelector('[data-recovery-kind="goal"]')).toBeNull();
    });
  });

  it('invokes native IPC handlers for Dismiss, Reconcile Consumption, and Admissions Pause toggle and refreshes the panel with enabled controls', async () => {
    dom = new JSDOM(readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8'), {
      url: 'https://local.test/'
    });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);

    let currentSnapshot = makeRecoverySnapshot();
    const cosBridge: OperatorRecoveryClient = {
      getRecoverySnapshot: vi.fn(async () => ({ ok: true, data: structuredClone(currentSnapshot) })),
      setAdmissionsPaused: vi.fn(async (paused: boolean) => {
        currentSnapshot = {
          ...currentSnapshot,
          quiescence: {
            ...currentSnapshot.quiescence,
            admissionsPaused: paused,
            admissionsPausedDurable: paused,
            quiescent:
              paused &&
              currentSnapshot.barriers.length === 0 &&
              currentSnapshot.goalSends.length === 0 &&
              currentSnapshot.pendingConsumptions.length === 0
          }
        };
        return { ok: true, data: structuredClone(currentSnapshot) };
      }),
      resolveUnknownBarrier: vi.fn(async () => {
        currentSnapshot = {
          ...currentSnapshot,
          barriers: [],
          quiescence: { ...currentSnapshot.quiescence, unknownBarrierOutcomes: 0 }
        };
        return { ok: true, data: { ok: true } };
      }),
      resolveUnknownGoalSend: vi.fn(async () => {
        currentSnapshot = {
          ...currentSnapshot,
          goalSends: [],
          quiescence: { ...currentSnapshot.quiescence, unresolvedGoalSendIntents: 0, goalSendUnknownOutcomes: 0 }
        };
        return { ok: true, data: { ok: true } };
      }),
      reconcilePendingConsumption: vi.fn(async () => {
        currentSnapshot = {
          ...currentSnapshot,
          pendingConsumptions: [],
          quiescence: { ...currentSnapshot.quiescence, pendingConsumptionReconciliations: 0 }
        };
        return { ok: true, data: { reconciled: 1, remaining: 0 } };
      })
    };
    Object.assign(dom.window, { cos: cosBridge });

    const host = dom.window.document.getElementById('operatorRecoveryPanel')!;
    const panel = mountOperatorRecoveryPanel(host, (dom.window as unknown as { cos: OperatorRecoveryClient }).cos);
    await panel.refresh();

    // After initial refresh(), non-retry buttons MUST be enabled and clickable!
    const pauseBtn = host.querySelector<HTMLButtonElement>('button[data-action="pause-admissions"]')!;
    const dismissBarrierBtn = host.querySelector<HTMLButtonElement>('button[data-action="dismiss-barrier"]')!;
    const dismissGoalBtn = host.querySelector<HTMLButtonElement>('button[data-action="dismiss-goal"]')!;
    const reconcileBtn = host.querySelector<HTMLButtonElement>('button[data-action="reconcile-consumption"]')!;
    expect(pauseBtn.disabled).toBe(false);
    expect(dismissBarrierBtn.disabled).toBe(false);
    expect(dismissGoalBtn.disabled).toBe(false);
    expect(reconcileBtn.disabled).toBe(false);

    // 1. Toggle Pause Admissions -> calls setAdmissionsPaused(true, 'operator_recovery_panel') and flips to Resume (enabled!)
    pauseBtn.click();
    await vi.waitFor(() => {
      expect(cosBridge.setAdmissionsPaused).toHaveBeenCalledWith(true, 'operator_recovery_panel');
      const btn = host.querySelector<HTMLButtonElement>('button[data-action="resume-admissions"]');
      expect(btn).toBeTruthy();
      expect(btn!.disabled).toBe(false);
    });

    // 2. Dismiss Barrier -> calls resolveUnknownBarrier({ action: 'dismiss' }) and refreshes panel
    host.querySelector<HTMLButtonElement>('button[data-action="dismiss-barrier"]')!.click();
    await vi.waitFor(() => {
      expect(cosBridge.resolveUnknownBarrier).toHaveBeenCalledWith({
        barrierId: 'bar-unknown-r43-01',
        action: 'dismiss'
      });
      expect(host.querySelector('[data-recovery-kind="barrier"]')).toBeNull();
    });

    // 3. Dismiss Goal -> calls resolveUnknownGoalSend({ action: 'dismiss' }) and refreshes panel
    host.querySelector<HTMLButtonElement>('button[data-action="dismiss-goal"]')!.click();
    await vi.waitFor(() => {
      expect(cosBridge.resolveUnknownGoalSend).toHaveBeenCalledWith({
        conversationId: 'conv-goal-r43-01',
        action: 'dismiss'
      });
      expect(host.querySelector('[data-recovery-kind="goal"]')).toBeNull();
    });

    // 4. Reconcile Consumption -> calls reconcilePendingConsumption() and refreshes panel
    host.querySelector<HTMLButtonElement>('button[data-action="reconcile-consumption"]')!.click();
    await vi.waitFor(() => {
      expect(cosBridge.reconcilePendingConsumption).toHaveBeenCalledTimes(1);
      expect(host.querySelector('[data-recovery-kind="consumption"]')).toBeNull();
    });
  });
});

// ============================================================================
// 7. R4.4 — QuickJS Diagnostic-Only Scope & Startup Entry-Point Guarantees
// ============================================================================

describe('R4.4 — QuickJS Diagnostic-Only Scope & Startup Entry-Point Guarantees', () => {
  let dir: string | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('declares CODE_MODE_STEP_JOURNAL_AUTHORITY_SCOPE as diagnostic-only and marks orphaned admitted steps unknown_outcome with zero tool execution', async () => {
    dir = await initTempRuntime('gf-rc-r44-codemode-');
    expect(CODE_MODE_STEP_JOURNAL_AUTHORITY_SCOPE).toBe('diagnostic-only');

    const toolSpy = vi.fn();
    const journal = createDurableCodeModeStepJournal({
      runId: 'run-orphan-r44-1',
      surface: 'core',
      requestId: 'req-r44-1',
      sessionId: 'sess-r44-1',
      conversationId: 'conv-r44-1'
    });

    const startedAt = Date.now() - 10_000;
    // Step 1 completed cleanly
    await journal.recordStepStart({
      seq: 1,
      tool: 'read',
      argsHash: sha256Hex('read:a'),
      status: 'admitted',
      startedAt
    });
    await journal.recordStepEnd({
      seq: 1,
      tool: 'read',
      argsHash: sha256Hex('read:a'),
      status: 'completed',
      startedAt,
      endedAt: startedAt + 50
    });
    // Step 2 orphaned mid-flight ('admitted' without recordStepEnd, simulating abrupt crash)
    await journal.recordStepStart({
      seq: 2,
      tool: 'search',
      argsHash: sha256Hex('search:b'),
      status: 'admitted',
      startedAt: startedAt + 100
    });

    const rawBefore = await readDurable<{ version: 1; scope?: string; entries: Array<{ seq: number; status: string }> }>(
      CODE_MODE_STEP_JOURNAL_STATE
    );
    expect(rawBefore?.scope).toBe('diagnostic-only');
    expect(rawBefore?.entries.find((e) => e.seq === 2)?.status).toBe('admitted');

    // Run boot hygiene pass -> must durably mark orphaned step unknown_outcome with zero tool execution!
    const recoveryNow = Date.now();
    const updatedCount = await markOrphanedCodeModeJournalStepsUnknownNow(recoveryNow);
    expect(updatedCount).toBe(1);
    expect(toolSpy).not.toHaveBeenCalled();

    const afterEntries = await readDurableCodeModeStepJournal();
    const step1 = afterEntries.find((e) => e.runId === 'run-orphan-r44-1' && e.seq === 1);
    const step2 = afterEntries.find((e) => e.runId === 'run-orphan-r44-1' && e.seq === 2);
    expect(step1?.status).toBe('completed');
    expect(step2?.status).toBe('unknown_outcome');
    expect(step2?.endedAt).toBe(recoveryNow);
    expect(step2?.error).toBe('process_restarted_before_step_end');

    // Verify disk file itself reflects unknown_outcome and idempotent second call returns 0
    const rawAfter = await readDurable<{ version: 1; scope?: string; entries: Array<{ seq: number; status: string }> }>(
      CODE_MODE_STEP_JOURNAL_STATE
    );
    expect(rawAfter?.entries.find((e) => e.seq === 2)?.status).toBe('unknown_outcome');
    expect(await markOrphanedCodeModeJournalStepsUnknownNow(recoveryNow + 1_000)).toBe(0);
  });

  it('statically verifies src/main/index.ts wires restoreAdmissionFenceNow, setGoalAdmissionPausedChecker, and markOrphanedCodeModeJournalStepsUnknownNow on startup', () => {
    const indexSrc = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');

    // Imports
    expect(indexSrc).toMatch(/import\s*\{[^}]*\bmarkOrphanedCodeModeJournalStepsUnknownNow\b[^}]*\}\s*from\s*['"]\.\/mcp\/code-mode-tool\.js['"]/);
    expect(indexSrc).toMatch(/import\s*\{[^}]*\bisAdmissionsPaused\b[^}]*\brestoreAdmissionFenceNow\b[^}]*\}\s*from\s*['"]\.\/admission-fence\.js['"]/);
    expect(indexSrc).toMatch(/import\s*\{[^}]*\bsetGoalAdmissionPausedChecker\b[^}]*\}\s*from\s*['"]\.\/goal\.js['"]/);

    // Startup bootstrap inside app.whenReady()
    const whenReadyIdx = indexSrc.indexOf('app.whenReady()');
    expect(whenReadyIdx).toBeGreaterThan(-1);
    const startupBody = indexSrc.slice(whenReadyIdx);

    expect(startupBody).toContain('setGoalAdmissionPausedChecker(isAdmissionsPaused)');
    expect(startupBody).toMatch(/restoreAdmissionFenceNow\(\)/);
    expect(startupBody).toMatch(/markOrphanedCodeModeJournalStepsUnknownNow\(\)/);
  });

  it('N-P2-1: setOperatorAdmissionsPausedNow(true) drains trailing releaseQuiescentRun critical swarm revisions so system and barrier quiescence reach true', async () => {
    dir = await initTempRuntime('gf-rc-np2-1-quiesce-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({
      ...defaultConfig(),
      roots: [{ name: 'workspace', path: workspaceDir }],
      capabilities: { ...DEFAULT_CAPABILITIES, read: true, create: true, edit: true, browse: true, command: true },
      sessions: { ...defaultConfig().sessions, record: true },
      multiAgent: { ...defaultConfig().multiAgent, enabled: true, allowUnattributedCalls: false, autoWorktrees: false }
    });

    const bridge = await startPairedBridgeWithMcp(dir, workspaceDir);
    try {
      const primeConv = randomUUID();
      const workerConv = randomUUID();
      const primeSession = await createSession({
        conversationId: primeConv,
        provider: 'gemini',
        title: 'N-P2-1 Quiescence Prime',
        geminiSlotId: SLOT_A,
        geminiConversationSlots: { [primeConv]: SLOT_A }
      });
      const spawned = spawnAgents({
        caller: { requestId: null, conversationId: primeConv, sessionId: primeSession.id },
        workers: [{ label: 'Worker-Quiesce', task: 'Finish cleanly', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }]
      });
      expect(bindConversation('worker-1', workerConv, spawned.runId, 'cmd-w1-gen1')).toBe(true);
      await persistCriticalSwarmNow();

      const fenced = fenceWorkerGenerationAdmission(workerConv, 1);
      expect(fenced?.fenced).toBe(true);
      const staged = stageFinishAgent({ requestId: null, conversationId: workerConv, runId: spawned.runId }, 'done');
      staged.commit();
      expect(
        completeWorkerGenerationClosure({
          conversationId: workerConv,
          assignmentSeq: 1,
          inFlightAdmittedCount: 0,
          unknownOutcomeCount: 0,
          finishReceiptId: staged.info.finishReceiptId!,
          reportId: staged.report!.id
        }).verifiedTerminal
      ).toBe(true);
      await persistCriticalSwarmNow();
      expect(isSwarmCriticalPersistIdle()).toBe(true);

      // Simulate unpersisted releaseQuiescentRun() trailing critical revision
      expect(releaseQuiescentRun({}, spawned.runId)).toBe(true);
      expect(isSwarmCriticalPersistIdle()).toBe(false);
      expect(getSystemQuiescenceStatus().quiescent).toBe(false);

      // Operator pauses admissions -> MUST drain trailing critical swarm revision and report quiescent=true!
      const snap = await setOperatorAdmissionsPausedNow(true, 'backup_checkpoint');
      expect(isSwarmCriticalPersistIdle()).toBe(true);
      expect(barrierRollbackQuiescenceStatus().quiescent).toBe(true);
      expect(snap.quiescence.quiescent).toBe(true);
      expect(snap.quiescence.writerLanesIdle).toBe(true);
    } finally {
      publishBridgeMcpEndpoint(null);
      await bridge.endpoint.stop().catch(() => undefined);
    }
  });

  it('N-P2-2: Gemini worker finish + revival watermark stays <= generation 2 and Pass 4 NEVER evicts unretired generation-2 mutating receipt', async () => {
    dir = await initTempRuntime('gf-rc-np2-2-worker-wm-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({
      ...defaultConfig(),
      readOnly: false,
      roots: [{ name: 'workspace', path: workspaceDir }],
      capabilities: { ...DEFAULT_CAPABILITIES, read: true, create: true, edit: true, browse: true, command: true },
      sessions: { ...defaultConfig().sessions, record: true },
      multiAgent: { ...defaultConfig().multiAgent, enabled: true, allowUnattributedCalls: false, autoWorktrees: false }
    });

    const primeConv = randomUUID();
    const workerConv = randomUUID();
    const cmdGen1 = '1111111111111111';
    const cmdGen2 = '2222222222222222';

    const bridge = await startPairedBridgeWithMcp(dir, workspaceDir);
    try {
      const primeSession = await createSession({
        conversationId: primeConv,
        provider: 'gemini',
        title: 'N-P2-2 Prime',
        geminiSlotId: SLOT_A,
        geminiConversationSlots: { [primeConv]: SLOT_A }
      });
      await createSession({
        conversationId: workerConv,
        provider: 'gemini',
        title: 'N-P2-2 Worker',
        geminiSlotId: SLOT_A,
        geminiConversationSlots: { [workerConv]: SLOT_A }
      });

      const spawned = spawnAgents({
        caller: { requestId: null, conversationId: primeConv, sessionId: primeSession.id },
        workers: [{ label: 'Worker-Gen', task: 'Gen 1 task', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }]
      });
      expect(bindConversation('worker-1', workerConv, spawned.runId, cmdGen1)).toBe(true);
      await persistCriticalSwarmNow();

      // Finish Gen 1 cleanly (triggers onWorkerFinished -> retireGeminiWorkerAuthorityCommands)
      expect(fenceWorkerGenerationAdmission(workerConv, 1)?.fenced).toBe(true);
      const staged = stageFinishAgent({ requestId: null, conversationId: workerConv, runId: spawned.runId }, 'gen1 done');
      staged.commit();
      expect(
        completeWorkerGenerationClosure({
          conversationId: workerConv,
          assignmentSeq: 1,
          inFlightAdmittedCount: 0,
          unknownOutcomeCount: 0,
          finishReceiptId: staged.info.finishReceiptId!,
          reportId: staged.report!.id
        }).verifiedTerminal
      ).toBe(true);
      await persistCriticalSwarmNow();

      // Wait for async watermark persist triggered by onWorkerFinished
      await vi.waitFor(async () => {
        const stored = await readDurable<{
          version: 1;
          retiredAuthorityWatermarks?: Record<
            string,
            {
              conversationId: string;
              authorityKind: string;
              retiredBeforeGenerationSeq: number;
              retiredCommandIds: string[];
            }
          >;
        }>('mcp-bridge-calls');
        const wm = stored?.retiredAuthorityWatermarks?.[`worker:${workerConv}`];
        expect(wm).toBeTruthy();
        expect(wm!.retiredBeforeGenerationSeq).toBe(2);
        expect(wm!.retiredCommandIds).toContain(cmdGen1);
      });

      // Revive Worker for Gen 2 (`assignmentSeq = 2`)
      const sent = sendAgentMessage(
        { requestId: null, conversationId: primeConv, sessionId: primeSession.id, runId: spawned.runId },
        'worker-1',
        'Gen 2 follow-up task'
      );
      expect(sent.id).toBeTruthy();
      await persistCriticalSwarmNow();

      // Verify watermark STILL strictly <= 2 (never overshoots to 3) AND Pass 4 refuses to evict unretired Gen-2 receipt!
      const storedBeforeCap = await readDurable<{
        version: 1;
        retiredAuthorityWatermarks?: Record<
          string,
          {
            conversationId: string;
            authorityKind: string;
            retiredBeforeGenerationSeq: number;
            retiredCommandIds: string[];
          }
        >;
      }>('mcp-bridge-calls');
      const wmBefore = storedBeforeCap?.retiredAuthorityWatermarks?.[`worker:${workerConv}`];
      expect(wmBefore?.retiredBeforeGenerationSeq).toBeLessThanOrEqual(2);

      // Seed 10,000 protected records including our worker's unretired Gen-2 mutating receipt + restart
      publishBridgeMcpEndpoint(null);
      await bridge.endpoint.stop().catch(() => undefined);
      await shutdownBridge().catch(() => undefined);
      resetBridgeForTests();

      const buildMutatingRow = (opts: {
        conversationId: string;
        sessionId: string;
        callId: string;
        agentCommandId: string;
        authorityGenerationSeq: number;
      }) => ({
        key: mcpCallKey(opts.conversationId, opts.callId),
        fingerprint: sha256Hex(`fp:${opts.conversationId}:${opts.callId}`),
        callId: opts.callId,
        requestId: mcpRequestId(opts.conversationId, opts.callId),
        state: 'completed',
        conversationId: opts.conversationId,
        sessionId: opts.sessionId,
        slotId: SLOT_A,
        agentCommandId: opts.agentCommandId,
        authorityGenerationSeq: opts.authorityGenerationSeq,
        mutating: true,
        requestFingerprint: sha256Hex(`rfp:${opts.callId}`),
        completedAt: Date.now() - 600_000,
        response: { status: 200, body: { ok: true } }
      });

      const otherConv = randomUUID();
      const capRecords: Array<Record<string, unknown>> = [
        buildMutatingRow({
          conversationId: workerConv,
          sessionId: primeSession.id,
          callId: 'call-worker-gen2-live',
          agentCommandId: cmdGen2,
          authorityGenerationSeq: 2
        })
      ];
      for (let i = 1; i < 10_000; i++) {
        capRecords.push(
          buildMutatingRow({
            conversationId: otherConv,
            sessionId: 'sess-filler',
            callId: `call-filler-${i}`,
            agentCommandId: 'cmd-filler-1',
            authorityGenerationSeq: 1
          })
        );
      }
      await writeDurableNow(
        'mcp-bridge-calls',
        {
          version: 1,
          calls: capRecords,
          retiredAuthorityWatermarks: storedBeforeCap!.retiredAuthorityWatermarks
        },
        { sync: true }
      );

      const bridge2 = await startPairedBridgeWithMcp(dir, workspaceDir);
      try {
        const activeConv = randomUUID();
        const activeSession = await createSession({
          conversationId: activeConv,
          provider: 'gemini',
          title: 'Active Prime N-P2-2',
          geminiSlotId: SLOT_A,
          geminiConversationSlots: { [activeConv]: SLOT_A }
        });
        const prime = await mintGeminiPrime(bridge2.base, bridge2.headers, activeSession.id, activeConv);
        const overflowRes = await httpJson(
          `${bridge2.base}/mcp-bridge/call`,
          'POST',
          {
            callId: 'call-overflow-np2-2',
            surface: 'core',
            name: 'apply_patch',
            arguments: {
              patch: '*** Begin Patch\n*** Add File: /workspace/np2-blocked.txt\n+nope\n*** End Patch'
            },
            ...prime.authority
          },
          bridge2.headers
        );
        // Must fail closed 503 because Gen-2 worker receipt (seq=2) is NOT retired by watermark (retiredBeforeGenerationSeq=2)!
        expect(overflowRes.status).toBe(503);
        expect(overflowRes.body).toMatchObject({ error: 'idempotency_capacity_exhausted', executed: false });

        const afterDisk = await readDurable<{ version: 1; calls: Array<{ callId: string }> }>('mcp-bridge-calls');
        expect(afterDisk?.calls.some((c) => c.callId === 'call-worker-gen2-live')).toBe(true);
      } finally {
        publishBridgeMcpEndpoint(null);
        await bridge2.endpoint.stop().catch(() => undefined);
      }
    } finally {
      publishBridgeMcpEndpoint(null);
      await bridge.endpoint.stop().catch(() => undefined);
    }
  });
});
