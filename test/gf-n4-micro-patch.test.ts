/**
 * GEMFORGE OMEGA — N4 FINAL MICRO-PATCH (M01 & M02)
 *
 * Offline synthetic & production-module regression suite targeting the two final
 * telemetry-recovery gaps agreed between ChatGPT Prime and Antigravity:
 * - M01: Contradictory unarmed `ack_without_send` Goal record paired with a persisted
 *        Prime lease MUST NOT emit witnessed acceptance or fabricate provenance.
 *        (Documented contradictory persisted-state / legacy recovery case, not a live post-C03 defect.)
 * - M02: `isLeaseValidIndependentPositiveSend` MUST reject independent Prime leases whose
 *        resolved session (via explicit `sessionId` or unique-conversation lookup when absent)
 *        has a known non-Gemini provider (`chatgpt`, `agy`), while preserving valid Gemini leases.
 */
import { createHash } from 'node:crypto';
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

import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initSecretsPath } from '../src/main/secrets.js';
import {
  flushDurable,
  initDurableStore,
  resetDurableForTests,
  writeDurableNow
} from '../src/main/durable.js';
import {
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
  resetAgentsForTests,
  restoreSwarmAuthorityNow
} from '../src/main/agents.js';
import {
  resetBarriersForTests,
  setDurableWaitBarriersEnabled
} from '../src/main/mcp-bridge-barriers.js';
import {
  GOAL_SEND_INTENTS_STATE,
  hashGoalSendPrompt,
  resetGoalStateForTests,
  restoreGoalSendIntentsNow
} from '../src/main/goal.js';
import { resetStepReviewsForTests } from '../src/main/goal-reviewer.js';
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
import {
  flushTelemetryObserver,
  getInvocationLifecycleSummary,
  getTelemetryDurabilityStatus,
  resetTelemetryObserverForTests,
  restoreTelemetryObserver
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
const SLOT_A = 'slot-mpalpha00001';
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
    label: `N4 MP ${tier.toUpperCase()} (${slotId})`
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
  const browserId = 'n4mpbrowserid00000000000000001';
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

describe('N4 Final Micro-Patch (M01 & M02)', () => {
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
  // M01 — Contradictory unarmed `ack_without_send` Goal record + Prime lease
  // =========================================================================
  it('M01.1: Unarmed draft_retired ack_without_send paired with matching persisted Prime lease emits ZERO accepted, ZERO provenance, surfaces goal_lease_insufficient_positive_send_evidence, and stays idempotent across restarts', async () => {
    const rt = await initTempRuntime('gf-n4-m01-1-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const conv = 'd010000000000001';
    const sess = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'M01 Contradictory Persisted Pair'
    });
    await setSessionGeminiSlot(sess.id, conv, SLOT_A);
    await flushSessions();

    const now = Date.now();
    const sharedText = 'Unarmed ack_without_send text for M01.';
    const sharedHash = hashGoalSendPrompt(sharedText);

    // Persist contradictory unarmed `ack_without_send` Goal record (zero armed evidence)
    await writeDurableNow(
      GOAL_SEND_INTENTS_STATE,
      {
        version: 1,
        savedAt: now,
        records: [
          {
            state: 'draft_retired',
            token: 'tok-m01-unarmed',
            conversationId: conv,
            sessionId: sess.id,
            turnId: 'turn-m01-1',
            sendAttemptId: 'att-m01-unarmed-1',
            slotId: SLOT_A,
            slotGeneration: null,
            source: null,
            priorRowAnchorId: null,
            normalizedPromptHash: sharedHash,
            reply: sharedText,
            createdAt: now - 1000,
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

    // Persist matching Prime lease carrying the exact same `goal-send:att-m01-unarmed-1` identity
    // and otherwise valid independent lease metadata (simulating legacy pre-C03 or crash-skewed disk state)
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
            commandId: 'goal:m01aaaaaaaaaaaaaaaaaaaaaaaaaaaa1',
            sessionId: sess.id,
            slotId: SLOT_A,
            chatMode: 'chat',
            mintedAt: now - 200,
            deliveredAt: now - 200,
            document: { tab: 41, documentId: 'doc-m01-1', navigationEpoch: 1, browserId: boot1.browserId },
            anchorUserMessageId: 'u-m01-lease-anchor',
            promptSha256: sharedHash,
            invocationAttemptId: 'goal-send:att-m01-unarmed-1',
            invocationAttemptIndex: 1,
            invocationLineageCommandId: 'goal:turn-m01-1'
          }
        ]
      },
      { sync: true }
    );

    // Restart #1: restore both witnesses
    const boot2 = await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });

    let sum = getInvocationLifecycleSummary();
    let dur = getTelemetryDurabilityStatus();
    expect(sum.totalUniqueInvocations).toBe(0);
    expect(sum.byState.accepted).toBe(0);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(0);
    expect(dur.incompleteObservation).toBe(true);
    expect(dur.incompleteReasons).toContain('goal_lease_insufficient_positive_send_evidence');

    // Verify ZERO fabricated active Send correlation or app-authored provenance:
    // a genuinely manual turn with the exact same text MUST attribute as `manual_turn`.
    const manualRes = await httpJson(
      `${boot2.base}/events`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        events: [
          { kind: 'user_message', time: now + 100, turnId: 'turn-m01-manual-1', messageId: 'u-m01-manual-1', text: sharedText, authoredNow: true },
          { kind: 'assistant_message', time: now + 200, turnId: 'turn-m01-manual-1', messageId: 'a-m01-manual-1', text: 'Manual reply.' },
          { kind: 'turn_end', time: now + 300, turnId: 'turn-m01-manual-1', outcome: 'completed' }
        ]
      },
      boot2.headers
    );
    expect(manualRes.status).toBe(200);
    sum = getInvocationLifecycleSummary();
    expect(sum.totalUniqueInvocations).toBe(1);
    expect(sum.byOrigin.manual_turn).toBe(1);
    expect(sum.byOrigin.app_dispatch).toBe(0);
    expect(sum.byState.accepted).toBe(0);

    // Restart #2: verify idempotence
    await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });
    sum = getInvocationLifecycleSummary();
    dur = getTelemetryDurabilityStatus();
    expect(sum.totalUniqueInvocations).toBe(1);
    expect(sum.byOrigin.manual_turn).toBe(1);
    expect(sum.byOrigin.app_dispatch).toBe(0);
    expect(sum.byState.accepted).toBe(0);
    // Strictly the 1 completed genuinely manual turn above (zero fabricated app/lease acceptance)
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(1);
    expect(dur.incompleteObservation).toBe(true);
    expect(dur.incompleteReasons).toContain('goal_lease_insufficient_positive_send_evidence');
  });

  // =========================================================================
  // M02 — Validate actual session provider for independent lease evidence
  // =========================================================================
  it('M02.1: Rejects independent Prime leases bound to ChatGPT, AGY, or sessionId-omitted non-Gemini sessions with zero acceptance, zero provenance, and idempotence across restarts', async () => {
    const rt = await initTempRuntime('gf-n4-m02-1-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const convChatgpt = 'd020000000000001';
    const convAgy = 'd020000000000002';
    const convNoSessIdChatgpt = 'd020000000000003';

    const sessChatgpt = await createSession({ conversationId: convChatgpt, provider: 'chatgpt', title: 'M02 ChatGPT Session' });
    const sessAgy = await createSession({ conversationId: convAgy, provider: 'agy', title: 'M02 AGY Session' });
    await createSession({ conversationId: convNoSessIdChatgpt, provider: 'chatgpt', title: 'M02 Unique ChatGPT No SessionId' });
    await flushSessions();

    const now = Date.now();
    const textChatgpt = 'M02 chatgpt lease prompt text.';
    const textNoSessId = 'M02 omitted sessionId chatgpt prompt text.';

    await writeDurableNow(
      'bridge-commands',
      {
        version: 4,
        savedAt: now,
        commands: [],
        receipts: [],
        primeLeases: [
          {
            conversationId: convChatgpt,
            commandId: 'cmd-m02-chatgpt-1',
            sessionId: sessChatgpt.id,
            slotId: SLOT_A,
            chatMode: 'chat',
            mintedAt: now - 300,
            deliveredAt: now - 300,
            document: { tab: 51, documentId: 'doc-m02-1', navigationEpoch: 1, browserId: boot1.browserId },
            anchorUserMessageId: 'u-m02-chatgpt-1',
            promptSha256: sha256Hex(textChatgpt),
            invocationAttemptId: 'cmd:cmd-m02-chatgpt-1:attempt-1',
            invocationAttemptIndex: 1,
            invocationLineageCommandId: 'cmd:cmd-m02-chatgpt-1'
          },
          {
            conversationId: convAgy,
            commandId: 'cmd-m02-agy-1',
            sessionId: sessAgy.id,
            slotId: SLOT_A,
            chatMode: 'chat',
            mintedAt: now - 250,
            deliveredAt: now - 250,
            document: { tab: 52, documentId: 'doc-m02-2', navigationEpoch: 1, browserId: boot1.browserId },
            anchorUserMessageId: 'u-m02-agy-1',
            promptSha256: sha256Hex('M02 agy lease prompt text.'),
            invocationAttemptId: 'cmd:cmd-m02-agy-1:attempt-1',
            invocationAttemptIndex: 1,
            invocationLineageCommandId: 'cmd:cmd-m02-agy-1'
          },
          {
            conversationId: convNoSessIdChatgpt,
            commandId: 'cmd-m02-nosess-1',
            // intentionally omitted sessionId -> must resolve uniquely via conversationId to ChatGPT session and reject!
            slotId: SLOT_A,
            chatMode: 'chat',
            mintedAt: now - 200,
            deliveredAt: now - 200,
            document: { tab: 53, documentId: 'doc-m02-3', navigationEpoch: 1, browserId: boot1.browserId },
            anchorUserMessageId: 'u-m02-nosess-1',
            promptSha256: sha256Hex(textNoSessId),
            invocationAttemptId: 'cmd:cmd-m02-nosess-1:attempt-1',
            invocationAttemptIndex: 1,
            invocationLineageCommandId: 'cmd:cmd-m02-nosess-1'
          }
        ]
      },
      { sync: true }
    );

    // Restart #1
    const boot2 = await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });

    let sum = getInvocationLifecycleSummary();
    let dur = getTelemetryDurabilityStatus();
    expect(sum.totalUniqueInvocations).toBe(0);
    expect(sum.byState.accepted).toBe(0);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(0);
    expect(dur.incompleteObservation).toBe(true);
    expect(dur.incompleteReasons).toContain('conflicting_goal_and_lease_witnesses');

    // Verify ZERO fabricated causal provenance: genuinely manual turns with identical prompt text stay manual_turn
    expect(
      (await httpJson(
        `${boot2.base}/events`,
        'POST',
        {
          conversationId: convChatgpt,
          provider: 'chatgpt',
          events: [
            { kind: 'user_message', time: now + 100, turnId: 'turn-m02-man-1', messageId: 'u-m02-man-1', text: textChatgpt, authoredNow: true },
            { kind: 'assistant_message', time: now + 150, turnId: 'turn-m02-man-1', messageId: 'a-m02-man-1', text: 'Ok.' },
            { kind: 'turn_end', time: now + 200, turnId: 'turn-m02-man-1', outcome: 'completed' }
          ]
        },
        boot2.headers
      )).status
    ).toBe(200);
    expect(
      (await httpJson(
        `${boot2.base}/events`,
        'POST',
        {
          conversationId: convNoSessIdChatgpt,
          provider: 'chatgpt',
          events: [
            { kind: 'user_message', time: now + 300, turnId: 'turn-m02-man-2', messageId: 'u-m02-man-2', text: textNoSessId, authoredNow: true },
            { kind: 'assistant_message', time: now + 350, turnId: 'turn-m02-man-2', messageId: 'a-m02-man-2', text: 'Ok 2.' },
            { kind: 'turn_end', time: now + 400, turnId: 'turn-m02-man-2', outcome: 'completed' }
          ]
        },
        boot2.headers
      )).status
    ).toBe(200);

    sum = getInvocationLifecycleSummary();
    expect(sum.totalUniqueInvocations).toBe(2);
    expect(sum.byOrigin.manual_turn).toBe(2);
    expect(sum.byOrigin.app_dispatch).toBe(0);
    expect(sum.byState.accepted).toBe(0);
    // Strictly the 2 completed genuinely manual turns above (zero fabricated Gemini lease acceptance)
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(2);

    // Restart #2: idempotence preserved
    await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });
    sum = getInvocationLifecycleSummary();
    dur = getTelemetryDurabilityStatus();
    expect(sum.totalUniqueInvocations).toBe(2);
    expect(sum.byOrigin.manual_turn).toBe(2);
    expect(sum.byOrigin.app_dispatch).toBe(0);
    expect(sum.byState.accepted).toBe(0);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(2);
    expect(dur.incompleteReasons).toContain('conflicting_goal_and_lease_witnesses');
  });

  it('M02.2: Positive control — valid Gemini independent Prime leases (explicit sessionId and unique-lookup sessionId-omitted) hydrate positively and stay idempotent across restarts', async () => {
    const rt = await initTempRuntime('gf-n4-m02-2-');
    tempDir = rt.dir;
    const boot1 = await startPairedBridge(rt.dir);

    const convGemExplicit = 'd020000000000011';
    const convGemUnique = 'd020000000000012';
    const sess1 = await createSession({ conversationId: convGemExplicit, provider: 'gemini', title: 'M02 Valid Gem 1' });
    await setSessionGeminiSlot(sess1.id, convGemExplicit, SLOT_A);
    const sess2 = await createSession({ conversationId: convGemUnique, provider: 'gemini', title: 'M02 Valid Gem 2' });
    await setSessionGeminiSlot(sess2.id, convGemUnique, SLOT_A);
    await flushSessions();

    const now = Date.now();
    await writeDurableNow(
      'bridge-commands',
      {
        version: 4,
        savedAt: now,
        commands: [],
        receipts: [],
        primeLeases: [
          {
            conversationId: convGemExplicit,
            commandId: 'cmd-m02-gem-ok-1',
            sessionId: sess1.id,
            slotId: SLOT_A,
            chatMode: 'chat',
            mintedAt: now - 300,
            deliveredAt: now - 300,
            document: { tab: 54, documentId: 'doc-m02-ok-1', navigationEpoch: 1, browserId: boot1.browserId },
            anchorUserMessageId: 'u-m02-gem-ok-1',
            promptSha256: sha256Hex('Valid Gemini explicit sessionId prompt.'),
            invocationAttemptId: 'cmd:cmd-m02-gem-ok-1:attempt-1',
            invocationAttemptIndex: 1,
            invocationLineageCommandId: 'cmd:cmd-m02-gem-ok-1'
          },
          {
            conversationId: convGemUnique,
            commandId: 'cmd-m02-gem-ok-2',
            // omitted sessionId -> resolves uniquely to Gemini session sess2
            slotId: SLOT_A,
            chatMode: 'chat',
            mintedAt: now - 250,
            deliveredAt: now - 250,
            document: { tab: 55, documentId: 'doc-m02-ok-2', navigationEpoch: 1, browserId: boot1.browserId },
            anchorUserMessageId: 'u-m02-gem-ok-2',
            promptSha256: sha256Hex('Valid Gemini unique lookup prompt.'),
            invocationAttemptId: 'cmd:cmd-m02-gem-ok-2:attempt-1',
            invocationAttemptIndex: 1,
            invocationLineageCommandId: 'cmd:cmd-m02-gem-ok-2'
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
    expect(sum.totalUniqueInvocations).toBe(2);
    expect(sum.byState.accepted).toBe(2);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(2);

    // Restart #2: idempotence
    await restartBridgeKeepingDisk(rt.dir, boot1.slot, async () => {
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });
    sum = getInvocationLifecycleSummary();
    expect(sum.totalUniqueInvocations).toBe(2);
    expect(sum.byState.accepted).toBe(2);
    expect(sum.evidenceSummary.providerAcceptedWitnessedCount).toBe(2);
  });
});
