import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { faultGate, makeTempDir, removeTempDir } from './helpers.js';

const electron = vi.hoisted(() => ({
  dir: '',
  handlers: new Map<string, (event: unknown, body: unknown) => Promise<any>>()
}));
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => electron.dir, getVersion: () => '2.1.54',
    getAppPath: () => electron.dir, getLocale: () => 'en-US', on: vi.fn(), once: vi.fn() },
  ipcMain: { handle: (name: string, handler: (event: unknown, body: unknown) => Promise<any>) => electron.handlers.set(name, handler),
    removeHandler: (name: string) => electron.handlers.delete(name), on: vi.fn(), removeListener: vi.fn() },
  BrowserWindow: class {},
  clipboard: { readText: () => '', writeText: () => undefined },
  dialog: {}, nativeTheme: { themeSource: 'system', on: vi.fn(), off: vi.fn() },
  shell: { openExternal: vi.fn(async () => undefined), openPath: vi.fn(async () => '') },
  safeStorage: { isAsyncEncryptionAvailable: async () => true, getSelectedStorageBackend: () => 'unknown',
    encryptStringAsync: async (v: string) => Buffer.from(v),
    decryptStringAsync: async (v: Buffer) => ({ result: v.toString(), shouldReEncrypt: false }) }
}));
vi.mock('../src/main/browser-startup.js', async original => ({
  ...(await original<typeof import('../src/main/browser-startup.js')>()),
  wakeBrowserUrl: vi.fn(async () => true)
}));
vi.mock('../src/main/browser.js', async original => ({
  ...(await original<typeof import('../src/main/browser.js')>()),
  isPreferredBrowserRunning: async () => false,
  openInPreferredBrowser: vi.fn(async () => { throw new Error('Unexpected external browser open'); })
}));
vi.mock('../src/main/extension-path.js', () => ({
  extensionDir: () => electron.dir, shippedExtensionBuild: () => null, extensionUpdateOffer: () => null,
  prepareExtensionUpdate: () => null, splitGeminiExtensionBuild: () => null
}));

const config = await import('../src/main/config.js');
const durable = await import('../src/main/durable.js');
const store = await import('../src/main/session/store.js');
const recorder = await import('../src/main/session/recorder.js');
const goal = await import('../src/main/goal.js');
const continuation = await import('../src/main/session/continuation.js');
const bridge = await import('../src/main/bridge.js');
const input = await import('../src/main/session/input.js');
const barriers = await import('../src/main/mcp-bridge-barriers.js');
const rotation = await import('../src/main/rotation-fence.js');
const owed = await import('../src/main/owed-continue.js');
const agents = await import('../src/main/agents.js');
const secrets = await import('../src/main/secrets.js');
const calls = await import('../src/main/mcp/call-context.js');
const { mainGeminiBrowserOwner } = await import('../src/main/gemini-main-browser-owner.js');
const { registerIpc } = await import('../src/main/ipc.js');
const { APP_VERSION, BRIDGE_PROTOCOL } = await import('../src/main/version.js');

