/**
 * GemForge 1.0.2 — RED -> GREEN Regression Suite for Shared Barrier Cancellation Ownership.
 *
 * Covers the 3 cancellation paths identified by Codex Prime on restored pre-restart `result_ready` barriers:
 *   1. `user_interjection` (direct + real POST /events manual user message)
 *   2. `stop` (direct + real stopSessionTurn)
 *   3. `compact_handoff` (direct Main compaction handoff)
 * Plus:
 *   4. Preservation of both legacy barriers & all 6 report references (no delete, no fake ACK, no completed transition)
 *   5. Fresh current-process cancellation still works for all 3 kinds (`user_interjection`, `stop`, `compact_handoff`)
 *   6. Asynchronous ownership race & mid-operation restart / epoch change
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
  return { ...actual, wakeBrowserUrl: vi.fn(async () => true) };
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
import { initDurableStore, readDurable, resetDurableForTests, writeDurableNow } from '../src/main/durable.js';
import { createSession, initSessionStore, resetSessionStoreForTests } from '../src/main/session/store.js';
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
  cancelBarrierForConversationNow,
  getBarrierById,
  isCurrentProcessBarrier,
  listActiveBarriers,
  persistSuspendedBarrier,
  readyBarrierActivityTargets,
  resetBarriersForTests,
  setBarrierHostHooks,
  setDurableWaitBarriersEnabled,
  type BarrierHostHooks,
  type DurableWaitBarrierRecord
} from '../src/main/mcp-bridge-barriers.js';
import * as agents from '../src/main/agents.js';
import * as goal from '../src/main/goal.js';
import * as input from '../src/main/session/input.js';
import * as startInput from '../src/main/session/start-input.js';
import { resetAdmissionFenceForTests, restoreAdmissionFenceNow } from '../src/main/admission-fence.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';

let bearer = '';
const BROWSER_ID = 'browsercancel0001';
const EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function sha(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

function mcpKey(convId: string, callId: string): string {
  return createHash('sha256').update(`${convId}\0${callId}`, 'utf8').digest('hex');
}

async function httpJson(method: string, route: string, body?: unknown) {
  const port = bridgePort();
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    headers: {
      'x-extension-version': APP_VERSION,
      'x-extension-protocol': String(BRIDGE_PROTOCOL),
      origin: EXT_ORIGIN,
      'x-extension-browser': BROWSER_ID,
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  const text = await res.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

function makeLegacyBarrierWith3Reports(idx: 1 | 2, convId: string, sessionId: string, now: number) {
  const callId = `legacy-call-cancel-${idx}`;
  const key = mcpKey(convId, callId);
  const barrierId = `legacy-barrier-cancel-${idx}`;
  const commandId = `legacy-prime-cmd-${idx}`;
  const doc = { browserId: BROWSER_ID, tab: 10 + idx, documentId: `doc-legacy-c-${idx}`, navigationEpoch: 1 };
  const reportIds = [`rep-${idx}a`, `rep-${idx}b`, `rep-${idx}c`];
  const canonicalText = `[MCP RESULT legacy-${idx}] preserved 3 historical reports`;
  const payloadSha = sha(canonicalText);
  const barrierRecord: DurableWaitBarrierRecord = {
    key,
    barrierId,
    callId,
    agentCommandId: commandId,
    primeRunId: `legacy-run-cancel-${idx}`,
    sessionId,
    conversationId: convId,
    slotId: null,
    slotGeneration: null,
    document: doc,
    sourceAssistantTurn: { messageId: `asst-legacy-c-${idx}`, turnId: `turn-legacy-c-${idx}`, blocksSignature: null },
    workerGenerations: {},
    mode: 'all_targets',
    targets: [`worker-legacy-${idx}a`, `worker-legacy-${idx}b`, `worker-legacy-${idx}c`],
    urgentPreempt: true,
    coalesceMs: 0,
    phase: 'result_ready',
    createdAt: now - 120_000,
    deadlineAt: now + 600_000,
    updatedAt: now - 60_000,
    pinnedPriorBatchKeys: [],
    resultPayload: {
      resultRevision: `rev-legacy-c-${idx}`,
      content: [{ type: 'text', text: canonicalText }],
      canonicalDeliveryText: canonicalText,
      canonicalPayloadSha256: payloadSha,
      peekedMessageIds: reportIds,
      assembledAt: now - 60_000,
      wakeReason: 'all_targets_settled'
    }
  };
  const parentRecord = {
    key,
    fingerprint: sha(`legacy-cancel-fp-${idx}`),
    callId,
    requestId: `cosmcp_${key}`,
    conversationId: convId,
    sessionId,
    agentCommandId: commandId,
    surface: 'core' as const,
    toolName: 'agents.wait',
    barrierId,
    mutating: true,
    state: 'admitted' as const
  };
  const primeLease = {
    document: doc,
    conversationId: convId,
    commandId,
    chatMode: 'chat',
    mintedAt: now - 180_000,
    deliveredAt: now - 170_000,
    sessionId,
    slotId: null,
    slotGeneration: null,
    generationSeq: 1,
    anchorUserMessageId: `user-legacy-c-${idx}`
  };
  return { key, barrierId, convId, commandId, doc, reportIds, barrierRecord, parentRecord, primeLease };
}

let tempDir = '';

beforeAll(async () => {
  process.env.COS_GEMINI_STAGING = '1';
  process.env.CLF_BRIDGE_PORTS = '0';
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gf102-cancel-own-'));
  electronMocks.userDataDir = tempDir;
  initConfigPath(tempDir);
  initSecretsPath(tempDir);
  await initDurableStore(tempDir);
  await initSessionStore(tempDir);
  await saveConfig({
    ...defaultConfig(),
    sessions: { ...defaultConfig().sessions, record: true },
    multiAgent: { ...defaultConfig().multiAgent, enabled: true },
    goal: { ...defaultConfig().goal, enabled: false }
  });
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
  await writeDurableNow('bridge-commands', { version: 4, commands: [], receipts: [], primeLeases: [] });
  await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [] });
  await writeDurableNow('mcp-bridge-barriers', { version: 1, savedAt: Date.now(), barriers: [] });
  await writeDurableNow('goal-replies', { version: 1, savedAt: Date.now(), replies: [] });
  await writeDurableNow('goal-switches', { version: 1, savedAt: Date.now(), switches: [] });
  await writeDurableNow('goal-send-intents', { version: 1, savedAt: Date.now(), intents: [] });
  await writeDurableNow('swarm', null);
  await setDurableWaitBarriersEnabled(true);
  setBrowserOpener(async () => undefined);
});

describe('Shared Barrier Cancellation Ownership (Codex Prime 3-Path Fix)', () => {
  it('1. Blocks user_interjection, stop, and compact_handoff on BOTH legacy result_ready barriers and preserves all 6 report references', async () => {
    const now = Date.now();
    const s1 = await createSession({ title: 'Legacy Prime 1', conversationId: 'cc11000000000001', provider: 'gemini' });
    const s2 = await createSession({ title: 'Legacy Prime 2', conversationId: 'cc11000000000002', provider: 'gemini' });
    const b1 = makeLegacyBarrierWith3Reports(1, s1.conversationId!, s1.id, now);
    const b2 = makeLegacyBarrierWith3Reports(2, s2.conversationId!, s2.id, now);

    await writeDurableNow('bridge-commands', { version: 4, commands: [], receipts: [], primeLeases: [b1.primeLease, b2.primeLease] });
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [b1.parentRecord, b2.parentRecord] });
    await writeDurableNow('mcp-bridge-barriers', { version: 1, savedAt: now, barriers: [b1.barrierRecord, b2.barrierRecord] });

    await startBridge();
    stopRecoverySweepTimerForTests();
    await ensureMcpBridgeLedger();

    expect(listActiveBarriers().map(b => b.barrierId).sort()).toEqual([b1.barrierId, b2.barrierId]);
    expect(isCurrentProcessBarrier(getBarrierById(b1.barrierId)!)).toBe(false);
    expect(isCurrentProcessBarrier(getBarrierById(b2.barrierId)!)).toBe(false);

    // Path 1A: Direct `user_interjection` on legacy barrier #1 MUST be blocked
    const rInterject = await cancelBarrierForConversationNow(b1.convId, 'user_interjection', 'manual_user_message');
    expect(rInterject.cancelled).toBe(false);
    expect(rInterject.barrierId).toBe(b1.barrierId);
    expect(rInterject.blockedByPhase).toBe('result_ready');
    expect(rInterject.preservedReports).toBe(3);

    // Path 1B: Real HTTP POST /events manual user interjection + active turn on legacy barrier #1 MUST NOT cancel it
    const evRes = await httpJson('POST', '/events', {
      conversationId: b1.convId,
      provider: 'gemini',
      events: [
        { kind: 'user_message', messageId: 'manual-user-msg-1', text: 'User typed a follow-up manually', time: Date.now() },
        { kind: 'turn_start', turnId: 'manual-turn-1', time: Date.now() + 1 }
      ]
    });
    expect(evRes.status).toBe(200);
    expect(getBarrierById(b1.barrierId)?.phase).toBe('result_ready');

    // Path 2A: Direct `stop` on legacy barrier #1 MUST be blocked
    const rStop = await cancelBarrierForConversationNow(b1.convId, 'stop', 'stop_session_turn:manual-turn-1');
    expect(rStop.cancelled).toBe(false);
    expect(rStop.barrierId).toBe(b1.barrierId);
    expect(rStop.blockedByPhase).toBe('result_ready');
    expect(rStop.preservedReports).toBe(3);

    // Path 2B: Real `stopSessionTurn` on legacy session #1 MUST NOT cancel legacy barrier #1
    await stopSessionTurn(s1.id, 'manual-turn-1', { from: 'app' });
    expect(getBarrierById(b1.barrierId)?.phase).toBe('result_ready');

    // Path 3: Direct `compact_handoff` on legacy barrier #2 MUST be blocked (even though compact_handoff sets allowDismiss)
    const rCompact = await cancelBarrierForConversationNow(b2.convId, 'compact_handoff', 'local_handoff_compact');
    expect(rCompact.cancelled).toBe(false);
    expect(rCompact.barrierId).toBe(b2.barrierId);
    expect(rCompact.blockedByPhase).toBe('result_ready');
    expect(rCompact.preservedReports).toBe(3);

    // Also try `compact_handoff` with allowDismissUnknown: true on `result_ready` — MUST STILL be blocked!
    const rCompactForce = await cancelBarrierForConversationNow(
      b2.convId, 'compact_handoff', 'local_handoff_compact_force', { allowDismissUnknown: true }
    );
    expect(rCompactForce.cancelled).toBe(false);
    expect(rCompactForce.blockedByPhase).toBe('result_ready');

    // Verify BOTH legacy barriers AND ALL 6 report references remain 100% intact in memory AND on disk!
    const persistedBarriers = await readDurable<{ barriers: DurableWaitBarrierRecord[] }>('mcp-bridge-barriers');
    expect(persistedBarriers?.barriers.map(b => b.barrierId).sort()).toEqual([b1.barrierId, b2.barrierId]);
    const allPreservedReportIds = (persistedBarriers?.barriers ?? [])
      .flatMap(b => b.resultPayload?.peekedMessageIds ?? [])
      .sort();
    expect(allPreservedReportIds).toEqual([...b1.reportIds, ...b2.reportIds].sort());
    expect(allPreservedReportIds).toHaveLength(6);
    expect(persistedBarriers?.barriers.every(b => b.phase === 'result_ready' && !b.deliveryReceipt)).toBe(true);

    // Verify BOTH parent rows in mcp-bridge-calls remain `admitted` (NEVER cancelled, NEVER completed, NO fake ACK!)
    const persistedCalls = await readDurable<{ calls: Array<{ key: string; state: string; response?: unknown }> }>('mcp-bridge-calls');
    const p1 = persistedCalls?.calls.find(c => c.key === b1.key);
    const p2 = persistedCalls?.calls.find(c => c.key === b2.key);
    expect(p1?.state).toBe('admitted');
    expect(p2?.state).toBe('admitted');
    expect(p1?.response).toBeUndefined();
    expect(p2?.response).toBeUndefined();
    expect(readyBarrierActivityTargets()).toEqual([]);
  });

  it('2. Allows user_interjection, stop, and compact_handoff to cancel FRESH current-process barriers cleanly without disturbing legacy barriers', async () => {
    const now = Date.now();
    const sLeg1 = await createSession({ title: 'Legacy 1', conversationId: 'cc22000000000001', provider: 'gemini' });
    const sLeg2 = await createSession({ title: 'Legacy 2', conversationId: 'cc22000000000002', provider: 'gemini' });
    const leg1 = makeLegacyBarrierWith3Reports(1, sLeg1.conversationId!, sLeg1.id, now);
    const leg2 = makeLegacyBarrierWith3Reports(2, sLeg2.conversationId!, sLeg2.id, now);

    await writeDurableNow('bridge-commands', { version: 4, commands: [], receipts: [], primeLeases: [leg1.primeLease, leg2.primeLease] });
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [leg1.parentRecord, leg2.parentRecord] });
    await writeDurableNow('mcp-bridge-barriers', { version: 1, savedAt: now, barriers: [leg1.barrierRecord, leg2.barrierRecord] });

    await startBridge();
    stopRecoverySweepTimerForTests();
    await ensureMcpBridgeLedger();

    const mcpEndpoint = await startMcpServer(() => ({
      roots: [{ name: 'testroot', path: tempDir }],
      caps: { ...DEFAULT_CAPABILITIES, read: true, create: true, edit: true, browse: true, command: true },
      readOnly: false,
      agentTools: true,
      sessionTools: true
    }));
    publishBridgeMcpEndpoint(mcpEndpoint.urls, mcpEndpoint.publication ?? null);

    try {
      const kinds: Array<'user_interjection' | 'stop' | 'compact_handoff'> = ['user_interjection', 'stop', 'compact_handoff'];
      for (let i = 0; i < kinds.length; i++) {
        const kind = kinds[i]!;
        const freshConv = `cc2200000000001${i + 1}`;
        const workerConv = `cc2200000000002${i + 1}`;
        const primeInputId = randomUUID();
        await input.enqueueInput({
          id: primeInputId, sessionId: null, text: `Fresh Prime for ${kind}`, mode: 'auto', dueAt: Date.now(),
          model: 'gemini-4-neon', reasoningEffort: 'high', provider: 'gemini'
        });
        const primeDoc = { browserId: BROWSER_ID, tab: 50 + i, documentId: `doc-fresh-c-${i}`, navigationEpoch: 1 };
        const owner = `${50 + i}:doc-fresh-c-${i}:1`;
        const claimRes = await httpJson('POST', '/input/claim', { id: primeInputId, owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source: primeDoc });
        expect(claimRes.body?.input?.id, JSON.stringify(claimRes)).toBe(primeInputId);
        expect((await httpJson('POST', '/input/claim', { id: primeInputId, owner, conversationId: null, authorize: true, provider: 'gemini', source: primeDoc })).body.ok).toBe(true);
        expect((await httpJson('POST', '/input/ack', { id: primeInputId, owner, conversationId: freshConv, messageId: `u-f-${i}`, provider: 'gemini', source: primeDoc })).body.ok).toBe(true);

        agents.onSwarmPersistNow(async () => true);
        const sp = agents.spawn({
          caller: { conversationId: freshConv },
          context: `Fresh cancel test ${kind}`,
          workers: [{ label: `w-${kind}`, task: `Work ${kind}`, model: 'gpt-6.2', reasoning_effort: 'xhigh', provider: 'chatgpt' }]
        });
        const wId = sp.created[0]!.id;
        const cmd = queueWorkerBootstrap(wId, `Work ${kind}`, 'gpt-6.2', 'xhigh', sp.runId, 'chatgpt')!;
        expect((await httpJson('POST', '/commands/redeem', { id: cmd.id, client: `tab-w-${i}`, provider: 'chatgpt' })).status).toBe(200);
        expect((await httpJson('POST', '/commands/ack', { id: cmd.id, client: `tab-w-${i}`, conversationId: workerConv, ok: true })).status).toBe(200);
        expect(agents.bindConversation(wId, workerConv, sp.runId, cmd.id)).toBe(true);

        const waitCall = await httpJson('POST', '/mcp-bridge/call', {
          callId: `call-fresh-cancel-${i}`,
          conversationId: freshConv,
          surface: 'core',
          name: 'agents',
          arguments: { action: 'wait', targets: [wId], timeout_ms: 60000 },
          capabilities: { durableWaitBarrier: 1 },
          fastPathMs: 0,
          provider: 'gemini',
          agentCommandId: primeInputId,
          source: primeDoc,
          sourceAssistantTurn: { messageId: `asst-f-${i}`, turnId: `turn-f-${i}`, blocksSignature: null },
          transcriptSha256: sha(`fresh-cancel-transcript-${i}`)
        });
        expect(waitCall.status, JSON.stringify(waitCall.body)).toBe(202);
        const freshBarrierId = waitCall.body.barrierId as string;

        // For `stop` and `compact_handoff`, let worker finish first so we prove fresh `result_ready` ALSO cancels cleanly!
        if (kind !== 'user_interjection') {
          agents.finishAgent({ conversationId: workerConv }, `Report for ${kind}`);
          expect(await agents.persistCriticalSwarmNow()).toBe(true);
          for (let t = 0; t < 40; t++) {
            if (getBarrierById(freshBarrierId)?.phase === 'result_ready') break;
            await new Promise(r => setTimeout(r, 40));
          }
          expect(getBarrierById(freshBarrierId)?.phase).toBe('result_ready');
        }

        const cancelled = await cancelBarrierForConversationNow(freshConv, kind, `test_${kind}`);
        expect(cancelled.cancelled).toBe(true);
        expect(cancelled.barrierId).toBe(freshBarrierId);
        expect(getBarrierById(freshBarrierId)).toBeNull();
      }

      // Both legacy barriers MUST still be 100% intact with all 6 reports!
      expect(listActiveBarriers().map(b => b.barrierId).sort()).toEqual([leg1.barrierId, leg2.barrierId]);
      expect(getBarrierById(leg1.barrierId)?.resultPayload?.peekedMessageIds).toEqual(leg1.reportIds);
      expect(getBarrierById(leg2.barrierId)?.resultPayload?.peekedMessageIds).toEqual(leg2.reportIds);
    } finally {
      publishBridgeMcpEndpoint(null);
      await mcpEndpoint.stop({ forceAfterMs: 500 }).catch(() => undefined);
    }
  });

  it('3. Protects against restart AND mid-operation asynchronous ownership change during cancellation', async () => {
    const convId = 'cc33000000000001';
    const session = await createSession({ title: 'Race Prime', conversationId: convId, provider: 'gemini' });
    const now = Date.now();
    const key = mcpKey(convId, 'call-race-1');
    const doc = { browserId: BROWSER_ID, tab: 77, documentId: 'doc-race-77', navigationEpoch: 1 };

    let commitCalls = 0;
    let ownerAllowed = true;
    let releaseCommit!: () => void;
    let commitEntered!: () => void;
    const commitEnteredPromise = new Promise<void>(r => { commitEntered = r; });
    const commitGatePromise = new Promise<void>(r => { releaseCommit = r; });

    const hooks: BarrierHostHooks = {
      hasAdmittedParentRecord: () => true,
      commitParentCompleted: async () => {
        commitCalls += 1;
        commitEntered();
        await commitGatePromise;
        return { committed: true };
      },
      markParentConsumptionReconciled: async () => true,
      inFlightBridgeCallsForConversation: () => 0,
      wakeBrowser: () => undefined,
      isCurrentProcessBarrierOwner: () => ownerAllowed
    };
    setBarrierHostHooks(hooks);
    resetBarriersForTests();
    await setDurableWaitBarriersEnabled(true);

    const suspended = await persistSuspendedBarrier({
      key,
      callId: 'call-race-1',
      agentCommandId: 'cmd-race-1',
      primeRunId: 'run-race-1',
      sessionId: session.id,
      conversationId: convId,
      slotId: null,
      slotGeneration: null,
      document: doc,
      sourceAssistantTurn: { messageId: 'asst-r-1', turnId: 'turn-r-1', blocksSignature: null },
      mode: 'all_targets',
      targets: ['worker-r-1'],
      urgentPreempt: true,
      coalesceMs: 0,
      deadlineAt: now + 600_000,
      pinnedPriorBatchKeys: [],
      now
    });
    expect(suspended.ok).toBe(true);
    if (!suspended.ok) throw new Error('expected ok');
    const barrierId = suspended.barrier.barrierId;
    expect(isCurrentProcessBarrier(getBarrierById(barrierId)!)).toBe(true);

    // Race A: Revoke `isCurrentProcessBarrierOwner` BEFORE cancel starts -> fails closed with 0 parent commits!
    ownerAllowed = false;
    const preBlocked = await cancelBarrierForConversationNow(convId, 'stop', 'owner_revoked_before_cancel');
    expect(preBlocked.cancelled).toBe(false);
    expect(commitCalls).toBe(0);
    expect(getBarrierById(barrierId)?.barrierId).toBe(barrierId);

    // Race B: Start async cancellation while ownership & caller `ownerCurrent` are valid...
    ownerAllowed = true;
    let callerOwnerCurrent = true;
    const cancelFlight = cancelBarrierForConversationNow(convId, 'compact_handoff', 'async_race_test', {
      ownerCurrent: () => callerOwnerCurrent
    });
    await commitEnteredPromise;
    expect(commitCalls).toBe(1);

    // ...and REVOKE caller ownership MID-OPERATION before commitParentCompleted resolves!
    callerOwnerCurrent = false;
    releaseCommit();

    const raceResult = await cancelFlight;
    expect(raceResult.cancelled).toBe(false);
    // Sidecar MUST NOT have been deleted after ownership was lost mid-flight!
    expect(getBarrierById(barrierId)?.barrierId).toBe(barrierId);

    // Now simulate a full process restart: after restart, ownership is NEVER current-process,
    // so ALL 3 cancellation paths MUST fail closed BEFORE calling commitParentCompleted!
    ownerAllowed = true;
    const snap = await readDurable<{ barriers: DurableWaitBarrierRecord[] }>('mcp-bridge-barriers');
    expect(snap?.barriers.some(b => b.barrierId === barrierId)).toBe(true);
    // Flip phase on disk to result_ready to simulate post-restart restored result_ready barrier
    snap!.barriers[0]!.phase = 'result_ready';
    snap!.barriers[0]!.resultPayload = {
      resultRevision: 'rev-race-restart',
      content: [{ type: 'text', text: 'post-restart result' }],
      canonicalDeliveryText: 'post-restart result',
      canonicalPayloadSha256: sha('post-restart result'),
      peekedMessageIds: ['rep-race-1', 'rep-race-2'],
      assembledAt: now,
      wakeReason: 'all_targets_settled'
    };
    await writeDurableNow('mcp-bridge-barriers', snap);

    // Full bridge + barrier restart (clears processBarrierIds & rotates barrierProcessEpoch)
    resetBarriersForTests({ notLoaded: true });
    await writeDurableNow('mcp-bridge-calls', {
      version: 1,
      calls: [{
        key,
        fingerprint: sha('race-fp'),
        callId: 'call-race-1',
        requestId: `cosmcp_${key}`,
        conversationId: convId,
        sessionId: session.id,
        agentCommandId: 'cmd-race-1',
        surface: 'core',
        toolName: 'agents.wait',
        barrierId,
        mutating: true,
        state: 'admitted'
      }]
    });
    await writeDurableNow('bridge-commands', {
      version: 4,
      commands: [],
      receipts: [],
      primeLeases: [{
        document: doc,
        conversationId: convId,
        commandId: 'cmd-race-1',
        chatMode: 'chat',
        mintedAt: now - 10_000,
        deliveredAt: now - 9_000,
        sessionId: session.id,
        slotId: null,
        slotGeneration: null,
        generationSeq: 1,
        anchorUserMessageId: 'u-race-1'
      }]
    });
    await startBridge();
    stopRecoverySweepTimerForTests();
    await ensureMcpBridgeLedger();

    expect(isCurrentProcessBarrier(getBarrierById(barrierId)!)).toBe(false);
    for (const kind of ['user_interjection', 'stop', 'compact_handoff'] as const) {
      const res = await cancelBarrierForConversationNow(convId, kind, `post_restart_${kind}`);
      expect(res.cancelled).toBe(false);
      expect(res.blockedByPhase).toBe('result_ready');
      expect(res.preservedReports).toBe(2);
    }
    expect(getBarrierById(barrierId)?.phase).toBe('result_ready');
    const callsAfter = await readDurable<{ calls: Array<{ key: string; state: string }> }>('mcp-bridge-calls');
    expect(callsAfter?.calls.find(c => c.key === key)?.state).toBe('admitted');
  });
});
