/**
 * GEMFORGE OMEGA — N4 Targeted Remediation Regression Suite (R01–R05).
 *
 * Strictly offline, deterministic, source-bound regression verification covering every
 * counterexample and safeguard agreed between ChatGPT Prime and Antigravity:
 * - R01: Canonical Goal Send identity across live ACK, Prime lease persistence, restart & recorder terminal
 * - R02: No fabricated invocation identity from incomplete durable receipts/leases
 * - R03: Observation-bound reviewer causality across bridge /events, activity.working, polling, settlement & restart
 * - R04: Provider-specific positive Goal Send confirmation & unarmed ack_without_send truthfulness
 * - R05: AGY per-attempt effort attribution (requested vs CLI argv inclusion vs omitted/'auto' vs unknown observed)
 */

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
import {
  flushDurable,
  initDurableStore,
  readDurable,
  resetDurableForTests,
  writeDurableNow
} from '../src/main/durable.js';
import {
  appendEvent,
  bindSessionProject,
  createSession,
  flushSessions,
  initSessionStore,
  resetSessionStoreForTests,
  setSessionGeminiSlot
} from '../src/main/session/store.js';
import { addProject } from '../src/main/projects.js';
import { configureInputDelivery, resetInputForTests } from '../src/main/session/input.js';
import { resetRecorderForTests } from '../src/main/session/recorder.js';
import { resetContinuationsForTests } from '../src/main/session/continuation.js';
import { resetCorrelationRegistryForTests } from '../src/main/session/correlation.js';
import { resetRequestTracesForTests } from '../src/main/session/request-trace.js';
import { resetConnectorIdentityForTests } from '../src/main/connector-identity.js';
import { resetGeminiUsageForTests } from '../src/main/session/usage.js';
import { resetAdmissionFenceForTests } from '../src/main/admission-fence.js';
import {
  onRetiredWorkersPersistNow,
  onSwarmPersistNow,
  requestWorkerBootstraps,
  requestWorkerRevivals,
  resetAgentsForTests,
  restoreSwarmAuthorityNow,
  reviewerFor,
  spawn as spawnAgents,
  stageFinishAgent,
  stageMessages
} from '../src/main/agents.js';
import { acceptAgentMutation } from '../src/main/agent-admission.js';
import {
  resetBarriersForTests,
  setDurableWaitBarriersEnabled
} from '../src/main/mcp-bridge-barriers.js';
import {
  GOAL_SEND_INTENTS_STATE,
  armGoalSendIntentNow,
  goalSendRecordFor,
  goalUnknownSendFor,
  goalViewFor,
  hashGoalSendPrompt,
  resetGoalStateForTests,
  restoreGoalSendIntentsNow,
  startGoalDraft
} from '../src/main/goal.js';
import {
  observeReviewerAccepted,
  observeReviewerTurnEnd,
  resetStepReviewsForTests,
  reviewForDraft,
  startStepReview,
  type StepReviewDeps
} from '../src/main/goal-reviewer.js';
import {
  admitAgyTurn,
  resetAgyForTests,
  setAgySpawnerForTests,
  type AgyAttemptSpawnedInfo
} from '../src/main/agy.js';
import { mainGeminiBrowserOwner } from '../src/main/gemini-main-browser-owner.js';
import {
  resetChromeProfileLookupCacheForTest,
  resetLocalStateCacheForTests
} from '../src/main/gemini-chrome-profiles.js';
import { resetReleasedCallsForTests } from '../src/main/mcp/call-context.js';
import { resetApprovalWaits } from '../src/main/approval-wait.js';
import { resetBlockedChatsForTests } from '../src/main/session/blocked-chats.js';
import { resetGeminiModelsForTests } from '../src/main/gemini-models.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';
import type { AgentInfo } from '../src/shared/session.js';
import {
  TCASE_TELEMETRY_STATE,
  TELEMETRY_EVIDENCE_BIT,
  computeAppInvocationDedupKey,
  flushTelemetryObserver,
  getInvocationLifecycleSummary,
  getTelemetryDurabilityStatus,
  hashTelemetryId,
  lookupRetainedInvocationState,
  recordInvocationLifecycle,
  resetTelemetryObserverForTests,
  restoreTelemetryObserver,
  telemetrySnapshot,
  type TelemetryInvocationEvent
} from '../src/main/session/telemetry-observer.js';
import {
  DEFAULT_PORTS,
  bridgePort,
  ensureMcpBridgeLedger,
  pendingCommands,
  resetBridgeForTests,
  restoreCommands,
  setBrowserOpener,
  shutdownBridge,
  startBridge
} from '../src/main/bridge.js';

(DEFAULT_PORTS as unknown as number[]).splice(0, DEFAULT_PORTS.length, 0);

const EXTENSION_ORIGIN = 'chrome-extension://abcdefabcdefabcdefabcdefabcdefab';
const SLOT_A = 'slot-n4alpha00001';
const SLOT_B = 'slot-n4beta000002';
const noopDeliveryHooks = {
  applyAutomation: async () => undefined,
  changed: () => undefined
};

