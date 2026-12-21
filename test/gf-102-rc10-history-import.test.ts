import http from 'node:http';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import { geminiTimelineEchoes } from '../src/shared/gemini-timeline.js';

const { handlers, app } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => Promise<any>>(),
  app: { on: vi.fn(), once: vi.fn(), getPath: vi.fn(), getVersion: () => '0.0.0', getAppPath: () => process.cwd(), isPackaged: false }
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, handler: any) => handlers.set(name, handler), removeHandler: (name: string) => handlers.delete(name) },
  BrowserWindow: class {}, clipboard: {}, dialog: {}, shell: {}, nativeTheme: { themeSource: 'system' }, app,
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (value: string) => Buffer.from(value),
    decryptStringAsync: async (value: Buffer) => ({ result: value.toString(), shouldReEncrypt: false })
  }
}));
vi.mock('../src/main/browser-startup.js', () => ({ wakeBrowserUrl: vi.fn(async () => {}) }));
vi.mock('../src/main/browser.js', () => ({ openInPreferredBrowser: async () => 'inert', isPreferredBrowserRunning: async () => null }));

const store = await import('../src/main/session/store.js');
const recorder = await import('../src/main/session/recorder.js');
const bridge = await import('../src/main/bridge.js');
const { registerIpc } = await import('../src/main/ipc.js');
const { initConfigPath, saveConfig, defaultConfig } = await import('../src/main/config.js');
const { initSecretsPath } = await import('../src/main/secrets.js');
const { initDurableStore, flushDurable } = await import('../src/main/durable.js');
const { mainGeminiBrowserOwner } = await import('../src/main/gemini-main-browser-owner.js');
const { APP_VERSION, BRIDGE_PROTOCOL } = await import('../src/main/version.js');
const origin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
let root: string, token: string;
let slotA: Record<string, string>, slotB: Record<string, string>;
const savedStaging = process.env.COS_GEMINI_STAGING;

async function request(route: string, body: unknown, headers: Record<string, string> = {}) {
  const payload = JSON.stringify(body);
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: bridge.bridgePort()!, path: route, method: 'POST', headers: {
      origin, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)),
      'x-extension-version': APP_VERSION, 'x-extension-protocol': String(BRIDGE_PROTOCOL), 'x-extension-host': 'browser',
      ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers
    } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function enroll(slotId: string, browserId: string) {
  const profilePath = path.join(root, slotId, 'gemini-staging-chrome-profile');
  await fs.mkdir(profilePath, { recursive: true });
  await fs.writeFile(path.join(profilePath, '.cos-staging-profile.json'), JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile: profilePath }));
  const proof = mainGeminiBrowserOwner.enrollAfterNativeApproval({ approved: true, profilePath, extensionOrigin: origin,
    browserId, bridgePort: bridge.bridgePort()!, tier: 'pro', slotId });
  expect(proof).toMatch(/^[a-f0-9]{64}$/);
  return { 'x-extension-browser': browserId, 'x-extension-gemini-proof': proof! };
}

beforeAll(async () => {
  delete process.env.COS_GEMINI_STAGING;
  root = await makeTempDir('gf-rc10-history-');
  app.getPath.mockImplementation(() => root);
  initConfigPath(root); initSecretsPath(root); initDurableStore(root); store.initSessionStore(root);
  const config = defaultConfig();
  await saveConfig({ ...config, sessions: { ...config.sessions, record: true }, ui: { ...config.ui, autoContinue: false }, goal: { ...config.goal, enabled: false } });
  registerIpc(() => ({ isDestroyed: () => false, webContents: { send: vi.fn() } }) as never, () => undefined);
  (bridge.DEFAULT_PORTS as unknown as number[]).splice(0, bridge.DEFAULT_PORTS.length, 0);
  await bridge.startBridge(); bridge.stopRecoverySweepTimerForTests();
  bridge.setBrowserOpener(async () => { throw new Error('unexpected native browser open'); });
  const paired = await request('/pair', {});
  expect(paired.status).toBe(200); token = paired.body.token;
  slotA = await enroll('pro', 'rc10geminibrowser000001');
  slotB = await enroll('slot-rc10history02', 'rc10geminibrowser000002');
});

afterAll(async () => {
  await bridge.stopBridge(); await flushDurable(); recorder.resetRecorderForTests(); store.resetSessionStoreForTests();
  mainGeminiBrowserOwner.revoke();
  if (savedStaging === undefined) delete process.env.COS_GEMINI_STAGING; else process.env.COS_GEMINI_STAGING = savedStaging;
  await removeTempDir(root);
});

const routeId = () => randomUUID().replaceAll('-', '').slice(0, 16);
function history() {
  const time = Date.now() - 120_000;
  return [
    { kind: 'user_message' as const, messageId: 'historical-question', text: 'Past question', time },
    { kind: 'assistant_message' as const, messageId: 'historical-answer', text: 'Past answer', time: time + 1, final: true, state: 'final' as const }
  ];
}
function postHistory(conversationId: string, headers = slotA, events: unknown[] = history()) {
  return request('/events', { provider: 'gemini', conversationId, events }, headers);
}
async function importAndDelete(conversationId: string) {
  const first = await postHistory(conversationId);
  expect(first.status).toBe(200);
  expect(first.body.sessionId).toBeTruthy();
  const id = first.body.sessionId as string;
  expect((await store.getSession(id))?.geminiConversationSlots).toEqual({ [conversationId]: 'pro' });
  const deleted = await handlers.get('sessions:delete')!(null, { id });
  expect(deleted.ok, deleted.error).toBe(true);
  expect(await store.getSession(id)).toBeNull();
  return id;
}

