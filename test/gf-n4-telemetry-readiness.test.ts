/**
 * GEMFORGE OMEGA — N4 Telemetry Truthfulness & Reliability Regression Suite (G1–G5).
 *
 * Strictly offline, deterministic, source-bound regression verification covering:
 * - G1 (N4-T1 / N4-T2 / A01): Truthful restart hydration, Goal ACK, session input hydration, provider attribution, authority invariance
 * - G2 (N4-T3 / A02): Stale telemetry crash-window reconciliation, missing transitions, late acceptance, tombstones, non-regression, dedup
 * - G3 (N4-T4 / A03): AGY pre-dispatch rejections, sync/async spawn failures, CLI init vs provider acceptance, retries, late child isolation, callback safety
 * - G4 (N4-T5 / A04): Reviewer causal identity (run/worker/generation/command/provider/slot), restart attribution, turn-end vs review settlement separation
 * - G5 (N4-T6 / A05 / A06): Evidence survival across transitions, legacy historical non-promotion, pre-restore vs empty, strict validation, bounds, privacy, epistemic invariants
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
  resetDurableForTests,
  writeDurableNow
} from '../src/main/durable.js';
import {
  appendEvent,
  bindSessionProject,
  createSession,
  flushSessions,
  initSessionStore,
  resetSessionStoreForTests
} from '../src/main/session/store.js';
import { resetRecorderForTests } from '../src/main/session/recorder.js';
import { resetContinuationsForTests } from '../src/main/session/continuation.js';
import {
  authorizeBrowserInput,
  claimBrowserInput,
  configureInputDelivery,
  enqueueInput,
  listInputs,
  resetInputForTests
} from '../src/main/session/input.js';
import { resetCorrelationRegistryForTests } from '../src/main/session/correlation.js';
import { resetRequestTracesForTests } from '../src/main/session/request-trace.js';
import { resetConnectorIdentityForTests } from '../src/main/connector-identity.js';
import { resetGeminiUsageForTests } from '../src/main/session/usage.js';
import { resetAdmissionFenceForTests } from '../src/main/admission-fence.js';
import {
  onRetiredWorkersPersistNow,
  onSwarmPersistNow,
  resetAgentsForTests,
  restoreSwarmAuthorityNow
} from '../src/main/agents.js';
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
  type AgyAttemptClosedInfo,
  type AgyAttemptSpawnedInfo
} from '../src/main/agy.js';
import { addProject } from '../src/main/projects.js';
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
  MAX_RETENTION_MS,
  MAX_SEEN_INVOCATION_KEYS,
  MAX_TELEMETRY_BYTES,
  MAX_TELEMETRY_EVENTS,
  TCASE_TELEMETRY_STATE,
  TELEMETRY_EVIDENCE_BIT,
  TELEMETRY_NORMAL_FLUSH_TARGET_MS,
  TELEMETRY_SCHEMA_VERSION,
  computeAppInvocationDedupKey,
  flushTelemetryObserver,
  getInvocationLifecycleSummary,
  getTelemetryDurabilityStatus,
  lookupRetainedInvocationState,
  reconcileTelemetryFromDurableEvents,
  recordInvocationLifecycle,
  resetTelemetryObserverForTests,
  restoreTelemetryObserver,
  telemetrySnapshot,
  telemetrySummary
} from '../src/main/session/telemetry-observer.js';
import {
  DEFAULT_PORTS,
  bridgePort,
  ensureMcpBridgeLedger,
  resetBridgeForTests,
  restoreCommands,
  setBrowserOpener,
  shutdownBridge,
  startBridge
} from '../src/main/bridge.js';

(DEFAULT_PORTS as unknown as number[]).splice(0, DEFAULT_PORTS.length, 0);

const EXTENSION_ORIGIN = 'chrome-extension://abcdefabcdefabcdefabcdefabcdefab';
const SLOT_A = 'slot-n4alpha00001';
const noopDeliveryHooks = {
  applyAutomation: async () => undefined,
  changed: () => undefined
};

function stateFilePath(dir: string, stateName: string): string {
  return path.join(dir, 'state', `${stateName}.json`);
}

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
  resetTelemetryObserverForTests();
  resetAdmissionFenceForTests();
  resetReleasedCallsForTests();
  resetApprovalWaits();
  resetBlockedChatsForTests();
  resetGeminiModelsForTests();
  resetChromeProfileLookupCacheForTest();
  resetLocalStateCacheForTests();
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
    label: `N4 ${tier.toUpperCase()} (${slotId})`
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

async function startPairedBridge(dir: string): Promise<{
  base: string;
  headers: Record<string, string>;
  browserId: string;
  slot: EnrolledSlot;
  dir: string;
}> {
  setBrowserOpener(async () => undefined);
  await startBridge();
  const port = bridgePort();
  const base = `http://127.0.0.1:${port}`;
  const browserId = 'n4testbrowserid0000000000000001';
  const token = await pairBridgeToken(base, browserId);
  const slot = await enrollSyntheticGeminiSlot(dir, SLOT_A, browserId, 'pro');
  const headers = makeSlotHeaders(token, slot);
  await ensureMcpBridgeLedger();
  return { base, headers, browserId, slot, dir };
}

async function restartBridgeKeepingDisk(
  dir: string,
  slot: EnrolledSlot,
  beforeBoot?: () => Promise<void>
): Promise<{ base: string; headers: Record<string, string>; browserId: string }> {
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
  configureInputDelivery(noopDeliveryHooks);
  onSwarmPersistNow((snapshot) => writeDurableNow('swarm', snapshot, { sync: true }));
  onRetiredWorkersPersistNow((snapshot) => writeDurableNow('retired-workers', snapshot, { sync: true }));
  if (beforeBoot) await beforeBoot();

  await restoreGoalSendIntentsNow();
  await restoreSwarmAuthorityNow();
  await startBridge();
  const port = bridgePort();
  const base = `http://127.0.0.1:${port}`;
  const token = await pairBridgeToken(base, slot.browserId);
  const reenrolled = await enrollSyntheticGeminiSlot(dir, slot.slotId, slot.browserId, slot.tier);
  const headers = makeSlotHeaders(token, reenrolled);
  await restoreCommands();
  await ensureMcpBridgeLedger();
  return { base, headers, browserId: reenrolled.browserId };
}

class FakeChildProcess extends EventEmitter {
  stdout = new EventEmitter() as any;
  stderr = new EventEmitter() as any;
  pid: number | undefined;
  killed = false;
  exitCode: number | null = null;
  constructor(pid?: number) {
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
  source?: { tab: number; documentId: string; navigationEpoch: number; browserId: string; slotId?: string | null }
): Promise<{ session: Awaited<ReturnType<typeof createSession>>; draft: NonNullable<ReturnType<typeof goalViewFor>>; clientId: string }> {
  await saveConfig({
    ...getConfig(),
    goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'templates' }
  });
  const session = await createSession({
    conversationId: convId,
    provider,
    title: `N4 Goal ${convId}`,
    ...(provider === 'gemini' ? { geminiSlotId: SLOT_A, geminiConversationSlots: { [convId]: SLOT_A } } : {})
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

function makeAgentInfo(overrides: Partial<AgentInfo> & { geminiSlotId?: string }): AgentInfo & { geminiSlotId?: string } {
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
    stale: false,
    progress: null,
    ...overrides
  } as AgentInfo & { geminiSlotId?: string };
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
  resetTelemetryObserverForTests();
  resetSessionStoreForTests();
  resetDurableForTests();
  if (tempDir) {
    await removeTempDir(tempDir).catch(() => undefined);
    tempDir = null;
  }
});

// ============================================================================
// G1 — Truthful Acceptance, Goal ACK & Restart Recovery (N4-T1, N4-T2, A01)
// ============================================================================

describe('G1: Truthful acceptance, Goal ACK, and restart hydration (N4-T1 / N4-T2 / A01)', () => {
  it('G1.1: Prior-process Goal send_intent converts to unknown_outcome on boot (no-replay preserved) and hydrates as unknown with 0 accepted evidence', async () => {
    const rt = await initTempRuntime('gf-n4-g1-1-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const conv = '4101000000000001';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'G1.1 Send Intent Recovery',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    await flushSessions();

    const now = Date.now();
    await writeDurableNow(
      GOAL_SEND_INTENTS_STATE,
      {
        version: 1,
        savedAt: now,
        records: [
          {
            state: 'send_intent',
            token: 'tok-g1-1',
            conversationId: conv,
            sessionId: session.id,
            turnId: 'turn-src-g1-1',
            sendAttemptId: 'att-g1-1',
            slotId: SLOT_A,
            slotGeneration: 1,
            source: { tab: 11, documentId: 'doc-g1-1', navigationEpoch: 1, browserId: boot1.browserId, slotId: SLOT_A },
            priorRowAnchorId: 'u-prev-g1-1',
            normalizedPromptHash: hashGoalSendPrompt('Continue with verified tests'),
            reply: 'Continue with verified tests',
            createdAt: now - 500,
            updatedAt: now - 100
          }
        ]
      },
      { sync: true }
    );

    await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });

    // Boot invariant preserved: send_intent -> unknown_outcome, no-replay active!
    expect(goalUnknownSendFor(conv)?.sendAttemptId).toBe('att-g1-1');
    expect(goalSendRecordFor(conv)?.state).toBe('unknown_outcome');
    const replayArm = await armGoalSendIntentNow({
      conversationId: conv,
      token: 'tok-g1-1',
      sendAttemptId: 'att-g1-1-retry'
    });
    expect(replayArm).toEqual({ authorized: false, reason: 'unknown_outcome_unresolved' });

    // Telemetry MUST record `'unknown'`, ZERO accepted evidence!
    const sum = getInvocationLifecycleSummary();
    expect(sum.byState.accepted).toBe(0);
    expect(sum.byState.unknown).toBe(1);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(0);
    expect(sum.evidenceSummary.uncertainOutcomeCount).toBe(1);
    expect(sum.evidenceSummary.sendIntentCount).toBe(1);
  });

  it('G1.2: Persisted draft_retired with ack_without_send and nonempty observedMessageId NEVER fabricates acceptance', async () => {
    const rt = await initTempRuntime('gf-n4-g1-2-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const conv = '4102000000000002';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'G1.2 ack_without_send',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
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
            token: 'tok-g1-2',
            conversationId: conv,
            sessionId: session.id,
            turnId: 'turn-src-g1-2',
            sendAttemptId: 'att-g1-2',
            slotId: SLOT_A,
            slotGeneration: 1,
            source: null,
            priorRowAnchorId: null,
            normalizedPromptHash: hashGoalSendPrompt('Do not count as accepted'),
            reply: 'Do not count as accepted',
            createdAt: now - 500,
            updatedAt: now - 100,
            authorityOutcome: 'denied',
            retirementReason: 'ack_without_send',
            observedMessageId: 'u-nonempty-but-unconfirmed-g1-2',
            confirmedAt: null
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
    expect(sum.byState.accepted).toBe(0);
    expect(sum.byState.unknown).toBe(1);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(0);
    expect(sum.evidenceSummary.uncertainOutcomeCount).toBe(1);
  });

  it('G1.3: Persisted user_dismissed and user_retried_with_warning records NEVER fabricate acceptance', async () => {
    const rt = await initTempRuntime('gf-n4-g1-3-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const convDismiss = '4103000000000003';
    const convRetry = '4103000000000004';
    const s1 = await createSession({ conversationId: convDismiss, provider: 'gemini', title: 'Dismiss', geminiSlotId: SLOT_A });
    const s2 = await createSession({ conversationId: convRetry, provider: 'chatgpt', title: 'RetryWarn' });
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
            token: 'tok-dismiss',
            conversationId: convDismiss,
            sessionId: s1.id,
            turnId: 't-dis',
            sendAttemptId: 'att-dis',
            slotId: SLOT_A,
            slotGeneration: 1,
            source: null,
            priorRowAnchorId: null,
            normalizedPromptHash: hashGoalSendPrompt('Dismissed prompt'),
            reply: 'Dismissed prompt',
            createdAt: now - 500,
            updatedAt: now - 200,
            authorityOutcome: 'none',
            retirementReason: 'user_dismissed',
            observedMessageId: null,
            confirmedAt: null
          },
          {
            state: 'draft_retired',
            token: 'tok-retry-warn',
            conversationId: convRetry,
            sessionId: s2.id,
            turnId: 't-rw',
            sendAttemptId: 'att-rw',
            slotId: null,
            slotGeneration: null,
            source: null,
            priorRowAnchorId: null,
            normalizedPromptHash: hashGoalSendPrompt('Retried with warning'),
            reply: 'Retried with warning',
            createdAt: now - 400,
            updatedAt: now - 100,
            authorityOutcome: 'none',
            retirementReason: 'user_retried_with_warning',
            observedMessageId: null,
            confirmedAt: null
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
    expect(sum.byState.accepted).toBe(0);
    expect(sum.byState.stopped).toBe(2);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(0);
    expect(sum.evidenceSummary.uncertainOutcomeCount).toBe(2);
  });

  it('G1.4: Valid send_confirmed and reconciled draft_retired records hydrate truthfully as accepted with witnessed acceptance evidence', async () => {
    const rt = await initTempRuntime('gf-n4-g1-4-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const convA = '4104000000000001';
    const convB = '4104000000000002';
    const sA = await createSession({ conversationId: convA, provider: 'gemini', title: 'Confirmed', geminiSlotId: SLOT_A });
    const sB = await createSession({ conversationId: convB, provider: 'chatgpt', title: 'Reconciled' });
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
            token: 'tok-conf',
            conversationId: convA,
            sessionId: sA.id,
            turnId: 'turn-conf-1',
            sendAttemptId: 'att-conf-1',
            slotId: SLOT_A,
            slotGeneration: 1,
            source: { tab: 11, documentId: 'doc-conf-1', navigationEpoch: 1, browserId: boot1.browserId, slotId: SLOT_A },
            priorRowAnchorId: 'u-0',
            normalizedPromptHash: hashGoalSendPrompt('Confirmed prompt'),
            reply: 'Confirmed prompt',
            createdAt: now - 500,
            updatedAt: now - 200,
            authorityOutcome: 'granted',
            retirementReason: 'send_confirmed',
            observedMessageId: 'u-conf-1',
            confirmedAt: now - 200
          },
          {
            state: 'draft_retired',
            token: 'tok-rec',
            conversationId: convB,
            sessionId: sB.id,
            turnId: 'turn-rec-1',
            sendAttemptId: 'att-rec-1',
            slotId: null,
            slotGeneration: null,
            source: null,
            priorRowAnchorId: 'u-0',
            normalizedPromptHash: hashGoalSendPrompt('Reconciled prompt'),
            reply: 'Reconciled prompt',
            createdAt: now - 400,
            updatedAt: now - 100,
            authorityOutcome: 'none',
            retirementReason: 'reconciled',
            observedMessageId: 'u-rec-1',
            confirmedAt: now - 100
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
    expect(sum.byState.accepted).toBe(2);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(2);
    const snap = telemetrySnapshot();
    const invEvents = snap.events.filter((e) => e.kind === 'invocation');
    expect(invEvents.map((e) => e.provider).sort()).toEqual(['chatgpt', 'gemini']);
  });

  it('G1.5: Missing or ambiguous session resolves Goal provider as unknown (never defaults to gemini or active account)', async () => {
    const rt = await initTempRuntime('gf-n4-g1-5-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const convMissing = '4105000000000001';
    const now = Date.now();
    await writeDurableNow(
      GOAL_SEND_INTENTS_STATE,
      {
        version: 1,
        savedAt: now,
        records: [
          {
            state: 'draft_retired',
            token: 'tok-missing-sess',
            conversationId: convMissing,
            sessionId: 'nonexistent-session-id',
            turnId: 'turn-ms-1',
            sendAttemptId: 'att-ms-1',
            slotId: SLOT_A, // even with slotId present, missing durable session -> provider stays 'unknown' (A01)
            slotGeneration: 1,
            source: null,
            priorRowAnchorId: null,
            normalizedPromptHash: hashGoalSendPrompt('Orphan goal'),
            reply: 'Orphan goal',
            createdAt: now - 300,
            updatedAt: now - 100,
            authorityOutcome: 'none',
            retirementReason: 'send_confirmed',
            observedMessageId: 'u-ms-1',
            confirmedAt: now - 100
          }
        ]
      },
      { sync: true }
    );

    await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });

    const snap = telemetrySnapshot();
    const inv = snap.events.find((e) => e.kind === 'invocation');
    expect(inv?.kind).toBe('invocation');
    if (inv?.kind === 'invocation') {
      expect(inv.provider).toBe('unknown');
      expect(inv.slotIdHash).toBeUndefined();
    }
  });

  it('G1.6: Live /goal/ack refuses fabricated acceptance for missing fields, bare Gemini sent:true without proof, and deduplicates repeated ACKs', async () => {
    const rt = await initTempRuntime('gf-n4-g1-6-');
    tempDir = rt.dir;
    const boot = await startPairedBridge(rt.dir);

    // (a) Unarmed ChatGPT ACK with missing `sent` field -> C01: zero fabricated invocation/provenance,
    //     recorded only as an observation-only `claimed_without_send` decision (0 accepted, 0 unknown)!
    const convMissingSent = randomUUID();
    const g1 = await prepareReadyGoalDraft(convMissingSent, 'chatgpt', 't-g16-a', '201');
    resetTelemetryObserverForTests();
    await restoreTelemetryObserver();
    const ackMissing = await httpJson(
      `${boot.base}/goal/ack`,
      'POST',
      {
        conversationId: convMissingSent,
        token: g1.draft.token,
        clientId: g1.clientId,
        provider: 'chatgpt',
        reply: g1.draft.reply
      },
      boot.headers
    );
    expect(ackMissing.status).toBe(200);
    expect(ackMissing.body.acknowledged).toBe(true);
    let sum = getInvocationLifecycleSummary();
    expect(sum.totalUniqueInvocations).toBe(0);
    expect(sum.byState.accepted).toBe(0);
    expect(sum.byState.unknown).toBe(0);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(0);
    expect(
      telemetrySnapshot().orchestrationDecisions.some(
        (d) => d.decisionKind === 'claimed_without_send' && d.reasonCode === 'unarmed_goal_ack_without_send_evidence'
      )
    ).toBe(true);

    // (b) Armed Gemini ACK with bare `sent: true` and NO valid Send proof -> `unknown_outcome`, telemetry `'unknown'`, 0 accepted!
    const convGemBare = '4106000000000001';
    const src = { tab: 41, documentId: 'doc-g16-b', navigationEpoch: 1, browserId: boot.browserId, slotId: SLOT_A };
    const g2 = await prepareReadyGoalDraft(convGemBare, 'gemini', 't-g16-b', '202', src);
    resetTelemetryObserverForTests();
    await restoreTelemetryObserver();
    const armRes = await httpJson(
      `${boot.base}/goal/intent`,
      'POST',
      {
        conversationId: convGemBare,
        token: g2.draft.token,
        clientId: g2.clientId,
        sendAttemptId: 'att-g16-bare',
        provider: 'gemini',
        source: { tab: src.tab, documentId: src.documentId, navigationEpoch: src.navigationEpoch },
        priorRowAnchorId: 'u-prior-g16'
      },
      boot.headers
    );
    expect(armRes.status).toBe(200);
    expect(armRes.body.authorized).toBe(true);

    const ackBareGem = await httpJson(
      `${boot.base}/goal/ack`,
      'POST',
      {
        conversationId: convGemBare,
        token: g2.draft.token,
        clientId: g2.clientId,
        sendAttemptId: 'att-g16-bare',
        provider: 'gemini',
        clicked: true,
        sent: true
        // missing messageId / sentAt / source proof!
      },
      boot.headers
    );
    expect(ackBareGem.status).toBe(200);
    expect(ackBareGem.body.outcome).toBe('unknown_outcome');
    sum = getInvocationLifecycleSummary();
    expect(sum.byState.accepted).toBe(0);
    expect(sum.byState.unknown).toBe(1);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(0);
    expect(sum.totalUniqueInvocations).toBe(1);

    // (c) Valid armed Gemini Send proof + repeated duplicate ACK -> accepted ONCE (no double-count)
    resetTelemetryObserverForTests();
    const convGemOk = '4106000000000002';
    const srcOk = { tab: 42, documentId: 'doc-g16-c', navigationEpoch: 1, browserId: boot.browserId, slotId: SLOT_A };
    const g3 = await prepareReadyGoalDraft(convGemOk, 'gemini', 't-g16-c', '42', srcOk);
    resetTelemetryObserverForTests();
    await restoreTelemetryObserver();
    const armOk = await httpJson(
      `${boot.base}/goal/intent`,
      'POST',
      {
        conversationId: convGemOk,
        token: g3.draft.token,
        clientId: g3.clientId,
        sendAttemptId: 'att-g16-ok',
        provider: 'gemini',
        source: { tab: srcOk.tab, documentId: srcOk.documentId, navigationEpoch: srcOk.navigationEpoch },
        priorRowAnchorId: 'u-prior-ok'
      },
      boot.headers
    );
    expect(armOk.status).toBe(200);
    const ackPayload = {
      conversationId: convGemOk,
      token: g3.draft.token,
      clientId: g3.clientId,
      sendAttemptId: 'att-g16-ok',
      provider: 'gemini',
      clicked: true,
      sent: true,
      source: { tab: srcOk.tab, documentId: srcOk.documentId, navigationEpoch: srcOk.navigationEpoch },
      sourceTurnId: g3.draft.turnId,
      priorRowAnchorId: 'u-prior-ok',
      messageId: 'u-sent-ok-1',
      sentAt: Date.now(),
      reply: g3.draft.reply
    };
    const r1 = await httpJson(`${boot.base}/goal/ack`, 'POST', ackPayload, boot.headers);
    expect(r1.status).toBe(200);
    expect(r1.body.acknowledged).toBe(true);
    expect(r1.body.geminiPrime).toBe(true);
    const r2 = await httpJson(`${boot.base}/goal/ack`, 'POST', ackPayload, boot.headers);
    expect(r2.status).toBe(200);

    sum = getInvocationLifecycleSummary();
    expect(sum.totalUniqueInvocations).toBe(1);
    expect(sum.byState.accepted).toBe(1);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(1);
  });

  it('G1.7: Session input browser/send-authorized hydrates as send_intent (never accepted) while sent hydrates as accepted with configured model/effort', async () => {
    const rt = await initTempRuntime('gf-n4-g1-7-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const convAuth = '4107000000000001';
    const convSent = '4107000000000002';
    const sAuth = await createSession({ conversationId: convAuth, provider: 'gemini', title: 'AuthOnly', geminiSlotId: SLOT_A });
    const sSent = await createSession({ conversationId: convSent, provider: 'chatgpt', title: 'SentInput' });
    await flushSessions();

    const rowAuth = await enqueueInput({
      id: randomUUID(),
      sessionId: sAuth.id,
      provider: 'gemini',
      text: 'Authorized but crash before send',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'neon',
      reasoningEffort: 'high'
    });
    expect(await claimBrowserInput(rowAuth.id, 'owner-g17', convAuth, false)).not.toBeNull();
    expect(await authorizeBrowserInput(rowAuth.id, 'owner-g17', convAuth)).toBe(true);

    const rowSent = await enqueueInput({
      id: randomUUID(),
      sessionId: sSent.id,
      provider: 'chatgpt',
      text: 'Sent input prompt',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'gpt-6-thinking',
      reasoningEffort: 'xhigh'
    });
    expect(await claimBrowserInput(rowSent.id, 'owner-g17-s', convSent, false)).not.toBeNull();
    const ackRes = await httpJson(
      `${boot1.base}/input/ack`,
      'POST',
      { id: rowSent.id, owner: 'owner-g17-s', conversationId: convSent, messageId: 'u-sent-g17' },
      boot1.headers
    );
    expect(ackRes.status).toBe(200);

    const rowsCheck = await listInputs();
    expect(rowsCheck.find((r) => r.id === rowAuth.id)?.state).toBe('browser');
    expect(rowsCheck.find((r) => r.id === rowSent.id)?.state).toBe('sent');

    // Simulate restart with missing telemetry so hydration reconciles both inputs from durable rows
    await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
      await fs.rm(stateFilePath(rt.dir, TCASE_TELEMETRY_STATE), { force: true });
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });

    const sum = getInvocationLifecycleSummary();
    expect(sum.byState.send_intent).toBe(1);
    expect(sum.byState.accepted).toBe(1);
    expect(sum.evidenceSummary.sendIntentCount).toBe(1);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(1);
    expect(sum.byConfiguredModel['neon']).toBe(1);
    expect(sum.byConfiguredModel['gpt-6-thinking']).toBe(1);
    expect(sum.byConfiguredEffort['high']).toBe(1);
    expect(sum.byConfiguredEffort['xhigh']).toBe(1);
    expect(sum.byObservedModel['unknown']).toBe(2);
  });

  it('G1.8: Claimed-without-send preserves crossedSendBoundary=false (0 invocations) while send_intent failure records failed without fabricating acceptance', async () => {
    const rt = await initTempRuntime('gf-n4-g1-8-');
    tempDir = rt.dir;
    const boot = await startPairedBridge(rt.dir);

    const convClaim = randomUUID();
    const s1 = await createSession({ conversationId: convClaim, provider: 'chatgpt', title: 'ClaimFail' });
    const row1 = await enqueueInput({
      id: randomUUID(),
      sessionId: s1.id,
      provider: 'chatgpt',
      text: 'Never sent',
      mode: 'auto',
      dueAt: Date.now(),
      model: null,
      reasoningEffort: null
    });
    const claimRes = await httpJson(
      `${boot.base}/input/claim`,
      'POST',
      { id: row1.id, conversationId: convClaim, owner: 'owner-c1', provider: 'chatgpt' },
      boot.headers
    );
    expect(claimRes.status).toBe(200);
    const failBeforeSend = await httpJson(
      `${boot.base}/input/fail`,
      'POST',
      { id: row1.id, owner: 'owner-c1', conversationId: convClaim, error: 'composer_missing' },
      boot.headers
    );
    expect(failBeforeSend.status).toBe(200);

    let sum = getInvocationLifecycleSummary();
    expect(sum.totalUniqueInvocations).toBe(0);
    expect(sum.decisionCounts.claimed_without_send).toBe(1);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(0);

    // Now cross Send boundary via /input/claim { authorize: true } (`send_intent`) then fail -> records `'failed'` WITHOUT acceptance
    const convCrossed = randomUUID();
    const s2 = await createSession({ conversationId: convCrossed, provider: 'chatgpt', title: 'CrossedFail' });
    const row2 = await enqueueInput({
      id: randomUUID(),
      sessionId: s2.id,
      provider: 'chatgpt',
      text: 'Crossed send',
      mode: 'auto',
      dueAt: Date.now(),
      model: null,
      reasoningEffort: null
    });
    await httpJson(`${boot.base}/input/claim`, 'POST', { id: row2.id, conversationId: convCrossed, owner: 'owner-c2', provider: 'chatgpt' }, boot.headers);
    const authRes = await httpJson(
      `${boot.base}/input/claim`,
      'POST',
      { id: row2.id, conversationId: convCrossed, owner: 'owner-c2', provider: 'chatgpt', authorize: true },
      boot.headers
    );
    expect(authRes.status).toBe(200);
    expect(authRes.body.ok).toBe(true);
    await httpJson(`${boot.base}/input/fail`, 'POST', { id: row2.id, owner: 'owner-c2', conversationId: convCrossed, error: 'send_lost' }, boot.headers);

    sum = getInvocationLifecycleSummary();
    expect(sum.totalUniqueInvocations).toBe(1);
    expect(sum.byState.failed).toBe(1);
    expect(sum.evidenceSummary.sendIntentCount).toBe(1);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(0);
  });
});

// ============================================================================
// G2 — Restart Reconciliation, Crash Window & Deduplication (N4-T3 / A02)
// ============================================================================

describe('G2: Crash-window reconciliation, transitions, tombstones, and deduplication (N4-T3 / A02)', () => {
  it('G2.1–G2.3: Valid-but-stale telemetry reconciles missing attempts AND upgrades retained send_intent -> accepted on restart', async () => {
    const rt = await initTempRuntime('gf-n4-g2-1-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const convUpgrade = '4201000000000001';
    const convMissing = '4201000000000002';
    const s1 = await createSession({ conversationId: convUpgrade, provider: 'gemini', title: 'Upgrade', geminiSlotId: SLOT_A });
    const s2 = await createSession({ conversationId: convMissing, provider: 'chatgpt', title: 'Missing' });
    await flushSessions();

    const now = Date.now();
    // Persist a VALID telemetry file containing ONLY `send_intent` for convUpgrade (and NOTHING for convMissing),
    // simulating a process crash inside the 300ms flush window AFTER durable commit!
    resetTelemetryObserverForTests();
    await restoreTelemetryObserver(now);
    recordInvocationLifecycle(
      {
        role: 'prime',
        provider: 'gemini',
        scopeId: convUpgrade,
        conversationId: convUpgrade,
        sessionId: s1.id,
        invocationAttemptId: 'goal-send:att-g2-up',
        lineageCommandId: 'goal:t-g2-up',
        state: 'send_intent',
        evidencedSendIntent: true,
        observedAt: now - 500
      },
      now - 500
    );
    await flushTelemetryObserver(now);
    const staleTelemetrySnapshot = await fs.readFile(stateFilePath(rt.dir, TCASE_TELEMETRY_STATE), 'utf8');

    // Write newer durable Goal Send records (`send_confirmed` for BOTH convUpgrade and convMissing)
    await writeDurableNow(
      GOAL_SEND_INTENTS_STATE,
      {
        version: 1,
        savedAt: now,
        records: [
          {
            state: 'draft_retired',
            token: 'tok-g2-up',
            conversationId: convUpgrade,
            sessionId: s1.id,
            turnId: 't-g2-up',
            sendAttemptId: 'att-g2-up',
            slotId: SLOT_A,
            slotGeneration: 1,
            source: { tab: 22, documentId: 'doc-g2-up', navigationEpoch: 1, browserId: boot1.browserId, slotId: SLOT_A },
            priorRowAnchorId: 'u-0',
            normalizedPromptHash: hashGoalSendPrompt('Upgraded prompt'),
            reply: 'Upgraded prompt',
            createdAt: now - 600,
            updatedAt: now - 100,
            authorityOutcome: 'granted',
            retirementReason: 'send_confirmed',
            observedMessageId: 'u-up-1',
            confirmedAt: now - 100
          },
          {
            state: 'draft_retired',
            token: 'tok-g2-miss',
            conversationId: convMissing,
            sessionId: s2.id,
            turnId: 't-g2-miss',
            sendAttemptId: 'att-g2-miss',
            slotId: null,
            slotGeneration: null,
            source: null,
            priorRowAnchorId: 'u-0',
            normalizedPromptHash: hashGoalSendPrompt('Missing prompt'),
            reply: 'Missing prompt',
            createdAt: now - 500,
            updatedAt: now - 50,
            authorityOutcome: 'none',
            retirementReason: 'send_confirmed',
            observedMessageId: 'u-miss-1',
            confirmedAt: now - 50
          }
        ]
      },
      { sync: true }
    );

    await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
      // Restore exact valid-but-stale telemetry file onto disk before boot!
      await fs.writeFile(stateFilePath(rt.dir, TCASE_TELEMETRY_STATE), staleTelemetrySnapshot, 'utf8');
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
      // Before bridge reconciliation, stale valid JSON looked falsely complete!
      expect(getTelemetryDurabilityStatus().incompleteObservation).toBe(false);
    });

    const sum = getInvocationLifecycleSummary();
    expect(sum.totalUniqueInvocations).toBe(2);
    expect(sum.byState.send_intent).toBe(0);
    expect(sum.byState.accepted).toBe(2);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(2);
    expect(getTelemetryDurabilityStatus().incompleteObservation).toBe(true);
    expect(getTelemetryDurabilityStatus().incompleteReasons).toContain('reconciled_missing_telemetry_from_durable_evidence');
  });

  it('G2.4–G2.7: Existing unknown resolves via late exact acceptance, repeated reconciliation is idempotent, and terminal/stopped never regress', async () => {
    const rt = await initTempRuntime('gf-n4-g2-4-');
    tempDir = rt.dir;
    const t0 = 1_767_100_000_000;

    // 1. Existing `unknown` resolved by late exact acceptance evidence
    recordInvocationLifecycle(
      {
        role: 'prime',
        provider: 'gemini',
        scopeId: 'conv-g2-unk',
        conversationId: 'conv-g2-unk',
        invocationAttemptId: 'goal-send:att-unk-1',
        state: 'unknown',
        evidencedSendIntent: true,
        evidencedUncertain: true,
        observedAt: t0
      },
      t0
    );
    // Cannot regress unknown -> dispatched
    const noRegress = recordInvocationLifecycle(
      {
        role: 'prime',
        provider: 'gemini',
        scopeId: 'conv-g2-unk',
        conversationId: 'conv-g2-unk',
        invocationAttemptId: 'goal-send:att-unk-1',
        state: 'dispatched',
        observedAt: t0 + 10
      },
      t0 + 10
    );
    expect(noRegress?.lifecycleState).toBe('unknown');

    // Late exact acceptance resolves `unknown` -> `accepted`!
    const rec1 = reconcileTelemetryFromDurableEvents(
      [
        {
          role: 'prime',
          provider: 'gemini',
          scopeId: 'conv-g2-unk',
          conversationId: 'conv-g2-unk',
          invocationAttemptId: 'goal-send:att-unk-1',
          state: 'accepted',
          evidencedAcceptance: true,
          observedAt: t0 + 50
        }
      ],
      t0 + 50
    );
    expect(rec1).toEqual({ reconciled: 1, skippedDuplicates: 0 });
    expect(getInvocationLifecycleSummary(t0 + 60).byState.accepted).toBe(1);
    expect(getInvocationLifecycleSummary(t0 + 60).evidenceSummary.providerAcceptedWitnessedCount).toBe(1);

    // 2. Repeated reconciliation is strictly idempotent
    const rec2 = reconcileTelemetryFromDurableEvents(
      [
        {
          role: 'prime',
          provider: 'gemini',
          scopeId: 'conv-g2-unk',
          conversationId: 'conv-g2-unk',
          invocationAttemptId: 'goal-send:att-unk-1',
          state: 'accepted',
          evidencedAcceptance: true,
          observedAt: t0 + 55
        }
      ],
      t0 + 60
    );
    expect(rec2).toEqual({ reconciled: 0, skippedDuplicates: 1 });
    expect(getInvocationLifecycleSummary(t0 + 60).totalUniqueInvocations).toBe(1);

    // 3. Out-of-order terminal followed by late accepted: terminal NEVER regresses AND acceptance evidence IS preserved!
    recordInvocationLifecycle(
      {
        role: 'prime',
        provider: 'chatgpt',
        scopeId: 'conv-g2-ooo',
        conversationId: 'conv-g2-ooo',
        invocationAttemptId: 'att-ooo-1',
        state: 'terminal',
        evidencedAcceptance: false,
        evidencedTerminal: true,
        observedAt: t0 + 100
      },
      t0 + 100
    );
    const lateAcc = recordInvocationLifecycle(
      {
        role: 'prime',
        provider: 'chatgpt',
        scopeId: 'conv-g2-ooo',
        conversationId: 'conv-g2-ooo',
        invocationAttemptId: 'att-ooo-1',
        state: 'accepted',
        evidencedAcceptance: true,
        observedAt: t0 + 110
      },
      t0 + 110
    );
    expect(lateAcc?.lifecycleState).toBe('terminal');
    expect(lateAcc?.evidencedAcceptance).toBe(true);
    expect(lateAcc?.evidencedTerminal).toBe(true);

    // 4. Stopped outcome NEVER regresses to accepted, while preserving late acceptance bit if observed
    recordInvocationLifecycle(
      {
        role: 'prime',
        provider: 'chatgpt',
        scopeId: 'conv-g2-stop',
        conversationId: 'conv-g2-stop',
        invocationAttemptId: 'att-stop-1',
        state: 'stopped',
        observedAt: t0 + 120
      },
      t0 + 120
    );
    const afterStop = recordInvocationLifecycle(
      {
        role: 'prime',
        provider: 'chatgpt',
        scopeId: 'conv-g2-stop',
        conversationId: 'conv-g2-stop',
        invocationAttemptId: 'att-stop-1',
        state: 'accepted',
        evidencedAcceptance: true,
        observedAt: t0 + 130
      },
      t0 + 130
    );
    expect(afterStop?.lifecycleState).toBe('stopped');
    expect(afterStop?.evidencedAcceptance).toBe(true);
  });

  it('G2.8–G2.12: Retained tombstone without event body, TTL/eviction flags, missing exact ID non-fabrication, persistence, and provider-update coalescing', async () => {
    const rt = await initTempRuntime('gf-n4-g2-8-');
    tempDir = rt.dir;
    const t0 = 1_767_200_000_000;

    // 1. Retained tombstone without event body suppresses duplicate count & preserves bitmask `e`
    const tombKey = computeAppInvocationDedupKey({
      provider: 'gemini',
      role: 'prime',
      scopeId: 'conv-tomb',
      invocationAttemptId: 'att-tomb-1'
    });
    await writeDurableNow(
      TCASE_TELEMETRY_STATE,
      {
        version: TELEMETRY_SCHEMA_VERSION,
        basis: 'observation_only',
        liveQuotaSavingsClaim: 'NOT_RUN',
        automaticControlCoupled: false,
        events: [],
        quotaSlots: [],
        seenInvocationKeys: [
          {
            k: tombKey,
            s: 'send_intent',
            t: t0,
            e: TELEMETRY_EVIDENCE_BIT.sendIntent
          }
        ],
        eventRingEvicted: true
      },
      { sync: true }
    );
    resetTelemetryObserverForTests();
    await restoreTelemetryObserver(t0 + 1_000);
    expect(getTelemetryDurabilityStatus().incompleteObservation).toBe(true);
    expect(getTelemetryDurabilityStatus().incompleteReasons).toContain('event_ring_evicted');

    // Replaying/advancing on tombstone-only key advances tombstone monotonically WITHOUT creating a new event body!
    const tombAdvance = reconcileTelemetryFromDurableEvents(
      [
        {
          role: 'prime',
          provider: 'gemini',
          scopeId: 'conv-tomb',
          conversationId: 'conv-tomb',
          invocationAttemptId: 'att-tomb-1',
          state: 'accepted',
          evidencedAcceptance: true,
          observedAt: t0 + 1_100
        }
      ],
      t0 + 1_100
    );
    expect(tombAdvance.reconciled).toBe(1);
    expect(getInvocationLifecycleSummary(t0 + 1_200).totalUniqueInvocations).toBe(0); // tombstone suppressed re-insertion!
    const retained = lookupRetainedInvocationState({
      provider: 'gemini',
      role: 'prime',
      scopeId: 'conv-tomb',
      invocationAttemptId: 'att-tomb-1'
    });
    expect(retained.seen).toBe(true);
    expect(retained.state).toBe('accepted');
    expect((retained.evidenceMask & TELEMETRY_EVIDENCE_BIT.providerAccepted) !== 0).toBe(true);
    expect((retained.evidenceMask & TELEMETRY_EVIDENCE_BIT.sendIntent) !== 0).toBe(true);

    // 2. Evidence flags persist cleanly across flush -> reset -> restore AND provider update `unknown -> gemini` coalesces with 0 double-count!
    resetTelemetryObserverForTests();
    await restoreTelemetryObserver(t0);
    recordInvocationLifecycle(
      {
        role: 'prime',
        provider: 'unknown',
        scopeId: 'conv-prov-up',
        conversationId: 'conv-prov-up',
        invocationAttemptId: 'goal-send:att-prov-1',
        state: 'send_intent',
        evidencedSendIntent: true,
        observedAt: t0
      },
      t0
    );
    reconcileTelemetryFromDurableEvents(
      [
        {
          role: 'prime',
          provider: 'gemini',
          scopeId: 'conv-prov-up',
          conversationId: 'conv-prov-up',
          invocationAttemptId: 'goal-send:att-prov-1',
          state: 'accepted',
          evidencedAcceptance: true,
          observedAt: t0 + 100
        }
      ],
      t0 + 100
    );
    expect(getInvocationLifecycleSummary(t0 + 200).totalUniqueInvocations).toBe(1);
    await flushTelemetryObserver(t0 + 200);
    resetTelemetryObserverForTests();
    await restoreTelemetryObserver(t0 + 300);

    const afterRestartSum = getInvocationLifecycleSummary(t0 + 300);
    expect(afterRestartSum.totalUniqueInvocations).toBe(1);
    expect(afterRestartSum.evidenceSummary.sendIntentCount).toBe(1);
    expect(afterRestartSum.evidenceSummary.providerAcceptedWitnessedCount).toBe(1);

    // 3. TTL expiry prunes records older than 14 days
    const expiredSnap = telemetrySnapshot(t0 + MAX_RETENTION_MS + 10_000);
    expect(expiredSnap.events).toHaveLength(0);
    expect(expiredSnap.retainedSeenKeysCount).toBe(0);
  });

  it('G2.10: Durable command receipt without exact invocationAttemptId marks incomplete gap and does NOT fabricate attemptIndex from retained counts', async () => {
    const rt = await initTempRuntime('gf-n4-g2-10-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const conv = '4210000000000001';
    const cmdId = 'cmd-missing-attid-1';
    const now = Date.now();
    // Pre-populate 3 retained attempts under lineage `cmd:${cmdId}` in telemetry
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
          observedAt: now - 1_000 + i * 10
        },
        now - 1_000 + i * 10
      );
    }
    await flushTelemetryObserver(now);

    // Persist a legacy/incomplete committed command receipt WITHOUT `invocationAttemptId` or `invocationAttemptIndex`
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
            geminiPrimeSessionId: 'sess-leg-1',
            geminiPrimeDocument: {
              tab: 55,
              documentId: 'doc-leg-1',
              navigationEpoch: 1,
              browserId: boot1.browserId
            }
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

    const dur = getTelemetryDurabilityStatus();
    expect(dur.incompleteObservation).toBe(true);
    expect(dur.incompleteReasons).toContain('unattributed_durable_receipt_missing_attempt_id');
    // Must NOT fabricate attempt-4 or inject false acceptance onto retained failed attempt-1 (R02)!
    expect(getInvocationLifecycleSummary().totalUniqueInvocations).toBe(3);
    expect(getInvocationLifecycleSummary().byState.failed).toBe(3);
    expect(getInvocationLifecycleSummary().evidenceSummary.providerAcceptedWitnessedCount).toBe(0);
  });
});

// ============================================================================
// G3 — AGY Pre-Dispatch & Execution Attribution (N4-T4 / A03)
// ============================================================================

describe('G3: AGY pre-dispatch rejection and local execution attribution (mock ChildProcess & synthetic NDJSON only)', () => {
  async function setupFakeAgyEnv(prefix: string): Promise<{ dir: string; workspaceDir: string; projectId: string; fakeBin: string }> {
    const rt = await initTempRuntime(prefix);
    tempDir = rt.dir;
    const fakeBin = path.join(rt.dir, 'fake-agy.bin');
    await fs.writeFile(fakeBin, '#!/bin/sh\nexit 0\n', 'utf8');
    process.env.GF_AGY_BIN = fakeBin;
    const project = await addProject(rt.workspaceDir);
    return { ...rt, projectId: project.id, fakeBin };
  }

  function installQuickProbeSpawner(
    runChildFactory: (args: readonly string[], runCallIndex: number) => ChildProcess
  ): { runCalls: string[][] } {
    const runCalls: string[][] = [];
    setAgySpawnerForTests((_cmd, args) => {
      if (args[0] === '--version') {
        const p = new FakeChildProcess(9001);
        queueMicrotask(() => {
          p.emit('spawn');
          p.stdout.emit('data', '1.5.25\n');
          p.emit('close', 0);
        });
        return p as unknown as ChildProcess;
      }
      if (args[0] === 'models') {
        const p = new FakeChildProcess(9002);
        queueMicrotask(() => {
          p.emit('spawn');
          p.stdout.emit(
            'data',
            [
              'gemini-4-neon-high\tGemini 4 Neon (High)',
              'gemini-4-carbon\tGemini 4 Carbon'
            ].join('\n') + '\n'
          );
          p.emit('close', 0);
        });
        return p as unknown as ChildProcess;
      }
      const idx = runCalls.length;
      runCalls.push([...args]);
      return runChildFactory(args, idx);
    });
    return { runCalls };
  }

  it('G3.1–G3.3: Local preflight rejections, sync spawn throw, and async pre-spawn error produce ZERO dispatched invocations', async () => {
    const env = await setupFakeAgyEnv('gf-n4-g3-1-');
    const spawned: AgyAttemptSpawnedInfo[] = [];
    const rejected: string[] = [];
    const closed: AgyAttemptClosedInfo[] = [];

    // 1. Local preflight rejections (invalid mode, invalid effort, slash command, empty prompt, disabled, readOnly auto, aborted)
    const preflightCases = [
      { mode: 'bogus' as any, prompt: 'ok', projectId: env.projectId },
      { mode: 'plan' as const, effort: 'low' as any, prompt: 'ok', projectId: env.projectId },
      { mode: 'plan' as const, prompt: '/goal hi', projectId: env.projectId },
      { mode: 'plan' as const, prompt: '   ', projectId: env.projectId }
    ];
    for (const req of preflightCases) {
      const res = await admitAgyTurn(req, {
        callbacks: {
          onPreDispatchRejected: (info) => rejected.push(info.reason),
          onAttemptSpawned: (info) => spawned.push(info)
        }
      });
      expect(res.result?.ok).toBe(false);
    }
    // Aborted before spawn
    const ac = new AbortController();
    ac.abort();
    const abortRes = await admitAgyTurn(
      { mode: 'plan', prompt: 'ok', projectId: env.projectId },
      {
        signal: ac.signal,
        callbacks: {
          onPreDispatchRejected: (info) => rejected.push(info.reason),
          onAttemptSpawned: (info) => spawned.push(info)
        }
      }
    );
    expect(abortRes.result?.reason).toBe('stopped');

    // Sync spawnChild throw
    installQuickProbeSpawner(() => {
      throw new Error('EACCES sync spawn error');
    });
    const syncThrowRes = await admitAgyTurn(
      { mode: 'plan', prompt: 'run sync fail', projectId: env.projectId, model: 'gemini-4-neon-high', effort: 'high' },
      {
        callbacks: {
          onPreDispatchRejected: (info) => rejected.push(info.reason),
          onAttemptSpawned: (info) => spawned.push(info)
        }
      }
    );
    expect(syncThrowRes.result?.ok).toBe(false);

    // Async pre-spawn error (`error` emitted without `spawn` and pid=undefined)
    installQuickProbeSpawner(() => {
      const p = new FakeChildProcess(undefined);
      queueMicrotask(() => {
        p.emit('error', new Error('ENOENT async spawn error'));
        p.emit('close', null);
      });
      return p as unknown as ChildProcess;
    });
    const asyncErrAdmitted = await admitAgyTurn(
      { mode: 'plan', prompt: 'run async fail', projectId: env.projectId, model: 'gemini-4-neon-high', effort: 'high' },
      {
        callbacks: {
          onPreDispatchRejected: (info) => rejected.push(info.reason),
          onAttemptSpawned: (info) => spawned.push(info),
          onAttemptClosed: (info) => closed.push(info)
        }
      }
    );
    const asyncErrResult = await asyncErrAdmitted.promise;
    expect(asyncErrResult.ok).toBe(false);

    expect(spawned).toHaveLength(0);
    expect(rejected.length).toBeGreaterThanOrEqual(6);
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ spawned: false, spawnError: true, sawProviderProgress: false });
  });

  it('G3.4–G3.6: Distinguishes confirmed OS spawn (localDispatch), CLI init alone (NOT acceptance), and actual provider response (acceptance + terminal)', async () => {
    const env = await setupFakeAgyEnv('gf-n4-g3-4-');
    const spawned: AgyAttemptSpawnedInfo[] = [];
    const closed: AgyAttemptClosedInfo[] = [];
    let sawInit = false;

    // 1. Spawn exits non-zero WITHOUT init or provider progress
    installQuickProbeSpawner(() => {
      const p = new FakeChildProcess(9101);
      queueMicrotask(() => {
        p.emit('spawn');
        p.stderr.emit('data', 'Error: transport failed\n');
        p.emit('close', 1);
      });
      return p as unknown as ChildProcess;
    });
    const noProg = await admitAgyTurn(
      { mode: 'plan', prompt: 'no progress', projectId: env.projectId, model: 'gemini-4-neon-high', effort: 'high' },
      {
        callbacks: {
          onAttemptSpawned: (info) => spawned.push(info),
          onAttemptClosed: (info) => closed.push(info)
        }
      }
    );
    await noProg.promise;
    expect(spawned).toHaveLength(1);
    expect(closed[0]).toMatchObject({ spawned: true, sawInit: false, sawProviderProgress: false, succeeded: false });

    // 2. CLI `init` NDJSON ONLY (no agent_response / tool / SUCCESS) -> sawInit: true, sawProviderProgress: false!
    installQuickProbeSpawner(() => {
      const p = new FakeChildProcess(9102);
      queueMicrotask(() => {
        p.emit('spawn');
        p.stdout.emit('data', JSON.stringify({ event: 'init', conversation_id: 'c-init', init: { permission_mode: 'request-review', model: 'gemini-4-neon-high' } }) + '\n');
        p.emit('close', 1);
      });
      return p as unknown as ChildProcess;
    });
    const initOnly = await admitAgyTurn(
      { mode: 'plan', prompt: 'init only', projectId: env.projectId, model: 'gemini-4-neon-high', effort: 'high' },
      {
        callbacks: {
          onInit: () => { sawInit = true; },
          onAttemptSpawned: (info) => spawned.push(info),
          onAttemptClosed: (info) => closed.push(info)
        }
      }
    );
    await initOnly.promise;
    expect(sawInit).toBe(true);
    expect(closed[1]).toMatchObject({ spawned: true, sawInit: true, sawProviderProgress: false, succeeded: false });

    // 3. Actual evidenced agent_response + result(SUCCESS) -> sawProviderProgress: true, succeeded: true!
    installQuickProbeSpawner(() => {
      const p = new FakeChildProcess(9103);
      queueMicrotask(() => {
        p.emit('spawn');
        p.stdout.emit('data', JSON.stringify({ event: 'init', conversation_id: 'c-ok', init: { permission_mode: 'request-review', model: 'gemini-4-neon-high' } }) + '\n');
        p.stdout.emit('data', JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '{"action":"stop","reply":""}' } }) + '\n');
        p.stdout.emit('data', JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '{"action":"stop","reply":""}' } }) + '\n');
        p.emit('close', 0);
      });
      return p as unknown as ChildProcess;
    });
    const okRun = await admitAgyTurn(
      { mode: 'plan', prompt: 'actual response', projectId: env.projectId, model: 'gemini-4-neon-high', effort: 'high' },
      {
        callbacks: {
          onAttemptSpawned: (info) => spawned.push(info),
          onAttemptClosed: (info) => closed.push(info)
        }
      }
    );
    const okRes = await okRun.promise;
    expect(okRes.ok).toBe(true);
    expect(closed[2]).toMatchObject({ spawned: true, sawInit: true, sawProviderProgress: true, succeeded: true });
  });

  it('G3.7–G3.9: Internal retry assigns separate attempt identities, ignores late events from old child, and isolates throwing observer callbacks', async () => {
    const env = await setupFakeAgyEnv('gf-n4-g3-7-');
    const spawned: AgyAttemptSpawnedInfo[] = [];
    const closed: AgyAttemptClosedInfo[] = [];
    const textDeltas: string[] = [];
    let firstChild: FakeChildProcess | null = null;

    const { runCalls } = installQuickProbeSpawner((_args, idx) => {
      if (idx === 0) {
        const p0 = new FakeChildProcess(9201);
        firstChild = p0;
        queueMicrotask(() => {
          p0.emit('spawn');
          p0.stderr.emit('data', 'Error: --effort is not supported for model gemini-4-carbon\n');
          p0.emit('close', 1);
        });
        return p0 as unknown as ChildProcess;
      }
      const p1 = new FakeChildProcess(9202);
      queueMicrotask(() => {
        // Inject LATE events from the abandoned first child AFTER retry child became entry.child!
        firstChild?.stdout.emit(
          'data',
          JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'CONTAMINATED_LATE_OLD_CHILD' } }) + '\n'
        );
        firstChild?.emit('error', new Error('late old child error'));
        firstChild?.emit('close', 1);

        p1.emit('spawn');
        p1.stdout.emit('data', JSON.stringify({ event: 'init', conversation_id: 'c-retry-ok', init: { permission_mode: 'request-review', model: 'gemini-4-carbon' } }) + '\n');
        p1.stdout.emit('data', JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'RETRY_CLEAN_ANSWER' } }) + '\n');
        p1.stdout.emit('data', JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'RETRY_CLEAN_ANSWER' } }) + '\n');
        p1.emit('close', 0);
      });
      return p1 as unknown as ChildProcess;
    });

    const admitted = await admitAgyTurn(
      { mode: 'plan', prompt: 'retry test', projectId: env.projectId, model: 'gemini-4-carbon', effort: 'high' },
      {
        callbacks: {
          onAttemptSpawned: (info) => {
            spawned.push(info);
            throw new Error('observer boom onAttemptSpawned');
          },
          onInit: () => {
            throw new Error('observer boom onInit');
          },
          onTextDelta: (delta) => {
            textDeltas.push(delta);
            throw new Error('observer boom onTextDelta');
          },
          onAttemptClosed: (info) => {
            closed.push(info);
            throw new Error('observer boom onAttemptClosed');
          }
        }
      }
    );
    const res = await admitted.promise;

    // Execution policy & output 100% preserved despite throwing callbacks and late old child events!
    expect(res.ok).toBe(true);
    expect(res.response).toBe('RETRY_CLEAN_ANSWER');
    expect(res.response).not.toContain('CONTAMINATED_LATE_OLD_CHILD');
    expect(textDeltas).toEqual(['RETRY_CLEAN_ANSWER']);
    expect(runCalls).toHaveLength(2);
    expect(runCalls[0]).toContain('--effort');
    expect(runCalls[1]).not.toContain('--effort');

    // Distinct attempt identities across internal retry!
    expect(spawned).toHaveLength(2);
    expect(spawned[0]).toMatchObject({ attemptIndex: 0, isRetry: false });
    expect(spawned[1]).toMatchObject({ attemptIndex: 1, isRetry: true, retryReason: 'effort_not_supported' });
    expect(closed).toHaveLength(2);
    expect(closed[0]).toMatchObject({ attemptIndex: 0, spawned: true, willRetry: true, retryReason: 'effort_not_supported', sawProviderProgress: false });
    expect(closed[1]).toMatchObject({ attemptIndex: 1, spawned: true, willRetry: false, sawProviderProgress: true, succeeded: true });
  });

  it('G3.10: Goal Judge AGY integration emits 0 dispatched on local pre-spawn rejection and distinct telemetry on actual spawn/init/response', async () => {
    const env = await setupFakeAgyEnv('gf-n4-g3-10-');
    const cfg = getConfig();
    await saveConfig({
      ...cfg,
      ui: {
        ...cfg.ui,
        agyEnabled: true,
        agyModel: 'gemini-4-neon-high',
        agyEffort: 'high',
        goalTemporaryProvider: 'agy'
      },
      goal: {
        ...cfg.goal,
        enabled: true,
        mode: 'goal',
        backend: 'chatgpt'
      }
    });

    // 1. AGY local spawn fails synchronously -> 0 AGY dispatched invocations, emits `goal_pre_dispatch_rejected`!
    installQuickProbeSpawner(() => {
      throw new Error('sync spawn failure in goal judge');
    });
    const conv1 = '4310000000000001';
    const sess1 = await createSession({ conversationId: conv1, provider: 'gemini', title: 'G3.10a' });
    await bindSessionProject(sess1.id, env.projectId);
    await appendEvent(sess1.id, { time: Date.now() - 2000, source: 'extension', kind: 'user_message', turnId: 't-g310a', messageId: 'u-1', message: { text: 'Do X', chars: 4, truncated: false } });
    await appendEvent(sess1.id, { time: Date.now() - 1000, source: 'extension', kind: 'assistant_message', turnId: 't-g310a', messageId: 'a-1', final: true, message: { text: 'Working on X', chars: 12, truncated: false } });
    await flushSessions();
    resetTelemetryObserverForTests();
    await restoreTelemetryObserver();

    startGoalDraft({ sessionId: sess1.id, conversationId: conv1, turnId: 't-g310a', clientId: 'c1' });
    await vi.waitFor(
      () => expect(telemetrySnapshot().orchestrationDecisions.some((d) => d.decisionKind === 'goal_pre_dispatch_rejected' && d.reasonCode === 'agy_transport_error')).toBe(true),
      { timeout: 5_000, interval: 20 }
    );
    expect(getInvocationLifecycleSummary().byRole.goal_judge).toBe(0);
    expect(getInvocationLifecycleSummary().evidenceSummary.localDispatchCount).toBe(0);

    // 2. AGY succeeds with actual provider response -> 1 goal_judge invocation with localDispatch + acceptance + terminal!
    resetGoalStateForTests();
    await restoreGoalSendIntentsNow();
    resetTelemetryObserverForTests();
    await restoreTelemetryObserver();
    installQuickProbeSpawner(() => {
      const p = new FakeChildProcess(9305);
      queueMicrotask(() => {
        p.emit('spawn');
        p.stdout.emit('data', JSON.stringify({ event: 'init', conversation_id: 'c-gj-ok', init: { permission_mode: 'request-review', model: 'gemini-4-neon-high' } }) + '\n');
        p.stdout.emit('data', JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '{"action":"stop","reply":""}' } }) + '\n');
        p.stdout.emit('data', JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '{"action":"stop","reply":""}' } }) + '\n');
        p.emit('close', 0);
      });
      return p as unknown as ChildProcess;
    });
    const conv2 = '4310000000000002';
    const sess2 = await createSession({ conversationId: conv2, provider: 'gemini', title: 'G3.10b' });
    await bindSessionProject(sess2.id, env.projectId);
    await appendEvent(sess2.id, { time: Date.now() - 2000, source: 'extension', kind: 'user_message', turnId: 't-g310b', messageId: 'u-2', message: { text: 'Do Y', chars: 4, truncated: false } });
    await appendEvent(sess2.id, { time: Date.now() - 1000, source: 'extension', kind: 'assistant_message', turnId: 't-g310b', messageId: 'a-2', final: true, message: { text: 'Done Y', chars: 6, truncated: false } });
    await flushSessions();
    startGoalDraft({ sessionId: sess2.id, conversationId: conv2, turnId: 't-g310b', clientId: 'c2' });
    await vi.waitFor(() => expect(goalViewFor(conv2, 'c2')?.stage).toBe('no-reply'), { timeout: 5_000, interval: 20 });

    const sum2 = getInvocationLifecycleSummary();
    expect(sum2.byRole.goal_judge).toBe(1);
    expect(sum2.byState.terminal).toBe(1);
    expect(sum2.evidenceSummary.localDispatchCount).toBe(1);
    expect(sum2.evidenceSummary.providerAcceptedWitnessedCount).toBe(1);
    expect(sum2.evidenceSummary.terminalResultCount).toBe(1);
  });
});

// ============================================================================
// G4 — Reviewer Causal Identity & Restart Attribution (N4-T5 / A04)
// ============================================================================

describe('G4: Reviewer causal integrity across worker, run, generation, command, provider, slot, and restart (N4-T5 / A04)', () => {
  it('G4.1–G4.5: Newly spawned reviewer inherits ZERO stale metadata; stale/future generations, conflicting run/command/worker/provider/slot all rejected without mutating pinned identity', async () => {
    const rt = await initTempRuntime('gf-n4-g4-1-');
    tempDir = rt.dir;
    const conv = '4401000000000001';

    // Old failed reviewer has concrete Gemini metadata, runId, generationSeq, commandId, slotId
    const oldReviewer = makeAgentInfo({
      id: 'worker-old',
      runId: 'run-old',
      provider: 'gemini',
      state: 'failed',
      model: 'neon',
      reasoningEffort: 'high',
      label: 'old',
      task: 'old',
      reviewer: true,
      assignmentSeq: 7,
      activeCommandId: 'cmd-old-7',
      geminiSlotId: 'slot-old-gem'
    });

    // Spawn returns new worker ID, while `reviewer()` still returns oldReviewer (fresh metadata unavailable!)
    const deps = makeReviewerDeps({
      reviewer: () => oldReviewer,
      spawn: async () => 'worker-fresh-1',
      provider: () => 'gemini'
    });
    expect(await startStepReview({ conversationId: conv, sessionId: 's-g4-1', turnId: 't-g4-1' }, deps)).toBe('asked');

    // Queued event MUST NOT inherit oldReviewer's provider/model/effort/slot/command/gen!
    const snapQueued = telemetrySnapshot();
    const queuedEv = snapQueued.events.find((e) => e.kind === 'invocation');
    expect(queuedEv?.kind).toBe('invocation');
    if (queuedEv?.kind === 'invocation') {
      expect(queuedEv.lifecycleState).toBe('queued');
      expect(queuedEv.provider).toBe('unknown');
      expect(queuedEv.configuredModel).toBe('unknown');
      expect(queuedEv.configuredEffort).toBe('unknown');
      expect(queuedEv.slotIdHash).toBeUndefined();
    }

    // Unknown -> known enrichment on FIRST valid acceptance pins immutable identity (no duplicate provider-keyed invocation!)
    expect(
      observeReviewerAccepted(conv, 'worker-fresh-1', {
        runId: 'run-fresh-1',
        generationSeq: 2,
        commandId: 'cmd-fresh-2',
        provider: 'chatgpt',
        observedModel: 'gpt-6-thinking',
        observedEffort: 'xhigh'
      })
    ).toBe(true);
    expect(getInvocationLifecycleSummary().totalUniqueInvocations).toBe(1);
    expect(getInvocationLifecycleSummary().byRole.reviewer).toBe(1);

    // Reject conflicting workerId
    expect(observeReviewerAccepted(conv, 'worker-other', { runId: 'run-fresh-1', generationSeq: 2, commandId: 'cmd-fresh-2', provider: 'chatgpt' })).toBe(false);
    // Reject conflicting runId
    expect(observeReviewerAccepted(conv, 'worker-fresh-1', { runId: 'run-wrong', generationSeq: 2, commandId: 'cmd-fresh-2', provider: 'chatgpt' })).toBe(false);
    // Reject stale generation (<)
    expect(observeReviewerAccepted(conv, 'worker-fresh-1', { runId: 'run-fresh-1', generationSeq: 1, commandId: 'cmd-fresh-2', provider: 'chatgpt' })).toBe(false);
    // Reject future generation (>)
    expect(observeReviewerAccepted(conv, 'worker-fresh-1', { runId: 'run-fresh-1', generationSeq: 3, commandId: 'cmd-fresh-2', provider: 'chatgpt' })).toBe(false);
    // Reject conflicting commandId
    expect(observeReviewerAccepted(conv, 'worker-fresh-1', { runId: 'run-fresh-1', generationSeq: 2, commandId: 'cmd-other', provider: 'chatgpt' })).toBe(false);
    // Reject conflicting concrete provider
    expect(observeReviewerAccepted(conv, 'worker-fresh-1', { runId: 'run-fresh-1', generationSeq: 2, commandId: 'cmd-fresh-2', provider: 'gemini' })).toBe(false);
    // Reject Gemini slot on ChatGPT reviewer
    expect(observeReviewerAccepted(conv, 'worker-fresh-1', { runId: 'run-fresh-1', generationSeq: 2, commandId: 'cmd-fresh-2', provider: 'chatgpt', slotId: 'slot-illegal' })).toBe(false);

    // Pinned identity remained unmutated: exact matching replay still succeeds and deduplicates cleanly to 1!
    expect(observeReviewerAccepted(conv, 'worker-fresh-1', { runId: 'run-fresh-1', generationSeq: 2, commandId: 'cmd-fresh-2', provider: 'chatgpt', canonicalTurnId: 'rev-turn-1' })).toBe(true);
    expect(observeReviewerAccepted(conv, 'worker-fresh-1', { runId: 'run-fresh-1', generationSeq: 2, commandId: 'cmd-fresh-2', provider: 'chatgpt', canonicalTurnId: 'rev-turn-1' })).toBe(true);
    expect(getInvocationLifecycleSummary().totalUniqueInvocations).toBe(1);

    // Also test Gemini slot mismatch on a Gemini reviewer
    const convGem = '4401000000000002';
    let gemRev: (AgentInfo & { geminiSlotId?: string }) | null = null;
    const depsGem = makeReviewerDeps({
      settings: () => ({ reviewerModel: 'neon', workersOn: true, profileId: 'default' }),
      offered: () => [{ id: 'neon', name: 'Neon', efforts: ['high'], supportsReasoning: true, pro: false } as any],
      reviewer: () => gemRev,
      spawn: async () => {
        gemRev = makeAgentInfo({
          id: 'worker-gem-1',
          runId: 'run-gem-1',
          provider: 'gemini',
          state: 'invited',
          model: 'neon',
          reasoningEffort: 'high',
          label: 'rev-gem',
          task: 'rev',
          reviewer: true,
          assignmentSeq: 1,
          activeCommandId: 'cmd-gem-1',
          geminiSlotId: 'slot-gem-a'
        });
        return 'worker-gem-1';
      }
    });
    expect(await startStepReview({ conversationId: convGem, sessionId: 's-g4-2', turnId: 't-g4-2' }, depsGem)).toBe('asked');
    // Slot mismatch rejected!
    expect(observeReviewerAccepted(convGem, 'worker-gem-1', { runId: 'run-gem-1', generationSeq: 1, commandId: 'cmd-gem-1', provider: 'gemini', slotId: 'slot-gem-b' })).toBe(false);
    // Exact slot accepted!
    expect(observeReviewerAccepted(convGem, 'worker-gem-1', { runId: 'run-gem-1', generationSeq: 1, commandId: 'cmd-gem-1', provider: 'gemini', slotId: 'slot-gem-a' })).toBe(true);
  });

  it('G4.2, G4.6, G4.11: Same-worker new assignment creates distinct attempt, late old events do not contaminate new attempt, and provider turn-end NEVER settles Goal review', async () => {
    const rt = await initTempRuntime('gf-n4-g4-2-');
    tempDir = rt.dir;
    const conv = '4402000000000001';
    let clock = Date.now() - 10_000;
    let info: AgentInfo | null = null;
    const deps = makeReviewerDeps({
      settings: () => ({ reviewerModel: 'gpt-6-thinking', workersOn: true, profileId: 'default' }),
      offered: () => [{ id: 'gpt-6-thinking', name: 'GPT-6', efforts: ['xhigh'], supportsReasoning: true, pro: false } as any],
      reviewer: () => info,
      spawn: async () => {
        info = makeAgentInfo({
          id: 'worker-rev-reuse',
          runId: 'run-r-1',
          provider: 'chatgpt',
          state: 'invited',
          model: 'gpt-6-thinking',
          reasoningEffort: 'xhigh',
          label: 'rev',
          task: 'step 1',
          createdAt: clock,
          reviewer: true,
          assignmentSeq: 1,
          activeCommandId: 'cmd-r-1'
        });
        return info.id;
      },
      wake: async () => {
        info = { ...info!, state: 'waking', assignmentSeq: 2, activeCommandId: 'cmd-r-2', result: null };
      },
      now: () => (clock += 500)
    });

    // Assignment 1: provider turn-end observed via observeReviewerTurnEnd MUST NOT settle Goal review!
    expect(await startStepReview({ conversationId: conv, sessionId: 's-r-1', turnId: 'step-1' }, deps)).toBe('asked');
    info = { ...info!, state: 'active' };
    expect(
      observeReviewerTurnEnd(conv, info, { turnId: 'turn-rev-1', observedAt: clock, model: 'gpt-6-thinking', effort: 'xhigh' })
    ).toBe(true);
    // Goal review MUST still be pending (turn-end did NOT settle review!)
    expect(reviewForDraft(conv, 'step-1', deps)).toEqual({ pending: true });
    expect(getInvocationLifecycleSummary().byState.accepted).toBe(1);
    expect(getInvocationLifecycleSummary().byState.terminal).toBe(0);

    // Complete Assignment 1 via reviewer's finished report -> now settles to terminal
    info = { ...info!, state: 'sleeping', sleptAt: clock + 100, result: 'RESULT: Looks good.' };
    expect(reviewForDraft(conv, 'step-1', deps)).toEqual({ text: 'Looks good.' });
    expect(getInvocationLifecycleSummary().byState.terminal).toBe(1);

    // Assignment 2 on SAME worker (wake -> assignmentSeq=2, activeCommandId='cmd-r-2') creates distinct 2nd attempt!
    expect(await startStepReview({ conversationId: conv, sessionId: 's-r-1', turnId: 'step-2' }, deps)).toBe('asked');
    // Late event from Assignment 1 (gen=1, cmd='cmd-r-1') MUST NOT accept Assignment 2!
    const staleOldInfo: AgentInfo = { ...info!, assignmentSeq: 1, activeCommandId: 'cmd-r-1' };
    expect(observeReviewerAccepted(conv, 'worker-rev-reuse', { runId: 'run-r-1', generationSeq: 1, commandId: 'cmd-r-1', provider: 'chatgpt' })).toBe(false);
    expect(getInvocationLifecycleSummary().byState.queued).toBe(1);
    // Late turn-end from Assignment 1 with already-retained turn-rev-1 joins old attempt without accepting Assignment 2!
    expect(
      observeReviewerTurnEnd(conv, staleOldInfo, { turnId: 'turn-rev-1', observedAt: clock + 200, model: 'gpt-6-thinking', effort: 'xhigh' })
    ).toBe(true);
    expect(getInvocationLifecycleSummary().byState.queued).toBe(1); // Assignment 2 STILL queued!
    expect(getInvocationLifecycleSummary().totalUniqueInvocations).toBe(1);

    // Genuine acceptance on Assignment 2 (gen=2, cmd='cmd-r-2') creates the 2nd unique reviewer invocation!
    expect(observeReviewerAccepted(conv, 'worker-rev-reuse', { runId: 'run-r-1', generationSeq: 2, commandId: 'cmd-r-2', provider: 'chatgpt' })).toBe(true);
    expect(getInvocationLifecycleSummary().totalUniqueInvocations).toBe(2);
    expect(getInvocationLifecycleSummary().byRole.reviewer).toBe(2);
  });

  it('G4.7–G4.10: Post-restart reviewer turn-end uses exact durable identity when available, marks incomplete when missing, and deduplicates repeat events', async () => {
    const rt = await initTempRuntime('gf-n4-g4-7-');
    tempDir = rt.dir;
    const conv = '4407000000000001';
    const now = 1_767_400_000_000;

    // 1. RAM `reviews` is empty (post-restart), durable identity IS complete (runId + workerId + assignmentSeq + activeCommandId)
    const durableRev: AgentInfo = makeAgentInfo({
      id: 'worker-rev-dur',
      runId: 'run-dur-1',
      provider: 'chatgpt',
      state: 'active',
      model: 'gpt-6-thinking',
      reasoningEffort: 'xhigh',
      label: 'rev-dur',
      task: 'review',
      createdAt: now - 1000,
      reviewer: true,
      assignmentSeq: 4,
      activeCommandId: 'cmd-dur-4'
    });
    expect(observeReviewerTurnEnd(conv, durableRev, { turnId: 'turn-dur-1', observedAt: now, model: 'gpt-6-thinking', effort: 'xhigh' })).toBe(true);
    // Duplicate recorder observation deduplicates cleanly to 1!
    expect(observeReviewerTurnEnd(conv, durableRev, { turnId: 'turn-dur-1', observedAt: now + 50, model: 'gpt-6-thinking', effort: 'xhigh' })).toBe(true);
    const sum1 = getInvocationLifecycleSummary(now + 100);
    expect(sum1.totalUniqueInvocations).toBe(1);
    expect(sum1.byRole.reviewer).toBe(1);
    expect(sum1.byState.accepted).toBe(1);
    expect(sum1.byState.terminal).toBe(0); // provider turn-end never settles Goal review!
    expect(sum1.evidenceSummary.providerAcceptedWitnessedCount).toBe(1);

    // 2. RAM `reviews` is empty AND durable identity is INSUFFICIENT (missing activeCommandId/assignmentSeq) -> marks incomplete, 0 fabricated invocation!
    const incompleteRev: AgentInfo = makeAgentInfo({
      id: 'worker-rev-nodur',
      provider: 'chatgpt',
      state: 'active',
      model: null,
      reasoningEffort: null,
      label: 'rev-nodur',
      task: 'review',
      createdAt: now,
      reviewer: true
    });
    expect(observeReviewerTurnEnd('4407000000000002', incompleteRev, { turnId: 'turn-nodur-1', observedAt: now + 200 })).toBe(false);
    expect(getInvocationLifecycleSummary(now + 300).totalUniqueInvocations).toBe(1); // still 1, no fabricated attempt!
    expect(getTelemetryDurabilityStatus().incompleteObservation).toBe(true);
    expect(getTelemetryDurabilityStatus().incompleteReasons).toContain('reviewer_restart_missing_durable_identity');
  });
});

// ============================================================================
// G5 — Evidence Survival, Completeness, Persistence, Bounds & Privacy (N4-T6 / A05 / A06)
// ============================================================================

describe('G5: Evidence survival, legacy non-promotion, pre-restore clarity, strict validation, bounds, privacy, and epistemic invariants', () => {
  it('G5.1: Acceptance evidence survives transitions to failed, stopped, unknown, and terminal in both event body and tombstone', async () => {
    const rt = await initTempRuntime('gf-n4-g5-1-');
    tempDir = rt.dir;
    const t0 = 1_767_500_000_000;
    const transitions: Array<'failed' | 'stopped' | 'unknown' | 'terminal'> = ['failed', 'stopped', 'unknown', 'terminal'];

    for (let i = 0; i < transitions.length; i++) {
      const nextState = transitions[i]!;
      const attemptId = `att-survive-${nextState}`;
      recordInvocationLifecycle(
        {
          role: 'prime',
          provider: 'gemini',
          scopeId: `conv-${nextState}`,
          conversationId: `conv-${nextState}`,
          invocationAttemptId: attemptId,
          state: 'accepted',
          evidencedAcceptance: true,
          observedAt: t0 + i * 100
        },
        t0 + i * 100
      );
      recordInvocationLifecycle(
        {
          role: 'prime',
          provider: 'gemini',
          scopeId: `conv-${nextState}`,
          conversationId: `conv-${nextState}`,
          invocationAttemptId: attemptId,
          state: nextState,
          observedAt: t0 + i * 100 + 50
        },
        t0 + i * 100 + 50
      );
    }

    await flushTelemetryObserver(t0 + 1_000);
    resetTelemetryObserverForTests();
    await restoreTelemetryObserver(t0 + 1_100);

    const life = getInvocationLifecycleSummary(t0 + 1_100);
    expect(life.byState.failed).toBe(1);
    expect(life.byState.stopped).toBe(1);
    expect(life.byState.unknown).toBe(1);
    expect(life.byState.terminal).toBe(1);
    // ALL FOUR retain witnessed acceptance!
    expect(life.evidenceSummary.providerAcceptedWitnessedCount).toBe(4);
    expect(life.evidenceSummary.terminalResultCount).toBe(1);
    expect(life.evidenceSummary.uncertainOutcomeCount).toBe(1);

    for (const nextState of transitions) {
      const retained = lookupRetainedInvocationState({
        provider: 'gemini',
        role: 'prime',
        scopeId: `conv-${nextState}`,
        invocationAttemptId: `att-survive-${nextState}`
      });
      expect(retained.state).toBe(nextState);
      expect((retained.evidenceMask & TELEMETRY_EVIDENCE_BIT.providerAccepted) !== 0).toBe(true);
    }
  });

  it('G5.2: Pre-N4 persisted historical records lacking explicit evidence flags are NEVER retroactively certified as providerAcceptedWitnessed', async () => {
    const rt = await initTempRuntime('gf-n4-g5-2-');
    tempDir = rt.dir;
    const t0 = 1_767_600_000_000;
    const legacyKey = computeAppInvocationDedupKey({
      provider: 'gemini',
      role: 'prime',
      scopeId: 'conv-legacy-1',
      invocationAttemptId: 'goal-send:legacy-att-1'
    });

    await writeDurableNow(
      TCASE_TELEMETRY_STATE,
      {
        version: TELEMETRY_SCHEMA_VERSION,
        basis: 'observation_only',
        liveQuotaSavingsClaim: 'NOT_RUN',
        automaticControlCoupled: false,
        events: [
          {
            kind: 'invocation',
            observedAt: t0,
            role: 'prime',
            provider: 'gemini',
            lifecycleState: 'accepted',
            origin: 'app_dispatch',
            dedupKey: legacyKey
            // Deliberately NO `evidencedAcceptance` or other N4 evidence flags (pre-N4 contaminated disk record!)
          }
        ],
        quotaSlots: [],
        seenInvocationKeys: [{ k: legacyKey, s: 'accepted', t: t0 }]
      },
      { sync: true }
    );

    resetTelemetryObserverForTests();
    await restoreTelemetryObserver(t0 + 1_000);

    const life = getInvocationLifecycleSummary(t0 + 1_000);
    const agg = telemetrySummary(t0 + 1_000);
    expect(life.totalUniqueInvocations).toBe(1);
    expect(life.byState.accepted).toBe(1);
    expect(life.evidenceSummary.providerAcceptedWitnessedCount).toBe(0);
    expect(life.evidenceSummary.legacyOrIncompleteCount).toBe(1);
    expect(agg.evidenceSummary.providerAcceptedWitnessedCount).toBe(0);
    expect(agg.evidenceSummary.legacyOrIncompleteCount).toBe(1);
    expect(agg.invocations.primeInvocations).toBe(1); // backward-compatible aggregate counter preserved
  });

  it('G5.3–G5.6: Pre-restore vs genuinely empty store, corrupt/invalid evidence rejection, and event/tombstone consistency', async () => {
    const rt = await initTempRuntime('gf-n4-g5-3-');
    tempDir = rt.dir;
    const t0 = 1_767_700_000_000;

    // 1. Pre-restore empty observer MUST be distinguishable from genuinely empty restored store!
    resetTelemetryObserverForTests();
    const preRestoreDur = getTelemetryDurabilityStatus();
    expect(preRestoreDur.restored).toBe(false);
    expect(preRestoreDur.incompleteObservation).toBe(true);
    expect(preRestoreDur.incompleteReasons).toContain('telemetry_not_restored');
    expect(telemetrySummary(t0).durability.incompleteObservation).toBe(true);
    expect(getInvocationLifecycleSummary(t0).durability.incompleteObservation).toBe(true);

    // After clean restore of absent file -> genuinely empty retained window
    await restoreTelemetryObserver(t0);
    const emptyCleanDur = getTelemetryDurabilityStatus();
    expect(emptyCleanDur.restored).toBe(true);
    expect(emptyCleanDur.incompleteObservation).toBe(false);
    expect(emptyCleanDur.incompleteReasons).toEqual([]);
    expect(telemetrySummary(t0).durability.incompleteObservation).toBe(false);

    // 2. Strict live rejection of invalid evidence field types
    expect(
      recordInvocationLifecycle(
        {
          role: 'prime',
          provider: 'gemini',
          state: 'accepted',
          evidencedAcceptance: 'yes' as unknown as boolean
        },
        t0
      )
    ).toBeNull();
    expect(
      recordInvocationLifecycle(
        {
          role: 'prime',
          provider: 'gemini',
          state: 'send_intent',
          evidencedSendIntent: 1 as unknown as boolean
        },
        t0
      )
    ).toBeNull();

    // 3. Strict disk rejection of invalid evidence fields / out-of-range bitmasks + sync consistency for valid records
    const validKey = computeAppInvocationDedupKey({
      provider: 'chatgpt',
      role: 'prime',
      scopeId: 'conv-sync',
      invocationAttemptId: 'att-sync-1'
    });
    const badKey = computeAppInvocationDedupKey({
      provider: 'chatgpt',
      role: 'prime',
      scopeId: 'conv-bad',
      invocationAttemptId: 'att-bad-1'
    });
    await writeDurableNow(
      TCASE_TELEMETRY_STATE,
      {
        version: TELEMETRY_SCHEMA_VERSION,
        basis: 'observation_only',
        liveQuotaSavingsClaim: 'NOT_RUN',
        automaticControlCoupled: false,
        events: [
          {
            kind: 'invocation',
            observedAt: t0,
            role: 'prime',
            provider: 'chatgpt',
            lifecycleState: 'terminal',
            dedupKey: validKey,
            evidencedTerminal: true
          },
          {
            kind: 'invocation',
            observedAt: t0,
            role: 'prime',
            provider: 'chatgpt',
            lifecycleState: 'accepted',
            dedupKey: badKey,
            evidencedAcceptance: 'not-a-boolean'
          }
        ],
        quotaSlots: [],
        seenInvocationKeys: [
          { k: validKey, s: 'terminal', t: t0, e: TELEMETRY_EVIDENCE_BIT.providerAccepted | TELEMETRY_EVIDENCE_BIT.terminalResult },
          { k: badKey, s: 'accepted', t: t0, e: 999 } // out-of-range bitmask > 63!
        ]
      },
      { sync: true }
    );

    resetTelemetryObserverForTests();
    await restoreTelemetryObserver(t0 + 500);
    const durAfterInvalid = getTelemetryDurabilityStatus();
    expect(durAfterInvalid.incompleteObservation).toBe(true);
    expect(durAfterInvalid.incompleteReasons).toContain('restore_invalid_records_dropped');

    // Valid record kept AND tombstone bitmask synced onto event body!
    const snap = telemetrySnapshot(t0 + 500);
    expect(snap.events).toHaveLength(1);
    const ev = snap.events[0]!;
    expect(ev.kind).toBe('invocation');
    if (ev.kind === 'invocation') {
      expect(ev.evidencedAcceptance).toBe(true);
      expect(ev.evidencedTerminal).toBe(true);
    }
    expect(snap.retainedSeenKeysCount).toBe(1);
  });

  it('G5.7–G5.9: Preserves size/count/retention limits, zero raw sensitive content in serialized telemetry, and observation-only epistemic invariants', async () => {
    const rt = await initTempRuntime('gf-n4-g5-7-');
    tempDir = rt.dir;
    const t0 = 1_767_800_000_000;

    const canaryPrompt = 'TOP_SECRET_PROMPT_CANARY_N4_9981';
    const canaryToken = 'Bearer sk-live-n4-secret-token-7741';
    const canaryPath = 'C:\\Users\\PrivateUser\\secret-file-n4.env';

    // Attempt passing unexpected sensitive fields on live input -> must be structurally stripped
    recordInvocationLifecycle(
      {
        role: 'prime',
        provider: 'gemini',
        scopeId: canaryPath,
        conversationId: canaryPrompt,
        invocationAttemptId: canaryToken,
        state: 'accepted',
        evidencedAcceptance: true,
        observedAt: t0,
        ...({ prompt: canaryPrompt, token: canaryToken, path: canaryPath } as any)
      },
      t0
    );

    await flushTelemetryObserver(t0 + 100);
    const diskRaw = await fs.readFile(stateFilePath(rt.dir, TCASE_TELEMETRY_STATE), 'utf8');
    const summaryObj = telemetrySummary(t0 + 100);
    const lifeObj = getInvocationLifecycleSummary(t0 + 100);
    const snapObj = telemetrySnapshot(t0 + 100);

    for (const blob of [diskRaw, JSON.stringify(summaryObj), JSON.stringify(lifeObj), JSON.stringify(snapObj)]) {
      expect(blob).not.toContain(canaryPrompt);
      expect(blob).not.toContain(canaryToken);
      expect(blob).not.toContain(canaryPath);
    }

    // Epistemic & boundedness invariants
    expect(summaryObj.basis).toBe('observation_only');
    expect(summaryObj.automaticControlCoupled).toBe(false);
    expect(summaryObj.liveQuotaSavingsClaim).toBe('NOT_RUN');
    expect(summaryObj.epistemic).toEqual({
      basis: 'observation_only',
      liveQuotaSavingsClaim: 'NOT_RUN',
      automaticControlCoupled: false
    });
    expect(summaryObj.evidenceSummary.nonMutuallyExclusive).toBe(true);
    expect(summaryObj.evidenceSummary.notProviderBillingUnits).toBe(true);
    expect(summaryObj.durability.normalFlushTargetMs).toBe(TELEMETRY_NORMAL_FLUSH_TARGET_MS);
    expect(summaryObj.durability.normalFlushTargetIsHardCrashBound).toBe(false);
    expect(summaryObj.durability.retentionLimits).toEqual({
      maxEvents: MAX_TELEMETRY_EVENTS,
      maxBytes: MAX_TELEMETRY_BYTES,
      maxRetentionMs: MAX_RETENTION_MS,
      maxSeenInvocationKeys: MAX_SEEN_INVOCATION_KEYS
    });

    // Enforce bounds under load (> MAX_TELEMETRY_EVENTS)
    for (let i = 0; i < MAX_TELEMETRY_EVENTS + 120; i++) {
      recordInvocationLifecycle(
        {
          role: 'prime',
          provider: 'gemini',
          scopeId: 'conv-bounds',
          invocationAttemptId: `att-bounds-${i}`,
          state: 'accepted',
          evidencedSendIntent: true,
          evidencedAcceptance: true,
          observedAt: t0 + 1_000 + i
        },
        t0 + 1_000 + i
      );
    }
    const boundedSnap = telemetrySnapshot(t0 + 5_000);
    expect(boundedSnap.events.length).toBeLessThanOrEqual(MAX_TELEMETRY_EVENTS);
    expect(boundedSnap.estimatedSerializedBytes).toBeLessThanOrEqual(MAX_TELEMETRY_BYTES);
    expect(boundedSnap.retainedSeenKeysCount).toBeLessThanOrEqual(MAX_SEEN_INVOCATION_KEYS);
    expect(boundedSnap.durability.incompleteObservation).toBe(true);
  });
});