function httpJson(
  url: string,
  method: 'GET' | 'POST',
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      url,
      {
        method,
        headers: {
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          ...headers
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: any = text;
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            /* keep raw */
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function initTempRuntime(prefix: string): Promise<{ dir: string; workspaceDir: string }> {
  const dir = await makeTempDir(prefix);
  const workspaceDir = path.join(dir, 'workspace');
  await fs.mkdir(workspaceDir, { recursive: true });
  electronMocks.getPath.mockImplementation(() => dir);
  initConfigPath(dir);
  initSecretsPath(dir);
  initDurableStore(dir);
  initSessionStore(dir);
  const cfg = defaultConfig();
  cfg.roots = [{ name: 'workspace', path: workspaceDir }];
  cfg.capabilities = { ...DEFAULT_CAPABILITIES, read: true, browse: true, edit: true, create: true, command: true };
  cfg.readOnly = false;
  cfg.sessions = { ...cfg.sessions, record: true };
  cfg.multiAgent = { ...cfg.multiAgent, enabled: true, allowUnattributedCalls: false, autoWorktrees: false };
  cfg.ui.newChatProvider = 'gemini';
  cfg.ui.agyEnabled = true;
  cfg.ui.agyModel = 'gemini-4-neon-high';
  cfg.ui.agyEffort = 'high';
  await saveConfig(cfg);

  resetBridgeForTests();
  resetAgentsForTests();
  resetBarriersForTests();
  resetGoalStateForTests();
  resetStepReviewsForTests();
  resetAgyForTests();
  resetRecorderForTests();
  resetContinuationsForTests();
  resetInputForTests();
  resetCorrelationRegistryForTests();
  resetRequestTracesForTests();
  resetConnectorIdentityForTests();
  resetGeminiUsageForTests();
  resetAdmissionFenceForTests();
  resetTelemetryObserverForTests();
  resetChromeProfileLookupCacheForTest();
  resetLocalStateCacheForTests();
  resetReleasedCallsForTests();
  resetApprovalWaits();
  resetBlockedChatsForTests();
  resetGeminiModelsForTests();
  setDurableWaitBarriersEnabled(true);
  configureInputDelivery(noopDeliveryHooks);
  onSwarmPersistNow((snapshot) => writeDurableNow('swarm', snapshot, { sync: true }));
  onRetiredWorkersPersistNow((snapshot) => writeDurableNow('retired-workers', snapshot, { sync: true }));
  await restoreGoalSendIntentsNow();
  await restoreSwarmAuthorityNow();
  await restoreTelemetryObserver();
  return { dir, workspaceDir };
}

interface EnrolledSlot {
  slotId: string;
  browserId: string;
  proof: string;
  port: number;
  tier: 'pro' | 'ultra';
  profileDir: string;
}

async function enrollSyntheticGeminiSlot(
  dir: string,
  slotId: string,
  browserId: string,
  tier: 'pro' | 'ultra' = 'pro'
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
    label: `N4 Rem ${tier.toUpperCase()} (${slotId})`
  })!;
  expect(proof).toBeTruthy();
  mainGeminiBrowserOwner.selectSlot(slotId);
  return { slotId, browserId, proof, port, tier, profileDir };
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

async function startPairedBridge(
  dir: string,
  slotId = SLOT_A
): Promise<{
  base: string;
  port: number;
  browserId: string;
  slot: EnrolledSlot;
  headers: Record<string, string>;
}> {
  setBrowserOpener(async () => undefined);
  await startBridge();
  const port = bridgePort()!;
  const base = `http://127.0.0.1:${port}`;
  const browserId = 'n4rembrowserid0000000000000001';
  const token = await pairBridgeToken(base, browserId);
  const slot = await enrollSyntheticGeminiSlot(dir, slotId, browserId, 'pro');
  const headers = makeSlotHeaders(token, slot);
  await ensureMcpBridgeLedger();
  return { base, port, browserId, slot, headers };
}

async function restartBridgeKeepingDisk(
  dir: string,
  slot: EnrolledSlot,
  between?: () => Promise<void> | void
): Promise<{ base: string; port: number; browserId: string; slot: EnrolledSlot; headers: Record<string, string> }> {
  await flushTelemetryObserver().catch(() => undefined);
  await flushSessions();
  await flushDurable();
  await shutdownBridge();
  resetBridgeForTests();
  resetAgentsForTests();
  resetBarriersForTests();
  resetGoalStateForTests();
  resetStepReviewsForTests();
  resetRecorderForTests();
  resetContinuationsForTests();
  resetInputForTests();
  resetCorrelationRegistryForTests();
  resetRequestTracesForTests();
  resetAdmissionFenceForTests();
  resetBlockedChatsForTests();
  configureInputDelivery(noopDeliveryHooks);
  onSwarmPersistNow((snapshot) => writeDurableNow('swarm', snapshot, { sync: true }));
  onRetiredWorkersPersistNow((snapshot) => writeDurableNow('retired-workers', snapshot, { sync: true }));
  if (between) await between();
  await restoreGoalSendIntentsNow();
  await restoreSwarmAuthorityNow();
  await startBridge();
  const port = bridgePort()!;
  const base = `http://127.0.0.1:${port}`;
  const token = await pairBridgeToken(base, slot.browserId);
  const reenrolled = await enrollSyntheticGeminiSlot(dir, slot.slotId, slot.browserId, slot.tier);
  const headers = makeSlotHeaders(token, reenrolled);
  await restoreCommands();
  await ensureMcpBridgeLedger();
  return { base, port, browserId: reenrolled.browserId, slot: reenrolled, headers };
}

class MockAgyChild extends EventEmitter {
  stdout = new EventEmitter() as any;
  stderr = new EventEmitter() as any;
  pid = 42424;
  killed = false;
  exitCode: number | null = null;
  constructor(pid = 42424) {
    super();
    this.pid = pid;
    this.stdout.setEncoding = () => this.stdout;
    this.stderr.setEncoding = () => this.stderr;
  }
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

async function prepareReadyGoalDraft(
  convId: string,
  provider: 'gemini' | 'chatgpt',
  turnId: string,
  clientId = '101',
  source?: { tab: number; documentId: string; navigationEpoch: number; browserId: string; slotId?: string | null },
  extraSessionFields: Record<string, unknown> = {}
): Promise<{ session: Awaited<ReturnType<typeof createSession>>; draft: NonNullable<ReturnType<typeof goalViewFor>>; clientId: string }> {
  await saveConfig({
    ...getConfig(),
    goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'templates' }
  });
  const session = await createSession({
    conversationId: convId,
    provider,
    title: `N4 Rem Goal ${convId}`,
    ...(provider === 'gemini' ? { geminiSlotId: SLOT_A, geminiConversationSlots: { [convId]: SLOT_A } } : {}),
    ...extraSessionFields
  });
  await appendEvent(session.id, {
    time: Date.now() - 2_000,
    source: 'extension',
    kind: 'user_message',
    turnId,
    messageId: `u-${turnId}`,
    message: { text: 'Implement phase next step', chars: 25, truncated: false }
  });
  await appendEvent(session.id, {
    time: Date.now() - 1_000,
    source: 'extension',
    kind: 'assistant_message',
    turnId,
    messageId: `a-${turnId}`,
    final: true,
    message: { text: 'Completed partial work.\n[[COS_GOAL:CONTINUE]]', chars: 46, truncated: false }
  });
  await flushSessions();

  startGoalDraft({
    sessionId: session.id,
    conversationId: convId,
    turnId,
    clientId,
    ...(source ? { source } : {})
  });
  await vi.waitFor(() => expect(goalViewFor(convId, clientId)?.stage).toBe('ready'), { timeout: 5_000, interval: 15 });
  return { session, draft: goalViewFor(convId, clientId)!, clientId };
}

function makeAgentInfo(overrides: Partial<AgentInfo> & { geminiSlotId?: string; observedModel?: string; observedEffort?: string }): AgentInfo & {
  geminiSlotId?: string;
  observedModel?: string;
  observedEffort?: string;
} {
  return {
    id: 'worker-default',
    role: 'worker',
    label: 'reviewer',
    task: 'review',
    reasoningEffort: null,
    model: null,
    state: 'active',
    createdAt: 1,
    activatedAt: null,
    finishedAt: null,
    result: null,
    pending: 0,
    awaitingAck: 0,
    delivered: 0,
    conversationId: null,
    detachedAt: null,
    lastSeenAt: null,
    revivable: true,
    sleptAt: null,
    contextTokens: 0,
    ...overrides
  } as AgentInfo & { geminiSlotId?: string; observedModel?: string; observedEffort?: string };
}

function makeReviewerDeps(overrides: Partial<StepReviewDeps> = {}): StepReviewDeps {
  let clock = Date.now() - 10_000;
  return {
    settings: () => ({ reviewerModel: 'same', workersOn: true, profileId: 'default' }),
    mode: () => 'goal',
    objective: () => 'Audit step safely',
    facts: async () => ({
      files: [{ path: 'src/a.ts', state: 'edited', added: 2, removed: 1, approximate: false, edits: 1, diff: '+ok', unavailable: null }],
      more: 0,
      step: 'Step edit',
      firstRequest: 'Do task',
      chatModel: null
    }),
    offered: () => [],
    reviewer: () => null,
    spawn: async () => 'worker-rev-new',
    wake: async () => undefined,
    cancel: async () => undefined,
    now: () => (clock += 500),
    wait: async () => undefined,
    provider: () => 'gemini',
    ...overrides
  };
}

let tempDir: string | null = null;
const savedAgyBin = process.env.GF_AGY_BIN;

afterEach(async () => {
  setAgySpawnerForTests(null);
  if (savedAgyBin === undefined) delete process.env.GF_AGY_BIN;
  else process.env.GF_AGY_BIN = savedAgyBin;
  await shutdownBridge().catch(() => undefined);
  resetBridgeForTests();
  resetAgentsForTests();
  resetBarriersForTests();
  resetGoalStateForTests();
  resetStepReviewsForTests();
  resetAgyForTests();
  resetRecorderForTests();
  resetContinuationsForTests();
  resetInputForTests();
  resetCorrelationRegistryForTests();
  resetRequestTracesForTests();
  resetConnectorIdentityForTests();
  resetGeminiUsageForTests();
  resetAdmissionFenceForTests();
  resetTelemetryObserverForTests();
  resetSessionStoreForTests();
  resetDurableForTests();
  if (tempDir) {
    await removeTempDir(tempDir).catch(() => undefined);
    tempDir = null;
  }
});

// ============================================================================
// R01 — Canonical Goal Send Identity Across All Recovery Witnesses
// ============================================================================

describe('R01: Canonical Goal Send identity across live ACK, Prime lease, restart, and recorder terminal', () => {
  it('R01.1: Arm -> valid Gemini ACK -> Prime lease persisted -> restart #1 & #2 with both witnesses -> 1 invocation, 1 acceptance, same lineage, then recorder terminal joins exact same attempt', async () => {
    const rt = await initTempRuntime('gf-n4-r01-1-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const conv = '5101000000000001';
    const turnId = 'turn-r01-src-1';
    const source = { tab: 42, documentId: 'doc-r01-1', navigationEpoch: 1, browserId: boot1.browserId, slotId: SLOT_A };
    const { draft } = await prepareReadyGoalDraft(conv, 'gemini', turnId, '42', source);
    resetTelemetryObserverForTests();
    await restoreTelemetryObserver();

    // 1. Arm durable send_intent
    const sendAttemptId = 'r01-attempt-1';
    const arm = await httpJson(
      `${boot1.base}/goal/intent`,
      'POST',
      {
        conversationId: conv,
        token: draft.token,
        clientId: '42',
        provider: 'gemini',
        sendAttemptId,
        priorRowAnchorId: `u-${turnId}`,
        source
      },
      boot1.headers
    );
    expect(arm.status).toBe(200);
    expect(arm.body.authorized).toBe(true);

    // 2. Valid Gemini ACK with full native Send proof -> mints Prime lease
    const sentAt = Date.now();
    const ack = await httpJson(
      `${boot1.base}/goal/ack`,
      'POST',
      {
        conversationId: conv,
        token: draft.token,
        clientId: '42',
        provider: 'gemini',
        clicked: true,
        sent: true,
        sendAttemptId,
        sourceTurnId: turnId,
        priorRowAnchorId: `u-${turnId}`,
        messageId: 'u-r01-sent-1',
        sentAt,
        reply: draft.reply,
        source
      },
      boot1.headers
    );
    expect(ack.status).toBe(200);
    expect(ack.body.acknowledged).toBe(true);
    expect(ack.body.geminiPrime).toBe(true);
    expect(ack.body.commandId).toMatch(/^goal:/);

    await flushTelemetryObserver();
    await flushDurable();

    // Verify disk readback of Prime lease carries bounded telemetry correlation metadata
    const persistedCmds = await readDurable<{ primeLeases?: Array<Record<string, unknown>> }>('bridge-commands');
    const savedLease = persistedCmds?.primeLeases?.find((l) => l.conversationId === conv);
    expect(savedLease).toBeDefined();
    expect(savedLease?.invocationAttemptId).toBe(`goal-send:${sendAttemptId}`);
    expect(savedLease?.invocationLineageCommandId).toBe(`goal:${turnId}`);

    const expectedDedupKey = computeAppInvocationDedupKey({
      provider: 'gemini',
      role: 'prime',
      scopeId: conv,
      invocationAttemptId: `goal-send:${sendAttemptId}`
    });
    const expectedLineageHash = hashTelemetryId('command', `goal:${turnId}`);

    // 3. Restart #1 keeping BOTH bridge-commands (primeLeases) AND goal-send-intents AND telemetry on disk
    const boot2 = await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });

    let sum = getInvocationLifecycleSummary();
    let snap = telemetrySnapshot();
    let invEvents = snap.events.filter((e): e is TelemetryInvocationEvent => e.kind === 'invocation');
    expect(sum.totalUniqueInvocations).toBe(1);
    expect(sum.byState.accepted).toBe(1);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(1);
    expect(invEvents).toHaveLength(1);
    expect(invEvents[0]!.dedupKey).toBe(expectedDedupKey);
    expect(invEvents[0]!.lineageCommandIdHash).toBe(expectedLineageHash);

    // 4. Restart #2 remains completely idempotent
    const boot3 = await restartBridgeKeepingDisk(rt.dir, boot2.slot, async () => {
      await flushTelemetryObserver();
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });
    sum = getInvocationLifecycleSummary();
    expect(sum.totalUniqueInvocations).toBe(1);
    expect(sum.byState.accepted).toBe(1);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(1);

    // 5. Recorder terminal event joins the EXACT SAME invocation (no duplicate!)
    const evRes = await httpJson(
      `${boot3.base}/events`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        events: [
          { kind: 'user_message', time: sentAt + 50, turnId: 'turn-r01-provider-1', messageId: 'u-r01-sent-1', text: draft.reply },
          { kind: 'assistant_message', time: sentAt + 200, turnId: 'turn-r01-provider-1', messageId: 'a-r01-provider-1', text: 'Done.', resolvedModel: 'neon', resolvedEffort: 'high' },
          { kind: 'turn_end', time: sentAt + 300, turnId: 'turn-r01-provider-1', outcome: 'completed', model: 'neon', resolvedEffort: 'high' }
        ]
      },
      boot3.headers
    );
    expect(evRes.status).toBe(200);
    sum = getInvocationLifecycleSummary();
    snap = telemetrySnapshot();
    invEvents = snap.events.filter((e): e is TelemetryInvocationEvent => e.kind === 'invocation');
    expect(sum.totalUniqueInvocations).toBe(1);
    expect(sum.byState.terminal).toBe(1);
    expect(sum.byState.accepted).toBe(0);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(1);
    expect(sum.evidenceSummary.terminalResultCount).toBe(1);
    expect(invEvents).toHaveLength(1);
    expect(invEvents[0]!.dedupKey).toBe(expectedDedupKey);
    expect(invEvents[0]!.lineageCommandIdHash).toBe(expectedLineageHash);
  });

  it('R01.2: Legacy Prime lease without invocationLineageCommandId recovers exact lineage from matching Goal witness, or retains provable identity & marks missing lineage incomplete when Goal witness absent', async () => {
    const rt = await initTempRuntime('gf-n4-r01-2-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const convWithGoal = '5102000000000001';
    const convNoGoal = '5102000000000002';
    const s1 = await createSession({ conversationId: convWithGoal, provider: 'gemini', title: 'R01.2 With Goal', geminiSlotId: SLOT_A, geminiConversationSlots: { [convWithGoal]: SLOT_A } });
    const s2 = await createSession({ conversationId: convNoGoal, provider: 'gemini', title: 'R01.2 No Goal', geminiSlotId: SLOT_A, geminiConversationSlots: { [convNoGoal]: SLOT_A } });
    await flushSessions();

    const now = Date.now();
    await writeDurableNow(
      GOAL_SEND_INTENTS_STATE,
      {
        version: 1,
        savedAt: now,
        records: [
          {
            state: 'draft_retired',
            token: 'tok-r01-2',
            conversationId: convWithGoal,
            sessionId: s1.id,
            turnId: 'turn-r01-2-src',
            sendAttemptId: 'att-r01-2-a',
            slotId: SLOT_A,
            slotGeneration: 1,
            source: { tab: 10, documentId: 'doc-r01-2a', navigationEpoch: 1, browserId: boot1.browserId, slotId: SLOT_A },
            priorRowAnchorId: 'u-prev-2a',
            normalizedPromptHash: hashGoalSendPrompt('Next step A'),
            reply: 'Next step A',
            createdAt: now - 500,
            updatedAt: now - 100,
            authorityOutcome: 'granted',
            retirementReason: 'send_confirmed',
            observedMessageId: 'u-sent-2a',
            confirmedAt: now - 100
          }
        ]
      },
      { sync: true }
    );

    await writeDurableNow(
      'bridge-commands',
      {
        version: 4,
        savedAt: now,
        commands: [],
        receipts: [],
        primeLeases: [
          {
            conversationId: convWithGoal,
            commandId: 'goal:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            chatMode: 'chat',
            mintedAt: now - 100,
            deliveredAt: now - 100,
            sessionId: s1.id,
            slotId: SLOT_A,
            anchorUserMessageId: 'u-sent-2a',
            document: { tab: 10, documentId: 'doc-r01-2a', navigationEpoch: 1, browserId: boot1.browserId },
            invocationAttemptId: 'goal-send:att-r01-2-a',
            invocationAttemptIndex: 1
            // intentionally missing invocationLineageCommandId
          },
          {
            conversationId: convNoGoal,
            commandId: 'goal:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            chatMode: 'chat',
            mintedAt: now - 90,
            deliveredAt: now - 90,
            sessionId: s2.id,
            slotId: SLOT_A,
            anchorUserMessageId: 'u-sent-2b',
            document: { tab: 11, documentId: 'doc-r01-2b', navigationEpoch: 1, browserId: boot1.browserId },
            invocationAttemptId: 'goal-send:att-r01-2-b',
            invocationAttemptIndex: 1
            // intentionally missing invocationLineageCommandId AND no matching Goal record
          }
        ]
      },
      { sync: true }
    );

    await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });

    const sum = getInvocationLifecycleSummary();
    const invEvents = telemetrySnapshot().events.filter((e): e is TelemetryInvocationEvent => e.kind === 'invocation');
    expect(sum.totalUniqueInvocations).toBe(2);
    expect(sum.byState.accepted).toBe(2);
    const keyA = computeAppInvocationDedupKey({ provider: 'gemini', role: 'prime', scopeId: convWithGoal, invocationAttemptId: 'goal-send:att-r01-2-a' });
    const keyB = computeAppInvocationDedupKey({ provider: 'gemini', role: 'prime', scopeId: convNoGoal, invocationAttemptId: 'goal-send:att-r01-2-b' });
    const evA = invEvents.find((e) => e.dedupKey === keyA);
    const evB = invEvents.find((e) => e.dedupKey === keyB);
    expect(evA).toBeDefined();
    expect(evA!.lineageCommandIdHash).toBe(hashTelemetryId('command', 'goal:turn-r01-2-src'));
    expect(evB).toBeDefined();
    // Must retain provable identity under scopeId=convNoGoal and NOT fabricate cmd:goal:bbbb...
    expect(evB!.lineageCommandIdHash).toBe(hashTelemetryId('command', 'goal-send:att-r01-2-b'));
    expect(evB!.lineageCommandIdHash).not.toBe(hashTelemetryId('command', 'cmd:goal:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'));
    expect(getTelemetryDurabilityStatus().incompleteObservation).toBe(true);
    expect(getTelemetryDurabilityStatus().incompleteReasons).toContain('legacy_goal_lease_missing_lineage');
  });

  it('R01.3: Conflicting conversation or lineage between lease and Goal record does NOT merge unrelated attempts', async () => {
    const rt = await initTempRuntime('gf-n4-r01-3-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const convA = '5103000000000001';
    const convB = '5103000000000002';
    const sA = await createSession({ conversationId: convA, provider: 'gemini', title: 'R01.3 Conv A', geminiSlotId: SLOT_A, geminiConversationSlots: { [convA]: SLOT_A } });
    const sB = await createSession({ conversationId: convB, provider: 'gemini', title: 'R01.3 Conv B', geminiSlotId: SLOT_A, geminiConversationSlots: { [convB]: SLOT_A } });
    await flushSessions();

    const now = Date.now();
    await writeDurableNow(
      GOAL_SEND_INTENTS_STATE,
      {
        version: 1,
        savedAt: now,
        records: [
          {
            state: 'draft_retired',
            token: 'tok-r01-3',
            conversationId: convA,
            sessionId: sA.id,
            turnId: 'turn-r01-3-a',
            sendAttemptId: 'att-r01-3-shared',
            slotId: SLOT_A,
            slotGeneration: 1,
            source: { tab: 12, documentId: 'doc-3a', navigationEpoch: 1, browserId: boot1.browserId, slotId: SLOT_A },
            priorRowAnchorId: 'u-prev-3a',
            normalizedPromptHash: hashGoalSendPrompt('Prompt A'),
            reply: 'Prompt A',
            createdAt: now - 500,
            updatedAt: now - 100,
            authorityOutcome: 'granted',
            retirementReason: 'send_confirmed',
            observedMessageId: 'u-sent-3a',
            confirmedAt: now - 100
          }
        ]
      },
      { sync: true }
    );
    await writeDurableNow(
      'bridge-commands',
      {
        version: 4,
        savedAt: now,
        commands: [],
        receipts: [],
        primeLeases: [
          {
            conversationId: convB, // CONFLICTING conversation!
            commandId: 'goal:cccccccccccccccccccccccccccccccc',
            chatMode: 'chat',
            mintedAt: now - 100,
            deliveredAt: now - 100,
            sessionId: sB.id,
            slotId: SLOT_A,
            anchorUserMessageId: 'u-sent-3b',
            document: { tab: 13, documentId: 'doc-3b', navigationEpoch: 1, browserId: boot1.browserId },
            invocationAttemptId: 'goal-send:att-r01-3-shared',
            invocationLineageCommandId: 'goal:turn-r01-3-b',
            invocationAttemptIndex: 1
          }
        ]
      },
      { sync: true }
    );

    await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });

    const invEvents = telemetrySnapshot().events.filter((e): e is TelemetryInvocationEvent => e.kind === 'invocation');
    expect(invEvents).toHaveLength(2);
    const keyA = computeAppInvocationDedupKey({ provider: 'gemini', role: 'prime', scopeId: convA, invocationAttemptId: 'goal-send:att-r01-3-shared' });
    const keyB = computeAppInvocationDedupKey({ provider: 'gemini', role: 'prime', scopeId: convB, invocationAttemptId: 'goal-send:att-r01-3-shared' });
    expect(invEvents.find((e) => e.dedupKey === keyA)?.lineageCommandIdHash).toBe(hashTelemetryId('command', 'goal:turn-r01-3-a'));
    expect(invEvents.find((e) => e.dedupKey === keyB)?.lineageCommandIdHash).toBe(hashTelemetryId('command', 'goal:turn-r01-3-b'));
  });
});