it('explicit local Remove suppresses passive history through authenticated HTTP reservation, including after restart', async () => {
  const conversationId = routeId();
  await importAndDelete(conversationId);
  // Simulate a new page reporting its old transcript after the local removal.
  const passive = await postHistory(conversationId);
  expect(passive).toMatchObject({ status: 200, body: { sessionId: null, stored: 0 } });
  const activity = await request(`/activity?conversationId=${conversationId}&visible=1&generating=1`, {}, slotA);
  expect(activity).toMatchObject({ status: 200, body: { sessionId: null, entries: [], geminiTranscriptAnchors: [], goal: { enabled: false, draft: null }, revivals: [] } });
  expect((await request(`/activity?conversationId=${conversationId}`, {}, slotB)).status).toBe(403);
  expect(await store.findSessionByConversation(conversationId)).toBeNull();
  recorder.resetRecorderForTests(); store.resetSessionStoreForTests(); store.initSessionStore(root);
  const again = await postHistory(conversationId);
  expect(again).toMatchObject({ status: 200, body: { sessionId: null, stored: 0 } });
  expect(await store.findSessionByConversation(conversationId)).toBeNull();
  expect((await postHistory(conversationId, slotB)).status).toBe(403);
  expect(await store.findSessionByConversation(conversationId)).toBeNull();
  const unrelated = routeId();
  expect((await postHistory(unrelated, slotB)).body.sessionId).toBeTruthy();
  expect((await store.findSessionByConversation(unrelated))?.geminiConversationSlots).toEqual({ [unrelated]: 'slot-rc10history02' });
});

it('does not permit recorder or direct slot reservation to mint deleted history', async () => {
  const conversationId = routeId();
  await importAndDelete(conversationId);
  const direct = await recorder.recordChatObservations(conversationId, history(), null, 'gemini');
  expect(direct).toMatchObject({ sessionId: null, stored: 0 });
  expect((await store.reserveDurableGeminiConversationSlot(conversationId, 'pro', { allowCreateReservation: true })).ok).toBe(false);
  expect(await store.findSessionByConversation(conversationId)).toBeNull();
});

it('preserves normal browser Close/reopen and unrelated external Gemini imports', async () => {
  const conversationId = routeId();
  const initial = await postHistory(conversationId);
  expect(initial.status).toBe(200);
  const id = initial.body.sessionId;
  await store.endSession(id, true, conversationId);
  recorder.resetRecorderForTests();
  expect((await postHistory(conversationId)).body.sessionId).toBe(id);
  expect((await store.getSession(id))?.endedAt).toBeNull();
  expect((await postHistory(routeId())).body.sessionId).toBeTruthy();
});

it('does not interpret an old authored receipt or MCP echo as a new intent', async () => {
  const conversationId = routeId();
  await importAndDelete(conversationId);
  const delayed = await postHistory(conversationId, slotA, [{ ...history()[0], authoredNow: true }]);
  expect(delayed).toMatchObject({ status: 200, body: { sessionId: null, stored: 0 } });
  const echo = await postHistory(conversationId, slotA, [{ kind: 'user_message', messageId: 'mcp-result', text: 'result', authoredNow: true, mcpResult: true, time: Date.now() }]);
  expect(echo).toMatchObject({ status: 200, body: { sessionId: null, stored: 0 } });
  expect(await store.findSessionByConversation(conversationId)).toBeNull();
});

it('suppresses admissions while the explicitly removed directory is still on disk', async () => {
  const conversationId = routeId();
  const initial = await postHistory(conversationId);
  const id = initial.body.sessionId as string;
  expect(initial.status).toBe(200);
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const remove = fs.rm.bind(fs);
  const hold = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
    if (target === path.join(root, 'sessions', id)) { enter(); await gate; }
    return remove(target, options);
  });
  const deleting = handlers.get('sessions:delete')!(null, { id });
  try {
    await entered;
    expect((await fs.stat(path.join(root, 'sessions', id))).isDirectory()).toBe(true);
    expect(await postHistory(conversationId)).toMatchObject({ status: 200, body: { sessionId: null, stored: 0 } });
    expect(await recorder.recordChatObservations(conversationId, history(), null, 'gemini')).toMatchObject({ sessionId: null, stored: 0 });
    expect((await store.reserveDurableGeminiConversationSlot(conversationId, 'pro')).ok).toBe(false);
  } finally {
    release(); await deleting; hold.mockRestore();
  }
  expect(await deleting).toMatchObject({ ok: true });
  expect(await store.getSession(id)).toBeNull();
  expect(await store.findSessionByConversation(conversationId)).toBeNull();
});

it('retires the exact known Gemini lineage across account slots, leaving unrelated owners and chat providers intact', async () => {
  const from = routeId(), to = routeId();
  const first = await postHistory(from);
  const id = first.body.sessionId as string;
  expect(await store.rebindSession(id, from, to, 'handoff-rc10-history')).toBe(true);
  const bound = await store.reserveDurableGeminiConversationSlot(to, 'slot-rc10history02', {
    sessionId: id, committedResumeDestination: true, allowCreateReservation: false
  });
  expect(bound).toMatchObject({ ok: true, sessionId: id });
  recorder.resetRecorderForTests();
  expect((await postHistory(to, slotB)).body.sessionId).toBe(id);
  expect((await postHistory(from, slotB)).status).toBe(403);
  expect(await handlers.get('sessions:delete')!(null, { id })).toMatchObject({ ok: true });
  expect(await postHistory(from, slotA)).toMatchObject({ status: 200, body: { sessionId: null, stored: 0 } });
  expect(await postHistory(to, slotB)).toMatchObject({ status: 200, body: { sessionId: null, stored: 0 } });
  expect((await postHistory(from, slotB)).status).toBe(403);
  expect((await postHistory(to, slotA)).status).toBe(403);
  expect((await request('/events', { provider: 'chatgpt', conversationId: from, events: history() })).status).toBe(409);
  const unrelated = await store.createSession({ provider: 'gemini', conversationId: routeId() });
  expect(await store.rebindSession(unrelated.id, unrelated.conversationId, to, 'handoff-denied-destination')).toBe(false);
  expect(await store.getSession(unrelated.id)).toMatchObject({ conversationId: unrelated.conversationId });
  const chatgpt = randomUUID();
  const gpt = await recorder.recordChatObservations(chatgpt, history());
  expect(await handlers.get('sessions:delete')!(null, { id: gpt.sessionId })).toMatchObject({ ok: true });
  const reopened = await recorder.recordChatObservations(chatgpt, history());
  expect(reopened.sessionId).toBeTruthy();
  expect(reopened.sessionId).not.toBe(gpt.sessionId);
});