const origin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const state = 'bridge-commands';
let dir: string, port: number | null, token: string;
const gates: ReturnType<typeof faultGate>[] = [];
const work: Promise<unknown>[] = [];
const file = (name: string) => path.join(dir, 'state', name + '.json');
const ledger = (patch: Record<string, unknown> = {}) => ({ version: 4, commands: [], receipts: [], ...patch });
const document = { browserId: 'dailygeminibrowser01', tab: 73, documentId: 'daily-doc', navigationEpoch: 2 };
const receipt = (id = 'done-receipt') => ({
  id, client: 'daily-page', conversationId: 'cafe0000-1111-4222-8333-444444444444',
  outcome: 'committed', committed: true, error: null, completedAt: Date.now()
});
const stopRow = (id = 'pending-stop') => ({
  id, spec: { type: 'stop', sessionId: randomUUID(), conversationId: randomUUID(), turnId: 'durable-turn' },
  createdAt: Date.now(), phase: 'queued', claimedAt: null, owner: null, lastError: null
});
const lease = (conversationId = 'a111111111111111') => ({
  conversationId, commandId: 'prime-command', chatMode: 'chat', deliveredAt: Date.now(), document
});
const gate = () => { const g = faultGate(); gates.push(g); return g; };
function observe<T>(promise: Promise<T>) {
  const result = promise.then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
  work.push(result); return result;
}
function holdRename(name: string) {
  const g = gate(), rename = fs.rename.bind(fs); let first = true;
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (first && path.resolve(String(to)) === file(name)) { first = false; await g.hold(); }
    return rename(from, to);
  });
  return g;
}
function holdRead(name: string) {
  const g = gate(), read = fs.readFile.bind(fs); let first = true;
  vi.spyOn(fs, 'readFile').mockImplementation((async (...args: any[]) => {
    if (first && path.resolve(String(args[0])) === file(name)) { first = false; await g.hold(); }
    return (read as any)(...args);
  }) as typeof fs.readFile);
  return g;
}
async function putRaw(bytes: string) {
  await fs.mkdir(path.dirname(file(state)), { recursive: true });
  await fs.writeFile(file(state), bytes);
}
async function put(snapshot: unknown) { await putRaw(JSON.stringify(snapshot)); }
async function assertRefused(bytes: string) {
  await putRaw(bytes);
  const before = await fs.readFile(file(state));
  await expect(bridge.restoreCommands()).rejects.toThrow();
  await durable.flushDurable();
  expect(await fs.readFile(file(state))).toEqual(before);
  expect(bridge.pendingCommands()).toEqual([]);
}
function request(route: string, body?: unknown, extra: Record<string,string> = {}, auth = token): Promise<{ status: number; body: any }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers: Record<string,string> = {
    origin, 'x-extension-version': APP_VERSION, 'x-extension-protocol': String(BRIDGE_PROTOCOL),
    ...(auth ? { authorization: 'Bearer ' + auth } : {}),
    ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) }),
    ...extra
  };
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: port!, path: route, method: payload === undefined ? 'GET' : 'POST', headers }, res => {
      const data: Buffer[] = [];
      res.on('data', chunk => data.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(data).toString('utf8');
        try { resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject); req.end(payload);
  });
}
async function start() {
  port = await bridge.startBridge();
  expect(port).not.toBeNull();
  const paired = await request('/pair', {}, {}, '');
  expect(paired.status).toBe(200);
  token = paired.body.token;
}
async function enroll() {
  const profile = path.join(dir, 'gemini-staging-chrome-profile');
  await fs.mkdir(profile, { recursive: true });
  await fs.writeFile(path.join(profile, '.cos-staging-profile.json'), JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile }));
  const proof = mainGeminiBrowserOwner.enrollAfterNativeApproval({ approved: true, profilePath: profile,
    extensionOrigin: origin, browserId: document.browserId, bridgePort: port!, tier: 'pro' });
  expect(proof).toMatch(/^[a-f0-9]{64}$/);
  return { 'x-extension-browser': document.browserId, 'x-extension-host': 'browser', 'x-extension-gemini-proof': proof! };
}
async function begin(chat = randomUUID(), turn = 'turn-one', provider: 'chatgpt' | 'gemini' = 'chatgpt') {
  const result = await recorder.recordChatObservations(chat, [
    { kind: 'user_message', time: Date.now() - 1, messageId: 'question-' + turn, text: 'Fixture question' },
    { kind: 'turn_start', time: Date.now(), turnId: turn }
  ], null, provider);
  expect(result.sessionId).toBeTruthy();
  return { chat, turn, id: result.sessionId! };
}
async function end(id: string, turn: string) {
  await store.appendEvent(id, { kind: 'turn_end', source: 'app', time: Date.now(), turnId: turn, outcome: 'completed' });
}
async function successor(id: string, turn = 'turn-two', close = true) {
  await store.appendEvent(id, { kind: 'turn_start', source: 'extension', time: Date.now(), turnId: turn });
  if (close) await end(id, turn);
}
function running(chat: string) {
  const g = gate();
  const context: import('../src/main/mcp/call-context.js').CallContext = {
    startedAt: Date.now(), transportKey: null, agent: null, caller: { transportKey: null, conversationId: chat, requestId: null },
    outcome: null, evidence: calls.emptyEvidence()
  };
  const done = calls.trackInFlight(context, () => g.hold());
  work.push(done);
  return { ...g, done, context };
}