// ============================================================================
// R02 — No Fabricated Invocation Identity From Incomplete Durable Evidence
// ============================================================================

describe('R02: Incomplete durable receipts/leases never fabricate attempt-1 or pollute retained failed attempts', () => {
  it('R02.1: Three retained failed attempts + missing-ID receipt -> 0 fabricated acceptance, all per-attempt masks unchanged, genuine provenance preserved, repeated restart idempotent', async () => {
    const rt = await initTempRuntime('gf-n4-r02-1-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const conv = '5201000000000001';
    const cmdId = 'cmd-r02-missing-1';
    const now = Date.now();
    await createSession({ conversationId: conv, provider: 'gemini', title: 'R02.1', geminiSlotId: SLOT_A, geminiConversationSlots: { [conv]: SLOT_A } });
    await flushSessions();

    for (let i = 1; i <= 3; i++) {
      recordInvocationLifecycle(
        {
          role: 'prime',
          provider: 'gemini',
          scopeId: `cmd:${cmdId}`,
          conversationId: conv,
          lineageCommandId: `cmd:${cmdId}`,
          invocationAttemptId: `cmd:${cmdId}:attempt-${i}`,
          state: 'failed',
          evidencedAcceptance: false,
          observedAt: now - 1_000 + i * 10
        },
        now - 1_000 + i * 10
      );
    }
    await flushTelemetryObserver(now);

    await writeDurableNow(
      'bridge-commands',
      {
        version: 4,
        savedAt: now,
        commands: [],
        receipts: [
          {
            id: cmdId,
            committed: true,
            outcome: 'committed',
            conversationId: conv,
            completedAt: now,
            geminiPrimeSessionId: 'sess-r02-1',
            acceptedUserMessageId: 'u-r02-app-prov-1',
            geminiPrimeDocument: { tab: 55, documentId: 'doc-r02-1', navigationEpoch: 1, browserId: boot1.browserId }
            // intentionally missing invocationAttemptId
          }
        ],
        primeLeases: []
      },
      { sync: true }
    );

    const boot2 = await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });

    const checkInvariants = () => {
      const sum = getInvocationLifecycleSummary();
      const dur = getTelemetryDurabilityStatus();
      const snap = telemetrySnapshot();
      const invs = snap.events.filter((e): e is TelemetryInvocationEvent => e.kind === 'invocation');
      expect(sum.totalUniqueInvocations).toBe(3);
      expect(sum.byState.failed).toBe(3);
      expect(sum.byState.accepted).toBe(0);
      expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(0);
      expect(invs).toHaveLength(3);
      for (const ev of invs) {
        expect(ev.lifecycleState).toBe('failed');
        expect(ev.evidencedAcceptance).not.toBe(true);
        expect(ev.legacyOrIncomplete).not.toBe(true);
        expect(ev.provider).toBe('gemini');
        expect(ev.role).toBe('prime');
        expect(ev.lineageCommandIdHash).toBe(hashTelemetryId('command', `cmd:${cmdId}`));
      }
      for (let i = 1; i <= 3; i++) {
        const ret = lookupRetainedInvocationState({
          provider: 'gemini',
          role: 'prime',
          scopeId: `cmd:${cmdId}`,
          conversationId: conv,
          invocationAttemptId: `cmd:${cmdId}:attempt-${i}`
        });
        expect(ret.seen).toBe(true);
        expect(ret.state).toBe('failed');
        expect((ret.evidenceMask & TELEMETRY_EVIDENCE_BIT.providerAccepted)).toBe(0);
      }
      expect(dur.incompleteObservation).toBe(true);
      expect(dur.incompleteReasons).toContain('unattributed_durable_receipt_missing_attempt_id');
    };

    checkInvariants();

    // Repeated restart remains idempotent
    const boot3 = await restartBridgeKeepingDisk(rt.dir, boot2.slot, async () => {
      await flushTelemetryObserver();
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });
    checkInvariants();

    // Genuine app provenance (`u-r02-app-prov-1`) is preserved -> turn is NOT falsely classified as manual_turn!
    const evRes = await httpJson(
      `${boot3.base}/events`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        events: [
          { kind: 'user_message', time: now + 100, turnId: 't-r02-prov', messageId: 'u-r02-app-prov-1', text: 'App sent text', authoredNow: true },
          { kind: 'assistant_message', time: now + 200, turnId: 't-r02-prov', messageId: 'a-r02-prov', text: 'Reply.' },
          { kind: 'turn_end', time: now + 300, turnId: 't-r02-prov', outcome: 'completed' }
        ]
      },
      boot3.headers
    );
    expect(evRes.status).toBe(200);
    expect(getInvocationLifecycleSummary().byOrigin.manual_turn).toBe(0);
  });

  it('R02.2: Three retained failed attempts + missing-ID Prime lease -> 0 fabricated acceptance, masks unchanged, incomplete surfaced', async () => {
    const rt = await initTempRuntime('gf-n4-r02-2-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const conv = '5202000000000001';
    const cmdId = 'cmd-r02-lease-1';
    const now = Date.now();
    for (let i = 1; i <= 3; i++) {
      recordInvocationLifecycle(
        {
          role: 'prime',
          provider: 'gemini',
          scopeId: `cmd:${cmdId}`,
          conversationId: conv,
          lineageCommandId: `cmd:${cmdId}`,
          invocationAttemptId: `cmd:${cmdId}:attempt-${i}`,
          state: 'failed',
          evidencedAcceptance: false,
          observedAt: now - 1_000 + i * 10
        },
        now - 1_000 + i * 10
      );
    }
    await flushTelemetryObserver(now);

    await writeDurableNow(
      'bridge-commands',
      {
        version: 4,
        savedAt: now,
        commands: [],
        receipts: [],
        primeLeases: [
          {
            conversationId: conv,
            commandId: cmdId,
            chatMode: 'chat',
            mintedAt: now,
            deliveredAt: now,
            slotId: SLOT_A,
            anchorUserMessageId: 'u-r02-lease-prov',
            document: { tab: 56, documentId: 'doc-r02-2', navigationEpoch: 1, browserId: boot1.browserId }
            // intentionally missing invocationAttemptId
          }
        ]
      },
      { sync: true }
    );

    await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });

    const sum = getInvocationLifecycleSummary();
    expect(sum.totalUniqueInvocations).toBe(3);
    expect(sum.byState.failed).toBe(3);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(0);
    await flushTelemetryObserver();
    const persistedTel = await readDurable<{ seenInvocationKeys?: Array<{ e?: number }> }>(TCASE_TELEMETRY_STATE);
    for (const sk of persistedTel?.seenInvocationKeys ?? []) {
      expect(((sk.e ?? 0) & TELEMETRY_EVIDENCE_BIT.providerAccepted)).toBe(0);
    }
    for (let i = 1; i <= 3; i++) {
      const ret = lookupRetainedInvocationState({
        provider: 'gemini',
        role: 'prime',
        scopeId: `cmd:${cmdId}`,
        conversationId: conv,
        invocationAttemptId: `cmd:${cmdId}:attempt-${i}`
      });
      expect(ret.state).toBe('failed');
      expect((ret.evidenceMask & TELEMETRY_EVIDENCE_BIT.providerAccepted)).toBe(0);
    }
    expect(getTelemetryDurabilityStatus().incompleteObservation).toBe(true);
    expect(getTelemetryDurabilityStatus().incompleteReasons).toContain('unattributed_durable_lease_missing_attempt_id');
  });

  it('R02.3: Empty retained telemetry + missing-ID receipt and lease -> 0 fabricated invocations, 0 witnessed acceptances, incomplete surfaced', async () => {
    const rt = await initTempRuntime('gf-n4-r02-3-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const convA = '5203000000000001';
    const convB = '5203000000000002';
    const now = Date.now();
    await writeDurableNow(
      'bridge-commands',
      {
        version: 4,
        savedAt: now,
        commands: [],
        receipts: [
          {
            id: 'cmd-empty-rec',
            committed: true,
            outcome: 'committed',
            conversationId: convA,
            completedAt: now,
            geminiPrimeSessionId: 'sess-empty-rec',
            geminiPrimeDocument: { tab: 57, documentId: 'doc-e1', navigationEpoch: 1, browserId: boot1.browserId }
          }
        ],
        primeLeases: [
          {
            conversationId: convB,
            commandId: 'cmd-empty-lease',
            chatMode: 'chat',
            mintedAt: now,
            deliveredAt: now,
            slotId: SLOT_A,
            document: { tab: 58, documentId: 'doc-e2', navigationEpoch: 1, browserId: boot1.browserId }
          }
        ]
      },
      { sync: true }
    );

    await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });

    const sum = getInvocationLifecycleSummary();
    expect(sum.totalUniqueInvocations).toBe(0);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(0);
    expect(telemetrySnapshot().events.filter((e) => e.kind === 'invocation')).toHaveLength(0);
    expect(getTelemetryDurabilityStatus().incompleteObservation).toBe(true);
  });

  it('R02.4: Conflicting explicit ID/index or scope is rejected fail-closed while exact-ID receipt recovers positively', async () => {
    const rt = await initTempRuntime('gf-n4-r02-4-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const now = Date.now();
    await writeDurableNow(
      'bridge-commands',
      {
        version: 4,
        savedAt: now,
        commands: [],
        receipts: [
          {
            id: 'cmd-conflict-idx',
            committed: true,
            outcome: 'committed',
            conversationId: '5204000000000001',
            completedAt: now - 300,
            geminiPrimeSessionId: 'sess-c1',
            invocationAttemptId: 'cmd:cmd-conflict-idx:attempt-2',
            invocationAttemptIndex: 1, // CONFLICT with attempt-2!
            geminiPrimeDocument: { tab: 60, documentId: 'doc-c1', navigationEpoch: 1, browserId: boot1.browserId }
          },
          {
            id: 'cmd-conflict-scope',
            committed: true,
            outcome: 'committed',
            conversationId: '5204000000000002',
            completedAt: now - 200,
            geminiPrimeSessionId: 'sess-c2',
            invocationAttemptId: 'cmd:other-command:attempt-1', // CONFLICT with receipt.id!
            invocationAttemptIndex: 1,
            geminiPrimeDocument: { tab: 61, documentId: 'doc-c2', navigationEpoch: 1, browserId: boot1.browserId }
          },
          {
            id: 'cmd-exact-ok',
            committed: true,
            outcome: 'committed',
            conversationId: '5204000000000003',
            completedAt: now - 100,
            geminiPrimeSessionId: 'sess-ok',
            invocationAttemptId: 'cmd:cmd-exact-ok:attempt-2',
            invocationAttemptIndex: 2,
            geminiPrimeDocument: { tab: 62, documentId: 'doc-ok', navigationEpoch: 1, browserId: boot1.browserId }
          }
        ],
        primeLeases: []
      },
      { sync: true }
    );

    await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });

    const sum = getInvocationLifecycleSummary();
    expect(sum.totalUniqueInvocations).toBe(1);
    expect(sum.byState.accepted).toBe(1);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(1);
    const invs = telemetrySnapshot().events.filter((e): e is TelemetryInvocationEvent => e.kind === 'invocation');
    expect(invs).toHaveLength(1);
    expect(invs[0]!.dedupKey).toBe(
      computeAppInvocationDedupKey({
        provider: 'gemini',
        role: 'prime',
        scopeId: 'cmd:cmd-exact-ok',
        invocationAttemptId: 'cmd:cmd-exact-ok:attempt-2'
      })
    );
    expect(getTelemetryDurabilityStatus().incompleteReasons).toContain('conflicting_durable_attempt_identity');
  });
});