it('keeps the session and its passive import alive when the deletion intent cannot be written', async () => {
  const conversationId = routeId();
  const initial = await postHistory(conversationId);
  const id = initial.body.sessionId as string;
  const rename = fs.rename.bind(fs);
  const refuse = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (String(to).includes(`${path.sep}.deleted-gemini${path.sep}`)) throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
    return rename(from, to);
  });
  try {
    expect(await handlers.get('sessions:delete')!(null, { id })).toMatchObject({ ok: false });
  } finally { refuse.mockRestore(); }
  expect(await store.getSession(id)).not.toBeNull();
  expect((await postHistory(conversationId)).body.sessionId).toBe(id);
});

it('RC10: witnessed authorship remains durable after a sparse transcript replay', async () => {
  const conversationId = routeId();
  const row = { kind: 'user_message' as const, messageId: 'user:literal-frame', text: 'Literal technical text', time: Date.now() };
  const initial = await postHistory(conversationId, slotA, [row]);
  expect(initial.status).toBe(200);
  const id = initial.body.sessionId as string;
  expect(id).toBeTruthy();
  await postHistory(conversationId, slotA, [{ ...row, authoredNow: true }]);
  recorder.resetRecorderForTests();
  await postHistory(conversationId, slotA, [row]);
  const events = await store.readEvents(id, { kinds: ['user_message'] });
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ messageId: row.messageId, observedAuthored: true });
});

it('RC10: authenticated browser copy admits only the original Gemini account and one authorized receipt', async () => {
  const conversationId = routeId();
  const initial = await postHistory(conversationId);
  const sessionId = initial.body.sessionId as string;
  expect(sessionId).toBeTruthy();
  const messageId = 'historical-question';
  await store.upsertMessageEvent(sessionId, { kind: 'user_message', source: 'app', time: Date.now() - 10000,
    conversationId, messageId, inputId: randomUUID(), inputDelivery: 'confirmed', authoredText: 'Past question',
    message: { text: 'Past question', chars: 13, truncated: false } });
  const input = await import('../src/main/session/input.js');
  const id = randomUUID();
  await input.enqueueInput({ id, sessionId, provider: 'gemini', text: 'Revised question', mode: 'auto',
    dueAt: Date.now(), model: null, reasoningEffort: null, geminiEditCopy: { conversationId, messageId } });
  const owner = '83:rc10-copy-doc:0';
  const claim = { id, owner, conversationId, requiresAuthorization: true, provider: 'gemini',
    source: { tab: 83, documentId: 'rc10-copy-doc', navigationEpoch: 0 } };
  expect((await request('/input/claim', claim, slotB)).body.input).toBeNull();
  expect((await request('/input/claim', claim, slotA)).body.input).toMatchObject({ id, owner });
  const ack = { ...claim, messageId: 'user:rc10-real-new' };
  expect((await request('/input/ack', ack, slotA)).body.ok).toBe(false);
  expect((await request('/input/claim', { ...claim, authorize: true }, slotA)).body.ok).toBe(true);
  expect((await request('/input/claim', { ...claim, authorize: true }, slotA)).body.ok).toBe(false);
  expect((await request('/input/ack', { ...ack, messageId: `input:${id}` }, slotA)).body.ok).toBe(false);
  expect((await request('/input/ack', ack, slotB)).status).toBe(403);
  expect((await request('/input/ack', ack, slotA)).body.ok).toBe(true);
  expect((await request('/input/ack', ack, slotA)).body.ok).toBe(true);
  const questions = await store.readEvents(sessionId, { kinds: ['user_message'] });
  expect(questions).toHaveLength(2);
  expect(questions[0]).toMatchObject({ messageId, authoredText: 'Past question' });
  expect(questions[1]).toMatchObject({ messageId: ack.messageId, conversationId, authoredText: 'Revised question', inputDelivery: 'confirmed' });
});

it.each([true, false])('RC11: exact opening alias survives the observation/ACK order and restart (observed first: %s)', async observedFirst => {
  const input = await import('../src/main/session/input.js');
  const id = randomUUID(), conversationId = routeId();
  const text = 'Check the exact receipt.';
  const queued = await input.enqueueInput({ id, sessionId: null, provider: 'gemini', text,
    mode: 'auto', dueAt: Date.now(), model: null, reasoningEffort: null });
  const sessionId = queued.sessionId!;
  const source = { tab: 91, documentId: 'rc11-provenance-doc', navigationEpoch: 0 };
  const owner = '91:rc11-provenance-doc:0';
  const claim = { id, owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source };
  const claimed = (await request('/input/claim', claim, slotA)).body.input;
  expect(claimed).toMatchObject({ id, owner, opening: true });
  const aliasId = 'gemini-turn-proofkey-1:message', canonicalId = 'gemini-turn-proofkey-2:message';
  const ack = { ...claim, conversationId, source: { ...source, navigationEpoch: 1 }, messageId: canonicalId, geminiObservedAlias: aliasId };
  expect((await request('/input/ack', ack, slotA)).body.ok).not.toBe(true);
  expect((await request('/input/claim', { ...claim, authorize: true, source: { ...source, documentId: 'foreign' } }, slotA)).body.ok).toBe(false);
  expect((await request('/input/claim', { ...claim, authorize: true }, slotA)).body.ok).toBe(true);
  expect((await request('/input/ack', { ...ack, source: { ...ack.source, navigationEpoch: 3 } }, slotA)).body.ok).not.toBe(true);
  const wire = (claimed.text + '\n\n## Local CoS MCP tools (cos-mcp v1)\nAvailable tools (JSON):\n' +
    JSON.stringify([{ surface: 'core', name: 'read' }])).replace(/\n/g, '');
  const observed = { kind: 'user_message', messageId: aliasId, turnId: aliasId.slice(0, -8), text: wire, time: Date.now(), authoredNow: true };
  if (observedFirst) {
    expect(await input.bindBrowserInputProject(id, owner, conversationId)).toBe(true);
    expect((await postHistory(conversationId, slotA, [observed])).body.sessionId).toBe(sessionId);
  }
  expect((await request('/input/ack', ack, slotA)).body.ok).toBe(true);
  expect((await request('/input/ack', ack, slotA)).body.ok).toBe(true);
  expect((await request('/input/ack', { ...ack, geminiObservedAlias: 'gemini-turn-proofkey-3:message' }, slotA)).body.ok).not.toBe(true);
  if (!observedFirst) expect((await postHistory(conversationId, slotA, [observed])).body.sessionId).toBe(sessionId);
  const literal = { ...observed, messageId: 'gemini-turn-proofkey-4:message', turnId: 'gemini-turn-proofkey-4' };
  expect((await postHistory(conversationId, slotA, [{ ...observed, messageId: canonicalId, turnId: canonicalId.slice(0, -8), authoredNow: false }, literal])).body.sessionId).toBe(sessionId);
  recorder.resetRecorderForTests(); store.resetSessionStoreForTests(); store.initSessionStore(root);
  const summary = await store.getSession(sessionId);
  const rows = await store.readEvents(sessionId, { kinds: ['user_message'] });
  const canonical = rows.find(row => row.kind === 'user_message' && row.messageId === canonicalId);
  const alias = rows.find(row => row.kind === 'user_message' && row.messageId === aliasId);
  expect(canonical).toMatchObject({ inputId: id, authoredText: text, conversationId, geminiObservedAlias: aliasId, inputDelivery: 'confirmed' });
  expect(alias).toMatchObject({ observedAuthored: true, turnId: observed.turnId });
  expect(geminiTimelineEchoes(rows, summary)).toEqual(new Set([alias!.seq]));
  expect(await handlers.get('sessions:delete')!(null, { id: sessionId })).toMatchObject({ ok: true });
  expect((await request('/input/ack', ack, slotA)).body.ok).not.toBe(true);
  expect(await store.getSession(sessionId)).toBeNull();
});