beforeEach(async () => {
  dir = await makeTempDir('gf-daily-rc-');
  electron.dir = dir; port = null; token = ''; electron.handlers.clear();
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected external provider fetch'); }));
  config.initConfigPath(dir); secrets.initSecretsPath(dir); durable.initDurableStore(dir); store.initSessionStore(dir);
  const cfg = config.defaultConfig();
  await config.saveConfig({ ...cfg, roots: [], sessions: { ...cfg.sessions, record: true },
    ui: { ...cfg.ui, autoContinue: false, newChatProvider: 'chatgpt' },
    goal: { ...cfg.goal, enabled: false, backend: 'templates' },
    multiAgent: { ...cfg.multiAgent, enabled: true, recoverAgentTabs: false, autoWorktrees: false } });
  bridge.resetBridgeForTests(); agents.resetAgentsForTests(); barriers.resetBarriersForTests();
  goal.resetGoalStateForTests(); recorder.resetRecorderForTests(); continuation.resetContinuationsForTests();
  input.resetInputForTests(); rotation.resetRotationFencesForTests(); owed.resetOwedContinuesForTests();
  bridge.setBrowserOpener(async () => { throw new Error('Unexpected external browser open'); });
});
afterEach(async () => {
  for (const g of gates.splice(0)) g.release();
  await Promise.allSettled(work.splice(0));
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  if (port !== null) await bridge.stopBridge();
  await store.flushSessions(); await durable.flushDurable();
  bridge.resetBridgeForTests(); barriers.resetBarriersForTests(); agents.resetAgentsForTests();
  recorder.resetRecorderForTests(); store.resetSessionStoreForTests(); goal.resetGoalStateForTests();
  continuation.resetContinuationsForTests(); input.resetInputForTests(); rotation.resetRotationFencesForTests();
  owed.resetOwedContinuesForTests(); durable.resetDurableForTests(); secrets.resetSecretsCacheForTests();
  await removeTempDir(dir);
});