// ============================================================================
// R03 — Observation-Bound Reviewer Causality & Unified Restart Identity
// ============================================================================

describe('R03: Observation-bound reviewer causality across bridge /events, activity.working, polling, settlement & restart', () => {
  async function setupRealBridgeReviewer(_boot: Awaited<ReturnType<typeof startPairedBridge>>, primeConv: string) {
    const primeSession = await createSession({
      conversationId: primeConv,
      provider: 'chatgpt',
      title: `R03 Prime ${primeConv}`
    });
    await flushSessions();

    let clock = Date.now() - 5_000;
    const deps: StepReviewDeps = {
      settings: () => ({ reviewerModel: 'same', workersOn: true, profileId: 'default' }),
      mode: () => 'goal',
      objective: () => 'Audit edits',
      facts: async () => ({
        files: [{ path: 'src/x.ts', state: 'edited', added: 3, removed: 1, approximate: false, edits: 1, diff: '+x', unavailable: null }],
        more: 0,
        step: 'Step',
        firstRequest: 'Task',
        chatModel: null
      }),
      offered: () => [],
      reviewer: (convId) => reviewerFor(convId),
      spawn: async (caller, brief, model) => {
        const res = spawnAgents({
          caller,
          workers: [{ label: 'Reviewer', task: brief, provider: 'chatgpt', model: model ?? undefined, reviewer: true }]
        });
        if (!res.created.length) throw new Error(`spawnAgents failed: ${JSON.stringify(res)}`);
        requestWorkerBootstraps(res.created.map((w) => w.id), res.runId);
        return res.created[0]!.id;
      },
      wake: async (caller, workerId, brief) => {
        const staged = stageMessages(caller, [{ to: workerId, text: brief }], { review: true });
        await acceptAgentMutation(staged, 'review wake barrier');
        requestWorkerRevivals(staged.waking, staged.runId);
      },
      cancel: async () => undefined,
      now: () => (clock += 500),
      wait: async () => undefined,
      provider: () => 'chatgpt'
    };
    return { primeSession, deps, nextClock: () => (clock += 500) };
  }

  it('R03.1 & R03.2: Bridge-level late gen-1 turn_end (old anchor & missing anchor) and ambiguous activity.working do NOT accept gen-2; genuine gen-2 anchor DOES accept gen-2 without settling review', async () => {
    const rt = await initTempRuntime('gf-n4-r03-1-');
    tempDir = rt.dir;
    const boot = await startPairedBridge(rt.dir);

    const primeConv = randomUUID();
    const { primeSession, deps, nextClock } = await setupRealBridgeReviewer(boot, primeConv);
    resetTelemetryObserverForTests();
    await restoreTelemetryObserver();

    // Assignment 1 (gen 1)
    expect(await startStepReview({ conversationId: primeConv, sessionId: primeSession.id, turnId: 'step-1' }, deps)).toBe('asked');
    const rev1 = reviewerFor(primeConv)!;
    expect(rev1.reviewer).toBe(true);
    const cmd1 = pendingCommands().find((c) => c.what.includes(rev1.id))!;
    const workerConv = randomUUID();
    expect((await httpJson(`${boot.base}/commands/redeem`, 'POST', { id: cmd1.id, client: 'ext-r03-1', provider: 'chatgpt' }, boot.headers)).status).toBe(200);
    expect(
      (await httpJson(`${boot.base}/commands/ack`, 'POST', { id: cmd1.id, client: 'ext-r03-1', provider: 'chatgpt', status: 'sent', conversationId: workerConv, messageId: 'u-rev-gen1' }, boot.headers)).status
    ).toBe(200);

    // Finish Assignment 1 via broker WITHOUT having delivered turn-gen1's turn_end yet (simulating late browser flush)
    const fin1 = stageFinishAgent({ conversationId: workerConv }, 'RESULT: Gen 1 ok.');
    await acceptAgentMutation(fin1, 'finish gen1');
    expect(reviewForDraft(primeConv, 'step-1', deps)).toEqual({ text: 'Gen 1 ok.' });
    expect(getInvocationLifecycleSummary().byState.terminal).toBe(1);
    const beforeGen2Accepted = getInvocationLifecycleSummary().evidenceSummary.providerAcceptedWitnessedCount;

    // Assignment 2 (gen 2) wakes the SAME worker
    expect(await startStepReview({ conversationId: primeConv, sessionId: primeSession.id, turnId: 'step-2' }, deps)).toBe('asked');
    const rev2 = reviewerFor(primeConv)!;
    expect(rev2.id).toBe(rev1.id);
    expect(rev2.assignmentSeq).toBe(2);
    const cmd2 = pendingCommands().find((c) => c.what.includes(rev2.id))!;
    expect((await httpJson(`${boot.base}/commands/redeem`, 'POST', { id: cmd2.id, client: 'ext-r03-2', provider: 'chatgpt' }, boot.headers)).status).toBe(200);
    expect(
      (await httpJson(`${boot.base}/commands/ack`, 'POST', { id: cmd2.id, client: 'ext-r03-2', provider: 'chatgpt', status: 'sent', conversationId: workerConv, messageId: 'u-rev-gen2' }, boot.headers)).status
    ).toBe(200);
    expect(getInvocationLifecycleSummary().byState.queued).toBe(1);

    const t = nextClock();
    // 1. Late gen-1 turn_end carrying OLD user_message anchor `u-rev-gen1` through REAL bridge `/events`
    expect(
      (
        await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: workerConv,
            provider: 'chatgpt',
            events: [
              { kind: 'user_message', time: t, turnId: 'turn-late-gen1-anchored', messageId: 'u-rev-gen1', text: 'old prompt' },
              { kind: 'assistant_message', time: t + 50, turnId: 'turn-late-gen1-anchored', messageId: 'a-late-1', text: 'old reply' },
              { kind: 'turn_end', time: t + 100, turnId: 'turn-late-gen1-anchored', outcome: 'completed', model: 'gpt-6-thinking' }
            ]
          },
          boot.headers
        )
      ).status
    ).toBe(200);
    // Gen 2 MUST STILL be queued!
    expect(getInvocationLifecycleSummary().byState.queued).toBe(1);
    expect(getInvocationLifecycleSummary().byState.accepted).toBe(0);
    expect(getInvocationLifecycleSummary().evidenceSummary.providerAcceptedWitnessedCount).toBe(beforeGen2Accepted);
    expect(reviewForDraft(primeConv, 'step-2', deps)).toEqual({ pending: true });

    // 2. Late unanchored turn_end (no user_message anchor) AND ambiguous activity.working on reused worker
    expect(
      (
        await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: workerConv,
            provider: 'chatgpt',
            events: [
              { kind: 'turn_start', time: t + 150, turnId: 'turn-unanchored-late' },
              { kind: 'turn_end', time: t + 200, turnId: 'turn-unanchored-late', outcome: 'completed' }
            ]
          },
          boot.headers
        )
      ).status
    ).toBe(200);
    expect(getInvocationLifecycleSummary().byState.queued).toBe(1);
    expect(getInvocationLifecycleSummary().byState.accepted).toBe(0);
    expect(getTelemetryDurabilityStatus().incompleteObservation).toBe(true);

    // 3. Ambiguous activity.working without current-assignment anchor does NOT accept gen-2
    expect(
      (
        await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: workerConv,
            provider: 'chatgpt',
            events: [{ kind: 'turn_start', time: t + 250, turnId: 'turn-working-unanchored' }]
          },
          boot.headers
        )
      ).status
    ).toBe(200);
    expect(getInvocationLifecycleSummary().byState.queued).toBe(1);
    expect(getInvocationLifecycleSummary().byState.accepted).toBe(0);

    // 4. Genuine gen-2 positive user_message anchor `u-rev-gen2` + turn_end DOES accept gen-2 (without settling review!)
    expect(
      (
        await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: workerConv,
            provider: 'chatgpt',
            events: [
              { kind: 'user_message', time: t + 300, turnId: 'turn-genuine-gen2', messageId: 'u-rev-gen2', text: 'gen2 prompt' },
              { kind: 'assistant_message', time: t + 350, turnId: 'turn-genuine-gen2', messageId: 'a-gen2', text: 'RESULT: Gen 2 ok.', resolvedModel: 'gpt-6-thinking' },
              { kind: 'turn_end', time: t + 400, turnId: 'turn-genuine-gen2', outcome: 'completed', model: 'gpt-6-thinking' }
            ]
          },
          boot.headers
        )
      ).status
    ).toBe(200);
    expect(getInvocationLifecycleSummary().byState.queued).toBe(0);
    expect(getInvocationLifecycleSummary().byState.accepted).toBe(1);
    expect(getInvocationLifecycleSummary().byState.terminal).toBe(1); // still only gen-1 terminal!
    expect(reviewForDraft(primeConv, 'step-2', deps)).toEqual({ pending: true }); // review NOT settled by provider turn-end!
  });

  it('R03.3: reviewForDraft() polling of active worker without current-assignment acceptance proof stays queued; valid positive proof accepts; review control outcome unchanged', async () => {
    const rt = await initTempRuntime('gf-n4-r03-3-');
    tempDir = rt.dir;
    const conv = '5303000000000001';
    let clock = Date.now() - 10_000;
    let info: AgentInfo | null = null;
    const deps = makeReviewerDeps({
      settings: () => ({ reviewerModel: 'gpt-6-thinking', workersOn: true, profileId: 'default' }),
      offered: () => [{ id: 'gpt-6-thinking', name: 'GPT-6', efforts: ['xhigh'], supportsReasoning: true, pro: false } as any],
      reviewer: () => info,
      spawn: async () => {
        info = makeAgentInfo({
          id: 'worker-poll-1',
          runId: 'run-poll-1',
          provider: 'chatgpt',
          state: 'invited',
          model: 'gpt-6-thinking',
          reasoningEffort: 'xhigh',
          createdAt: clock,
          reviewer: true,
          assignmentSeq: 1,
          activeCommandId: 'cmd-poll-1'
        });
        return info.id;
      },
      now: () => (clock += 2_000)
    });

    expect(await startStepReview({ conversationId: conv, sessionId: 's-poll-1', turnId: 'step-poll-1' }, deps)).toBe('asked');
    // Bare `state: 'active'` + matching workerId + passage of time MUST NOT certify acceptance!
    info = { ...info!, state: 'active', activatedAt: clock };
    expect(reviewForDraft(conv, 'step-poll-1', deps)).toEqual({ pending: true });
    expect(reviewForDraft(conv, 'step-poll-1', deps)).toEqual({ pending: true });
    expect(getInvocationLifecycleSummary().byState.queued).toBe(1);
    expect(getInvocationLifecycleSummary().byState.accepted).toBe(0);
    expect(getInvocationLifecycleSummary().evidenceSummary.providerAcceptedWitnessedCount).toBe(0);

    // Positive current-assignment acceptance proof (`lastRevivalCommandId === activeCommandId === ctx.commandId`) DOES transition queued -> accepted!
    info = { ...info!, lastRevivalCommandId: 'cmd-poll-1' };
    expect(reviewForDraft(conv, 'step-poll-1', deps)).toEqual({ pending: true });
    expect(getInvocationLifecycleSummary().byState.queued).toBe(0);
    expect(getInvocationLifecycleSummary().byState.accepted).toBe(1);
    expect(getInvocationLifecycleSummary().evidenceSummary.providerAcceptedWitnessedCount).toBe(1);
  });

  it('R03.4: Late settlement telemetry on same-worker reassignment NEVER imports observed model/effort, command, or generation from later assignment', async () => {
    const rt = await initTempRuntime('gf-n4-r03-4-');
    tempDir = rt.dir;
    const conv = '5304000000000001';
    let clock = Date.now() - 20_000;
    let info: (AgentInfo & { observedModel?: string; observedEffort?: string }) | null = null;
    const deps = makeReviewerDeps({
      settings: () => ({ reviewerModel: 'gpt-6-thinking', workersOn: true, profileId: 'default' }),
      offered: () => [{ id: 'gpt-6-thinking', name: 'GPT-6', efforts: ['xhigh'], supportsReasoning: true, pro: false } as any],
      reviewer: () => info,
      spawn: async () => {
        info = makeAgentInfo({
          id: 'worker-settle-1',
          runId: 'run-settle-1',
          provider: 'chatgpt',
          state: 'invited',
          model: 'gpt-6-thinking',
          reasoningEffort: 'high',
          createdAt: clock,
          reviewer: true,
          assignmentSeq: 1,
          activeCommandId: 'cmd-settle-1'
        });
        return info.id;
      },
      now: () => clock
    });

    expect(await startStepReview({ conversationId: conv, sessionId: 's-settle-1', turnId: 'step-settle-1' }, deps)).toBe('asked');
    expect(
      observeReviewerAccepted(conv, 'worker-settle-1', {
        runId: 'run-settle-1',
        generationSeq: 1,
        commandId: 'cmd-settle-1',
        provider: 'chatgpt'
      })
    ).toBe(true);

    // Same worker is reassigned to generation 2 / cmd-settle-2 with DIFFERENT observed model/effort before step-settle-1 times out!
    info = {
      ...info!,
      state: 'active',
      assignmentSeq: 2,
      activeCommandId: 'cmd-settle-2',
      observedModel: 'gpt-later-gen2',
      observedEffort: 'xhigh'
    };
    clock += 11 * 60_000; // trigger REVIEW_MAX_MS timeout settlement on gen-1 row
    expect(reviewForDraft(conv, 'step-settle-1', deps)).toEqual({ timedOut: true });

    const revEvents = telemetrySnapshot().events.filter((e): e is TelemetryInvocationEvent => e.kind === 'invocation' && e.role === 'reviewer');
    expect(revEvents).toHaveLength(1);
    expect(revEvents[0]!.observedModel).toBe('unknown');
    expect(revEvents[0]!.observedEffort).toBe('unknown');
    expect(revEvents[0]!.lineageCommandIdHash).toBe(hashTelemetryId('command', 'cmd-settle-1'));
  });

  it('R03.5: Live accepted attempt without canonicalTurnId -> RAM reset + restore -> exact bridge turn_end produces ZERO duplicate acceptance; ambiguous retained lookup & provider/slot mismatch fail closed', async () => {
    const rt = await initTempRuntime('gf-n4-r03-5-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const primeConv = randomUUID();
    const { primeSession, deps, nextClock } = await setupRealBridgeReviewer(boot1, primeConv);
    resetTelemetryObserverForTests();
    await restoreTelemetryObserver();

    // 1. Live reviewer starts & becomes accepted WITHOUT canonicalTurnId
    expect(await startStepReview({ conversationId: primeConv, sessionId: primeSession.id, turnId: 'step-restart-1' }, deps)).toBe('asked');
    const rev = reviewerFor(primeConv)!;
    const cmd = pendingCommands().find((c) => c.what.includes(rev.id))!;
    const workerConv = randomUUID();
    expect((await httpJson(`${boot1.base}/commands/redeem`, 'POST', { id: cmd.id, client: 'ext-r03-5', provider: 'chatgpt' }, boot1.headers)).status).toBe(200);
    expect(
      (await httpJson(`${boot1.base}/commands/ack`, 'POST', { id: cmd.id, client: 'ext-r03-5', provider: 'chatgpt', status: 'sent', conversationId: workerConv, messageId: 'u-r03-5' }, boot1.headers)).status
    ).toBe(200);
    const revLive = reviewerFor(primeConv)!;
    expect(
      observeReviewerAccepted(primeConv, revLive.id, {
        runId: revLive.runId,
        generationSeq: revLive.assignmentSeq,
        commandId: revLive.activeCommandId,
        provider: 'chatgpt'
        // intentionally NO canonicalTurnId!
      })
    ).toBe(true);
    await flushTelemetryObserver();
    expect(getInvocationLifecycleSummary().totalUniqueInvocations).toBe(1);
    expect(getInvocationLifecycleSummary().evidenceSummary.providerAcceptedWitnessedCount).toBe(1);

    // 2. Restart bridge + clear RAM `reviews` + restore telemetry
    const boot2 = await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });

    // 3. Deliver exact turn_end through REAL bridge `/events` after restart
    const t = nextClock();
    expect(
      (
        await httpJson(
          `${boot2.base}/events`,
          'POST',
          {
            conversationId: workerConv,
            provider: 'chatgpt',
            events: [
              { kind: 'user_message', time: t, turnId: 'turn-r03-5-post-restart', messageId: 'u-r03-5', text: 'review' },
              { kind: 'assistant_message', time: t + 50, turnId: 'turn-r03-5-post-restart', messageId: 'a-r03-5', text: 'RESULT: OK.', resolvedModel: 'gpt-6-thinking' },
              { kind: 'turn_end', time: t + 100, turnId: 'turn-r03-5-post-restart', outcome: 'completed', model: 'gpt-6-thinking' }
            ]
          },
          boot2.headers
        )
      ).status
    ).toBe(200);

    // ZERO duplicate acceptance!
    let sum = getInvocationLifecycleSummary();
    expect(sum.totalUniqueInvocations).toBe(1);
    expect(sum.byRole.reviewer).toBe(1);
    expect(sum.byState.accepted).toBe(1);
    expect(sum.byState.terminal).toBe(0);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(1);

    // 4. Repeat restart + duplicate turn_end stays idempotent at 1
    const boot3 = await restartBridgeKeepingDisk(rt.dir, boot2.slot, async () => {
      await flushTelemetryObserver();
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });
    expect(
      (
        await httpJson(
          `${boot3.base}/events`,
          'POST',
          {
            conversationId: workerConv,
            provider: 'chatgpt',
            events: [{ kind: 'turn_end', time: t + 150, turnId: 'turn-r03-5-post-restart', outcome: 'completed', model: 'gpt-6-thinking' }]
          },
          boot3.headers
        )
      ).status
    ).toBe(200);
    sum = getInvocationLifecycleSummary();
    expect(sum.totalUniqueInvocations).toBe(1);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(1);

    // 5. Ambiguous retained candidate lookup (2 plausible retained candidates under same lineageCommandId + workerId, neither matching canonical durable ID) MUST fail closed!
    const convAmb = '5305000000000009';
    const nowAmb = Date.now();
    for (const suffix of ['legacy-a', 'legacy-b']) {
      recordInvocationLifecycle(
        {
          role: 'reviewer',
          provider: 'chatgpt',
          scopeId: convAmb,
          conversationId: convAmb,
          workerId: 'w-amb-1',
          lineageCommandId: 'cmd-amb-1',
          invocationAttemptId: `reviewer:${convAmb}:step:${suffix}`,
          state: 'accepted',
          evidencedAcceptance: true,
          observedAt: nowAmb
        },
        nowAmb
      );
    }
    const ambWorker = makeAgentInfo({
      id: 'w-amb-1',
      runId: 'run-amb-1',
      provider: 'chatgpt',
      assignmentSeq: 3,
      activeCommandId: 'cmd-amb-1',
      reviewer: true
    });
    const beforeAmb = getInvocationLifecycleSummary().totalUniqueInvocations;
    expect(observeReviewerTurnEnd(convAmb, ambWorker, { turnId: 'turn-amb-new', observedAt: nowAmb + 50 })).toBe(false);
    expect(getInvocationLifecycleSummary().totalUniqueInvocations).toBe(beforeAmb);
    expect(getTelemetryDurabilityStatus().incompleteReasons).toContain('reviewer_ambiguous_retained_candidate');

    // 6. Provider / slot mismatch on post-restart lookup rejected!
    const convSlot = '5305000000000010';
    recordInvocationLifecycle(
      {
        role: 'reviewer',
        provider: 'gemini',
        slotId: SLOT_A,
        scopeId: convSlot,
        conversationId: convSlot,
        workerId: 'w-slot-1',
        lineageCommandId: 'cmd-slot-1',
        invocationAttemptId: `reviewer:${convSlot}:step:legacy-slot`,
        state: 'accepted',
        evidencedAcceptance: true,
        observedAt: nowAmb
      },
      nowAmb
    );
    const mismatchSlotWorker = makeAgentInfo({
      id: 'w-slot-1',
      runId: 'run-slot-1',
      provider: 'gemini',
      geminiSlotId: SLOT_B,
      assignmentSeq: 1,
      activeCommandId: 'cmd-slot-1',
      reviewer: true
    });
    expect(
      observeReviewerTurnEnd(convSlot, mismatchSlotWorker, { turnId: 'turn-slot-mismatch', observedAt: nowAmb + 100 }, { provider: 'gemini', slotId: SLOT_B })
    ).toBe(false);
  });
});