it('RC11: native Gemini Edit cannot be queued as an ordinary Send', async () => {
  const input = await import('../src/main/session/input.js');
  const conversationId = routeId(), messageId = randomUUID();
  const initial = await postHistory(conversationId, slotA, [{ ...history()[0], messageId }]);
  await expect(input.enqueueInput({ id: randomUUID(), sessionId: initial.body.sessionId, provider: 'gemini', text: 'Edited',
    mode: 'auto', dueAt: Date.now(), model: null, reasoningEffort: null, edit: { messageId } })).rejects.toThrow(/Gemini.*edit/i);
});

it('RC11: incompatible optional opening alias does not stall the exact canonical receipt', async () => {
  const input = await import('../src/main/session/input.js');
  const id = randomUUID(), conversationId = routeId(), text = 'Check canonical only.';
  const queued = await input.enqueueInput({ id, sessionId: null, provider: 'gemini', text,
    mode: 'auto', dueAt: Date.now(), model: null, reasoningEffort: null });
  const owner = '93:rc11-alias-conflict:0', source = { tab: 93, documentId: 'rc11-alias-conflict', navigationEpoch: 0 };
  const claim = { id, owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source };
  expect((await request('/input/claim', claim, slotA)).body.input).toMatchObject({ id, owner });
  expect((await request('/input/claim', { ...claim, authorize: true }, slotA)).body.ok).toBe(true);
  expect(await input.bindBrowserInputProject(id, owner, conversationId)).toBe(true);
  const aliasId = 'gemini-turn-conflict-1:message', canonicalId = 'gemini-turn-conflict-2:message';
  await postHistory(conversationId, slotA, [{ kind: 'user_message', messageId: aliasId,
    text: 'Different native question', time: Date.now(), authoredNow: true }]);
  const ack = { ...claim, conversationId, source: { ...source, navigationEpoch: 1 }, messageId: canonicalId, geminiObservedAlias: aliasId };
  expect((await request('/input/ack', ack, slotA)).body.ok).toBe(true);
  expect((await request('/input/ack', ack, slotA)).body.ok).toBe(true);
  const rows = await store.readEvents(queued.sessionId!, { kinds: ['user_message'] });
  const canonical = rows.find(row => row.kind === 'user_message' && row.messageId === canonicalId);
  expect(canonical).toMatchObject({ inputDelivery: 'confirmed', inputId: id, authoredText: text });
  expect(canonical).not.toHaveProperty('geminiObservedAlias');
  expect(rows.find(row => row.kind === 'user_message' && row.messageId === aliasId)).toMatchObject({ message: { text: 'Different native question' } });
});

