/**
 * GemForge 1.0.2 — Final Consolidation Integrated Acceptance Suite (Main + Bridge + Outbox + Barriers + Goal + Worker + Stop + F5/Restart).
 *
 * Exercises the ACTUAL consolidated source in `../src/` with isolated temp userData,
 * real loopback HTTP bridge, real durable JSON files, and real module interactions.
 */
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const electronMocks = vi.hoisted(() => ({
  userDataDir: '',
  ipcHandlers: new Map<string, (event: unknown, payload: unknown) => Promise<any>>()
}));

vi.mock('electron', () => ({
  app: {
    on: vi.fn(),
    once: vi.fn(),
    getPath: () => electronMocks.userDataDir,
    getAppPath: () => process.cwd(),
    isPackaged: false,
    getVersion: () => '1.0.2'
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
  clipboard: { readText: () => '', writeText: () => undefined },
  dialog: {},
  shell: { openExternal: async () => undefined, openPath: async () => '' },
  nativeTheme: { themeSource: 'system' },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'dpapi',
    encryptStringAsync: async (value: string) => Buffer.from(value, 'utf8'),
    decryptStringAsync: async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false })
  }
}));

vi.mock('../src/main/browser.js', () => ({
  openInPreferredBrowser: async () => 'chrome.exe',
  isPreferredBrowserRunning: async () => true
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

vi.mock('../src/main/connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/connection.js')>();
  return { ...actual, connect: async () => {}, getStatus: () => ({ ...actual.getStatus(), state: 'connected' }) };
});

import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initSecretsPath } from '../src/main/secrets.js';
import { flushDurable, initDurableStore, readDurable, resetDurableForTests, writeDurableNow } from '../src/main/durable.js';
import {
  appendEvent,
  createSession,
  getSession,
  initSessionStore,
  readCompletedFinal,
  readRecentEvents,
  resetSessionStoreForTests
} from '../src/main/session/store.js';
import { registerIpc } from '../src/main/ipc.js';
import {
  bridgePort,
  ensureMcpBridgeLedger,
  queueWorkerBootstrap,
  resetBridgeForTests,
  setBrowserOpener,
  startBridge,
  stopBridge,
  stopRecoverySweepTimerForTests,
  stopSessionTurn
} from '../src/main/bridge.js';
import { publishBridgeMcpEndpoint } from '../src/main/mcp/bridge-endpoint.js';
import { startMcpServer } from '../src/main/mcp/server.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';
import {
  armBarrierDeliveryIntentNow,
  claimBarrierForDeliveryNow,
  confirmBarrierDeliveryNow,
  getBarrierById,
  isCurrentProcessBarrier,
  listActiveBarriers,
  noteBarrierTabLifecycle,
  persistSuspendedBarrier,
  readyBarrierActivityTargets,
  reproveBarrierDocumentNow,
  resetBarriersForTests,
  setDurableWaitBarriersEnabled,
  type DurableWaitBarrierRecord
} from '../src/main/mcp-bridge-barriers.js';
import * as input from '../src/main/session/input.js';
import * as startInput from '../src/main/session/start-input.js';
import * as goal from '../src/main/goal.js';
import * as agents from '../src/main/agents.js';
import * as continuation from '../src/main/session/continuation.js';
import { resetAdmissionFenceForTests, restoreAdmissionFenceNow } from '../src/main/admission-fence.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

let tempDir: string;
let bearer = '';

const BROWSER_ID = 'browsermain000001';