describe('A1: exact Stop owner across real persistence and IPC', () => {
  it('stale IPC Stop leaves the successor tool wait alive', async () => {
    const { id, chat, turn } = await begin();
    await end(id, turn); await successor(id, 'turn-two', false);
    const tool = running(chat); await tool.entered;
    registerIpc(() => null, () => {});
    const response = await electron.handlers.get('sessions:stopTurn')!(null, { id, expectedConversationId: chat, expectedTurnId: turn });
    expect(response.ok).toBe(false);
    expect(response.error).toContain('already ended');
    expect(tool.context.waitSignal?.aborted).toBe(false);
    expect(calls.runningToolCalls(chat)).toBe(1);
    expect((await store.getSession(id))?.activeTurnId).toBe('turn-two');
  });

  it('captured guard rejects a successor even after it starts and ends', async () => {
    const { id, chat, turn } = await begin();
    const current = await store.captureSessionTurnGuard(id, chat, turn);
    expect(current()).toBe(true);
    await end(id, turn);
    expect(current()).toBe(true);
    await successor(id);
    expect((await store.getSession(id))?.activeTurnId).toBeNull();
    expect(current()).toBe(false);
  });

  it('captures a real canonical response alias without mistaking it for a later answer', async () => {
    const chat = randomUUID(), first = 'g-first-document-0-1', second = 'g-second-document-0-1';
    const at = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(at);
    const opened = await recorder.recordChatObservations(chat, [
      { kind: 'user_message', time: at, messageId: 'native-question', text: 'Review the changes.' },
      { kind: 'turn_start', time: at + 1, turnId: first }
    ]);
    const id = opened.sessionId!;
    clock.mockReturnValue(at + 10);
    const requestId = 'wfr_daily_alias';
    await recorder.recordToolCall({ conversationId: chat, requestId, tool: 'read', args: {},
      content: [{ type: 'text', text: 'first result' }], outcome: 'ok', durationMs: 1, startedAt: at + 10 });
    const [template] = (await store.readEvents(id)).filter(e => e.kind === 'tool_call');
    clock.mockReturnValue(at + 20);
    await recorder.recordChatObservations(chat, [{ kind: 'turn_start', time: Date.now(), turnId: second }]);
    clock.mockReturnValue(at + 30);
    await store.appendEvent(id, { kind: 'tool_call', source: 'mcp', time: Date.now(), turnId: second,
      call: { ...template!.call, callId: 'alias-result', requestId } });
    expect((await store.getSession(id))?.timelineTurns?.[second]?.responseTurnId).toBe(first);
    const current = await store.captureSessionTurnGuard(id, chat, second);
    expect(current()).toBe(true);
    await end(id, second);
    expect(current()).toBe(true);
    await successor(id, 'g-new-answer');
    expect(current()).toBe(false);
  });

  it('continuation transition repairs the real disk and does not publish aborted after owner loss', async () => {
    const { id, chat } = await begin();
    const opened = await continuation.openContinuationNow(id, chat);
    const before = await durable.readDurable(continuation.CONTINUATIONS_STATE);
    let current = true;
    const g = holdRename(continuation.CONTINUATIONS_STATE);
    const result = observe(continuation.abortContinuationNow(opened.token, 'Stop', () => current));
    await g.entered;
    current = false; g.release();
    expect((await result).value).toBe(false);
    expect(continuation.continuationByToken(opened.token)?.state).toBe(opened.state);
    await durable.flushDurable();
    expect(await durable.readDurable(continuation.CONTINUATIONS_STATE)).toEqual({ ...before as object, savedAt: expect.any(Number) });
  });

  it('saveGoalControl reports active_turn_changed and repairs disk on owner loss', async () => {
    const chat = randomUUID();
    await goal.setGoalSwitchNow(chat, 'loop', true, true);
    const before = await durable.readDurable(goal.GOAL_SWITCHES_STATE);
    let current = true;
    const g = holdRename(goal.GOAL_SWITCHES_STATE);
    const result = observe(goal.setGoalSwitchNow(chat, 'loop', false, undefined, 'Stop', () => current));
    await g.entered;
    current = false; g.release();
    expect((await result).error).toMatchObject({ message: 'active_turn_changed' });
    expect(goal.goalSwitchFor(chat).enabled).toBe(true);
    await durable.flushDurable();
    expect(await durable.readDurable(goal.GOAL_SWITCHES_STATE)).toEqual({ ...before as object, savedAt: expect.any(Number) });
  });

  it('reports no automatic work when zero Continue rows were withdrawn', async () => {
    const { id, chat, turn } = await begin();
    await end(id, turn);
    expect(await input.listInputs()).toEqual([]);
    expect(await bridge.endOwnWorkAfterStop(id, turn, { conversationId: chat, automation: 'off' })).toEqual({ ended: false, resumeGoesOn: false });
  });

  it('does not claim Compact & Resume goes on after losing the turn during abort', async () => {
    const { id, chat, turn } = await begin();
    const opened = await continuation.openContinuationNow(id, chat);
    await end(id, turn);
    const g = holdRename(continuation.CONTINUATIONS_STATE);
    const result = observe(bridge.endOwnWorkAfterStop(id, turn, { conversationId: chat, automation: 'off' }));
    await g.entered; await successor(id); g.release();
    expect((await result).value).toEqual({ ended: false, resumeGoesOn: false });
    expect(continuation.continuationByToken(opened.token)?.state).toBe(opened.state);
  });

  it('valid owned Stop revokes fabricated silencePro debt durably', async () => {
    const { id, chat, turn } = await begin();
    await goal.setGoalSwitchNow(chat, 'loop', true, true);
    goal.restoreGoalReplies({ version: 1, savedAt: Date.now(), replies: [{
      conversationId: chat, sessionId: id, replyId: 'silence:daily', turnId: 'g-silence-daily',
      silenceSourceTurnId: turn, silencePro: true, eventSeq: 2, acceptedAt: Date.now(), state: 'pending'
    }] });
    expect(goal.goalPendingReplyFor(chat)?.silencePro).toBe(true);
    const current = await store.captureSessionTurnGuard(id, chat, turn);
    await bridge.setSessionAutomation(id, 'off', undefined, 'Stop', current);
    expect(goal.goalPendingReplyFor(chat)).toBeNull();
    await durable.flushDurable();
    expect((await durable.readDurable<any>(goal.GOAL_REPLIES_STATE))?.replies ?? []).not.toContainEqual(expect.objectContaining({ replyId: 'silence:daily' }));
  });

  it('Stop losing ownership during automation fsync cannot cancel the successor barrier', async () => {
    const { id, chat, turn } = await begin();
    await goal.setGoalSwitchNow(chat, 'loop', true, true);
    const g = holdRename(goal.GOAL_SWITCHES_STATE);
    const stop = observe(bridge.stopSessionTurn(id, turn));
    await g.entered;
    await end(id, turn); await successor(id, 'turn-two', false);
    await barriers.setDurableWaitBarriersEnabled(true);
    const run = agents.spawn({ caller: { conversationId: chat }, workers: [{ task: 'inert worker' }] });
    const result = await barriers.persistSuspendedBarrier({
      key: chat + ':successor-barrier', callId: 'successor-call', agentCommandId: 'successor-command',
      primeRunId: run.runId, sessionId: id, conversationId: chat, slotId: 'slot-a', slotGeneration: 1,
      document, sourceAssistantTurn: { messageId: 'successor-assistant', turnId: 'turn-two', blocksSignature: 'sig' },
      mode: 'all_terminal', targets: ['worker-1'], urgentPreempt: false, coalesceMs: 0,
      deadlineAt: Date.now() + 60_000, pinnedPriorBatchKeys: []
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    g.release();
    expect((await stop).error).toMatchObject({ message: 'active_turn_changed' });
    expect(barriers.getBarrierById(result.barrier.barrierId)).toMatchObject({ sourceAssistantTurn: { turnId: 'turn-two' } });
  });
});

describe('A2: actual ordinary HTTP Stop failure receipt', () => {
  it.each(['chatgpt', 'gemini'] as const)('%s pending, wire validation, cold retry and idempotent terminal replay', async provider => {
    await start();
    let headers: Record<string,string> = provider === 'gemini' ? await enroll() : {};
    const chat = provider === 'gemini' ? '1274bf2f4e29f390' : randomUUID(), turn = 'daily-stop-turn';
    const opened = await request('/events', { ...(provider === 'gemini' ? { provider } : {}), conversationId: chat, events: [
      { kind: 'user_message', time: Date.now() - 1, messageId: 'question', text: 'Fixture question' },
      { kind: 'turn_start', time: Date.now(), turnId: turn }
    ] }, headers);
    expect(opened.status).toBe(200);
    const id = opened.body.sessionId;
    await bridge.stopSessionTurn(id, turn);
    const command = bridge.pendingCommands().find(c => c.what.includes(turn)) ?? bridge.pendingCommands()[0]!;
    expect(command).toBeTruthy();
    const client = 'daily-stop-page';
    const source = { tab: document.tab, documentId: document.documentId, navigationEpoch: document.navigationEpoch };
    const providerWire = provider === 'gemini' ? { provider, source } : {};
    const redeem = await request('/commands/redeem', { id: command.id, client, conversationId: chat, ...providerWire }, headers);
    expect(redeem.status).toBe(200);
    // Same fields as background.js commandAckPayload/drainCommandAckBatch: no receiptKind,
    // no ChatGPT provider; Gemini supplies its enrolled source document.
    const wire = { id: command.id, client, conversationId: chat, turnId: turn, status: 'failed', error: 'native_stop_unavailable', ...providerWire };
    const ack = (patch: Record<string,unknown> = {}) => request('/commands/ack', { ...wire, ...patch }, headers);
    const tool = running(chat); await tool.entered;
    expect(await ack()).toMatchObject({ status: 503, body: { error: 'stop_cleanup_pending' } });
    expect((await durable.readDurable<any>(state)).receipts).toContainEqual(expect.objectContaining({ id: command.id, stopFailure: expect.objectContaining({ pending: true }) }));
    expect(await ack()).toMatchObject({ status: 503, body: { error: 'stop_cleanup_pending' } });
    for (const wrong of [{ receiptKind: 'send' }, { turnId: 'other-turn' },
      { provider: provider === 'gemini' ? 'chatgpt' : 'agy' }, { status: 'sent' }, { status: 'unknown' }, { error: 'other error' }]) {
      expect(await ack(wrong), JSON.stringify(wrong)).toMatchObject({ status: 409, body: { error: 'stop_cleanup_identity_changed' } });
    }
    tool.release(); await tool.done;
    await store.flushSessions(); await durable.flushDurable();
    await bridge.stopBridge(); port = null;
    bridge.resetBridgeForTests(); recorder.resetRecorderForTests(); store.resetSessionStoreForTests();
    store.initSessionStore(dir); input.resetInputForTests(); owed.resetOwedContinuesForTests();
    await start();
    if (provider === 'gemini') headers = await enroll();
    const completed = await ack();
    expect(completed).toMatchObject({ status: 200, body: { final: true, committed: false } });
    expect((await durable.readDurable<any>(state)).receipts).toContainEqual(expect.objectContaining({ id: command.id, stopFailure: expect.objectContaining({ pending: false }) }));
    expect(await ack()).toEqual(completed);
    const ends = (await store.readEvents(id)).filter(e => e.kind === 'turn_end' && e.turnId === turn);
    expect(ends).toHaveLength(1);
    expect((await store.getSession(id))?.activeTurnId).toBeNull();
  });
});

describe('RC2 P0-A: bounded command diagnostics and legacy recovery', () => {
  it('normalizes only valid legacy failure diagnostics before publication, survives two cold bridge restarts, and never requeues a receipt', async () => {
    const failed = (id: string, error: string, completedAt = Date.now()) => ({
      ...receipt(id), outcome: 'terminal-failure', committed: false, error, completedAt
    });
    const rows = [failed('len199', 'a'.repeat(199)), failed('len200', 'b'.repeat(200)),
      failed('len201', 'c'.repeat(201)), failed('legacy239', 'd'.repeat(239)),
      failed('unicode', 'Việt Nam '.repeat(30)), failed('emoji-boundary', 'x'.repeat(199) + '😀tail'),
      failed('emoji-exact', '😀'.repeat(100) + 'tail'), receipt('committed'),
      failed('expired', 'e'.repeat(239), Date.now() - 31 * 60_000)];
    const expected = rows.slice(0, -1).map(row => ({ ...row,
      error: row.id === 'emoji-boundary' ? 'x'.repeat(199) : row.error?.slice(0, 200) ?? null }));
    await put(ledger({ receipts: rows }));
    const opener = vi.fn(async () => { throw new Error('Unexpected replay'); });
    for (let boot = 0; boot < 3; boot++) {
      bridge.setBrowserOpener(opener);
      await start();
      const saved = await durable.readDurable<any>(state);
      expect(saved.commands).toEqual([]);
      expect(saved.receipts).toEqual(expected);
      expect(bridge.pendingCommands()).toEqual([]);
      const row = rows[3]!;
      const wire = { id: row.id, client: row.client, conversationId: row.conversationId, status: 'failed' };
      const ack = await request('/commands/ack', wire);
      expect(ack).toMatchObject({ status: 200, body: { final: true, committed: false, outcome: 'terminal-failure', error: 'd'.repeat(200) } });
      expect(await request('/commands/ack', wire)).toEqual(ack);
      expect((await request('/commands/ack', { ...wire, client: 'foreign' })).status).toBe(409);
      expect((await request('/commands/ack', { ...wire, conversationId: randomUUID() })).status).toBe(409);
      expect(opener).not.toHaveBeenCalled();
      await bridge.stopBridge(); port = null;
      await durable.flushDurable();
      bridge.resetBridgeForTests();
    }
  });

  it('bounds the final composed worker failure at the real HTTP producer, keeping ACK and WAL identical across restart', async () => {
    agents.onSwarmPersistNow(snapshot => durable.writeDurableNow('swarm', snapshot));
    const opener = vi.fn(async () => {});
    bridge.setBrowserOpener(opener);
    try {
      await start();
      const prime = randomUUID(), client = 'receipt-worker-page';
      agents.spawn({ caller: { conversationId: prime }, workers: [{ task: 'inert failure fixture', provider: 'chatgpt' }] });
      await vi.waitFor(() => expect(bridge.pendingCommands()).toHaveLength(1));
      const { id } = bridge.pendingCommands()[0]!;
      expect((await request('/commands/redeem', { id, client })).status).toBe(200);
      const prefix = 'the browser could not start the chat — ';
      const error = 'z'.repeat(199 - prefix.length) + '😀' + 'z'.repeat(40);
      const wire = { id, client, status: 'failed', error };
      const ack = await request('/commands/ack', wire);
      const bounded = prefix + 'z'.repeat(199 - prefix.length);
      expect(ack).toMatchObject({ status: 200, body: { final: true, committed: false, error: bounded } });
      const stored = (await durable.readDurable<any>(state)).receipts.find((r: any) => r.id === id);
      expect(stored.error).toBe(bounded);
      expect(await request('/commands/ack', wire)).toEqual(ack);
      const opened = opener.mock.calls.length;
      await bridge.stopBridge(); port = null;
      await start();
      expect(await request('/commands/ack', wire)).toEqual(ack);
      expect(bridge.pendingCommands()).toEqual([]);
      expect(opener.mock.calls.length).toBe(opened);
    } finally { agents.onSwarmPersistNow(null); }
  });

  it.each([
    ['empty identity', { id: '' }], ['invalid committed/outcome', { committed: true }],
    ['invalid invocation identity', { invocationAttemptId: '' }],
    ['invalid document epoch', { geminiStopDocument: { ...document, navigationEpoch: -1 } }],
    ['invalid worker lease', { geminiLease: { agent: 'worker-1', runId: 'run', document } }],
    ['invalid error type', { error: { text: 'not a diagnostic' } }],
    ['invalid stop authority', { ackKind: 'stop', stopTurnId: 'turn', stopCleanupScope: 'ordinary',
      stopFailure: { sessionId: randomUUID(), provider: 'chatgpt', rotation: true, pending: true } }]
  ])('does not let overlong diagnostics excuse %s', async (_label, patch) => {
    await assertRefused(JSON.stringify(ledger({ receipts: [{ ...receipt(), outcome: 'terminal-failure', committed: false,
      error: 'x'.repeat(239), ...patch }] })));
  });

  it('rejects duplicate legacy receipts before truncation or TTL filtering', async () => {
    const failed = { ...receipt('dup'), outcome: 'terminal-failure', committed: false, error: 'x'.repeat(239) };
    await assertRefused(JSON.stringify(ledger({ receipts: [failed, { ...failed, error: 'x'.repeat(238) + 'y' }] })));
  });
});

describe('C2: fail-closed command ledger and publication', () => {
  it('durably enriches a worker ACK receipt before an immediate warm bridge restart (N4 x C2)', async () => {
    agents.onSwarmPersistNow(snapshot => durable.writeDurableNow('swarm', snapshot));
    bridge.setBrowserOpener(async () => {}); // inert browser boundary
    try {
      await start();
      const prime = randomUUID(), conversationId = randomUUID(), client = 'daily-worker-page';
      agents.spawn({ caller: { conversationId: prime }, workers: [{ task: 'inert receipt regression', provider: 'chatgpt' }] });
      await vi.waitFor(() => expect(bridge.pendingCommands()).toHaveLength(1));
      const { id } = bridge.pendingCommands()[0]!;
      const redeemed = await request('/commands/redeem', { id, client });
      expect(redeemed.status).toBe(200);
      expect(redeemed.body.command.text).toContain('inert receipt regression');
      const messageId = 'daily-worker-accepted-message';
      const promptSha256 = goal.hashGoalSendPrompt(redeemed.body.command.text);
      const wire = { id, client, conversationId, status: 'sent', messageId, promptSha256 };
      const ack = await request('/commands/ack', wire);
      expect(ack).toMatchObject({ status: 200, body: { final: true, committed: true, conversationId } });
      const stored = () => durable.readDurable<{ receipts: Array<Record<string, unknown>> }>(state);
      const before = (await stored())?.receipts.find(row => row.id === id);
      expect(before).toMatchObject({ id, invocationAttemptId: expect.any(String), invocationAttemptIndex: 1,
        acceptedUserMessageId: messageId, promptSha256 });
      // No flushDurable or timer advance between ACK and warm restart.
      // The strict warm mirror check detects any unpublished metadata write.
      await bridge.stopBridge();
      port = null;
      port = await bridge.startBridge();
      expect(port).not.toBeNull();
      expect((await stored())?.receipts.filter(row => row.id === id)).toEqual([before]);
      expect(await request('/commands/ack', wire)).toEqual(ack);
      expect(bridge.pendingCommands()).toEqual([]);
    } finally {
      agents.onSwarmPersistNow(null);
    }
  });

  it.each([
    ['broken JSON', (): string => '{"version":4'],
    ['JSON null', (): string => 'null'],
    ['wrong version', () => JSON.stringify(ledger({ version: 999 }))],
    ['malformed row', () => JSON.stringify(ledger({ commands: [null] }))],
    ['malformed spec', () => JSON.stringify(ledger({ commands: [{ ...stopRow(), spec: { type: 'stop' } }] }))],
    ['duplicate command', () => JSON.stringify(ledger({ commands: [stopRow('same'), stopRow('same')] }))],
    ['duplicate receipt', () => JSON.stringify(ledger({ receipts: [receipt('same'), receipt('same')] }))],
    ['malformed receipt', () => JSON.stringify(ledger({ receipts: [{ ...receipt(), outcome: 'bad' }] }))],
    ['invalid generation', () => JSON.stringify(ledger({ receipts: [{ ...receipt(), generationSeq: 0 }] }))],
    ['invalid prompt hash', () => JSON.stringify(ledger({ receipts: [{ ...receipt(), promptSha256: 'not-sha256' }] }))],
    ['invalid attempt ID', () => JSON.stringify(ledger({ receipts: [{ ...receipt(), invocationAttemptId: '' }] }))],
    ['invalid attempt index', () => JSON.stringify(ledger({ receipts: [{ ...receipt(), invocationAttemptIndex: -1 }] }))],
    ['invalid accepted message', () => JSON.stringify(ledger({ receipts: [{ ...receipt(), acceptedUserMessageId: 42 }] }))],
    ['non-array prime leases', () => JSON.stringify(ledger({ primeLeases: {} }))],
    ['malformed prime lease', () => JSON.stringify(ledger({ primeLeases: [{ ...lease(), document: { ...document, browserId: 42 } }] }))],
    ['duplicate prime leases', () => JSON.stringify(ledger({ primeLeases: [lease(), lease()] }))]
  ] as const)('preserves exact bytes on %s', async (_name, bytes) => { await assertRefused(bytes()); });

  it('preserves bytes on an unreadable file', async () => {
    await put(ledger({ commands: [stopRow()] }));
    const before = await fs.readFile(file(state)), read = fs.readFile.bind(fs);
    const spy = vi.spyOn(fs, 'readFile').mockImplementation((async (...args: any[]) => {
      if (path.resolve(String(args[0])) === file(state)) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return (read as any)(...args);
    }) as typeof fs.readFile);
    await expect(bridge.restoreCommands()).rejects.toThrow();
    spy.mockRestore(); await durable.flushDurable();
    expect(await fs.readFile(file(state))).toEqual(before);
    expect(bridge.pendingCommands()).toEqual([]);
  });

  it('refuses a file replaced between strict read and stat without overwriting it', async () => {
    await put(ledger({ commands: [stopRow()] }));
    const read = fs.readFile.bind(fs), replacement = JSON.stringify(ledger({ receipts: [receipt()] }), null, 2);
    let changed = false;
    const spy = vi.spyOn(fs, 'readFile').mockImplementation((async (...args: any[]) => {
      const result = await (read as any)(...args);
      if (!changed && path.resolve(String(args[0])) === file(state)) {
        changed = true; await fs.writeFile(file(state), replacement);
      }
      return result;
    }) as typeof fs.readFile);
    await expect(bridge.restoreCommands()).rejects.toThrow('changed during recovery');
    spy.mockRestore(); await durable.flushDurable();
    expect(await fs.readFile(file(state), 'utf8')).toBe(replacement);
    expect(bridge.pendingCommands()).toEqual([]);
  });

  it('failed recovery write never escapes via flushDurable background retry', async () => {
    await put(ledger({ commands: [stopRow()], receipts: [receipt()] }));
    const before = await fs.readFile(file(state)), rename = fs.rename.bind(fs);
    let attempts = 0, fail = true;
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (path.resolve(String(to)) === file(state)) {
        attempts++; if (fail) throw Object.assign(new Error('blocked recovery write'), { code: 'EIO' });
      }
      return rename(from, to);
    });
    await expect(bridge.restoreCommands()).rejects.toThrow();
    expect(attempts).toBeGreaterThan(0);
    const failedAttempts = attempts; fail = false;
    await durable.flushDurable();
    expect(attempts).toBe(failedAttempts);
    expect(await fs.readFile(file(state))).toEqual(before);
    expect(bridge.pendingCommands()).toEqual([]);
  });

  it('publishes neither restored command nor receipt until rotation fence restoration finishes', async () => {
    await start();
    const row = stopRow(), done = receipt();
    await put(ledger({ commands: [row], receipts: [done] }));
    await durable.writeDurableNow('rotation-fences', []);
    const g = holdRead('rotation-fences'), restoring = observe(bridge.restoreCommands());
    await g.entered;
    expect(bridge.pendingCommands()).toEqual([]);
    const wire = { id: done.id, client: done.client, conversationId: done.conversationId, status: 'sent' };
    expect((await request('/commands/ack', wire)).status).toBe(404);
    g.release();
    expect((await restoring).error).toBeUndefined();
    expect(bridge.pendingCommands()).toContainEqual(expect.objectContaining({ id: row.id }));
    expect(await request('/commands/ack', wire)).toMatchObject({ status: 200, body: { committed: true } });
  });

  it('does not resurrect a warm prime lease revoked while restoring rotation fences', async () => {
    await put(ledger({ primeLeases: [lease()] }));
    await bridge.restoreCommands(); await durable.flushDurable();
    expect((await durable.readDurable<any>(state)).primeLeases).toHaveLength(1);
    const g = holdRead('rotation-fences'), restoring = observe(bridge.restoreCommands());
    await g.entered;
    await bridge.unpair(); await durable.flushDurable();
    g.release();
    expect((await restoring).error).toBeUndefined();
    // Force a real command snapshot after publication. A resurrected warm lease
    // would be serialized by this ordinary Stop, not hidden by a second unpair.
    const { id, turn } = await begin();
    await bridge.stopSessionTurn(id, turn);
    await durable.flushDurable();
    const disk = await durable.readDurable<any>(state);
    expect(disk.commands).toHaveLength(1);
    expect(disk.primeLeases ?? []).toEqual([]);
  });
});