it.each([false, true])('RC11: authenticated native Edit commits exactly one replacement and preserves the previous answer (observed first: %s)', async observedFirst => {
  const input = await import('../src/main/session/input.js');
  const conversationId = routeId(), id = randomUUID();
  const oldTurn = 'gemini-turn-oldnative-14', oldId = oldTurn + ':message';
  const oldAnswer = 'gemini-turn-oldnative-15:message';
  const newTurn = 'gemini-turn-newnative-2', newId = newTurn + ':message';
  const newAnswer = 'gemini-turn-newnative-3:message';
  const oldLocalTurn = 'g-rc11-old-local', newLocalTurn = 'g-rc11-new-local';
  const time = Date.now() - 20_000;
  const initial = await postHistory(conversationId, slotA, [
    { kind: 'user_message', messageId: oldId, turnId: oldTurn, text: '19 x 25', time, authoredNow: true },
    { kind: 'turn_start', turnId: oldLocalTurn, time: time + 1 },
    { kind: 'assistant_message', messageId: oldAnswer, turnId: oldLocalTurn, text: '475', time: time + 2, final: true, state: 'final' },
    { kind: 'turn_end', turnId: oldLocalTurn, time: time + 3, outcome: 'completed' }
  ]);
  const sessionId = initial.body.sessionId as string;
  expect((await store.getSession(sessionId))?.timelineTurns?.[oldLocalTurn]).toMatchObject({ questionId: oldId });
  const edit = { provider: 'gemini' as const, messageId: oldId, conversationId, previousAssistantId: oldAnswer };
  const args = { id, sessionId, provider: 'gemini' as const, text: '19 x 26', mode: 'auto' as const, dueAt: Date.now(), model: null, reasoningEffort: null, edit };
  await expect(input.enqueueInput({ ...args, edit: { ...edit, previousAssistantId: newAnswer } })).rejects.toThrow();
  await expect(input.enqueueInput({ ...args, delivery: 'tool' })).rejects.toThrow();
  await expect(input.enqueueInput(args)).resolves.toMatchObject({ id, edit, transportIntent: 'browser' });
  const owner = '92:rc11-edit-doc:0', source = { tab: 92, documentId: 'rc11-edit-doc', navigationEpoch: 0 };
  const claim = { id, owner, conversationId, requiresAuthorization: true, provider: 'gemini', source };
  const geminiEditReceipt = { replaces: oldId, previousAssistantId: oldAnswer, assistantMessageId: newAnswer, turnId: newTurn };
  const ack = { ...claim, messageId: newId, geminiEditReceipt };
  expect((await request('/input/claim', claim, slotB)).body.input).toBeNull();
  expect((await request('/input/claim', claim, slotA)).body.input).toMatchObject({ id, edit, owner });
  expect((await request('/input/ack', ack, slotA)).body.ok).not.toBe(true);
  expect((await request('/input/claim', { ...claim, authorize: true, source: { ...source, navigationEpoch: 1 } }, slotA)).body.ok).toBe(false);
  expect((await request('/input/claim', { ...claim, authorize: true }, slotA)).body.ok).toBe(true);
  expect((await request('/input/claim', { ...claim, authorize: true }, slotA)).body.ok).toBe(false);
  expect((await request('/input/ack', { ...ack, geminiEditReceipt: undefined }, slotA)).body.ok).not.toBe(true);
  expect((await request('/input/ack', { ...ack, source: { ...source, navigationEpoch: 1 } }, slotA)).body.ok).not.toBe(true);
  expect((await request('/input/ack', { ...ack, geminiEditReceipt: { ...geminiEditReceipt, previousAssistantId: newAnswer } }, slotA)).body.ok).not.toBe(true);
  if (observedFirst) {
    expect((await request('/input/fail', { ...claim, error: 'Native receipt unconfirmed' }, slotA)).body.ok).toBe(true);
    await expect(input.enqueueInput({ ...args, id: randomUUID() })).rejects.toThrow(/unconfirmed/);
    expect((await request('/input/claim', claim, slotA)).body.input).toBeNull();
  }
  const observeReplacement = async () => {
    const now = Date.now();
    await postHistory(conversationId, slotA, [
      { kind: 'user_message', messageId: newId, turnId: newTurn, text: '19 x 26', time: now, authoredNow: true },
      { kind: 'turn_start', turnId: newLocalTurn, time: now + 1 },
      { kind: 'assistant_message', messageId: newAnswer, turnId: newLocalTurn, text: '494', time: now + 2, final: true, state: 'final' },
      { kind: 'turn_end', turnId: newLocalTurn, time: now + 3, outcome: 'completed' }
    ]);
  };
  if (observedFirst) await observeReplacement();
  expect((await request('/input/ack', ack, slotA)).body.ok).toBe(true);
  expect((await request('/input/ack', ack, slotA)).body.ok).toBe(true);
  expect((await request('/input/ack', { ...ack, geminiEditReceipt: { ...geminiEditReceipt, assistantMessageId: 'gemini-turn-newnative-4:message' } }, slotA)).body.ok).not.toBe(true);
  if (!observedFirst) await observeReplacement();
  await flushDurable(); input.resetInputForTests(); recorder.resetRecorderForTests(); store.resetSessionStoreForTests(); store.initSessionStore(root);
  const rows = await store.readEvents(sessionId, { kinds: ['user_message', 'assistant_message'] });
  expect(rows.filter(row => row.kind === 'user_message')).toHaveLength(2);
  expect(rows.find(row => row.kind === 'user_message' && row.messageId === newId)).toMatchObject({
    messageId: newId, turnId: newTurn, replaces: oldId, replacesConfirmed: true, geminiEditReceipt, inputDelivery: 'confirmed'
  });
  expect(rows.find(row => row.kind === 'assistant_message' && row.messageId === oldAnswer)).toMatchObject({ message: { text: '475' }, final: true });
  expect(rows.find(row => row.kind === 'assistant_message' && row.messageId === newAnswer)).toMatchObject({ message: { text: '494' }, final: true });
  expect((await request('/input/ack', ack, slotA)).body.ok).toBe(true);
  await expect(input.enqueueInput({ ...args, id: randomUUID() })).rejects.toThrow();
});