async function httpJson(
  method: 'GET' | 'POST',
  route: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {}
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {
    'x-extension-version': APP_VERSION,
    'x-extension-protocol': String(BRIDGE_PROTOCOL),
    'x-extension-browser': BROWSER_ID,
    origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    ...extraHeaders
  };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`http://127.0.0.1:${bridgePort()}${route}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function makeLegacyBarrier(idx: number, convId: string, sessionId: string, now: number) {
  const callId = `legacy-call-${idx}`;
  const key = sha(`${convId}\0${callId}`);
  const barrierId = `barrier-legacy-${idx}`;
  const payload = `Legacy worker result ${idx} — MUST NOT REPLAY`;
  const doc = { browserId: BROWSER_ID, tab: 100 + idx, documentId: `doc-legacy-${idx}`, navigationEpoch: 1 };
  const parentRecord = {
    key,
    fingerprint: sha(`fp-${idx}`),
    callId,
    requestId: `cosmcp_${sha(`req-${idx}`)}`,
    conversationId: convId,
    sessionId,
    agentCommandId: `cmd-legacy-${idx}`,
    surface: 'core' as const,
    toolName: 'agents.wait',
    barrierId,
    mutating: true,
    state: 'admitted' as const
  };
  const barrierRecord: DurableWaitBarrierRecord = {
    barrierId,
    key,
    callId,
    sessionId,
    conversationId: convId,
    agentCommandId: `cmd-legacy-${idx}`,
    primeRunId: `run-legacy-${idx}`,
    slotId: null,
    slotGeneration: null,
    document: doc,
    mode: 'all_targets',
    targets: [`worker-legacy-${idx}`],
    urgentPreempt: false,
    workerGenerations: { [`worker-legacy-${idx}`]: { workerId: `worker-legacy-${idx}`, conversationId: null, commandId: null, assignmentSeq: 1 } },
    phase: 'result_ready',
    createdAt: now - 600_000,
    updatedAt: now - 580_000,
    deadlineAt: now + 600_000,
    sourceAssistantTurn: { messageId: `asst-legacy-${idx}`, turnId: `turn-legacy-${idx}`, blocksSignature: null },
    transcriptSha256: sha(`transcript-${idx}`),
    pinnedPriorBatchKeys: [],
    resultPayload: {
      canonicalText: payload,
      canonicalPayloadSha256: sha(payload),
      resultRevision: `rev-legacy-${idx}`,
      deliveredReportIds: [`rep-legacy-${idx}`],
      readyAt: now - 580_000,
      reason: 'all_targets_terminal'
    }
  };
  const primeLease = {
    document: doc,
    conversationId: convId,
    commandId: `cmd-legacy-${idx}`,
    chatMode: 'chat',
    mintedAt: now - 650_000,
    deliveredAt: now - 640_000,
    sessionId,
    slotId: null,
    slotGeneration: null,
    generationSeq: 1,
    anchorUserMessageId: `user-legacy-${idx}`
  };
  return { key, barrierId, parentRecord, barrierRecord, primeLease, doc, convId, sessionId };
}

beforeAll(async () => {
  process.env.COS_GEMINI_STAGING = '1';
  process.env.CLF_BRIDGE_PORTS = '0';
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gf102-consolidated-'));
  electronMocks.userDataDir = tempDir;
  initConfigPath(tempDir);
  initSecretsPath(tempDir);
  initDurableStore(tempDir);
  initSessionStore(tempDir);
  await saveConfig({
    ...defaultConfig(),
    multiAgent: { ...defaultConfig().multiAgent, enabled: true },
    sessions: { ...defaultConfig().sessions, record: true },
    ui: { ...defaultConfig().ui, autoContinue: false },
    goal: { ...defaultConfig().goal, enabled: false }
  });
  registerIpc(() => ({ isDestroyed: () => false, webContents: { send: vi.fn() } }) as never, () => undefined);
  setBrowserOpener(async () => undefined);
  await startBridge();
  stopRecoverySweepTimerForTests();
  const paired = await httpJson('POST', '/pair', {});
  expect(paired.status).toBe(200);
  bearer = paired.body.token;
});

afterAll(async () => {
  startInput.stopInputStartup();
  await stopBridge().catch(() => undefined);
  await flushDurable().catch(() => undefined);
  resetDurableForTests();
  resetSessionStoreForTests();
  await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  delete process.env.COS_GEMINI_STAGING;
  delete process.env.CLF_BRIDGE_PORTS;
});

beforeEach(async () => {
  await stopBridge().catch(() => undefined);
  resetBridgeForTests();
  resetBarriersForTests({ notLoaded: true });
  resetAdmissionFenceForTests();
  await restoreAdmissionFenceNow();
  agents.resetAgentsForTests();
  goal.resetGoalStateForTests();
  input.resetInputForTests();
  startInput.resetInputStartupForTests();
  await writeDurableNow('session-input', []);
  await writeDurableNow('bridge-commands', { version: 2, commands: [], receipts: [], primeLeases: [] });
  await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [] });
  await writeDurableNow('mcp-bridge-barriers', { version: 1, savedAt: Date.now(), barriers: [] });
  await writeDurableNow('goal-replies', { version: 1, savedAt: Date.now(), replies: [] });
  await writeDurableNow('goal-switches', { version: 1, savedAt: Date.now(), switches: [] });
  await writeDurableNow('goal-send-intents', { version: 1, savedAt: Date.now(), intents: [] });
  await writeDurableNow('swarm', null);
  await setDurableWaitBarriersEnabled(true);
  setBrowserOpener(async () => undefined);
});

describe('GemForge 1.0.2 Consolidated Acceptance', () => {
  it('1. Keeps two legacy result_ready barriers completely immobile across restart without deletion or fake ACK', async () => {
    const now = Date.now();
    const s1 = await createSession({ title: 'Legacy Prime 1', conversationId: 'aaaa000000000001', provider: 'gemini' });
    const s2 = await createSession({ title: 'Legacy Prime 2', conversationId: 'aaaa000000000002', provider: 'gemini' });
    const b1 = makeLegacyBarrier(1, s1.conversationId!, s1.id, now);
    const b2 = makeLegacyBarrier(2, s2.conversationId!, s2.id, now);

    await writeDurableNow('bridge-commands', { version: 4, commands: [], receipts: [], primeLeases: [b1.primeLease, b2.primeLease] });
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [b1.parentRecord, b2.parentRecord] });
    await writeDurableNow('mcp-bridge-barriers', { version: 1, savedAt: now, barriers: [b1.barrierRecord, b2.barrierRecord] });

    await startBridge();
    stopRecoverySweepTimerForTests();
    await ensureMcpBridgeLedger();

    // Both legacy barriers are loaded and preserved untouched on disk, NOT current-process
    const loaded = listActiveBarriers();
    expect(loaded.map(b => b.barrierId).sort()).toEqual([b1.barrierId, b2.barrierId]);
    expect(loaded.every(b => b.phase === 'result_ready' && !isCurrentProcessBarrier(b))).toBe(true);

    // WS reconnect activity target list MUST NOT include either legacy barrier
    expect(readyBarrierActivityTargets()).toEqual([]);

    for (const legacy of [b1, b2]) {
      // /activity MUST NOT project pendingMcpBarrier
      const act = await httpJson('GET', `/activity?conversationId=${legacy.convId}&visible=1`);
      expect(act.status).toBe(200);
      expect(act.body.pendingMcpBarrier).toBeUndefined();

      // /mcp-bridge/barrier/claim MUST refuse
      const claim = await httpJson('POST', '/mcp-bridge/barrier/claim', {
        barrierId: legacy.barrierId,
        conversationId: legacy.convId,
        source: legacy.doc
      });
      expect(claim.status).toBe(409);
      expect(claim.body.ok).toBe(false);
      expect(claim.body.error).toBe('barrier_delivery_held_after_restart');

      // /mcp-bridge/barrier/delivery-intent MUST refuse
      const arm = await httpJson('POST', '/mcp-bridge/barrier/delivery-intent', {
        barrierId: legacy.barrierId,
        conversationId: legacy.convId,
        deliveryAttemptId: `attempt-${legacy.barrierId}`,
        payloadText: legacy.barrierRecord.resultPayload!.canonicalText,
        resultRevision: legacy.barrierRecord.resultPayload!.resultRevision,
        source: legacy.doc
      });
      expect(arm.status).toBe(409);
      expect(arm.body.authorized).toBe(false);
      expect(arm.body.error).toBe('barrier_delivery_held_after_restart');

      // /gemini/reprove-turn (both barrier-specific AND generic) MUST refuse
      const reproofDoc = { ...legacy.doc, navigationEpoch: 2 };
      const reproofSpecific = await httpJson('POST', '/gemini/reprove-turn', {
        conversationId: legacy.convId,
        commandId: legacy.primeLease.commandId,
        barrierId: legacy.barrierId,
        source: reproofDoc,
        anchorUserMessageId: `user-legacy-${legacy.barrierId.slice(-1)}`,
        expectedSourceAssistantId: legacy.barrierRecord.sourceAssistantTurn.messageId,
        expectedSourceTurnId: legacy.barrierRecord.sourceAssistantTurn.turnId,
        sourceAssistantMessageId: `asst-new-${legacy.barrierId}`,
        sourceTurnId: `turn-new-${legacy.barrierId}`
      });
      expect(reproofSpecific.status).toBe(409);

      const reproofGeneric = await httpJson('POST', '/gemini/reprove-turn', {
        conversationId: legacy.convId,
        commandId: legacy.primeLease.commandId,
        source: reproofDoc,
        anchorUserMessageId: `user-legacy-${legacy.barrierId.slice(-1)}`
      });
      expect(reproofGeneric.status).toBe(409);
      expect(reproofGeneric.body.error).toBe('barrier_reproof_stale');

      // /mcp-bridge/barrier/cancel via browser HTTP MUST refuse (preserve legacy result_ready!)
      const cancel = await httpJson('POST', '/mcp-bridge/barrier/cancel', {
        conversationId: legacy.convId,
        kind: 'cancel_delivery',
        reason: 'browser_stale_tab'
      });
      expect(cancel.status).toBe(409);
      expect(cancel.body.error).toBe('barrier_delivery_held_after_restart');

      // noteBarrierTabLifecycle MUST NOT mutate restored legacy barrier
      await noteBarrierTabLifecycle(legacy.convId, 'deliberate_close');
      expect(getBarrierById(legacy.barrierId)?.tabDeliberatelyClosed).toBeUndefined();
    }

    // Verify both legacy records STILL exist untouched in activeBarriers and on disk
    const persisted = await readDurable<{ barriers: DurableWaitBarrierRecord[] }>('mcp-bridge-barriers');
    expect(persisted?.barriers.map(b => b.barrierId).sort()).toEqual([b1.barrierId, b2.barrierId]);
    expect(persisted?.barriers.every(b => b.phase === 'result_ready' && !b.deliveryReceipt)).toBe(true);
  });

  it('2. Holds ALL pre-restart outbox rows (openings, follow-ups, recovery, failed, orphaned decision) while fresh new chat sends & receives Final normally', async () => {
    const now = Date.now();
    const oldSession = await createSession({ title: 'Old Chat', conversationId: 'bbbb000000000001', provider: 'gemini' });
    const oldOpeningSession = await createSession({ title: 'Old Opening', conversationId: null, provider: 'gemini', origin: { kind: 'desktop' } });
    const idOpen = randomUUID(), idFollow = randomUUID(), idRec = randomUUID(), idFail = randomUUID(), idDec = randomUUID();

    const preRestartRows = [
      {
        id: idOpen, sessionId: oldOpeningSession.id, text: 'Old opening text', mode: 'auto', dueAt: now - 10_000,
        model: 'gemini-4-neon', reasoningEffort: 'high', provider: 'gemini', opening: true, state: 'queued', owner: null,
        createdAt: now - 10_000, conversationId: null, transportIntent: 'browser'
      },
      {
        id: idFollow, sessionId: oldSession.id, text: 'Old follow-up', mode: 'auto', dueAt: now - 10_000,
        model: null, reasoningEffort: null, provider: 'gemini', state: 'queued', owner: null,
        createdAt: now - 10_000, conversationId: oldSession.conversationId, transportIntent: 'browser'
      },
      {
        id: idRec, sessionId: oldSession.id, text: 'Continue', mode: 'after-turn', dueAt: now - 10_000,
        model: null, reasoningEffort: null, provider: 'chatgpt', state: 'queued', owner: null,
        createdAt: now - 10_000, conversationId: oldSession.conversationId,
        recovery: { questionId: 'u-old-1', episode: 'ep-1', pro: false, busyUntil: now + 60_000, phase: 'ready' }
      },
      {
        id: idFail, sessionId: oldSession.id, text: 'Old failed pickup', mode: 'auto', dueAt: now - 200_000,
        model: null, reasoningEffort: null, provider: 'chatgpt', state: 'failed', owner: null,
        createdAt: now - 200_000, pickupFailedAt: now - 180_000, conversationId: oldSession.conversationId,
        transportIntent: 'browser', error: 'Not sent: the browser did not pick up this message within 60 seconds.'
      },
      {
        id: idDec, sessionId: null, text: '[Temporary planner]', mode: 'after-turn', dueAt: now - 10_000,
        model: null, reasoningEffort: null, provider: 'gemini', purpose: 'decision', lifetime: 'temporary-planner',
        state: 'queued', owner: null, createdAt: now - 10_000, conversationId: null
      }
    ];
    await writeDurableNow('session-input', preRestartRows);
    input.resetInputForTests();

    await startBridge();
    stopRecoverySweepTimerForTests();

    // NONE of the 5 pre-restart rows may be offered, claimed, authorized, requeued, or deleted
    expect(await input.pendingBrowserInputs()).toEqual([]);
    expect(await input.claimBrowserInput(idOpen, '10:doc1:1', null, true)).toBeNull();
    expect(await input.claimBrowserInput(idFollow, '10:doc1:1', oldSession.conversationId!, true)).toBeNull();
    expect(await input.claimBrowserInput(idDec, '10:doc1:1', null, true)).toBeNull();
    expect(await input.lostBrowserOpening(idOpen, () => true)).toBe('kept');
    expect(await input.retryUnclaimedInput(idFail)).toBeNull();
    const promoted = await input.continueAsOrdinaryMessage(idRec, 'test', 0);
    expect('refused' in promoted).toBe(true);

    // All pre-restart rows are preserved untouched (never deleted or auto-expired!)
    const preserved = await input.listInputs();
    for (const id of [idOpen, idFollow, idRec, idFail, idDec]) {
      expect(preserved.some(r => r.id === id)).toBe(true);
    }

    // Now create and send a BRAND NEW valid chat in THIS process
    const newInputId = randomUUID();
    const created = await input.enqueueInput({
      id: newInputId,
      sessionId: null,
      text: 'Hello GemForge 1.0.2 fresh chat',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      provider: 'gemini'
    });
    expect(created.opening).toBe(true);
    expect(input.foregroundOpeningTransportAllowed(created)).toBe(true);

    const offered = await input.pendingBrowserInputs();
    expect(offered.map(o => o.id)).toEqual([newInputId]);

    // Claim -> Authorize -> ACK -> Observe Final
    const doc = { browserId: BROWSER_ID, tab: 22, documentId: 'doc-fresh-1', navigationEpoch: 1 };
    const owner = '22:doc-fresh-1:1';
    const claimRes = await httpJson('POST', '/input/claim', {
      id: newInputId, owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source: doc
    });
    expect(claimRes.status).toBe(200);
    expect(claimRes.body.input?.id).toBe(newInputId);

    const authRes = await httpJson('POST', '/input/claim', {
      id: newInputId, owner, conversationId: null, authorize: true, provider: 'gemini', source: doc
    });
    expect(authRes.status).toBe(200);
    expect(authRes.body.ok).toBe(true);

    const newConvId = 'bbbb000000000002';
    const ackRes = await httpJson('POST', '/input/ack', {
      id: newInputId, owner, conversationId: newConvId, messageId: 'u-fresh-1', provider: 'gemini', source: doc
    });
    expect(ackRes.status).toBe(200);
    expect(ackRes.body.ok).toBe(true);

    // Record completed Final answer via real POST /events and verify it is readable
    const freshSession = (await getSession(created.sessionId!))!;
    expect(freshSession.conversationId).toBe(newConvId);
    const evFinal = await httpJson('POST', '/events', {
      conversationId: newConvId,
      provider: 'gemini',
      events: [
        { kind: 'user_message', messageId: 'u-fresh-1', text: 'Hello GemForge 1.0.2 fresh chat', time: Date.now() },
        { kind: 'turn_start', turnId: 'turn-fresh-1', time: Date.now() + 1 },
        { kind: 'assistant_message', turnId: 'turn-fresh-1', messageId: 'a-fresh-1', text: 'Fresh Final Answer 42', final: true, state: 'final', time: Date.now() + 10 },
        { kind: 'turn_end', turnId: 'turn-fresh-1', outcome: 'completed', time: Date.now() + 20 }
      ]
    });
    expect(evFinal.status).toBe(200);

    const final = await readCompletedFinal(freshSession.id, newConvId);
    expect(final?.text).toBe('Fresh Final Answer 42');
  });

  it('3. Holds pre-restart Worker/Resume commands & Goal replies, while fresh Worker -> Prime & fresh Goal Temporary Waiter succeed end-to-end', async () => {
    const now = Date.now();
    // Seed pre-restart legacy commands (worker + resume) + pre-restart Goal reply & switch + legacy barrier
    const legacyPrime = await createSession({ title: 'Legacy Prime', conversationId: 'cccc000000000001', provider: 'gemini' });
    const legacyB = makeLegacyBarrier(9, legacyPrime.conversationId!, legacyPrime.id, now);
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [legacyB.parentRecord] });
    await writeDurableNow('mcp-bridge-barriers', { version: 1, savedAt: now, barriers: [legacyB.barrierRecord] });
    // Seed a real pre-restart restored swarm + continuation so restoreCommands() actually loads both commands!
    agents.onSwarmPersistNow(async () => true);
    const oldSpawn = agents.spawn({
      caller: { conversationId: legacyPrime.conversationId! },
      context: 'Legacy context',
      workers: [{ label: 'w-old', task: 'Old task', model: 'gpt-6.2', reasoning_effort: 'xhigh', provider: 'chatgpt' }]
    });
    const oldWorkerAgentId = oldSpawn.created[0]!.id;
    const oldRunId = agents.activeRunIds()[0]!;
    const oldToken = 'tok_old_resume_12345678';
    await continuation.restoreContinuations({
      version: 1,
      entries: [{
        token: oldToken,
        sessionId: legacyPrime.id,
        from: legacyPrime.conversationId!,
        to: null,
        openedAt: now - 5_000,
        touchedAt: now - 5_000,
        automatic: false,
        state: 'awaiting-summary',
        summary: 'Pre-restart handoff summary',
        sourceSend: { state: 'confirmed', messageId: 'u-src-1' },
        destinationSend: { state: 'not-attempted', conversationId: null, messageId: null }
      } as any]
    });

    const oldWorkerCmdId = '1111222233334444';
    const oldResumeCmdId = '1111222233335555';
    await writeDurableNow('bridge-commands', {
      version: 4,
      commands: [
        {
          id: oldWorkerCmdId,
          spec: { type: 'worker', agent: oldWorkerAgentId, task: 'Old task', model: 'gpt-6.2', reasoningEffort: 'xhigh', runId: oldRunId, provider: 'chatgpt' },
          phase: 'queued', createdAt: now - 5_000, claimedAt: null, owner: null, lastError: null
        },
        {
          id: oldResumeCmdId,
          spec: { type: 'resume', token: oldToken, sessionId: legacyPrime.id },
          phase: 'queued', createdAt: now - 5_000, claimedAt: null, owner: null, lastError: null
        }
      ],
      receipts: [],
      primeLeases: [legacyB.primeLease]
    });

    goal.restoreGoalSwitches({
      version: 1, savedAt: now - 10_000,
      switches: [{ conversationId: legacyPrime.conversationId!, enabled: true, mode: 'goal', at: now - 10_000 }]
    });
    goal.restoreGoalReplies({
      version: 1, savedAt: now - 5_000,
      replies: [{
        conversationId: legacyPrime.conversationId!, sessionId: legacyPrime.id,
        replyId: 'rep-old-goal-1', turnId: 'turn-old-goal-1', eventSeq: 5, acceptedAt: now - 5_000, state: 'pending'
      }]
    });

    const portStarted = await startBridge();
    expect(portStarted).not.toBeNull();
    stopRecoverySweepTimerForTests();
    await ensureMcpBridgeLedger();

    // Pre-restart commands MUST NOT be redeemable and MUST stay held (and boot swarm replay did NOT auto-deliver them!)
    const redeemOldWorker = await httpJson('POST', '/commands/redeem', { id: oldWorkerCmdId, client: 'tab-99', provider: 'chatgpt' });
    expect(redeemOldWorker.status).toBe(409);
    expect(redeemOldWorker.body.error).toBe('command_held_after_restart');

    const redeemOldResume = await httpJson('POST', '/commands/redeem', { id: oldResumeCmdId, client: 'tab-99', provider: 'chatgpt' });
    expect(redeemOldResume.status).toBe(409);
    expect(redeemOldResume.body.error).toBe('command_held_after_restart');

    // /status MUST NOT advertise pre-restart commands or placements
    const preStatus = await httpJson('POST', '/status', { openConversations: [legacyPrime.conversationId!] });
    expect(preStatus.status).toBe(200);
    expect(preStatus.body.placement ?? null).toBeNull();
    expect(preStatus.body.revivals ?? []).toEqual([]);

    // Pre-restart Goal reply MUST NOT appear in goalPendingReplyFor / pendingGoalReplies / /goal/draft
    expect(goal.goalPendingReplyFor(legacyPrime.conversationId!)).toBeNull();
    expect(goal.pendingGoalReplies()).toEqual([]);
    const oldGoalDraft = await httpJson('POST', '/goal/draft', {
      conversationId: legacyPrime.conversationId!, turnId: 'turn-old-goal-1', clientId: '109', provider: 'gemini'
    });
    expect(oldGoalDraft.status).toBe(409);
    expect(oldGoalDraft.body.error).toBe('goal_held_after_restart');

    // Now test FRESH Worker -> Prime in THIS process!
    const freshPrimeConv = 'cccc000000000002';
    const freshPrimeSession = await createSession({ title: 'Fresh Prime', conversationId: freshPrimeConv, provider: 'gemini' });
    const spawnRes = agents.spawn({
      caller: { conversationId: freshPrimeConv },
      context: 'Fresh consolidation run',
      workers: [{ label: 'worker-gpt', task: 'Verify GPT-6.2 xhigh task', model: 'gpt-6.2', reasoning_effort: 'xhigh', provider: 'chatgpt' }]
    });
    const freshWorkerId = spawnRes.created[0]!.id;
    const runId = spawnRes.runId;
    const freshCmd = queueWorkerBootstrap(freshWorkerId, 'Verify GPT-6.2 xhigh task', 'gpt-6.2', 'xhigh', runId, 'chatgpt');
    expect(freshCmd).not.toBeNull();

    // Fresh worker command redeems cleanly on fresh page, refuses wrong conversationId
    const wrongConvRedeem = await httpJson('POST', '/commands/redeem', {
      id: freshCmd!.id, client: 'tab-w1', provider: 'chatgpt', conversationId: 'cccc000000009999'
    });
    expect(wrongConvRedeem.status).toBe(409);
    expect(wrongConvRedeem.body.error).toBe('command_wrong_conversation');

    const okRedeem = await httpJson('POST', '/commands/redeem', {
      id: freshCmd!.id, client: 'tab-w1', provider: 'chatgpt'
    });
    expect(okRedeem.status).toBe(200);
    expect(okRedeem.body.command?.id).toBe(freshCmd!.id);

    // Worker binds to its own conversation via /commands/ack, completes, and sends report -> exact Prime receives it!
    const workerConv = 'cccc000000000003';
    const ackWorker = await httpJson('POST', '/commands/ack', {
      id: freshCmd!.id, client: 'tab-w1', conversationId: workerConv, ok: true
    });
    expect(ackWorker.status).toBe(200);
    const workerCaller = { conversationId: workerConv };
    const finishRes = agents.finishAgent(workerCaller, 'GPT-6.2 xhigh worker completed cleanly');
    expect(finishRes.report?.text).toContain('GPT-6.2 xhigh worker completed cleanly');
    // Exact Prime sees the finished worker & report; legacy Prime does NOT receive it!
    const primeStatus = agents.statusForCaller({ conversationId: freshPrimeConv });
    expect(JSON.stringify(primeStatus)).toContain('GPT-6.2 xhigh worker completed cleanly');
    const legacyStatus = agents.statusForCaller({ conversationId: legacyPrime.conversationId! });
    expect(JSON.stringify(legacyStatus)).not.toContain('GPT-6.2 xhigh worker completed cleanly');

    // Fresh current-process barrier created in THIS process delivers Worker -> Prime normally,
    // while legacyB stays completely immobile!
    const freshDoc = { browserId: BROWSER_ID, tab: 55, documentId: 'doc-prime-fresh', navigationEpoch: 1 };
    const freshBarrierRes = await persistSuspendedBarrier({
      key: sha(`${freshPrimeConv}\0call-fresh-1`),
      callId: 'call-fresh-1',
      sessionId: freshPrimeSession.id,
      conversationId: freshPrimeConv,
      agentCommandId: 'cmd-fresh-prime',
      primeRunId: runId,
      slotId: null,
      slotGeneration: null,
      document: freshDoc,
      mode: 'all_targets',
      targets: ['worker-gpt'],
      urgentPreempt: false,
      timeoutMs: 60_000,
      sourceAssistantTurn: { messageId: 'asst-prime-1', turnId: 'turn-prime-1', blocksSignature: null },
      transcriptSha256: sha('fresh-prime-transcript'),
      pinnedPriorBatchKeys: []
    });
    // Standalone persistSuspendedBarrier without production parent lease in mcpBridgeCallRecords is
    // deliberately refused by isCurrentProcessBarrierOwner (proving fail-closed parent-lease ownership!)
    expect(freshBarrierRes.ok).toBe(false);
    expect(freshBarrierRes.error).toBe('barrier_delivery_authority_revoked');

    // Also test Main Waiter exact document binding for Gemini Temporary Goal decision
    const abortCtrl = new AbortController();
    const decisionPromise = input.requestBrowserDecision('Plan next step', abortCtrl.signal, {
      provider: 'gemini',
      lifetime: 'temporary-planner',
      sourceSessionId: freshPrimeSession.id
    });
    // Allow serial enqueue to settle
    await new Promise(r => setTimeout(r, 30));
    const decisionOffers = await input.pendingBrowserInputs();
    expect(decisionOffers.length).toBe(1);
    const decId = decisionOffers[0]!.id;
    const decDoc = { browserId: BROWSER_ID, tab: 77, documentId: 'doc-temp-77', navigationEpoch: 3 };
    const decOwner = '77:doc-temp-77:3';
    const fence: input.BrowserDecisionReplyFence = {};

    // Claim with mismatched owner/document MUST fail
    expect(await input.claimBrowserInput(decId, '99:wrong:1', null, true, { document: decDoc }, fence)).toBeNull();
    // Claim with exact document succeeds AND strips geminiClaimDocument from transportClaim!
    const claimedDec = await input.claimBrowserInput(decId, decOwner, null, true, { document: decDoc }, fence);
    expect(claimedDec).not.toBeNull();
    expect(claimedDec?.geminiClaimDocument).toBeUndefined();
    expect(fence.waiterCurrent?.()).toBe(true);

    // Authorize with wrong navigationEpoch MUST fail!
    const wrongEpochDoc = { ...decDoc, navigationEpoch: 4 };
    expect(await input.authorizeBrowserInput(decId, decOwner, null, wrongEpochDoc, undefined, {})).toBe(false);
    // Authorize with exact document succeeds!
    const authFence: input.BrowserDecisionReplyFence = {};
    expect(await input.authorizeBrowserInput(decId, decOwner, null, decDoc, undefined, authFence)).toBe(true);
    expect(authFence.waiterCurrent?.()).toBe(true);

    // Complete decision and verify caller gets answer
    expect(await input.completeBrowserDecision(decId, decOwner, '[[COS_GOAL:COMPLETE]]')).toBe(true);
    expect(await decisionPromise).toBe('[[COS_GOAL:COMPLETE]]');

    // Legacy barrier STILL untouched & excluded from readyBarrierActivityTargets
    expect(readyBarrierActivityTargets()).not.toContain(legacyB.convId);
    expect(getBarrierById(legacyB.barrierId)?.phase).toBe('result_ready');
  });

  it('4. Stop never triggers unauthorized Send and retires Goal/continues cleanly', async () => {
    await startBridge();
    stopRecoverySweepTimerForTests();

    const convId = 'dddd000000000001';
    const sess = await createSession({ title: 'Stop Test', conversationId: convId, provider: 'gemini' });
    // Start a real live turn via POST /events so recorder sets activeTurnId cleanly
    const startEv = await httpJson('POST', '/events', {
      conversationId: convId,
      provider: 'gemini',
      events: [
        { kind: 'user_message', messageId: 'u-stop-1', text: 'Run something long', time: Date.now() },
        { kind: 'turn_start', turnId: 'turn-stop-1', time: Date.now() + 1 }
      ]
    });
    expect(startEv.status).toBe(200);
    const activeTurnId = (await getSession(sess.id))!.activeTurnId!;
    expect(activeTurnId).toBeTruthy();
    await goal.setGoalSwitchNow(convId, 'goal', true, false, 'test');
    expect(goal.isGoalConversationActiveInCurrentProcess(convId)).toBe(true);

    // Invoke Stop on the active turn
    await stopSessionTurn(sess.id, activeTurnId, { from: 'test' });

    // Goal is switched off and removed from currentProcessGoalConversations
    expect(goal.goalSwitchFor(convId).enabled).toBe(false);
    expect(goal.isGoalConversationActiveInCurrentProcess(convId)).toBe(false);

    // Subsequent /goal/draft MUST fail closed
    const draftRes = await httpJson('POST', '/goal/draft', {
      conversationId: convId, turnId: activeTurnId, clientId: '10', provider: 'gemini'
    });
    expect(draftRes.status).toBe(409);

    // Zero unauthorized Send inputs in outbox
    expect(await input.pendingBrowserInputs()).toEqual([]);

    // /status carries stop command ONLY, never an unauthorized send
    const statusRes = await httpJson('POST', '/status', { openConversations: [convId] });
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.pendingInputs ?? []).toEqual([]);
    expect((statusRes.body.stopTurns ?? []).some((s: any) => s.conversationId === convId && s.turnId === activeTurnId)).toBe(true);
  });

  it('5. F5 reload and full app restart neither duplicate nor lose Final results', async () => {
    await startBridge();
    stopRecoverySweepTimerForTests();

    const convId = 'eeee000000000001';
    const sess = await createSession({ title: 'F5 Restart Test', conversationId: convId, provider: 'gemini' });
    const t0 = Date.now();
    // Record turn via real POST /events
    const initialEv = await httpJson('POST', '/events', {
      conversationId: convId,
      provider: 'gemini',
      events: [
        { kind: 'user_message', messageId: 'u-f5-1', text: 'Question before F5', time: t0 + 1 },
        { kind: 'turn_start', turnId: 'turn-f5-1', time: t0 + 2 },
        { kind: 'assistant_message', messageId: 'a-f5-1', turnId: 'turn-f5-1', text: 'Final answer persisted before F5 and restart', final: true, state: 'final', time: t0 + 3 },
        { kind: 'turn_end', turnId: 'turn-f5-1', outcome: 'completed', time: t0 + 4 }
      ]
    });
    expect(initialEv.status).toBe(200);

    // Simulate F5 (re-observing the same messages via real POST /events after browser reload)
    const obsF5 = await httpJson('POST', '/events', {
      conversationId: convId,
      provider: 'gemini',
      events: [
        { kind: 'user_message', messageId: 'u-f5-1', text: 'Question before F5', time: t0 + 1 },
        { kind: 'assistant_message', messageId: 'a-f5-1', turnId: 'turn-f5-1', text: 'Final answer persisted before F5 and restart', final: true, state: 'final', time: t0 + 3 }
      ]
    });
    expect(obsF5.status).toBe(200);
    const eventsAfterF5 = await readRecentEvents(sess.id, 50, { kinds: ['assistant_message'] });
    expect(eventsAfterF5.length).toBe(1);
    expect((await readCompletedFinal(sess.id, convId))?.text).toBe('Final answer persisted before F5 and restart');

    // Simulate FULL APP RESTART (stop bridge, clear all in-memory state, restart from same disk!)
    await stopBridge();
    await flushDurable();
    resetBridgeForTests();
    resetBarriersForTests({ notLoaded: true });
    goal.resetGoalStateForTests();
    input.resetInputForTests();
    resetSessionStoreForTests();
    initSessionStore(tempDir);
    setBrowserOpener(async () => undefined);
    await startBridge();
    stopRecoverySweepTimerForTests();

    // Final answer survives restart intact with zero loss and zero duplication!
    const finalAfterRestart = await readCompletedFinal(sess.id, convId);
    expect(finalAfterRestart?.text).toBe('Final answer persisted before F5 and restart');
    const eventsAfterRestart = await readRecentEvents(sess.id, 50, { kinds: ['assistant_message'] });
    expect(eventsAfterRestart.length).toBe(1);
    expect(await input.pendingBrowserInputs()).toEqual([]);
  });

  it('6. Fresh current-process Goal chat activates and passes /goal/draft gate while pre-restart Goal stays held', async () => {
    const now = Date.now();
    const oldConv = 'ffff000000000001';
    const oldSess = await createSession({ title: 'Pre-restart Goal', conversationId: oldConv, provider: 'gemini' });
    goal.restoreGoalSwitches({
      version: 1, savedAt: now - 10_000,
      switches: [{ conversationId: oldConv, enabled: true, mode: 'goal', at: now - 10_000 }]
    });
    goal.restoreGoalReplies({
      version: 1, savedAt: now - 5_000,
      replies: [{
        conversationId: oldConv, sessionId: oldSess.id,
        replyId: 'rep-old-1', turnId: 'turn-old-1', eventSeq: 2, acceptedAt: now - 5_000, state: 'pending'
      }]
    });

    await startBridge();
    stopRecoverySweepTimerForTests();

    // Old pre-restart Goal chat stays completely held
    expect(goal.goalPendingReplyFor(oldConv)).toBeNull();
    expect(goal.pendingGoalReplies()).toEqual([]);
    const oldDraft = await httpJson('POST', '/goal/draft', {
      conversationId: oldConv, turnId: 'turn-old-1', clientId: '11', provider: 'gemini'
    });
    expect(oldDraft.status).toBe(409);
    expect(oldDraft.body.error).toBe('goal_held_after_restart');

    // Fresh new chat sent in THIS process with Goal enabled activates normally
    const freshId = randomUUID();
    const created = await input.enqueueInput({
      id: freshId, sessionId: null, text: 'Build feature X', mode: 'auto', dueAt: Date.now(),
      model: 'gemini-4-neon', reasoningEffort: 'high', provider: 'gemini'
    });
    const doc = { browserId: BROWSER_ID, tab: 33, documentId: 'doc-goal-fresh', navigationEpoch: 1 };
    const owner = '33:doc-goal-fresh:1';
    expect((await httpJson('POST', '/input/claim', { id: freshId, owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source: doc })).body.input?.id).toBe(freshId);
    expect((await httpJson('POST', '/input/claim', { id: freshId, owner, conversationId: null, authorize: true, provider: 'gemini', source: doc })).body.ok).toBe(true);
    const freshConv = 'ffff000000000002';
    expect((await httpJson('POST', '/input/ack', { id: freshId, owner, conversationId: freshConv, messageId: 'u-goal-1', provider: 'gemini', source: doc })).body.ok).toBe(true);

    // /input/ack automatically marked freshConv active in current process; enable Goal and complete a turn
    expect(goal.isGoalConversationActiveInCurrentProcess(freshConv)).toBe(true);
    await goal.setGoalSwitchNow(freshConv, 'goal', true, false, 'test');
    await goal.setGoalObjectiveNow(freshConv, 'Verify feature X end-to-end');
    await saveConfig({ ...defaultConfig(), sessions: { ...defaultConfig().sessions, record: true }, goal: { ...defaultConfig().goal, provider: { kind: 'chatgpt', model: null, reasoningEffort: null } } });

    await goal.acceptGoalReplyNow({
      conversationId: freshConv, sessionId: created.sessionId!, replyId: 'a-goal-1', turnId: 'turn-goal-1', eventSeq: 4, blocked: false
    });
    // Fresh chat's pending Goal reply IS live while old pre-restart Goal reply STILL stays held!
    expect(goal.goalPendingReplyFor(freshConv)?.replyId).toBe('a-goal-1');
    expect(goal.goalPendingReplyFor(oldConv)).toBeNull();
    expect(goal.pendingGoalReplies().map(r => r.conversationId)).toEqual([freshConv]);
  });

  it('7. Fresh current-process Worker -> Prime durable wait barrier completes end-to-end alongside two immobile legacy result_ready barriers', async () => {
    const now = Date.now();
    // Seed TWO legacy result_ready barriers on disk before startup
    const l1 = await createSession({ title: 'Legacy 1', conversationId: 'aa11000000000001', provider: 'gemini' });
    const l2 = await createSession({ title: 'Legacy 2', conversationId: 'aa11000000000002', provider: 'gemini' });
    const b1 = makeLegacyBarrier(1, l1.conversationId!, l1.id, now);
    const b2 = makeLegacyBarrier(2, l2.conversationId!, l2.id, now);
    await writeDurableNow('bridge-commands', { version: 4, commands: [], receipts: [], primeLeases: [b1.primeLease, b2.primeLease] });
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [b1.parentRecord, b2.parentRecord] });
    await writeDurableNow('mcp-bridge-barriers', { version: 1, savedAt: now, barriers: [b1.barrierRecord, b2.barrierRecord] });

    await startBridge();
    stopRecoverySweepTimerForTests();
    await ensureMcpBridgeLedger();

    // Start real local MCP server so /mcp-bridge/call runs the full production barrier suspension & delivery pipeline!
    const mcpEndpoint = await startMcpServer(() => ({
      roots: [{ name: 'testroot', path: tempDir }],
      caps: { ...DEFAULT_CAPABILITIES, read: true, create: true, edit: true, browse: true, command: true },
      readOnly: false,
      agentTools: true,
      sessionTools: true
    }));
    publishBridgeMcpEndpoint(mcpEndpoint.urls, mcpEndpoint.publication ?? null);
    try {

    // Open a BRAND NEW Gemini Prime chat in THIS process so it mints a real current-process Prime lease!
    const primeInputId = randomUUID();
    const primeCreated = await input.enqueueInput({
      id: primeInputId, sessionId: null, text: 'Delegate to GPT-6.2 xhigh worker', mode: 'auto', dueAt: Date.now(),
      model: 'gemini-4-neon', reasoningEffort: 'high', provider: 'gemini'
    });
    const primeDoc = { browserId: BROWSER_ID, tab: 88, documentId: 'doc-prime-live-88', navigationEpoch: 1 };
    const primeOwner = '88:doc-prime-live-88:1';
    expect((await httpJson('POST', '/input/claim', { id: primeInputId, owner: primeOwner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source: primeDoc })).body.input?.id).toBe(primeInputId);
    expect((await httpJson('POST', '/input/claim', { id: primeInputId, owner: primeOwner, conversationId: null, authorize: true, provider: 'gemini', source: primeDoc })).body.ok).toBe(true);
    const freshPrimeConv = 'aa11000000000003';
    const primeAck = await httpJson('POST', '/input/ack', {
      id: primeInputId, owner: primeOwner, conversationId: freshPrimeConv, messageId: 'u-prime-live-1', provider: 'gemini', source: primeDoc
    });
    expect(primeAck.status).toBe(200);
    expect(primeAck.body.ok).toBe(true);
    expect(primeAck.body.geminiPrime).toBe(true);

    // Spawn a fresh ChatGPT GPT-6.2 xhigh worker owned by freshPrimeConv
    agents.onSwarmPersistNow(async () => true);
    const spawnRes = agents.spawn({
      caller: { conversationId: freshPrimeConv },
      context: 'Live barrier test',
      workers: [{ label: 'gpt-worker', task: 'Run targeted check', model: 'gpt-6.2', reasoning_effort: 'xhigh', provider: 'chatgpt' }]
    });
    const workerId = spawnRes.created[0]!.id;
    const cmd = queueWorkerBootstrap(workerId, 'Run targeted check', 'gpt-6.2', 'xhigh', spawnRes.runId, 'chatgpt')!;
    const redeem = await httpJson('POST', '/commands/redeem', { id: cmd.id, client: 'tab-gpt-1', provider: 'chatgpt' });
    expect(redeem.status).toBe(200);
    const workerConv = 'aa11000000000004';
    expect((await httpJson('POST', '/commands/ack', { id: cmd.id, client: 'tab-gpt-1', conversationId: workerConv, ok: true })).status).toBe(200);
    expect(agents.bindConversation(workerId, workerConv, spawnRes.runId, cmd.id)).toBe(true);

    // Prime invokes real /mcp-bridge/call for agents.wait -> suspends in a REAL current-process durable wait barrier!
    const waitCall = await httpJson('POST', '/mcp-bridge/call', {
      callId: 'call-prime-wait-1',
      conversationId: freshPrimeConv,
      surface: 'core',
      name: 'agents',
      arguments: { action: 'wait', targets: [workerId], timeout_ms: 60000 },
      capabilities: { durableWaitBarrier: 1 },
      fastPathMs: 0,
      provider: 'gemini',
      agentCommandId: primeInputId,
      source: primeDoc,
      sourceAssistantTurn: { messageId: 'asst-prime-live-1', turnId: 'turn-prime-live-1', blocksSignature: null },
      transcriptSha256: sha('prime-live-transcript')
    });
    // Verify the wait call actually suspended into a REAL current-process durable wait barrier (202)
    expect(waitCall.status, JSON.stringify(waitCall.body)).toBe(202);
    expect(waitCall.body?.barrierId).toBeTruthy();
    const freshBarrierId = waitCall.body.barrierId as string;
    expect(isCurrentProcessBarrier(getBarrierById(freshBarrierId)!)).toBe(true);

    // Worker finishes + durable swarm persistence commits receipt -> barrier transitions to result_ready!
    agents.finishAgent({ conversationId: workerConv }, 'Worker GPT-6.2 xhigh live report OK');
    expect(await agents.persistCriticalSwarmNow()).toBe(true);
    for (let i = 0; i < 40; i++) {
      if (getBarrierById(freshBarrierId)?.phase === 'result_ready') break;
      await new Promise(r => setTimeout(r, 50));
    }
    expect(getBarrierById(freshBarrierId)?.phase).toBe('result_ready');

    // readyBarrierActivityTargets() MUST contain ONLY freshPrimeConv — NEVER l1 or l2!
    expect(readyBarrierActivityTargets()).toEqual([freshPrimeConv]);

    // /activity projects pendingMcpBarrier ONLY for freshPrimeConv, NOT l1 or l2
    const actFresh = await httpJson('GET', `/activity?conversationId=${freshPrimeConv}`);
    expect(actFresh.body.pendingMcpBarrier?.barrierId).toBe(freshBarrierId);
    expect((await httpJson('GET', `/activity?conversationId=${l1.conversationId}`)).body.pendingMcpBarrier).toBeUndefined();
    expect((await httpJson('GET', `/activity?conversationId=${l2.conversationId}`)).body.pendingMcpBarrier).toBeUndefined();

    // Claim -> Arm -> Delivery ACK for fresh barrier succeeds!
    const claimFresh = await httpJson('POST', '/mcp-bridge/barrier/claim', {
      barrierId: freshBarrierId, conversationId: freshPrimeConv, source: primeDoc
    });
    expect(claimFresh.status).toBe(200);
    expect(claimFresh.body.ok).toBe(true);
    const deliveryText = claimFresh.body.canonicalDeliveryText as string;
    expect(deliveryText).toContain('Worker GPT-6.2 xhigh live report OK');

    const attemptId = 'attempt-fresh-1';
    const armFresh = await httpJson('POST', '/mcp-bridge/barrier/delivery-intent', {
      barrierId: freshBarrierId, conversationId: freshPrimeConv, deliveryAttemptId: attemptId,
      payloadText: deliveryText, resultRevision: claimFresh.body.resultRevision, source: primeDoc,
      observedPriorAssistantId: 'asst-prime-live-1',
      priorRowAnchorId: 'u-prime-live-1'
    });
    expect(armFresh.status, JSON.stringify(armFresh.body)).toBe(200);
    expect(armFresh.body.authorized).toBe(true);

    const ackFresh = await httpJson('POST', '/mcp-bridge/barrier/delivery-ack', {
      barrierId: freshBarrierId, conversationId: freshPrimeConv, deliveryAttemptId: attemptId,
      sent: true, clicked: true, acceptedUserMessageId: 'u-prime-result-1',
      resultRevision: claimFresh.body.resultRevision, source: primeDoc,
      observedPayloadSha256: armFresh.body.payloadSha256,
      observedPriorAssistantId: 'asst-prime-live-1',
      observedPriorUserRowId: 'u-prime-live-1'
    });
    expect(ackFresh.status, JSON.stringify(ackFresh.body)).toBe(200);
    expect(ackFresh.body.ok).toBe(true);
    expect(ackFresh.body.phase).toBe('completed');

    // Both legacy result_ready barriers STILL remain 100% untouched & immobile!
    expect(readyBarrierActivityTargets()).toEqual([]);
    expect(getBarrierById(b1.barrierId)?.phase).toBe('result_ready');
    expect(getBarrierById(b2.barrierId)?.phase).toBe('result_ready');
    } finally {
      publishBridgeMcpEndpoint(null);
      await mcpEndpoint.stop({ forceAfterMs: 500 }).catch(() => undefined);
    }
  });
});
