/**
 * GEMFORGE OMEGA — N4 BOUNDED FINAL CAUSAL-CLOSURE CAMPAIGN (C01–C03)
 *
 * Offline synthetic & production-module counterexample suite targeting the three
 * specific residual causal paths identified in ChatGPT Prime's independent cross-audit:
 * - C01: Live unarmed /goal/ack MUST NOT fabricate app-authored provenance or active invocation.
 * - C02: Reviewer activity.working, anchor mismatch, repeated identical prompts, canonical-turn
 *        alias conflicts, and wrong-context unique fallbacks MUST remain observation-bound.
 * - C03: Goal/Prime lease correlation MUST NOT overwrite leases by prompt hash and MUST reject
 *        conflicting or insufficient cross-witnesses before emitting acceptance.
 */
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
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
  createSession,
  flushSessions,
  initSessionStore,
  resetSessionStoreForTests,
  setSessionGeminiSlot
} from '../src/main/session/store.js';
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
import { resetAgyForTests } from '../src/main/agy.js';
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
import { GOAL_MARKER_INSTRUCTION } from '../src/shared/goal-templates.js';
import type { AgentInfo } from '../src/shared/session.js';
import {
  flushTelemetryObserver,
  getInvocationLifecycleSummary,
  getTelemetryDurabilityStatus,
  recordInvocationLifecycle,
  resetTelemetryObserverForTests,
  restoreTelemetryObserver,
  telemetrySnapshot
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
const SLOT_A = 'slot-ccalpha00001';
const SLOT_B = 'slot-ccbeta000002';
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

function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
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
    label: `N4 CC ${tier.toUpperCase()} (${slotId})`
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

async function startPairedBridge(dir: string, slotId = SLOT_A) {
  setBrowserOpener(async () => undefined);
  await startBridge();
  const port = bridgePort()!;
  const base = `http://127.0.0.1:${port}`;
  const browserId = 'n4ccbrowserid00000000000000001';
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
) {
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

async function prepareReadyGoalDraft(
  convId: string,
  provider: 'gemini' | 'chatgpt',
  turnId: string,
  clientId = '101',
  source?: { tab: number; documentId: string; navigationEpoch: number; browserId: string; slotId?: string | null },
  existingSession?: Awaited<ReturnType<typeof createSession>>,
  mode: 'goal' | 'single_line' = 'goal'
) {
  await saveConfig({
    ...getConfig(),
    goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'templates' }
  });
  const session =
    existingSession ??
    (await createSession({
      conversationId: convId,
      provider,
      title: `N4 CC Goal ${convId}`,
      ...(provider === 'gemini' ? { geminiSlotId: SLOT_A, geminiConversationSlots: { [convId]: SLOT_A } } : {})
    }));
  await appendEvent(session.id, {
    time: Date.now() - 2_000,
    source: 'extension',
    kind: 'user_message',
    turnId,
    messageId: `u-${turnId}`,
    message: {
      text: mode === 'single_line'
        ? `Implement phase next step${GOAL_MARKER_INSTRUCTION}`
        : 'Implement phase next step',
      chars: 25,
      truncated: false
    }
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

function makeAgentInfo(
  overrides: Partial<AgentInfo> & { geminiSlotId?: string; observedModel?: string; observedEffort?: string }
): AgentInfo & { geminiSlotId?: string; observedModel?: string; observedEffort?: string } {
  return {
    id: 'worker-default',
    role: 'worker',
    label: 'reviewer',
    task: 'review',
    reasoningEffort: null,
    model: null,
    state: 'active',
    createdAt: 1,
    updatedAt: 1,
    reviewer: true,
    provider: 'chatgpt',
    ...overrides
  } as AgentInfo & { geminiSlotId?: string; observedModel?: string; observedEffort?: string };
}

describe('N4 Bounded Final Causal-Closure (C01–C03)', () => {
  let tempDir = '';

  afterEach(async () => {
    try {
      await shutdownBridge();
    } catch {
      /* ignore */
    }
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
      tempDir = '';
    }
  });

  // =========================================================================
  // C01 — Live unarmed ACK MUST NOT fabricate app-authored provenance
  // =========================================================================
  describe('C01: Live unarmed ACK does not fabricate provenance or active invocation', () => {
    it('C01.1: Unarmed live ACK with omitted sent/clicked fabricates zero send intent/dispatch/provenance -> manual matching-text turn stays manual_turn before AND after restart', async () => {
      const rt = await initTempRuntime('gf-n4-c01-1-');
      tempDir = rt.dir;
      const boot1 = await startPairedBridge(rt.dir);

      const conv = randomUUID();
      const g = await prepareReadyGoalDraft(conv, 'chatgpt', 'turn-c01-1', '101');
      const sharedText = g.draft.reply!;
      expect(sharedText.length).toBeGreaterThan(0);

      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();

      // 1-2. Submit live unarmed ACK with omitted `sent` and `clicked` fields.
      const ackRes = await httpJson(
        `${boot1.base}/goal/ack`,
        'POST',
        {
          conversationId: conv,
          token: g.draft.token,
          clientId: g.clientId,
          provider: 'chatgpt',
          reply: sharedText
        },
        boot1.headers
      );
      expect(ackRes.status).toBe(200);
      expect(ackRes.body.acknowledged).toBe(true);
      expect(ackRes.body.draftRetired).toBe(true);

      // Replayed unarmed ACK preserves no-replay / idempotent ACK response & fabricates nothing.
      const replayRes = await httpJson(
        `${boot1.base}/goal/ack`,
        'POST',
        {
          conversationId: conv,
          token: g.draft.token,
          clientId: g.clientId,
          provider: 'chatgpt',
          reply: sharedText
        },
        boot1.headers
      );
      expect(replayRes.status).toBe(200);
      expect(replayRes.body.acknowledged).toBe(true);

      // 3. Zero fabricated send intent, acceptance, dispatch, or active invocation!
      let sum = getInvocationLifecycleSummary();
      expect(sum.totalUniqueInvocations).toBe(0);
      expect(sum.byState.unknown).toBe(0);
      expect(sum.byState.accepted).toBe(0);
      expect(sum.evidenceSummary.sendIntentCount).toBe(0);
      expect(sum.evidenceSummary.localDispatchCount).toBe(0);
      expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(0);

      // Unarmed ACK ambiguity is recorded only as an observation-only decision (NOT an invocation).
      const snapAfterAck = telemetrySnapshot();
      const decisionEvent = snapAfterAck.orchestrationDecisions.find(
        (d) => d.decisionKind === 'claimed_without_send' && d.reasonCode === 'unarmed_goal_ack_without_send_evidence'
      );
      expect(decisionEvent).toBeDefined();

      // 4-5. Deliver a genuinely manual matching-text turn BEFORE any restart -> MUST attribute as manual_turn!
      const now = Date.now();
      const evBefore = await httpJson(
        `${boot1.base}/events`,
        'POST',
        {
          conversationId: conv,
          provider: 'chatgpt',
          events: [
            { kind: 'user_message', time: now + 100, turnId: 'turn-manual-live-1', messageId: 'u-manual-live-1', text: sharedText, authoredNow: true },
            { kind: 'assistant_message', time: now + 200, turnId: 'turn-manual-live-1', messageId: 'a-manual-live-1', text: 'Done.' },
            { kind: 'turn_end', time: now + 300, turnId: 'turn-manual-live-1', outcome: 'completed' }
          ]
        },
        boot1.headers
      );
      expect(evBefore.status).toBe(200);
      sum = getInvocationLifecycleSummary();
      expect(sum.totalUniqueInvocations).toBe(1);
      expect(sum.byOrigin.manual_turn).toBe(1);
      expect(sum.byOrigin.app_dispatch).toBe(0);
      expect(sum.byOrigin.unknown).toBe(0);

      // 6. Repeat after restart -> zero hydration of unarmed ACK; second manual matching-text turn stays manual_turn!
      const boot2 = await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
        resetTelemetryObserverForTests();
        await restoreTelemetryObserver();
      });
      sum = getInvocationLifecycleSummary();
      expect(sum.totalUniqueInvocations).toBe(1);
      expect(sum.byOrigin.manual_turn).toBe(1);
      expect(sum.byOrigin.app_dispatch).toBe(0);

      const evAfter = await httpJson(
        `${boot2.base}/events`,
        'POST',
        {
          conversationId: conv,
          provider: 'chatgpt',
          events: [
            { kind: 'user_message', time: now + 1100, turnId: 'turn-manual-post-2', messageId: 'u-manual-post-2', text: sharedText, authoredNow: true },
            { kind: 'assistant_message', time: now + 1200, turnId: 'turn-manual-post-2', messageId: 'a-manual-post-2', text: 'Done again.' },
            { kind: 'turn_end', time: now + 1300, turnId: 'turn-manual-post-2', outcome: 'completed' }
          ]
        },
        boot2.headers
      );
      expect(evAfter.status).toBe(200);
      sum = getInvocationLifecycleSummary();
      expect(sum.totalUniqueInvocations).toBe(2);
      expect(sum.byOrigin.manual_turn).toBe(2);
      expect(sum.byOrigin.app_dispatch).toBe(0);
      expect(sum.byOrigin.unknown).toBe(0);
    });

    it('C01.2: Preserves legitimately armed unknown-outcome tracking and Goal authority invariants', async () => {
      const rt = await initTempRuntime('gf-n4-c01-2-');
      tempDir = rt.dir;
      const boot1 = await startPairedBridge(rt.dir);

      const conv = 'c010000000000002';
      const src = {
        tab: 11,
        documentId: 'doc-c01-armed',
        navigationEpoch: 1,
        browserId: boot1.browserId,
        slotId: SLOT_A
      };
      const g = await prepareReadyGoalDraft(conv, 'gemini', 'turn-c01-armed', '11', src);
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();

      // Arm via /goal/intent
      const intentRes = await httpJson(
        `${boot1.base}/goal/intent`,
        'POST',
        {
          conversationId: conv,
          token: g.draft.token,
          clientId: g.clientId,
          sendAttemptId: 'c01-armed-attempt-1',
          priorRowAnchorId: 'u-turn-c01-armed',
          provider: 'gemini',
          source: src,
          reply: g.draft.reply
        },
        boot1.headers
      );
      expect(intentRes.status).toBe(200);
      expect(intentRes.body.authorized).toBe(true);

      // Bare sent:true WITHOUT valid proof on armed Gemini -> unknown_outcome
      const ackRes = await httpJson(
        `${boot1.base}/goal/ack`,
        'POST',
        {
          conversationId: conv,
          token: g.draft.token,
          clientId: g.clientId,
          sendAttemptId: 'c01-armed-attempt-1',
          provider: 'gemini',
          sent: true,
          reply: g.draft.reply
        },
        boot1.headers
      );
      expect(ackRes.status).toBe(200);
      expect(ackRes.body.outcome).toBe('unknown_outcome');

      let sum = getInvocationLifecycleSummary();
      expect(sum.totalUniqueInvocations).toBe(1);
      expect(sum.byState.unknown).toBe(1);
      expect(sum.byState.accepted).toBe(0);
      expect(sum.evidenceSummary.sendIntentCount).toBe(1);
      expect(sum.evidenceSummary.uncertainOutcomeCount).toBe(1);
      expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(0);

      // Restart preserves unknown_outcome & 0 accepted
      await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
        resetTelemetryObserverForTests();
        await restoreTelemetryObserver();
      });
      sum = getInvocationLifecycleSummary();
      expect(sum.totalUniqueInvocations).toBe(1);
      expect(sum.byState.unknown).toBe(1);
      expect(sum.byState.accepted).toBe(0);
    });
  });

  // =========================================================================
  // C02 — Reviewer activity must be observation-bound
  // =========================================================================
  describe('C02: Observation-bound reviewer activity, anchor integrity & causal lookup', () => {
    async function setupRealBridgeReviewer(primeConv: string) {
      const primeSession = await createSession({
        conversationId: primeConv,
        provider: 'chatgpt',
        title: `C02 Prime ${primeConv}`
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

    it('C02.1: Delayed activity.working from assignment A AFTER B user-message anchor observed on same worker does NOT accept B', async () => {
      const rt = await initTempRuntime('gf-n4-c02-1-');
      tempDir = rt.dir;
      const boot = await startPairedBridge(rt.dir);

      const primeConv = randomUUID();
      const { primeSession, deps, nextClock } = await setupRealBridgeReviewer(primeConv);
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();

      // Assignment A (gen 1)
      expect(await startStepReview({ conversationId: primeConv, sessionId: primeSession.id, turnId: 'c02-step-a' }, deps)).toBe('asked');
      const revA = reviewerFor(primeConv)!;
      const cmdA = pendingCommands().find((c) => c.what.includes(revA.id))!;
      const workerConv = randomUUID();
      expect((await httpJson(`${boot.base}/commands/redeem`, 'POST', { id: cmdA.id, client: 'ext-c02-a', provider: 'chatgpt' }, boot.headers)).status).toBe(200);
      expect((await httpJson(`${boot.base}/commands/ack`, 'POST', { id: cmdA.id, client: 'ext-c02-a', provider: 'chatgpt', status: 'sent', conversationId: workerConv, messageId: 'u-c02-a' }, boot.headers)).status).toBe(200);

      // Complete assignment A
      await acceptAgentMutation(stageFinishAgent({ conversationId: workerConv }, 'RESULT: A ok.'), 'finish A');
      expect(reviewForDraft(primeConv, 'c02-step-a', deps)).toEqual({ text: 'A ok.' });
      const acceptedAfterA = getInvocationLifecycleSummary().evidenceSummary.providerAcceptedWitnessedCount;

      // Reassign SAME worker to assignment B (gen 2)
      expect(await startStepReview({ conversationId: primeConv, sessionId: primeSession.id, turnId: 'c02-step-b' }, deps)).toBe('asked');
      const revB = reviewerFor(primeConv)!;
      expect(revB.id).toBe(revA.id);
      expect(revB.assignmentSeq).toBe(2);
      const cmdB = pendingCommands().find((c) => c.what.includes(revB.id))!;
      expect((await httpJson(`${boot.base}/commands/redeem`, 'POST', { id: cmdB.id, client: 'ext-c02-b', provider: 'chatgpt' }, boot.headers)).status).toBe(200);
      expect((await httpJson(`${boot.base}/commands/ack`, 'POST', { id: cmdB.id, client: 'ext-c02-b', provider: 'chatgpt', status: 'sent', conversationId: workerConv, messageId: 'u-c02-b' }, boot.headers)).status).toBe(200);

      // Observe B's user-message anchor (updates conversation-level lastObservedUserByConv)
      const t = nextClock();
      expect(
        (await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: workerConv,
            provider: 'chatgpt',
            events: [{ kind: 'user_message', time: t, turnId: 'turn-b-user-only', messageId: 'u-c02-b', text: 'gen B prompt' }]
          },
          boot.headers
        )).status
      ).toBe(200);

      // Now deliver a delayed activity.working (turn_start) from A!
      expect(
        (await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: workerConv,
            provider: 'chatgpt',
            events: [{ kind: 'turn_start', time: t + 50, turnId: 'turn-delayed-activity-from-a' }]
          },
          boot.headers
        )).status
      ).toBe(200);

      // Assignment B MUST NOT gain witnessed acceptance from A's delayed activity.working!
      const sum = getInvocationLifecycleSummary();
      expect(sum.byState.queued).toBe(1);
      expect(sum.byState.accepted).toBe(0);
      expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(acceptedAfterA);
      expect(getTelemetryDurabilityStatus().incompleteObservation).toBe(true);
      // Control behavior preserved (still pending review until finished)
      expect(reviewForDraft(primeConv, 'c02-step-b', deps)).toEqual({ pending: true });
    });

    it('C02.2: Explicit user_message anchor mismatch NEVER overridden by matching prompt hash; repeated identical prompts rejected as ambiguous; positive assignment-bound proof still works', async () => {
      const rt = await initTempRuntime('gf-n4-c02-2-');
      tempDir = rt.dir;
      const boot = await startPairedBridge(rt.dir);

      const primeConv = randomUUID();
      const { primeSession, deps, nextClock } = await setupRealBridgeReviewer(primeConv);
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();

      // Assignment 1 (gen 1)
      expect(await startStepReview({ conversationId: primeConv, sessionId: primeSession.id, turnId: 'c02-2-step-1' }, deps)).toBe('asked');
      const rev1 = reviewerFor(primeConv)!;
      const cmd1 = pendingCommands().find((c) => c.what.includes(rev1.id))!;
      const workerConv = randomUUID();
      const redeem1 = await httpJson(`${boot.base}/commands/redeem`, 'POST', { id: cmd1.id, client: 'ext-c02-2a', provider: 'chatgpt' }, boot.headers);
      expect(redeem1.status).toBe(200);
      const exactPrompt1 = String(redeem1.body.command?.text ?? '');
      expect(exactPrompt1.length).toBeGreaterThan(20);
      expect((await httpJson(`${boot.base}/commands/ack`, 'POST', { id: cmd1.id, client: 'ext-c02-2a', provider: 'chatgpt', status: 'sent', conversationId: workerConv, messageId: 'u-c02-2-gen1' }, boot.headers)).status).toBe(200);

      await acceptAgentMutation(stageFinishAgent({ conversationId: workerConv }, 'RESULT: Gen1 ok.'), 'finish gen1');
      expect(reviewForDraft(primeConv, 'c02-2-step-1', deps)).toEqual({ text: 'Gen1 ok.' });

      // Assignment 2 (gen 2)
      expect(await startStepReview({ conversationId: primeConv, sessionId: primeSession.id, turnId: 'c02-2-step-2' }, deps)).toBe('asked');
      const rev2 = reviewerFor(primeConv)!;
      const cmd2 = pendingCommands().find((c) => c.what.includes(rev2.id))!;
      const redeem2 = await httpJson(`${boot.base}/commands/redeem`, 'POST', { id: cmd2.id, client: 'ext-c02-2b', provider: 'chatgpt' }, boot.headers);
      expect(redeem2.status).toBe(200);
      const exactPrompt2 = String(redeem2.body.command?.text ?? '');
      expect(exactPrompt2.length).toBeGreaterThan(20);
      expect((await httpJson(`${boot.base}/commands/ack`, 'POST', { id: cmd2.id, client: 'ext-c02-2b', provider: 'chatgpt', status: 'sent', conversationId: workerConv, messageId: 'u-c02-2-gen2' }, boot.headers)).status).toBe(200);

      const t = nextClock();
      // (a) Explicit user_message anchor mismatch (`u-wrong-msg-id`) WITH matching prompt text of cmd2!
      // Prompt hash MUST NOT override contradictory stronger messageId!
      expect(
        (await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: workerConv,
            provider: 'chatgpt',
            events: [
              { kind: 'user_message', time: t, turnId: 'turn-mismatch-anchor', messageId: 'u-wrong-msg-id', text: exactPrompt2 },
              { kind: 'assistant_message', time: t + 20, turnId: 'turn-mismatch-anchor', messageId: 'a-wrong', text: 'Reply' },
              { kind: 'turn_end', time: t + 40, turnId: 'turn-mismatch-anchor', outcome: 'completed' }
            ]
          },
          boot.headers
        )).status
      ).toBe(200);
      expect(getInvocationLifecycleSummary().byState.queued).toBe(1);
      expect(getInvocationLifecycleSummary().byState.accepted).toBe(0);

      // (b) Explicit anchor mismatch against cmd1's prompt text too -> still rejected!
      expect(
        (await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: workerConv,
            provider: 'chatgpt',
            events: [
              { kind: 'user_message', time: t + 100, turnId: 'turn-mismatch-anchor-1', messageId: 'u-wrong-msg-id-2', text: exactPrompt1 },
              { kind: 'assistant_message', time: t + 120, turnId: 'turn-mismatch-anchor-1', messageId: 'a-wrong-2', text: 'Reply 2' },
              { kind: 'turn_end', time: t + 140, turnId: 'turn-mismatch-anchor-1', outcome: 'completed' }
            ]
          },
          boot.headers
        )).status
      ).toBe(200);
      expect(getInvocationLifecycleSummary().byState.queued).toBe(1);
      expect(getInvocationLifecycleSummary().byState.accepted).toBe(0);

      // (c) Conflicting command/generation evidence rejected on observeReviewerAccepted
      expect(
        observeReviewerAccepted(primeConv, rev2.id, {
          runId: rev2.runId,
          commandId: cmd1.id,
          generationSeq: 1,
          provider: 'chatgpt'
        })
      ).toBe(false);
      expect(getInvocationLifecycleSummary().byState.queued).toBe(1);
      expect(getInvocationLifecycleSummary().byState.accepted).toBe(0);

      // (d) Genuine exact gen-2 anchor (`u-c02-2-gen2`) + turn_end DOES accept gen-2 without settling review
      expect(
        (await httpJson(
          `${boot.base}/events`,
          'POST',
          {
            conversationId: workerConv,
            provider: 'chatgpt',
            events: [
              { kind: 'user_message', time: t + 200, turnId: 'turn-genuine-c02-2', messageId: 'u-c02-2-gen2', text: exactPrompt2 },
              { kind: 'assistant_message', time: t + 220, turnId: 'turn-genuine-c02-2', messageId: 'a-gen2', text: 'RESULT: Gen2 ok.' },
              { kind: 'turn_end', time: t + 240, turnId: 'turn-genuine-c02-2', outcome: 'completed', model: 'gpt-6-thinking' }
            ]
          },
          boot.headers
        )).status
      ).toBe(200);
      expect(getInvocationLifecycleSummary().byState.queued).toBe(0);
      expect(getInvocationLifecycleSummary().byState.accepted).toBe(1);
      expect(reviewForDraft(primeConv, 'c02-2-step-2', deps)).toEqual({ pending: true });
    });

    it('C02.3: Canonical-turn alias with conflicting provider/worker/slot/command AND unique fallback from wrong causal scope BOTH fail closed', async () => {
      const rt = await initTempRuntime('gf-n4-c02-3-');
      tempDir = rt.dir;

      const convA = 'c02000000000000a';
      const convB = 'c02000000000000b';
      const now = Date.now();

      // Retain canonical-turn reviewer invocation on convA (gemini, SLOT_A, rev-w1, cmd-r1, turn-alias-c02)
      recordInvocationLifecycle({
        role: 'reviewer',
        provider: 'gemini',
        origin: 'app_dispatch',
        state: 'accepted',
        evidencedAcceptance: true,
        scopeId: convA,
        conversationId: convA,
        workerId: 'rev-w1',
        slotId: SLOT_A,
        invocationAttemptId: 'reviewer:run-a:rev-w1:gen-1:cmd-cmd-r1',
        lineageCommandId: 'cmd-r1',
        canonicalTurnId: 'turn-alias-c02',
        observedAt: now - 500
      });

      // Retain a UNIQUE fallback reviewer invocation (no canonicalTurnId) strictly in convB (`scopeId: convB`)
      recordInvocationLifecycle({
        role: 'reviewer',
        provider: 'chatgpt',
        origin: 'app_dispatch',
        state: 'accepted',
        evidencedAcceptance: true,
        scopeId: convB,
        conversationId: convB,
        workerId: 'rev-shared-w',
        invocationAttemptId: `reviewer:${convB}:step-legacy:rev-shared-w:gen-1:attempt-1`,
        lineageCommandId: 'cmd-shared-1',
        observedAt: now - 400
      });

      await flushTelemetryObserver();
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();

      // (a1) Canonical-turn alias with CONFLICTING workerId (`rev-w2` !== `rev-w1`) -> MUST fail closed!
      expect(
        observeReviewerTurnEnd(
          convA,
          makeAgentInfo({ id: 'rev-w2', provider: 'gemini', runId: 'run-a', assignmentSeq: 1, activeCommandId: 'cmd-r1' }),
          { turnId: 'turn-alias-c02', observedAt: now + 10 },
          { provider: 'gemini', slotId: SLOT_A, causalEvidence: { provedCommandId: 'cmd-r1', provedGenerationSeq: 1 } }
        )
      ).toBe(false);

      // (a2) Canonical-turn alias with CONFLICTING slotId (`SLOT_B` !== `SLOT_A`) -> MUST fail closed!
      expect(
        observeReviewerTurnEnd(
          convA,
          makeAgentInfo({ id: 'rev-w1', provider: 'gemini', runId: 'run-a', assignmentSeq: 1, activeCommandId: 'cmd-r1' }),
          { turnId: 'turn-alias-c02', observedAt: now + 20 },
          { provider: 'gemini', slotId: SLOT_B, causalEvidence: { provedCommandId: 'cmd-r1', provedGenerationSeq: 1 } }
        )
      ).toBe(false);

      // (a3) Canonical-turn alias with CONFLICTING commandId (`cmd-other` !== `cmd-r1`) -> MUST fail closed!
      expect(
        observeReviewerTurnEnd(
          convA,
          makeAgentInfo({ id: 'rev-w1', provider: 'gemini', runId: 'run-a', assignmentSeq: 1, activeCommandId: 'cmd-other' }),
          { turnId: 'turn-alias-c02', observedAt: now + 30 },
          { provider: 'gemini', slotId: SLOT_A, causalEvidence: { provedCommandId: 'cmd-other', provedGenerationSeq: 1 } }
        )
      ).toBe(false);

      // (a4) Canonical-turn alias with CONFLICTING provider (`chatgpt` !== `gemini`) -> MUST fail closed!
      expect(
        observeReviewerTurnEnd(
          convA,
          makeAgentInfo({ id: 'rev-w1', provider: 'chatgpt', runId: 'run-a', assignmentSeq: 1, activeCommandId: 'cmd-r1' }),
          { turnId: 'turn-alias-c02', observedAt: now + 40 },
          { provider: 'chatgpt', causalEvidence: { provedCommandId: 'cmd-r1', provedGenerationSeq: 1 } }
        )
      ).toBe(false);

      // (b) Unique fallback candidate from WRONG causal scope (`convB` vs incoming `convA`) -> MUST fail closed!
      expect(
        observeReviewerTurnEnd(
          convA,
          makeAgentInfo({
            id: 'rev-shared-w',
            provider: 'chatgpt',
            runId: undefined,
            assignmentSeq: undefined,
            activeCommandId: 'cmd-shared-1'
          }),
          { turnId: 'turn-wrong-scope-fallback', observedAt: now + 50 },
          { provider: 'chatgpt', causalEvidence: { provedCommandId: 'cmd-shared-1' } }
        )
      ).toBe(false);

      // Verify zero new duplicate invocations created and incomplete gap surfaced
      expect(getInvocationLifecycleSummary().totalUniqueInvocations).toBe(2);
      expect(getTelemetryDurabilityStatus().incompleteObservation).toBe(true);
    });
  });

  // =========================================================================
  // C03 — Goal/Prime lease correlation must reject conflicting witnesses
  // =========================================================================
  describe('C03: Goal/Prime lease correlation rejects prompt-hash hijacking & conflicting witnesses', () => {
    it('C03.1: Distinct Goal Send B with IDENTICAL normalized prompt text and unknown Send MUST NOT overwrite Goal Send A lease identity or fabricate acceptance', async () => {
      const rt = await initTempRuntime('gf-n4-c03-1-');
      tempDir = rt.dir;
      const boot1 = await startPairedBridge(rt.dir);

      const conv = 'c030000000000001';
      const src = {
        tab: 31,
        documentId: 'doc-c03-1',
        navigationEpoch: 1,
        browserId: boot1.browserId,
        slotId: SLOT_A
      };

      // 1. Valid accepted Goal Send A -> mints Prime lease with exact attempt/lineage A
      //    Fix Math.random strictly during template selection so Goal Send A and distinct Goal Send B
      //    produce identical normalized continuation text (modeling a real repeated Goal prompt).
      const randSpyA = vi.spyOn(Math, 'random').mockReturnValue(0.25);
      let gA: Awaited<ReturnType<typeof prepareReadyGoalDraft>>;
      try {
        gA = await prepareReadyGoalDraft(conv, 'gemini', 'turn-c03-A', '31', src);
      } finally {
        randSpyA.mockRestore();
      }
      const identicalText = gA.draft.reply!.replace(/\s+/g, ' ').trim();
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();

      const now = Date.now();
      expect(
        (await httpJson(
          `${boot1.base}/goal/intent`,
          'POST',
          {
            conversationId: conv,
            token: gA.draft.token,
            clientId: gA.clientId,
            sendAttemptId: 'c03-attempt-A',
            priorRowAnchorId: 'u-turn-c03-A',
            provider: 'gemini',
            source: src,
            reply: identicalText
          },
          boot1.headers
        )).status
      ).toBe(200);

      const ackA = await httpJson(
        `${boot1.base}/goal/ack`,
        'POST',
        {
          conversationId: conv,
          token: gA.draft.token,
          clientId: gA.clientId,
          sendAttemptId: 'c03-attempt-A',
          priorRowAnchorId: 'u-turn-c03-A',
          provider: 'gemini',
          clicked: true,
          sent: true,
          sentAt: now,
          messageId: 'u-c03-A',
          sourceTurnId: 'turn-c03-A',
          source: src,
          reply: identicalText
        },
        boot1.headers
      );
      expect(ackA.status).toBe(200);
      expect(ackA.body.authorityOutcome).toBe('granted');
      expect(ackA.body.geminiPrime).toBe(true);

      // 2. Distinct Goal Send B on same conversation with IDENTICAL normalized prompt text:
      //    arm B via /goal/intent, then send bare sent:true WITHOUT valid proof -> unknown_outcome!
      await appendEvent(gA.session.id, {
        time: Date.now() - 500,
        source: 'extension',
        kind: 'assistant_message',
        turnId: 'turn-c03-B',
        messageId: 'a-turn-c03-B',
        final: true,
        message: { text: 'Still partial work.\n[[COS_GOAL:CONTINUE]]', chars: 42, truncated: false }
      });
      await flushSessions();
      const randSpyB = vi.spyOn(Math, 'random').mockReturnValue(0.25);
      try {
        startGoalDraft({
          sessionId: gA.session.id,
          conversationId: conv,
          turnId: 'turn-c03-B',
          clientId: '31',
          source: src
        });
        await vi.waitFor(() => expect(goalViewFor(conv, '31')?.stage).toBe('ready'), { timeout: 5_000, interval: 15 });
      } finally {
        randSpyB.mockRestore();
      }
      const draftB = goalViewFor(conv, '31')!;
      expect(hashGoalSendPrompt(draftB.reply!)).toBe(hashGoalSendPrompt(identicalText));

      const intentB = await httpJson(
        `${boot1.base}/goal/intent`,
        'POST',
        {
          conversationId: conv,
          token: draftB.token,
          clientId: '31',
          sendAttemptId: 'c03-attempt-B',
          priorRowAnchorId: 'u-c03-A',
          provider: 'gemini',
          source: src,
          reply: identicalText
        },
        boot1.headers
      );
      expect(intentB.status).toBe(200);
      expect(intentB.body.authorized).toBe(true);

      const ackB = await httpJson(
        `${boot1.base}/goal/ack`,
        'POST',
        {
          conversationId: conv,
          token: draftB.token,
          clientId: '31',
          sendAttemptId: 'c03-attempt-B',
          provider: 'gemini',
          sent: true,
          reply: identicalText
        },
        boot1.headers
      );
      expect(ackB.status).toBe(200);
      expect(ackB.body.outcome).toBe('unknown_outcome');

      // Assert A's persisted Prime lease STILL has A's invocationAttemptId & invocationLineageCommandId!
      await flushDurable();
      const persistedCmds = await readDurable<{
        primeLeases?: Array<{
          conversationId: string;
          invocationAttemptId?: string;
          invocationLineageCommandId?: string;
          anchorUserMessageId?: string | null;
        }>;
      }>('bridge-commands');
      const leaseA = (persistedCmds?.primeLeases ?? []).find((l) => l.conversationId === conv);
      expect(leaseA).toBeDefined();
      expect(leaseA?.invocationAttemptId).toBe('goal-send:c03-attempt-A');
      expect(leaseA?.invocationLineageCommandId).toBe('goal:turn-c03-A');
      expect(leaseA?.anchorUserMessageId).toBe('u-c03-A');

      // Telemetry has 1 accepted (A) + 1 unknown (B), zero fabricated acceptance for B!
      let sum = getInvocationLifecycleSummary();
      expect(sum.byState.accepted).toBe(1);
      expect(sum.byState.unknown).toBe(1);
      expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(1);

      // Restart: A remains 1 accepted, B remains unknown, zero cross-attribution!
      await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
        resetTelemetryObserverForTests();
        await restoreTelemetryObserver();
      });
      sum = getInvocationLifecycleSummary();
      expect(sum.byState.accepted).toBe(1);
      expect(sum.byState.unknown).toBe(1);
      expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(1);
    });

    it('C03.2: Conflicting Goal/lease witnesses (message anchor, session, slot, lineage) AND insufficient Goal + weak lease ALL fail closed with zero fabricated acceptance', async () => {
      const rt = await initTempRuntime('gf-n4-c03-2-');
      tempDir = rt.dir;
      const boot1 = await startPairedBridge(rt.dir);

      const now = Date.now();
      const sharedPrompt = 'Shared prompt for C03.2 conflict checks';
      const sharedHash = hashGoalSendPrompt(sharedPrompt);

      // Case (a): Conflicting anchorUserMessageId with matching promptHash
      const convMsgConflict = 'c03000000000002a';
      const sessA = await createSession({ conversationId: convMsgConflict, provider: 'gemini', title: 'C03.2a' });
      await setSessionGeminiSlot(sessA.id, convMsgConflict, SLOT_A);

      // Case (b): Conflicting sessionId / slotId between Goal and Lease
      const convSlotConflict = 'c03000000000002b';
      const sessB = await createSession({ conversationId: convSlotConflict, provider: 'gemini', title: 'C03.2b' });
      await setSessionGeminiSlot(sessB.id, convSlotConflict, SLOT_A);
      const sessOther = await createSession({ conversationId: 'c0300000000000ff', provider: 'gemini', title: 'C03.2other' });

      // Case (c): Insufficient Goal confirmation (confirmedAt:null, source:null) + weak lease (no anchorUserMessageId)
      const convWeakBoth = 'c03000000000002c';
      const sessC = await createSession({ conversationId: convWeakBoth, provider: 'gemini', title: 'C03.2c' });
      await setSessionGeminiSlot(sessC.id, convWeakBoth, SLOT_A);
      await flushSessions();

      const validSrc = (doc: string) => ({
        tab: 32,
        documentId: doc,
        navigationEpoch: 1,
        browserId: boot1.browserId,
        slotId: SLOT_A
      });

      await writeDurableNow(
        GOAL_SEND_INTENTS_STATE,
        {
          version: 1,
          savedAt: now,
          records: [
            {
              state: 'draft_retired',
              token: 'tok-c03-2a',
              conversationId: convMsgConflict,
              sessionId: sessA.id,
              turnId: 'turn-c03-2a',
              sendAttemptId: 'att-c03-2a',
              slotId: SLOT_A,
              slotGeneration: 1,
              source: validSrc('doc-2a'),
              priorRowAnchorId: 'u-prev-2a',
              normalizedPromptHash: sharedHash,
              reply: sharedPrompt,
              createdAt: now - 1000,
              updatedAt: now - 100,
              authorityOutcome: 'granted',
              retirementReason: 'send_confirmed',
              observedMessageId: 'u-goal-2a',
              confirmedAt: now - 200
            },
            {
              state: 'draft_retired',
              token: 'tok-c03-2b',
              conversationId: convSlotConflict,
              sessionId: sessB.id,
              turnId: 'turn-c03-2b',
              sendAttemptId: 'att-c03-2b',
              slotId: SLOT_A,
              slotGeneration: 1,
              source: validSrc('doc-2b'),
              priorRowAnchorId: 'u-prev-2b',
              normalizedPromptHash: sharedHash,
              reply: sharedPrompt,
              createdAt: now - 1000,
              updatedAt: now - 100,
              authorityOutcome: 'granted',
              retirementReason: 'send_confirmed',
              observedMessageId: 'u-goal-2b',
              confirmedAt: now - 200
            },
            {
              state: 'draft_retired',
              token: 'tok-c03-2c',
              conversationId: convWeakBoth,
              sessionId: sessC.id,
              turnId: 'turn-c03-2c',
              sendAttemptId: 'att-c03-2c',
              slotId: SLOT_A,
              slotGeneration: 1,
              source: null,
              priorRowAnchorId: null,
              normalizedPromptHash: sharedHash,
              reply: sharedPrompt,
              createdAt: now - 1000,
              updatedAt: now - 100,
              authorityOutcome: 'granted',
              retirementReason: 'send_confirmed',
              observedMessageId: null,
              confirmedAt: null
            }
          ]
        },
        { sync: true }
      );

      await writeDurableNow(
        'bridge-commands',
        {
          version: 1,
          savedAt: now,
          commands: [],
          receipts: [],
          primeLeases: [
            {
              conversationId: convMsgConflict,
              commandId: 'goal:hash-2a',
              sessionId: sessA.id,
              slotId: SLOT_A,
              chatMode: 'chat',
              deliveredAt: now - 200,
              document: { tab: 32, documentId: 'doc-2a', navigationEpoch: 1, browserId: boot1.browserId },
              anchorUserMessageId: 'u-DIFFERENT-lease-2a', // conflicts with u-goal-2a despite matching promptSha256!
              promptSha256: sharedHash,
              invocationAttemptId: 'goal-send:att-c03-2a',
              invocationAttemptIndex: 1,
              invocationLineageCommandId: 'goal:turn-c03-2a'
            },
            {
              conversationId: convSlotConflict,
              commandId: 'goal:hash-2b',
              sessionId: sessOther.id, // conflicts with sessB.id!
              slotId: SLOT_B, // conflicts with SLOT_A!
              chatMode: 'chat',
              deliveredAt: now - 200,
              document: { tab: 32, documentId: 'doc-2b', navigationEpoch: 1, browserId: boot1.browserId },
              anchorUserMessageId: 'u-goal-2b',
              promptSha256: sharedHash,
              invocationAttemptId: 'goal-send:att-c03-2b',
              invocationAttemptIndex: 1,
              invocationLineageCommandId: 'goal:turn-c03-2b'
            },
            {
              conversationId: convWeakBoth,
              commandId: 'goal:hash-2c',
              sessionId: sessC.id,
              slotId: SLOT_A,
              chatMode: 'chat',
              deliveredAt: now - 200,
              document: { tab: 32, documentId: 'doc-2c', navigationEpoch: 1, browserId: boot1.browserId },
              anchorUserMessageId: null, // lease ALSO lacks independent positive message witness!
              promptSha256: sharedHash,
              invocationAttemptId: 'goal-send:att-c03-2c',
              invocationAttemptIndex: 1,
              invocationLineageCommandId: 'goal:turn-c03-2c'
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
      expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(0);
      expect(getTelemetryDurabilityStatus().incompleteObservation).toBe(true);
    });

    it('C03.3: Genuinely independent valid Prime lease witness hydrates positively across repeated restarts and joins recorder terminal', async () => {
      const rt = await initTempRuntime('gf-n4-c03-3-');
      tempDir = rt.dir;
      const boot1 = await startPairedBridge(rt.dir);

      const conv = 'c030000000000033';
      const sess = await createSession({ conversationId: conv, provider: 'gemini', title: 'C03.3 Valid Indep Lease' });
      await setSessionGeminiSlot(sess.id, conv, SLOT_A);
      await flushSessions();

      const now = Date.now();
      const prompt = 'Independent valid prime command prompt';
      await writeDurableNow(
        'bridge-commands',
        {
          version: 1,
          savedAt: now,
          commands: [],
          receipts: [],
          primeLeases: [
            {
              conversationId: conv,
              commandId: 'cmd-c03-indep-1',
              sessionId: sess.id,
              slotId: SLOT_A,
              chatMode: 'chat',
              deliveredAt: now - 300,
              document: { tab: 33, documentId: 'doc-c03-3', navigationEpoch: 1, browserId: boot1.browserId },
              anchorUserMessageId: 'u-c03-indep-1',
              promptSha256: sha256Hex(prompt),
              invocationAttemptId: 'cmd:cmd-c03-indep-1:attempt-1',
              invocationAttemptIndex: 1,
              invocationLineageCommandId: 'cmd:cmd-c03-indep-1'
            }
          ]
        },
        { sync: true }
      );

      // Restart #1
      await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
        resetTelemetryObserverForTests();
        await restoreTelemetryObserver();
      });
      let sum = getInvocationLifecycleSummary();
      expect(sum.totalUniqueInvocations).toBe(1);
      expect(sum.byState.accepted).toBe(1);
      expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(1);

      // Restart #2 remains idempotent
      const boot3 = await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
        resetTelemetryObserverForTests();
        await restoreTelemetryObserver();
      });
      sum = getInvocationLifecycleSummary();
      expect(sum.totalUniqueInvocations).toBe(1);
      expect(sum.byState.accepted).toBe(1);
      expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(1);

      // Recorder terminal joins exact same invocation
      const evRes = await httpJson(
        `${boot3.base}/events`,
        'POST',
        {
          conversationId: conv,
          provider: 'gemini',
          events: [
            { kind: 'user_message', time: now + 100, turnId: 'turn-c03-3-term', messageId: 'u-c03-indep-1', text: prompt },
            { kind: 'assistant_message', time: now + 200, turnId: 'turn-c03-3-term', messageId: 'a-c03-indep-1', text: 'Reply.' },
            { kind: 'turn_end', time: now + 300, turnId: 'turn-c03-3-term', outcome: 'completed', model: 'gemini-4-neon', effort: 'high' }
          ]
        },
        boot3.headers
      );
      expect(evRes.status).toBe(200);
      sum = getInvocationLifecycleSummary();
      expect(sum.totalUniqueInvocations).toBe(1);
      expect(sum.byState.terminal).toBe(1);
      expect(sum.byState.accepted).toBe(0);
      expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(1);
    });
  });
});