it.each([{ cut: 0, observedFirst: false }, { cut: 2, observedFirst: true }, { cut: 4, observedFirst: false }])('RC12: historical native Edit commits an exact branch and preserves the old suffix ($cut, observed first: $observedFirst)', async ({ cut, observedFirst }) => {
  const input = await import('../src/main/session/input.js');
  const { geminiActiveBranchRows } = await import('../src/shared/gemini-native-edit.js');
  const conversationId = routeId(), id = randomUUID();
  const keys = Array.from({ length: 6 }, (_, i) => `gemini-turn-rc12historical-${i + 1}:message`);
  const target = keys[cut]!, oldAnswer = keys[cut + 1]!;
  const newId = 'gemini-turn-rc12new-1:message', newAnswer = 'gemini-turn-rc12new-2:message';
  const t = Date.now() - 30_000;
  const observations = keys.flatMap<Record<string, unknown>>((key, i) => i % 2 === 0 ? [
    { kind: 'user_message', messageId: key, turnId: key.slice(0, -8), text: `Question ${i}`, time: t + i * 4, authoredNow: true },
    { kind: 'turn_start', turnId: `g-rc12-${i}`, time: t + i * 4 + 1 }
  ] : [
    { kind: 'assistant_message', messageId: key, turnId: `g-rc12-${i - 1}`, text: `Answer ${i}`, time: t + i * 4, state: 'final', final: true },
    { kind: 'turn_end', turnId: `g-rc12-${i - 1}`, time: t + i * 4 + 1, outcome: 'completed' }
  ]);
  const initial = await postHistory(conversationId, slotA, observations);
  const sessionId = initial.body.sessionId as string;
  const edit = { provider: 'gemini' as const, conversationId, messageId: target, previousAssistantId: oldAnswer, branchPath: keys };
  const args = { id, sessionId, provider: 'gemini' as const, text: 'Revised question', mode: 'auto' as const, dueAt: Date.now(), model: null, reasoningEffort: null, edit };
  await expect(input.enqueueInput({ ...args, edit: { ...edit, branchPath: [...keys].reverse() } })).rejects.toThrow();
  await expect(input.enqueueInput(args)).resolves.toMatchObject({ id, edit, transportIntent: 'browser' });
  const source = { tab: 94, documentId: 'rc12-history-edit', navigationEpoch: 0 };
  const claim = { id, owner: '94:rc12-history-edit:0', conversationId, provider: 'gemini', source, requiresAuthorization: true };
  expect((await request('/input/claim', claim, slotA)).body.input).toMatchObject({ edit });
  expect((await request('/input/claim', { ...claim, authorize: true }, slotA)).body.ok).toBe(true);
  const receipt = { replaces: target, previousAssistantId: oldAnswer, assistantMessageId: newAnswer, turnId: newId.slice(0, -8), branchPath: keys };
  const ack = { ...claim, messageId: newId, geminiEditReceipt: receipt };
  expect((await request('/input/ack', { ...ack, geminiEditReceipt: { ...receipt, branchPath: keys.slice(0, -2) } }, slotA)).body.ok).not.toBe(true);
  if (observedFirst) {
    expect((await request('/input/fail', { ...claim, error: 'Native Edit receipt unconfirmed' }, slotA)).body.ok).toBe(true);
    await expect(input.enqueueInput({ ...args, id: randomUUID(), edit: undefined })).rejects.toThrow(/unconfirmed branch/);
    await expect(input.enqueueInput({ ...args, id: randomUUID(), edit: { ...edit, messageId: keys[0]!, previousAssistantId: keys[1]! } })).rejects.toThrow(/unconfirmed branch/);
    expect((await request('/input/claim', claim, slotA)).body.input).toBeNull();
  }
  const observeReplacement = () => {
    const now = Date.now();
    return postHistory(conversationId, slotA, [
    { kind: 'user_message', messageId: newId, turnId: newId.slice(0, -8), text: args.text, time: now, authoredNow: true },
    { kind: 'turn_start', turnId: 'g-rc12-new', time: now + 1 },
    { kind: 'assistant_message', messageId: newAnswer, turnId: 'g-rc12-new', text: 'New answer', time: now + 2, final: true, state: 'final' },
    { kind: 'turn_end', turnId: 'g-rc12-new', time: now + 3, outcome: 'completed' }
    ]);
  };
  if (observedFirst) await observeReplacement();
  expect((await request('/input/ack', ack, slotA)).body).toMatchObject({ ok: true });
  expect((await request('/input/ack', ack, slotA)).body).toMatchObject({ ok: true });
  expect((await request('/input/ack', { ...ack, geminiEditReceipt: { ...receipt, assistantMessageId: 'gemini-turn-rc12new-4:message' } }, slotA)).body.ok).not.toBe(true);
  if (!observedFirst) await observeReplacement();
  const branchPath = [...keys.slice(0, cut), newId, newAnswer];
  const activePath = async () => geminiActiveBranchRows(await store.readEvents(sessionId, { kinds: ['user_message', 'assistant_message'] }), await store.getSession(sessionId))?.map(row => row.nativeId);
  expect(await activePath()).toEqual(branchPath);
  expect(await store.readCompletedFinal(sessionId, conversationId, `g-rc12-${cut}`)).toBeNull();
  expect(await store.readCompletedFinal(sessionId, conversationId)).toMatchObject({ messageId: newAnswer, text: 'New answer' });
  expect(await input.inputBeforeGoal(sessionId, `g-rc12-${cut}`)).toBe('queued');
  const { buildLocalHistoryBrief } = await import('../src/main/session/local-handoff.js');
  await expect(buildLocalHistoryBrief(sessionId, { includeGitStatus: false })).rejects.toThrow(/branch history/);
  await postHistory(conversationId, slotA, [
    { kind: 'user_message', messageId: target, turnId: target.slice(0, -8), text: 'stale branch mutation', time: Date.now(), authoredNow: true },
    { kind: 'turn_start', turnId: `g-rc12-${cut}`, time: Date.now() },
    { kind: 'assistant_message', messageId: oldAnswer, turnId: `g-rc12-${cut}`, text: 'stale old final', time: Date.now(), final: true, state: 'final' },
    { kind: 'turn_end', turnId: `g-rc12-${cut}`, time: Date.now(), outcome: 'completed' }
  ]);
  await flushDurable(); input.resetInputForTests(); recorder.resetRecorderForTests(); store.resetSessionStoreForTests(); store.initSessionStore(root);
  const rows = await store.readEvents(sessionId, { kinds: ['user_message', 'assistant_message'] });
  expect(rows).toEqual(expect.arrayContaining(keys.map(messageId => expect.objectContaining({ messageId }))));
  expect(rows.find(row => 'messageId' in row && row.messageId === newId)).toMatchObject({ inputId: id, geminiEditReceipt: receipt, replacesConfirmed: true });
  expect(rows.find(row => 'messageId' in row && row.messageId === target)).toMatchObject({ message: { text: `Question ${cut}` } });
  expect(rows.find(row => 'messageId' in row && row.messageId === oldAnswer)).toMatchObject({ message: { text: `Answer ${cut + 1}` } });
  expect(await activePath()).toEqual(branchPath);
});