// ============================================================================
// R04 — Provider-Specific Positive Goal Send Evidence & Unarmed ack_without_send
// ============================================================================

describe('R04: Provider-specific positive Goal Send confirmation and unarmed ack_without_send truthfulness', () => {
  it('R04.1: Rejects missing/contradictory confirmedAt, missing message/source witness, source/slot inconsistency, wrong session binding, bad reconciled anchors, and unknown-provider insufficient evidence', async () => {
    const rt = await initTempRuntime('gf-n4-r04-1-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const now = Date.now();
    const convs = Array.from({ length: 9 }, (_, i) => `540100000000000${i + 1}`);
    const sGem = await Promise.all(
      convs.slice(0, 7).map((c, i) =>
        createSession({
          conversationId: c,
          provider: 'gemini',
          title: `R04.1 Gem ${i}`,
          geminiSlotId: SLOT_A,
          geminiConversationSlots: { [c]: SLOT_A }
        })
      )
    );
    const sWrongConv = await createSession({
      conversationId: '5401000000000099',
      provider: 'gemini',
      title: 'Wrong Conv Session',
      geminiSlotId: SLOT_A
    });
    const sGpt = await createSession({ conversationId: convs[7]!, provider: 'chatgpt', title: 'R04.1 GPT' });
    await flushSessions();

    const validSrc = (tab: number, slotId: string | null = SLOT_A) => ({
      tab,
      documentId: `doc-r04-${tab}`,
      navigationEpoch: 1,
      browserId: boot1.browserId,
      slotId
    });

    await writeDurableNow(
      GOAL_SEND_INTENTS_STATE,
      {
        version: 1,
        savedAt: now,
        records: [
          // 1. Missing confirmedAt
          {
            state: 'draft_retired', token: 't1', conversationId: convs[0]!, sessionId: sGem[0]!.id, turnId: 'tr1', sendAttemptId: 'a1',
            slotId: SLOT_A, slotGeneration: 1, source: validSrc(1), priorRowAnchorId: 'u0', normalizedPromptHash: hashGoalSendPrompt('p1'), reply: 'p1',
            createdAt: now - 500, updatedAt: now - 100, authorityOutcome: 'granted', retirementReason: 'send_confirmed', observedMessageId: 'u1', confirmedAt: null
          },
          // 2. Contradictory confirmedAt (before createdAt - 60s)
          {
            state: 'draft_retired', token: 't2', conversationId: convs[1]!, sessionId: sGem[1]!.id, turnId: 'tr2', sendAttemptId: 'a2',
            slotId: SLOT_A, slotGeneration: 1, source: validSrc(2), priorRowAnchorId: 'u0', normalizedPromptHash: hashGoalSendPrompt('p2'), reply: 'p2',
            createdAt: now - 500, updatedAt: now - 100, authorityOutcome: 'granted', retirementReason: 'send_confirmed', observedMessageId: 'u2', confirmedAt: now - 500_000
          },
          // 3. Missing observedMessageId on Gemini
          {
            state: 'draft_retired', token: 't3', conversationId: convs[2]!, sessionId: sGem[2]!.id, turnId: 'tr3', sendAttemptId: 'a3',
            slotId: SLOT_A, slotGeneration: 1, source: validSrc(3), priorRowAnchorId: 'u0', normalizedPromptHash: hashGoalSendPrompt('p3'), reply: 'p3',
            createdAt: now - 500, updatedAt: now - 100, authorityOutcome: 'granted', retirementReason: 'send_confirmed', observedMessageId: null, confirmedAt: now - 100
          },
          // 4. Missing Gemini source evidence (even with authorityOutcome: 'granted'!)
          {
            state: 'draft_retired', token: 't4', conversationId: convs[3]!, sessionId: sGem[3]!.id, turnId: 'tr4', sendAttemptId: 'a4',
            slotId: SLOT_A, slotGeneration: 1, source: null, priorRowAnchorId: 'u0', normalizedPromptHash: hashGoalSendPrompt('p4'), reply: 'p4',
            createdAt: now - 500, updatedAt: now - 100, authorityOutcome: 'granted', retirementReason: 'send_confirmed', observedMessageId: 'u4', confirmedAt: now - 100
          },
          // 5. Source/slot inconsistency (slotId=SLOT_A vs source.slotId=SLOT_B)
          {
            state: 'draft_retired', token: 't5', conversationId: convs[4]!, sessionId: sGem[4]!.id, turnId: 'tr5', sendAttemptId: 'a5',
            slotId: SLOT_A, slotGeneration: 1, source: validSrc(5, SLOT_B), priorRowAnchorId: 'u0', normalizedPromptHash: hashGoalSendPrompt('p5'), reply: 'p5',
            createdAt: now - 500, updatedAt: now - 100, authorityOutcome: 'granted', retirementReason: 'send_confirmed', observedMessageId: 'u5', confirmedAt: now - 100
          },
          // 6. Reconciled lacking priorRowAnchorId
          {
            state: 'draft_retired', token: 't6', conversationId: convs[5]!, sessionId: sGem[5]!.id, turnId: 'tr6', sendAttemptId: 'a6',
            slotId: SLOT_A, slotGeneration: 1, source: validSrc(6), priorRowAnchorId: null, normalizedPromptHash: hashGoalSendPrompt('p6'), reply: 'p6',
            createdAt: now - 500, updatedAt: now - 100, authorityOutcome: 'granted', retirementReason: 'reconciled', observedMessageId: 'u6', confirmedAt: now - 100
          },
          // 7. Reconciled reusing priorRowAnchorId (observedMessageId === priorRowAnchorId)
          {
            state: 'draft_retired', token: 't7', conversationId: convs[6]!, sessionId: sGem[6]!.id, turnId: 'tr7', sendAttemptId: 'a7',
            slotId: SLOT_A, slotGeneration: 1, source: validSrc(7), priorRowAnchorId: 'u-same', normalizedPromptHash: hashGoalSendPrompt('p7'), reply: 'p7',
            createdAt: now - 500, updatedAt: now - 100, authorityOutcome: 'granted', retirementReason: 'reconciled', observedMessageId: 'u-same', confirmedAt: now - 100
          },
          // 8. Wrong session/conversation binding (session belongs to 5401000000000099, not convs[7])
          {
            state: 'draft_retired', token: 't8', conversationId: convs[7]!, sessionId: sWrongConv.id, turnId: 'tr8', sendAttemptId: 'a8',
            slotId: null, slotGeneration: null, source: null, priorRowAnchorId: null, normalizedPromptHash: hashGoalSendPrompt('p8'), reply: 'p8',
            createdAt: now - 500, updatedAt: now - 100, authorityOutcome: 'none', retirementReason: 'send_confirmed', observedMessageId: 'u8', confirmedAt: now - 100
          },
          // 9. Unknown provider (missing session) with insufficient evidence (no source)
          {
            state: 'draft_retired', token: 't9', conversationId: convs[8]!, sessionId: 'missing-session-r04', turnId: 'tr9', sendAttemptId: 'a9',
            slotId: null, slotGeneration: null, source: null, priorRowAnchorId: null, normalizedPromptHash: hashGoalSendPrompt('p9'), reply: 'p9',
            createdAt: now - 500, updatedAt: now - 100, authorityOutcome: 'none', retirementReason: 'send_confirmed', observedMessageId: null, confirmedAt: now - 100
          }
        ]
      },
      { sync: true }
    );
    expect(sGpt.id).toBeTruthy();

    await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });

    const sum = getInvocationLifecycleSummary();
    expect(sum.byState.accepted).toBe(0);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(0);
    expect(sum.evidenceSummary.legacyOrIncompleteCount).toBe(9);
    expect(getTelemetryDurabilityStatus().incompleteObservation).toBe(true);
    expect(getTelemetryDurabilityStatus().incompleteReasons).toContain('goal_retired_insufficient_confirmation_evidence');
  });

  it('R04.2: Unarmed ack_without_send fabricates ZERO send intent, acceptance, dispatch, or provenance -> subsequent manual matching-text turn stays manual_turn', async () => {
    const rt = await initTempRuntime('gf-n4-r04-2-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const conv = randomUUID();
    const session = await createSession({ conversationId: conv, provider: 'chatgpt', title: 'R04.2 Unarmed' });
    await flushSessions();

    const now = Date.now();
    const text = 'Please continue implementing module X';
    // Even with a non-prefix attempt ID (`custom-unarmed-id`), no armed intent metadata exists -> MUST NOT fabricate send_intent or provenance!
    await writeDurableNow(
      GOAL_SEND_INTENTS_STATE,
      {
        version: 1,
        savedAt: now,
        records: [
          {
            state: 'draft_retired',
            token: 'tok-unarmed',
            conversationId: conv,
            sessionId: session.id,
            turnId: 'turn-unarmed-1',
            sendAttemptId: 'custom-unarmed-id',
            slotId: null,
            slotGeneration: null,
            source: null,
            priorRowAnchorId: null,
            normalizedPromptHash: hashGoalSendPrompt(text),
            reply: text,
            createdAt: now - 500,
            updatedAt: now - 100,
            authorityOutcome: 'none',
            retirementReason: 'ack_without_send',
            observedMessageId: null,
            confirmedAt: null
          }
        ]
      },
      { sync: true }
    );

    const boot2 = await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });

    let sum = getInvocationLifecycleSummary();
    expect(sum.totalUniqueInvocations).toBe(0);
    expect(sum.evidenceSummary.sendIntentCount).toBe(0);
    expect(sum.evidenceSummary.localDispatchCount).toBe(0);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(0);

    // Genuinely manual user turn with the exact same text MUST classify as manual_turn (not app_dispatch / unknown)!
    const evRes = await httpJson(
      `${boot2.base}/events`,
      'POST',
      {
        conversationId: conv,
        provider: 'chatgpt',
        events: [
          { kind: 'user_message', time: now + 100, turnId: 'turn-manual-1', messageId: 'u-manual-1', text, authoredNow: true },
          { kind: 'assistant_message', time: now + 200, turnId: 'turn-manual-1', messageId: 'a-manual-1', text: 'Sure.' },
          { kind: 'turn_end', time: now + 300, turnId: 'turn-manual-1', outcome: 'completed' }
        ]
      },
      boot2.headers
    );
    expect(evRes.status).toBe(200);
    sum = getInvocationLifecycleSummary();
    expect(sum.byOrigin.manual_turn).toBe(1);
    expect(sum.byOrigin.app_dispatch).toBe(0);
  });

  it('R04.3: Replayed /goal/ack refuses insufficient historical confirmation; valid positive cases (including denied lease & mutable current slot change) hydrate as accepted; boot invariant unchanged', async () => {
    const rt = await initTempRuntime('gf-n4-r04-3-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const now = Date.now();
    const convGemDenied = '5403000000000001';
    const convGemMovedSlot = '5403000000000002';
    const convGptConfirmed = randomUUID();
    const convReconciled = '5403000000000004';
    const convReplayWeak = '5403000000000005';
    const convBootUnknown = '5403000000000006';

    const sGemDenied = await createSession({ conversationId: convGemDenied, provider: 'gemini', title: 'Gem Denied Lease', geminiSlotId: SLOT_A, geminiConversationSlots: { [convGemDenied]: SLOT_A } });
    const sGemMoved = await createSession({ conversationId: convGemMovedSlot, provider: 'gemini', title: 'Gem Moved Slot', geminiSlotId: SLOT_A, geminiConversationSlots: { [convGemMovedSlot]: SLOT_A } });
    // Mutate session-level active slot later to SLOT_B on a different conv while historical conversation binding remains SLOT_A
    await setSessionGeminiSlot(sGemMoved.id, null, SLOT_B);
    const sGpt = await createSession({ conversationId: convGptConfirmed, provider: 'chatgpt', title: 'GPT Confirmed' });
    const sRec = await createSession({ conversationId: convReconciled, provider: 'gemini', title: 'Gem Reconciled', geminiSlotId: SLOT_A, geminiConversationSlots: { [convReconciled]: SLOT_A } });
    const sWeak = await createSession({ conversationId: convReplayWeak, provider: 'gemini', title: 'Weak Replay', geminiSlotId: SLOT_A, geminiConversationSlots: { [convReplayWeak]: SLOT_A } });
    const sBoot = await createSession({ conversationId: convBootUnknown, provider: 'gemini', title: 'Boot Invariant', geminiSlotId: SLOT_A, geminiConversationSlots: { [convBootUnknown]: SLOT_A } });
    await flushSessions();

    await writeDurableNow(
      GOAL_SEND_INTENTS_STATE,
      {
        version: 1,
        savedAt: now,
        records: [
          // Verified Gemini Send with DENIED Prime lease -> still valid acceptance!
          {
            state: 'draft_retired', token: 'tok-denied', conversationId: convGemDenied, sessionId: sGemDenied.id, turnId: 'tr-den', sendAttemptId: 'att-den',
            slotId: SLOT_A, slotGeneration: 1, source: { tab: 71, documentId: 'doc-den', navigationEpoch: 1, browserId: boot1.browserId, slotId: SLOT_A },
            priorRowAnchorId: 'u0', normalizedPromptHash: hashGoalSendPrompt('p-den'), reply: 'p-den',
            createdAt: now - 500, updatedAt: now - 100, authorityOutcome: 'denied', retirementReason: 'send_confirmed', observedMessageId: 'u-den-1', confirmedAt: now - 100
          },
          // Legitimate historical Gemini record whose session mutable active slot later changed to SLOT_B -> MUST NOT be rejected!
          {
            state: 'draft_retired', token: 'tok-moved', conversationId: convGemMovedSlot, sessionId: sGemMoved.id, turnId: 'tr-mov', sendAttemptId: 'att-mov',
            slotId: SLOT_A, slotGeneration: 1, source: { tab: 72, documentId: 'doc-mov', navigationEpoch: 1, browserId: boot1.browserId, slotId: SLOT_A },
            priorRowAnchorId: 'u0', normalizedPromptHash: hashGoalSendPrompt('p-mov'), reply: 'p-mov',
            createdAt: now - 500, updatedAt: now - 100, authorityOutcome: 'granted', retirementReason: 'send_confirmed', observedMessageId: 'u-mov-1', confirmedAt: now - 100
          },
          // Valid ChatGPT send_confirmed
          {
            state: 'draft_retired', token: 'tok-gpt', conversationId: convGptConfirmed, sessionId: sGpt.id, turnId: 'tr-gpt', sendAttemptId: 'att-gpt',
            slotId: null, slotGeneration: null, source: null, priorRowAnchorId: null, normalizedPromptHash: hashGoalSendPrompt('p-gpt'), reply: 'p-gpt',
            createdAt: now - 500, updatedAt: now - 100, authorityOutcome: 'none', retirementReason: 'send_confirmed', observedMessageId: null, confirmedAt: now - 100
          },
          // Valid Gemini reconciled
          {
            state: 'draft_retired', token: 'tok-rec', conversationId: convReconciled, sessionId: sRec.id, turnId: 'tr-rec', sendAttemptId: 'att-rec',
            slotId: SLOT_A, slotGeneration: 1, source: { tab: 73, documentId: 'doc-rec', navigationEpoch: 1, browserId: boot1.browserId, slotId: SLOT_A },
            priorRowAnchorId: 'u-prev-rec', normalizedPromptHash: hashGoalSendPrompt('p-rec'), reply: 'p-rec',
            createdAt: now - 500, updatedAt: now - 100, authorityOutcome: 'granted', retirementReason: 'reconciled', observedMessageId: 'u-rec-new', confirmedAt: now - 100
          },
          // Weak historical record (missing confirmedAt) to test replayed `/goal/ack`
          {
            state: 'draft_retired', token: 'tok-weak-replay', conversationId: convReplayWeak, sessionId: sWeak.id, turnId: 'tr-weak', sendAttemptId: 'att-weak',
            slotId: SLOT_A, slotGeneration: 1, source: null, priorRowAnchorId: null, normalizedPromptHash: hashGoalSendPrompt('p-weak'), reply: 'p-weak',
            createdAt: now - 500, updatedAt: now - 100, authorityOutcome: 'granted', retirementReason: 'send_confirmed', observedMessageId: 'u-weak', confirmedAt: null
          },
          // In-flight send_intent -> MUST still convert to unknown_outcome on boot!
          {
            state: 'send_intent', token: 'tok-boot', conversationId: convBootUnknown, sessionId: sBoot.id, turnId: 'tr-boot', sendAttemptId: 'att-boot',
            slotId: SLOT_A, slotGeneration: 1, source: { tab: 74, documentId: 'doc-boot', navigationEpoch: 1, browserId: boot1.browserId, slotId: SLOT_A },
            priorRowAnchorId: 'u-prev-boot', normalizedPromptHash: hashGoalSendPrompt('p-boot'), reply: 'p-boot',
            createdAt: now - 500, updatedAt: now - 100
          }
        ]
      },
      { sync: true }
    );

    const boot2 = await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });

    // Boot invariant & no-replay preserved
    expect(goalSendRecordFor(convBootUnknown)?.state).toBe('unknown_outcome');
    expect(goalUnknownSendFor(convBootUnknown)?.sendAttemptId).toBe('att-boot');
    expect(await armGoalSendIntentNow({ conversationId: convBootUnknown, token: 'tok-boot', sendAttemptId: 'att-boot-2' })).toEqual({
      authorized: false,
      reason: 'unknown_outcome_unresolved'
    });

    let sum = getInvocationLifecycleSummary();
    expect(sum.byState.accepted).toBe(4); // GemDenied + GemMoved + GptConfirmed + GemReconciled
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(4);

    // Replayed `/goal/ack` against weak historical `convReplayWeak` MUST NOT fabricate acceptance!
    const replayAck = await httpJson(
      `${boot2.base}/goal/ack`,
      'POST',
      {
        conversationId: convReplayWeak,
        token: 'tok-weak-replay',
        clientId: '75',
        provider: 'gemini',
        sendAttemptId: 'att-weak'
      },
      boot2.headers
    );
    expect(replayAck.status).toBe(200);
    sum = getInvocationLifecycleSummary();
    expect(sum.byState.accepted).toBe(4);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(4);
  });
});