it('RC12: first framed opening edits only its verified native alias and preserves both old identities', async () => {
  const input = await import('../src/main/session/input.js');
  const { geminiActiveBranchRows, geminiNativeEditForQuestion } = await import('../src/shared/gemini-native-edit.js');
  const openingId = randomUUID(), conversationId = routeId(), text = 'First authored task';
  const queued = await input.enqueueInput({ id: openingId, sessionId: null, provider: 'gemini', text,
    mode: 'auto', dueAt: Date.now(), model: null, reasoningEffort: null });
  const sessionId = queued.sessionId!;
  const source = { tab: 95, documentId: 'rc12-framed-alias', navigationEpoch: 0 };
  const claim = { id: openingId, owner: '95:rc12-framed-alias:0', conversationId: null, provider: 'gemini', source, requiresAuthorization: true };
  const opened = (await request('/input/claim', claim, slotA)).body.input;
  expect(opened).toMatchObject({ id: openingId, opening: true });
  expect((await request('/input/claim', { ...claim, authorize: true }, slotA)).body.ok).toBe(true);
  expect(await input.bindBrowserInputProject(openingId, claim.owner, conversationId)).toBe(true);
  const aliasId = 'gemini-turn-rc12framed-1:message', canonicalId = 'gemini-turn-rc12framed-2:message';
  const answerId = 'gemini-turn-rc12framed-3:message';
  const wire = (opened.text + '\n\n## Local GemForge MCP tools (cos-mcp v1)\nAvailable tools (JSON):\n' +
    JSON.stringify([{ surface: 'core', name: 'read' }])).replace(/\n/g, '');
  await postHistory(conversationId, slotA, [{ kind: 'user_message', messageId: aliasId, turnId: aliasId.slice(0, -8), text: wire, time: Date.now(), authoredNow: true }]);
  const boundSource = { ...source, navigationEpoch: 1 };
  expect((await request('/input/ack', { ...claim, conversationId, source: boundSource, messageId: canonicalId, geminiObservedAlias: aliasId }, slotA)).body.ok).toBe(true);
  const t = Date.now();
  // Observe the active turn separately so the existing activity grant binds to
  // its exact turn before completion, as it would during a streamed answer.
  await postHistory(conversationId, slotA, [
    { kind: 'turn_start', turnId: 'g-rc12-framed-answer', time: t }
  ]);
  await postHistory(conversationId, slotA, [
    { kind: 'assistant_message', messageId: answerId, turnId: 'g-rc12-framed-answer', text: 'First answer', time: t + 1, final: true, state: 'final' },
    { kind: 'turn_end', turnId: 'g-rc12-framed-answer', time: t + 2, outcome: 'completed' }
  ]);
  const before = await store.readEvents(sessionId, { kinds: ['user_message', 'assistant_message'] });
  const summary = await store.getSession(sessionId);
  const edit = geminiNativeEditForQuestion(before, summary, canonicalId);
  const diagnostics = JSON.stringify({ rows: before.map(row => row.kind === 'user_message' ? { id: row.messageId, turn: row.turnId, alias: row.geminiObservedAlias, observed: row.observedAuthored, input: row.inputId, authored: row.authoredText, text: row.message.text.slice(0, 90) } : row.kind === 'assistant_message' ? { id: row.messageId, turn: row.turnId, final: row.final } : row.kind), turns: summary?.timelineTurns, active: summary?.activeTurnId, last: summary?.lastTurnOutcome, echoes: [...geminiTimelineEchoes(before, summary)], path: geminiActiveBranchRows(before, summary)?.map(row => row.nativeId) });
  expect(edit, diagnostics).toMatchObject({ messageId: canonicalId, nativeMessageId: aliasId, previousAssistantId: answerId, branchPath: [aliasId, answerId] });
  expect(await input.sessionInputPolicy(sessionId)).toMatchObject({ browserAllowed: true });
  const args = { id: randomUUID(), sessionId, provider: 'gemini' as const, text: 'Revised authored task', mode: 'auto' as const, dueAt: Date.now(), model: null, reasoningEffort: null, edit: edit! };
  await expect(input.enqueueInput({ ...args, edit: { ...edit!, nativeMessageId: 'gemini-turn-rc12framed-9:message' } })).rejects.toThrow();
  await input.enqueueInput(args);
  const editClaim = { id: args.id, owner: '95:rc12-framed-alias:1', conversationId, provider: 'gemini', source: boundSource, requiresAuthorization: true };
  expect((await request('/input/claim', editClaim, slotA)).body.input).toMatchObject({ edit, text: args.text });
  expect((await request('/input/claim', { ...editClaim, authorize: true }, slotA)).body.ok).toBe(true);
  const newId = 'gemini-turn-rc12framednew-1:message';
  const receipt = { replaces: canonicalId, nativeMessageId: aliasId, previousAssistantId: answerId,
    assistantMessageId: 'gemini-turn-rc12framednew-2:message', turnId: newId.slice(0, -8), branchPath: [aliasId, answerId] };
  const ack = { ...editClaim, messageId: newId, geminiEditReceipt: receipt };
  expect((await request('/input/ack', { ...ack, geminiEditReceipt: { ...receipt, nativeMessageId: undefined } }, slotA)).body.ok).not.toBe(true);
  expect((await request('/input/ack', ack, slotA)).body).toEqual({ ok: true });
  const rows = await store.readEvents(sessionId, { kinds: ['user_message', 'assistant_message'] });
  expect(rows.find(row => 'messageId' in row && row.messageId === canonicalId)).toMatchObject({ inputId: openingId, authoredText: text, geminiObservedAlias: aliasId });
  expect(rows.find(row => 'messageId' in row && row.messageId === aliasId)).toMatchObject({ message: { text: wire } });
  expect(rows.find(row => 'messageId' in row && row.messageId === newId)).toMatchObject({ inputId: args.id, authoredText: args.text, geminiEditReceipt: receipt });
});