// ============================================================================
// R05 — AGY Per-Attempt Effort Attribution
// ============================================================================

describe('R05: AGY per-attempt effort attribution (requested vs CLI argv vs retry-without-effort vs cached omit)', () => {
  it('R05.1: Goal Judge request.reasoning differs from cfg.ui.agyEffort -> telemetry uses AGY spawn effort and keeps observedEffort unknown', async () => {
    const rt = await initTempRuntime('gf-n4-r05-1-');
    tempDir = rt.dir;
    const fakeBin = path.join(rt.dir, 'fake-agy.bin');
    await fs.writeFile(fakeBin, '#!/bin/sh\nexit 0\n', 'utf8');
    process.env.GF_AGY_BIN = fakeBin;
    const proj = await addProject(rt.workspaceDir);

    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'chatgpt', reasoning: 'low' } as any,
      ui: { ...getConfig().ui, agyEnabled: true, agyModel: 'gemini-4-carbon', agyEffort: 'xhigh', goalTemporaryProvider: 'agy' }
    });

    const capturedArgvs: string[][] = [];
    setAgySpawnerForTests((_bin, args) => {
      const child = new MockAgyChild();
      queueMicrotask(() => {
        if (args[0] === '--version') {
          child.emit('spawn');
          child.stdout.emit('data', '1.5.25\n');
          child.emit('close', 0, null);
          return;
        }
        if (args[0] === 'models') {
          child.emit('spawn');
          child.stdout.emit('data', 'gemini-4-carbon\tGemini 4 Carbon\n');
          child.emit('close', 0, null);
          return;
        }
        capturedArgvs.push([...args]);
        child.emit('spawn');
        child.stdout.emit('data', JSON.stringify({ event: 'init', init: { permission_mode: 'request-review', model: 'gemini-4-carbon' } }) + '\n');
        child.stdout.emit('data', JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '{"action":"continue","reply":"proceed"}' } }) + '\n');
        child.stdout.emit('data', JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '{"action":"continue","reply":"proceed"}' } }) + '\n');
        child.emit('close', 0, null);
      });
      return child as unknown as ChildProcess;
    });

    const conv = '5501000000000001';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'R05.1 Effort'
    });
    await bindSessionProject(session.id, proj.id);
    await appendEvent(session.id, {
      time: Date.now() - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-r05-1',
      messageId: 'u-r05-1',
      message: { text: 'Work on step', chars: 12, truncated: false }
    });
    await appendEvent(session.id, {
      time: Date.now() - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-r05-1',
      messageId: 'a-r05-1',
      final: true,
      message: { text: 'Waiting for judge decision.', chars: 27, truncated: false }
    });
    await flushSessions();
    resetTelemetryObserverForTests();
    await restoreTelemetryObserver();

    startGoalDraft({ sessionId: session.id, conversationId: conv, turnId: 't-r05-1', clientId: '90' });
    await vi.waitFor(() => expect(goalViewFor(conv, '90')?.stage).toBe('ready'), { timeout: 5_000, interval: 20 });

    const runArgv = capturedArgvs.find((a) => a.includes('--output-format'));
    expect(runArgv).toBeDefined();
    expect(runArgv).toContain('--effort');
    expect(runArgv![runArgv!.indexOf('--effort') + 1]).toBe('xhigh');

    const judgeEvents = telemetrySnapshot().events.filter((e): e is TelemetryInvocationEvent => e.kind === 'invocation' && e.role === 'goal_judge');
    expect(judgeEvents).toHaveLength(1);
    expect(judgeEvents[0]!.configuredEffort).toBe('xhigh'); // MUST be AGY effort, NOT Goal 'low'!
    expect(judgeEvents[0]!.observedEffort).toBe('unknown'); // NEVER inferred from configuredEffort!
  });

  it('R05.2: Retry after effort_not_supported omits --effort (immutable per-child metadata, late old-child isolated, callback throw safe), and cached initial-omit run records effortArgIncluded=false / auto', async () => {
    const rt = await initTempRuntime('gf-n4-r05-2-');
    tempDir = rt.dir;
    const fakeBin = path.join(rt.dir, 'fake-agy-2.bin');
    await fs.writeFile(fakeBin, '#!/bin/sh\nexit 0\n', 'utf8');
    process.env.GF_AGY_BIN = fakeBin;
    const proj2 = await addProject(rt.workspaceDir);

    await saveConfig({
      ...getConfig(),
      ui: { ...getConfig().ui, agyEnabled: true, agyModel: 'gemini-4-carbon', agyEffort: 'xhigh', goalTemporaryProvider: 'agy' }
    });

    const spawnedInfos: AgyAttemptSpawnedInfo[] = [];
    const runArgvs: string[][] = [];
    let execCount = 0;
    let firstChildRef: MockAgyChild | null = null;

    setAgySpawnerForTests((_bin, args) => {
      const child = new MockAgyChild();
      queueMicrotask(() => {
        if (args[0] === '--version') {
          child.emit('spawn');
          child.stdout.emit('data', '1.5.25\n');
          child.emit('close', 0, null);
          return;
        }
        if (args[0] === 'models') {
          child.emit('spawn');
          child.stdout.emit('data', 'gemini-4-carbon\tGemini 4 Carbon\n');
          child.emit('close', 0, null);
          return;
        }
        execCount += 1;
        runArgvs.push([...args]);
        child.emit('spawn');
        if (execCount === 1) {
          firstChildRef = child;
          child.stderr.emit('data', 'Error: --effort is not supported for model gemini-4-carbon\n');
          child.emit('close', 1, null);
          return;
        }
        // Emit a late stale stdout event from old child #1 AFTER retry child #2 spawned -> MUST be ignored!
        if (execCount === 2 && firstChildRef) {
          firstChildRef.stdout.emit('data', JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'STALE_OLD_CHILD' } }) + '\n');
        }
        child.stdout.emit('data', JSON.stringify({ event: 'init', init: { permission_mode: 'request-review', model: 'gemini-4-carbon' } }) + '\n');
        child.stdout.emit('data', JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '{"action":"continue","reply":"ok"}' } }) + '\n');
        child.stdout.emit('data', JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '{"action":"continue","reply":"ok"}' } }) + '\n');
        child.emit('close', 0, null);
      });
      return child as unknown as ChildProcess;
    });

    // Run 1: attempt 0 passes --effort xhigh, fails effort_not_supported -> retry attempt 1 omits --effort
    let throwingCallbackRan = false;
    const admitted1 = await admitAgyTurn(
      { mode: 'plan', prompt: 'Check effort retry', projectId: proj2.id, model: 'gemini-4-carbon' },
      {
        callbacks: {
          onAttemptSpawned: (info) => {
            spawnedInfos.push(info);
            if (info.attemptIndex === 0) {
              throwingCallbackRan = true;
              throw new Error('observer boom must not break AGY retry');
            }
          }
        }
      }
    );
    const res1 = await admitted1.promise;
    expect(res1.ok).toBe(true);
    expect(res1.response).toBe('{"action":"continue","reply":"ok"}'); // late STALE_OLD_CHILD ignored!
    expect(throwingCallbackRan).toBe(true);
    expect(runArgvs).toHaveLength(2);
    expect(runArgvs[0]).toContain('--effort');
    expect(runArgvs[1]).not.toContain('--effort');
    expect(spawnedInfos).toHaveLength(2);
    expect(spawnedInfos[0]).toMatchObject({
      attemptIndex: 0,
      isRetry: false,
      effort: 'xhigh',
      effortArgIncluded: true,
      cliEffort: 'xhigh'
    });
    expect(spawnedInfos[1]).toMatchObject({
      attemptIndex: 1,
      isRetry: true,
      retryReason: 'effort_not_supported',
      effort: 'xhigh',
      effortArgIncluded: false,
      cliEffort: null
    });

    // Run 2 (cached initialOmitEffort path via unsupportedEffortModels) via Goal Judge -> telemetry records configuredEffort='auto', observedEffort='unknown'!
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'chatgpt', reasoning: 'low' } as any,
      ui: { ...getConfig().ui, agyEnabled: true, agyModel: 'gemini-4-carbon', agyEffort: 'xhigh', goalTemporaryProvider: 'agy' }
    });
    const conv2 = '5502000000000002';
    const sess2 = await createSession({ conversationId: conv2, provider: 'gemini', title: 'R05.2 Cached Omit' });
    await bindSessionProject(sess2.id, proj2.id);
    await appendEvent(sess2.id, {
      time: Date.now() - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-r05-2',
      messageId: 'u-r05-2',
      message: { text: 'Work cached omit', chars: 16, truncated: false }
    });
    await appendEvent(sess2.id, {
      time: Date.now() - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-r05-2',
      messageId: 'a-r05-2',
      final: true,
      message: { text: 'Need decision.', chars: 14, truncated: false }
    });
    await flushSessions();
    resetTelemetryObserverForTests();
    await restoreTelemetryObserver();

    startGoalDraft({ sessionId: sess2.id, conversationId: conv2, turnId: 't-r05-2', clientId: '91' });
    await vi.waitFor(() => expect(goalViewFor(conv2, '91')?.stage).toBe('ready'), { timeout: 5_000, interval: 20 });

    expect(runArgvs).toHaveLength(3);
    expect(runArgvs[2]).not.toContain('--effort');
    const judgeEvs = telemetrySnapshot().events.filter((e): e is TelemetryInvocationEvent => e.kind === 'invocation' && e.role === 'goal_judge');
    expect(judgeEvs).toHaveLength(1);
    expect(judgeEvs[0]!.configuredEffort).toBe('auto');
    expect(judgeEvs[0]!.observedEffort).toBe('unknown');
  });
});