it.each([false, true])('RC11/12: native Edit authority retires the previous Prime MCP lease before Update (historical V2: %s)', async historical => {
  const input = await import('../src/main/session/input.js');
  const { getConfig } = await import('../src/main/config.js');
  const { startMcpServer } = await import('../src/main/mcp/server.js');
  const { publishBridgeMcpEndpoint } = await import('../src/main/mcp/bridge-endpoint.js');
  const workspace = path.join(root, 'rc11-native-edit-lease-workspace');
  await fs.mkdir(workspace, { recursive: true });
  await fs.writeFile(path.join(workspace, 'proof.txt'), 'RC11-OLD-LEASE-SINK');
  const cfg = getConfig();
  await saveConfig({ ...cfg, readOnly: false, capabilities: { ...cfg.capabilities, read: true, create: true } });
  const endpoint = await startMcpServer(() => ({
    roots: [{ name: 'workspace', path: workspace }], caps: { ...getConfig().capabilities },
    readOnly: false, sessionTools: true, agentTools: false
  }));
  publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication);
  try {
    const conversationId = routeId();
    const prefixQ = 'gemini-turn-rc12leaseprefix-1:message', prefixA = 'gemini-turn-rc12leaseprefix-2:message';
    const prefixTime = Date.now() - 30_000;
    const initial = await postHistory(conversationId, slotA, historical ? [
      { kind: 'user_message', messageId: prefixQ, turnId: prefixQ.slice(0, -8), text: 'Earlier task', time: prefixTime, authoredNow: true },
      { kind: 'turn_start', turnId: 'g-rc12-lease-prefix', time: prefixTime + 1 },
      { kind: 'assistant_message', messageId: prefixA, turnId: 'g-rc12-lease-prefix', text: 'Earlier answer', time: prefixTime + 2, final: true, state: 'final' },
      { kind: 'turn_end', turnId: 'g-rc12-lease-prefix', time: prefixTime + 3, outcome: 'completed' }
    ] : history());
    const sessionId = initial.body.sessionId as string;
    const oldInputId = randomUUID(), oldTurn = 'gemini-turn-oldlease-14', oldId = oldTurn + ':message';
    const oldAnswer = 'gemini-turn-oldlease-15:message', oldLocal = 'g-rc11-lease-old';
    const source = { tab: 94, documentId: 'rc11-edit-lease-doc', navigationEpoch: 0 };
    const owner = '94:rc11-edit-lease-doc:0';
    const common = { sessionId, provider: 'gemini' as const, mode: 'auto' as const, dueAt: Date.now(), model: null, reasoningEffort: null };
    await input.enqueueInput({ ...common, id: oldInputId, text: '19 x 25' });
    const oldClaim = { id: oldInputId, owner, conversationId, requiresAuthorization: true, provider: 'gemini', source };
    expect((await request('/input/claim', oldClaim, slotA)).body.input).toMatchObject({ id: oldInputId, owner });
    expect((await request('/input/claim', { ...oldClaim, authorize: true }, slotA)).body.ok).toBe(true);
    const oldAck = { ...oldClaim, messageId: oldId };
    expect((await request('/input/ack', oldAck, slotA)).body).toEqual({ ok: true, geminiPrime: true });
    const mcp = { conversationId, provider: 'gemini', agentCommandId: oldInputId, source, surface: 'core', name: 'read',
      arguments: { paths: ['/workspace/proof.txt'] } };
    const now = Date.now();
    await postHistory(conversationId, slotA, [
      { kind: 'user_message', messageId: oldId, turnId: oldTurn, text: '19 x 25', time: now, authoredNow: true },
      { kind: 'turn_start', turnId: oldLocal, time: now + 1 },
      { kind: 'assistant_message', messageId: oldAnswer, turnId: oldLocal, text: '475', time: now + 2, final: true, state: 'final' },
      { kind: 'turn_end', turnId: oldLocal, time: now + 3, outcome: 'completed' }
    ]);
    const id = randomUUID(), edit = { provider: 'gemini' as const, conversationId,
      messageId: historical ? prefixQ : oldId, previousAssistantId: historical ? prefixA : oldAnswer,
      ...(historical ? { branchPath: [prefixQ, prefixA, oldId, oldAnswer] } : {}) };
    expect((await input.sessionInputPolicy(sessionId)).browserAllowed).toBe(true);
    await input.enqueueInput({ ...common, id, text: '19 x 26', edit });
    const claim = { ...oldClaim, id };
    expect((await request('/input/claim', claim, slotA)).body.input).toMatchObject({ id, owner, edit });
    expect((await request('/input/claim', { ...claim, authorize: true }, slotA)).body.ok).toBe(true);
    // The grant itself, not the eventual edit ACK, is the durability boundary.
    const ledgerPath = path.join(root, 'state', 'mcp-bridge-calls.json');
    const ledger = JSON.parse(await fs.readFile(ledgerPath, 'utf8'));
    expect(ledger.retiredAuthorityWatermarks[`prime:${conversationId}`]).toMatchObject({
      conversationId, sessionId, retiredCommandIds: [oldInputId], retiredBeforeGenerationSeq: 2
    });
    // Fresh call ID must not reach the previous generation, even before the
    // native Update returns its new user/assistant IDs.
    const oldCallId = `rc11-old-lease-after-edit-${historical}`;
    const after = await request('/mcp-bridge/call', { ...mcp, callId: oldCallId }, slotA);
    expect(after.status).toBe(409);
    expect(after.body).toMatchObject({ error: 'invalid_gemini_document_lease', executed: false });
    expect(JSON.stringify(after.body)).not.toContain('RC11-OLD-LEASE-SINK');
    expect(JSON.parse(await fs.readFile(ledgerPath, 'utf8')).calls.some((call: {callId: string}) =>
      call.callId === oldCallId)).toBe(false);
    expect((await request('/input/ack', oldAck, slotA)).body.geminiPrime).not.toBe(true);
    const newTurn = 'gemini-turn-newlease-2', newId = newTurn + ':message', newAnswer = 'gemini-turn-newlease-3:message';
    const editAck = await request('/input/ack', { ...claim, messageId: newId, geminiEditReceipt: {
      replaces: edit.messageId, previousAssistantId: edit.previousAssistantId, assistantMessageId: newAnswer, turnId: newTurn,
      ...(edit.branchPath ? { branchPath: edit.branchPath } : {})
    } }, slotA);
    expect(editAck.body).toEqual({ ok: true });
    const t = Date.now();
    await postHistory(conversationId, slotA, [
      { kind: 'user_message', messageId: newId, turnId: newTurn, text: '19 x 26', time: t, authoredNow: true },
      { kind: 'turn_start', turnId: 'g-rc11-lease-revised', time: t + 1 },
      { kind: 'assistant_message', messageId: newAnswer, turnId: 'g-rc11-lease-revised', text: '494', time: t + 2, final: true, state: 'final' },
      { kind: 'turn_end', turnId: 'g-rc11-lease-revised', time: t + 3, outcome: 'completed' }
    ]);
    const nextId = randomUUID();
    await input.enqueueInput({ ...common, id: nextId, dueAt: Date.now(), text: 'Read the file.' });
    const nextClaim = { ...claim, id: nextId };
    expect((await request('/input/claim', nextClaim, slotA)).body.input).toMatchObject({ id: nextId });
    expect((await request('/input/claim', { ...nextClaim, authorize: true }, slotA)).body.ok).toBe(true);
    expect((await request('/input/ack', { ...nextClaim, messageId: 'gemini-turn-nextlease-4:message' }, slotA)).body).toEqual({ ok: true, geminiPrime: true });
    const fresh = await request('/mcp-bridge/call', { ...mcp, agentCommandId: nextId, callId: `rc11-new-lease-after-edit-${historical}` }, slotA);
    expect(fresh.status).toBe(200);
    expect(JSON.stringify(fresh.body)).toContain('RC11-OLD-LEASE-SINK');
  } finally {
    publishBridgeMcpEndpoint(null);
    await endpoint.stop();
    await saveConfig(cfg);
  }
});
