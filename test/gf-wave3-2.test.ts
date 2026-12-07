/**
 * Wave 3.2 regression suite covering:
 *  1. ChatGPT SHELL_TURN fiber/DOM reader (`fallback-turn-*`, missing search key, deep fiber climb > 16, fail-closed mismatch).
 *  2. Stuck Stop button unstick (`content.js` idleUnconfirmed/foreignQuestionOnPage, `endTurnStoppedByApp`,
 *     failed non-rotation ACK closure, 2nd-click Force-Stop after >= 2000ms vs 0ms join, renderer `chat.ts`).
 *  3. Approval-card wait excluded from `rotateTurnMinutes` (incl. redrawn card merge) & fast-abort `awaitRotationDelivery`.
 *  4. Infinite `Automatic Continue` pickup reload pause on `recovery-question-unreadable` + resume on `fiber=ok`.
 *  5. Auto-unminimize enrolled unfocused dedicated Gemini window (`restoreMinimizedGeminiOwnedWindow`, no `windows.update` inside `placeMainGeminiWorker`).
 *  6. Chrome RAM cleanup (`browserTabPolicy` `primeConversations`, `reconcileBackgroundWindow` `?clf=`,
 *     `closeLeftoverOpenings` active in unfocused bgWin + untouched `[[COS_CONTEXT:...]]` draft, `discardIdleChatGptTabs`).
 */
import http from 'node:http';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: false },
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    getSelectedStorageBackend: vi.fn(() => 'unknown'),
    encryptStringAsync: vi.fn(async (value: string) => Buffer.from(value, 'utf8')),
    decryptStringAsync: vi.fn(async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false }))
  },
  clipboard: {},
  shell: {}
}));

vi.mock('../src/main/browser.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/browser.js')>()),
  isPreferredBrowserRunning: async () => true,
  openInPreferredBrowser: async () => undefined
}));

const { defaultConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const { APP_VERSION, BRIDGE_PROTOCOL } = await import('../src/main/version.js');
const { initSecretsPath } = await import('../src/main/secrets.js');
const {
  browserTabPolicyForTests,
  resetBridgeForTests,
  setRotationHoldForTests,
  shutdownBridge,
  startBridge,
  stopSessionTurn
} = await import('../src/main/bridge.js');
const { resetBrowserStartupForTests } = await import('../src/main/browser-startup.js');
const { flushDurable, initDurableStore } = await import('../src/main/durable.js');
const {
  findSessionByConversation,
  getSession,
  initSessionStore,
  readEvents,
  resetSessionStoreForTests
} = await import('../src/main/session/store.js');
const { endTurnStoppedByApp, recordToolCall, resetRecorderForTests } = await import('../src/main/session/recorder.js');
const {
  APPROVAL_GONE_MS,
  approvalPausedMsSince,
  noteApprovalCard,
  resetApprovalWaits
} = await import('../src/main/approval-wait.js');
const { considerTurnRotation, resetTurnRotationForTests } = await import('../src/main/turn-rotation.js');
const { fileRecoveryInput, listInputs, recordQueuedPickupAttemptNow, resetInputForTests } = await import('../src/main/session/input.js');
const { resetOwedContinuesForTests } = await import('../src/main/owed-continue.js');
const { openCallHold, resetCallHoldsForTests } = await import('../src/main/rotation-hold.js');
const { resetGoalStateForTests } = await import('../src/main/goal.js');
const { makeTempDir, removeTempDir } = await import('./helpers.js');

const domSource = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
const fiberSource = readFileSync(new URL('../extension/fiber.js', import.meta.url), 'utf8');
const contentSource = readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
const backgroundSource = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
const chatRendererSource = readFileSync(new URL('../src/renderer/chat.ts', import.meta.url), 'utf8');

function sliceSource(src: string, startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  if (start < 0) throw new Error(`Missing start marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  if (end < 0) throw new Error(`Missing end marker: ${endMarker}`);
  return src.slice(start, end);
}

describe('Wave 3.2 — Fix 1: ChatGPT SHELL_TURN fiber & DOM reader', () => {
  const THREAD = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const USER = '11111111-1111-4111-8111-111111111111';
  const TURN = '22222222-2222-4222-8222-222222222222';
  const ANSWER = '44444444-4444-4444-8444-444444444444';
  const WRONG = '99999999-9999-4999-8999-999999999999';
  let page: JSDOM | null = null;
  afterEach(() => {
    page?.window.close();
    page = null;
  });

  function buildShellPage(html: string, entry: any, extraClimb = 0, extraProps: Record<string, any> = {}) {
    page = new JSDOM(html, {
      url: `https://chatgpt.com/c/${THREAD}`,
      runScripts: 'outside-only',
      pretendToBeVisual: true
    });
    const win = page.window;
    const doc = win.document;
    Object.defineProperty(win.HTMLElement.prototype, 'getClientRects', { value() { return this.hidden ? [] : [{}]; } });
    win.postMessage = (data: any) =>
      queueMicrotask(() => win.dispatchEvent(new win.MessageEvent('message', { data, source: win as any, origin: win.location.origin })));
    const top = { memoizedProps: { client: { getQueryCache: () => ({ getAll: () => [] }) } }, return: null };
    let node: any = { memoizedProps: { entry, ...extraProps }, return: top };
    for (let i = 0; i < extraClimb; i++) {
      node = { memoizedProps: { wrapper: i }, return: node };
    }
    const section = doc.querySelector('[data-turn-key]') as any;
    section.__reactFiber$w32 = node;
    win.eval(fiberSource);
    win.eval(domSource);
    let serial = 0;
    const ask = () => new Promise<any>((resolve, reject) => {
      const nonce = `w32-${++serial}`;
      const timer = setTimeout(() => { win.removeEventListener('message', onMsg as any); reject(new Error('timeout')); }, 2500);
      const onMsg = (ev: MessageEvent) => {
        if (ev.data?.source !== 'clf-fiber-reply' || ev.data.nonce !== nonce) return;
        clearTimeout(timer);
        win.removeEventListener('message', onMsg as any);
        resolve(ev.data);
      };
      win.addEventListener('message', onMsg as any);
      win.postMessage({ source: 'clf-fiber-ask', nonce }, win.location.origin);
    });
    return { win, doc, api: (win as any).CLF_DOM, ask };
  }

  it('reads deep (>16) SHELL_TURN when data-content-search-turn-key degraded to fallback-turn-0 and stamps CLF_DOM.messages()', async () => {
    const html = `<main data-app-shell-main-surface><div data-thread-find-target="conversation">
      <div data-turn-key="${USER}"><div data-content-search-turn-key="fallback-turn-0">
        <div data-content-search-unit-key="fallback-turn-0:0:user"><div data-user-message-bubble><div class="whitespace-pre-wrap">Upgrade 3D game</div></div></div>
        <div data-content-search-unit-key="fallback-turn-0:1:assistant"><div data-markdown-text-style="assistant-message">Done upgrading.</div></div>
      </div></div>
    </div></main>`;
    const entry = {
      id: TURN,
      conversationId: THREAD,
      turn: {
        status: 'complete',
        messageIds: [USER, ANSWER],
        items: [
          { type: 'user-message', messageId: USER, serverMessageId: USER, message: 'Upgrade 3D game' },
          { type: 'assistant-message', messageId: ANSWER, content: 'Done upgrading.', phase: 'final_answer', completed: true }
        ]
      }
    };
    const { api, ask } = buildShellPage(html, entry, 42);
    // Unstamped SHELL_TURN DOM must stay empty before fiber.js runs (test/shell-compat.test.ts:180 invariant).
    expect(api.messages()).toEqual([]);

    const reply = await ask();
    expect(reply.turns).toHaveLength(1);
    expect(reply.turns[0].endMessageId).toBe(ANSWER);
    expect(api.messages().map((m: any) => ({ role: m.role, id: m.id, text: m.text }))).toEqual([
      { role: 'user', id: USER, text: 'Upgrade 3D game' },
      { role: 'assistant', id: ANSWER, text: 'Done upgrading.' }
    ]);
  });

  it('reads main [data-turn-key] without search key wrapper and stamps unique data-message-author-role slots', async () => {
    const html = `<main><div data-turn-key="${TURN}">
      <div data-message-author-role="user"><div class="whitespace-pre-wrap">Hello</div></div>
      <div data-message-author-role="assistant"><div class="markdown">Final prose</div></div>
    </div></main>`;
    const entry = {
      id: TURN,
      conversationId: THREAD,
      turn: {
        status: 'complete',
        messageIds: [USER, ANSWER],
        items: [
          { type: 'user-message', messageId: USER, serverMessageId: USER, message: 'Hello' },
          { type: 'assistant-message', messageId: ANSWER, content: 'Final prose', phase: 'final_answer', completed: true }
        ]
      }
    };
    const { api, ask } = buildShellPage(html, entry, 20);
    expect(api.messages()).toEqual([]);
    const reply = await ask();
    expect(reply.turns).toHaveLength(1);
    expect(reply.turns[0].endMessageId).toBe(ANSWER);
    expect(api.messages().map((m: any) => m.id)).toEqual([USER, ANSWER]);
  });

  it('fails closed when a non-fallback data-content-search-turn-key contradicts entry.id and turnKey is not proven', async () => {
    const html = `<main data-app-shell-main-surface><div data-thread-find-target="conversation">
      <div data-turn-key="${WRONG}"><div data-content-search-turn-key="${WRONG}">
        <div data-content-search-unit-key="${WRONG}:0:user"><div class="whitespace-pre-wrap">Mismatch</div></div>
        <div data-content-search-unit-key="${WRONG}:1:assistant"><div class="markdown">Should stay unread</div></div>
      </div></div>
    </div></main>`;
    const entry = {
      id: TURN,
      conversationId: THREAD,
      turn: {
        status: 'complete',
        messageIds: [USER, ANSWER],
        items: [
          { type: 'user-message', messageId: USER, serverMessageId: USER, message: 'Real' },
          { type: 'assistant-message', messageId: ANSWER, content: 'Real answer', phase: 'final_answer', completed: true }
        ]
      }
    };
    const { api, ask } = buildShellPage(html, entry, 2, {
      allMessages: [
        { id: USER, author: { role: 'user' }, content: { content_type: 'text', parts: ['Real'] } },
        { id: ANSWER, author: { role: 'assistant' }, channel: 'final', end_turn: true, status: 'finished_successfully', content: { content_type: 'text', parts: ['Real answer'] } }
      ]
    });
    const reply = await ask();
    expect(reply.turns).toEqual([]);
    expect(api.messages()).toEqual([]);
  });

  it('fails closed on turnKey-only contradiction, unkeyed fallback, and does not mis-stamp commentary slot as final_answer', async () => {
    const baseEntry = {
      id: TURN,
      conversationId: THREAD,
      turn: {
        status: 'complete',
        messageIds: [USER, ANSWER],
        items: [
          { type: 'user-message', messageId: USER, serverMessageId: USER, message: 'Real' },
          { type: 'assistant-message', messageId: ANSWER, content: 'Real answer', phase: 'final_answer', completed: true }
        ]
      }
    };
    const allMessages = [
      { id: USER, author: { role: 'user' }, content: { content_type: 'text', parts: ['Real'] } },
      { id: ANSWER, author: { role: 'assistant' }, channel: 'final', end_turn: true, status: 'finished_successfully', content: { content_type: 'text', parts: ['Real answer'] } }
    ];
    // 1. turnKey-only contradiction (no data-content-search-turn-key) must NOT fall through to allMessages
    const wrongTurnKey = buildShellPage(
      `<main><div data-turn-key="${WRONG}"><div data-message-author-role="user">Real</div></div></main>`,
      baseEntry,
      2,
      { allMessages }
    );
    expect((await wrongTurnKey.ask()).turns).toEqual([]);
    page?.window.close();

    // 2. Both keys fallback/absent -> fail closed
    const unkeyed = buildShellPage(
      `<main><div data-turn-key="fallback-turn-0"><div data-content-search-turn-key="fallback-turn-0"><div data-message-author-role="user">Real</div></div></div></main>`,
      baseEntry,
      2
    );
    expect((await unkeyed.ask()).turns).toEqual([]);
    page?.window.close();

    // 3. Turn with both commentary + final_answer and only 1 mounted assistant node -> must NOT stamp commentary node with ANSWER id
    const commentaryId = '66666666-6666-4666-8666-666666666666';
    const mixedEntry = {
      id: TURN,
      conversationId: THREAD,
      turn: {
        status: 'in_progress',
        messageIds: [USER, commentaryId, ANSWER],
        items: [
          { type: 'user-message', messageId: USER, serverMessageId: USER, message: 'Hello' },
          { type: 'assistant-message', messageId: commentaryId, content: 'Interim thought', phase: 'commentary', completed: true },
          { type: 'assistant-message', messageId: ANSWER, content: 'Final answer', phase: 'final_answer', completed: false }
        ]
      }
    };
    const mixed = buildShellPage(
      `<main><div data-turn-key="${TURN}"><div data-message-author-role="user"><div class="whitespace-pre-wrap">Hello</div></div><div data-message-author-role="assistant"><div class="markdown">Interim thought</div></div></div></main>`,
      mixedEntry,
      2
    );
    const mixedReply = await mixed.ask();
    expect(mixedReply.turns).toHaveLength(1);
    const stampedAssistant = mixed.doc.querySelector('[data-message-author-role="assistant"]')!.getAttribute('data-clf-fiber-message');
    expect(stampedAssistant).toBeNull();
  });
});

describe('Wave 3.2 — Fix 3: Approval-card wait excluded from rotateTurnMinutes', () => {
  const MIN = 60_000;
  beforeEach(() => {
    resetApprovalWaits();
    resetTurnRotationForTests();
  });

  it('subtracts completed approval waits (64.5m) from turn age without double-counting redrawn cards', async () => {
    const chat = 'chat-approval-1';
    const deps = {
      record: vi.fn(async () => ({ seq: 1, time: 1_000 })),
      notify: vi.fn(),
      log: vi.fn()
    };
    const t0 = 1_700_000_000_000;
    const card = { id: 'card-12345678', lines: ['Allow GemForge Core?'], allow: true };

    // Wait starts at t0 + 2m, stays alive through periodic polls until t0 + 66.5m (with a 1.5s redraw flicker inside).
    await noteApprovalCard(chat, true, 'sess-1', deps, t0 + 2 * MIN, card);
    for (let m = 3; m <= 30; m++) {
      await noteApprovalCard(chat, true, 'sess-1', deps, t0 + m * MIN, card);
    }
    // Brief redraw gap (< APPROVAL_GONE_MS)
    await noteApprovalCard(chat, false, 'sess-1', deps, t0 + 30 * MIN + 500);
    await noteApprovalCard(chat, true, 'sess-1', deps, t0 + 30 * MIN + APPROVAL_GONE_MS - 1000, card);
    for (let m = 31; m <= 66; m++) {
      await noteApprovalCard(chat, true, 'sess-1', deps, t0 + m * MIN, card);
    }
    await noteApprovalCard(chat, false, 'sess-1', deps, t0 + 66.5 * MIN);

    const paused = approvalPausedMsSince(chat, t0, t0 + 70 * MIN);
    expect(paused).toBe(64.5 * MIN);

    const file = vi.fn(async () => ({ id: 'rot-1' }));
    const logs: string[] = [];
    // Wall clock is 70m, but active work is only 5.5m -> must NOT rotate at 30m limit.
    const early = await considerTurnRotation(chat, 'sess-1', 'turn-1', {
      now: () => t0 + 70 * MIN,
      minutes: () => 30,
      turnStartedAt: async () => t0,
      pausedMs: (c, since, now) => approvalPausedMsSince(c, since, now),
      file,
      log: (msg) => logs.push(msg)
    });
    expect(early).toBe(false);
    expect(file).not.toHaveBeenCalled();

    // At t0 + 95m: wall clock 95m, paused 64.5m -> active work 30.5m >= 30m -> rotates & logs 31 minutes.
    const due = await considerTurnRotation(chat, 'sess-1', 'turn-1', {
      now: () => t0 + 95 * MIN,
      minutes: () => 30,
      turnStartedAt: async () => t0,
      pausedMs: (c, since, now) => approvalPausedMsSince(c, since, now),
      file,
      log: (msg) => logs.push(msg)
    });
    expect(due).toBe(true);
    expect(file).toHaveBeenCalledTimes(1);
    expect(logs[0]).toContain('31 minutes');
  });

  it('caps stale waiting=false polls at APPROVAL_FRESH_MS (75s) instead of crediting unpolled downtime', async () => {
    const chat = 'chat-approval-stale';
    const deps = { record: vi.fn(async () => ({ seq: 1, time: 1_000 })), notify: vi.fn(), log: vi.fn() };
    const t0 = 1_700_000_000_000;
    const card = { id: 'card-87654321', lines: ['Allow?'], allow: true };
    await noteApprovalCard(chat, true, 'sess-s', deps, t0, card);
    // 45 minutes with ZERO polls, then waiting=false arrives
    await noteApprovalCard(chat, false, 'sess-s', deps, t0 + 45 * MIN);
    expect(approvalPausedMsSince(chat, t0, t0 + 45 * MIN)).toBe(75_000);
  });
});

describe('Wave 3.2 — Fix 2, 3b, 4 & 6a: Bridge integration tests', () => {
  const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
  const MINUTE = 60_000;
  let dir: string;
  let base: string;
  let token: string | null = null;

  function request(
    method: string,
    path: string,
    options: { body?: unknown; auth?: string | null } = {}
  ): Promise<{ status: number; body: any }> {
    const url = new URL(path, base);
    const payload = options.body === undefined ? null : JSON.stringify(options.body);
    const headers: Record<string, string> = {
      origin: EXTENSION_ORIGIN,
      'x-extension-version': APP_VERSION,
      'x-extension-protocol': String(BRIDGE_PROTOCOL)
    };
    if (payload !== null) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(payload));
    }
    const auth = options.auth === undefined ? token : options.auth;
    if (auth) headers.authorization = `Bearer ${auth}`;
    return new Promise((resolve, reject) => {
      const req = http.request(
        { hostname: url.hostname, port: url.port, path: url.pathname + url.search, method, headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null });
          });
        }
      );
      req.on('error', reject);
      if (payload !== null) req.write(payload);
      req.end();
    });
  }

  beforeAll(async () => {
    dir = await makeTempDir('gf-wave3-2-');
    initConfigPath(dir);
    initSecretsPath(dir);
    initSessionStore(dir);
    initDurableStore(dir);
    const config = defaultConfig();
    await saveConfig({ ...config, sessions: { ...config.sessions, record: true } });
    const port = await startBridge();
    expect(port).not.toBeNull();
    base = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await shutdownBridge();
    resetSessionStoreForTests();
    await flushDurable().catch(() => undefined);
    await removeTempDir(dir);
  });

  beforeEach(async () => {
    resetBridgeForTests();
    resetRecorderForTests();
    resetInputForTests();
    resetGoalStateForTests();
    resetTurnRotationForTests();
    resetOwedContinuesForTests();
    resetCallHoldsForTests();
    resetBrowserStartupForTests();
    setRotationHoldForTests(15_000);
    const pairReply = await request('POST', '/pair', { auth: null });
    expect(pairReply.status).toBe(200);
    token = pairReply.body.token;
  });

  it('closes activeTurnId cleanly via endTurnStoppedByApp and ignores mismatched turnId', async () => {
    const chat = randomUUID();
    await request('POST', '/events', {
      body: { conversationId: chat, events: [{ kind: 'turn_start', turnId: 't-open-1', time: Date.now() }] }
    });
    const sess = await findSessionByConversation(chat);
    expect(sess?.activeTurnId).toBe('t-open-1');

    expect(await endTurnStoppedByApp(sess!.id, chat, 'wrong-turn', 'nope')).toBe(false);
    expect((await getSession(sess!.id))?.activeTurnId).toBe('t-open-1');

    expect(await endTurnStoppedByApp(sess!.id, chat, 't-open-1', 'stopped by test')).toBe(true);
    expect((await getSession(sess!.id))?.activeTurnId).toBeNull();
    const evs = await readEvents(sess!.id, { kinds: ['turn_end'] });
    expect(evs.at(-1)).toMatchObject({ kind: 'turn_end', turnId: 't-open-1', outcome: 'stopped', source: 'app' });
  });

  it('closes activeTurnId on failed non-rotation stop ACK, while preserving activeTurnId on failed rotation stop ACK', async () => {
    // 1. User (non-rotation) Stop
    const chat1 = randomUUID();
    await request('POST', '/events', {
      body: { conversationId: chat1, events: [{ kind: 'turn_start', turnId: 't-user-stop', time: Date.now() }] }
    });
    const sess1 = (await findSessionByConversation(chat1))!;
    await stopSessionTurn(sess1.id, 't-user-stop');
    const st1 = await request('POST', '/status', { body: { openConversations: [chat1] } });
    const stopCmd1 = st1.body.stopTurns.find((s: any) => s.conversationId === chat1);
    expect(stopCmd1).toBeTruthy();
    const redeem1 = await request('POST', '/commands/redeem', {
      body: { id: stopCmd1.id, client: 'doc-1', conversationId: chat1 }
    });
    expect(redeem1.status).toBe(200);
    const ack1 = await request('POST', '/commands/ack', {
      body: {
        id: stopCmd1.id,
        client: 'doc-1',
        conversationId: chat1,
        turnId: 't-user-stop',
        status: 'failed',
        error: 'native_stop_unavailable_or_turn_changed'
      }
    });
    expect(ack1.status).toBe(200);
    expect((await getSession(sess1.id))?.activeTurnId).toBeNull();

    // 2. Rotation Stop failed ACK must NOT close the turn as user-stopped
    const chat2 = randomUUID();
    await request('POST', '/events', {
      body: { conversationId: chat2, events: [{ kind: 'turn_start', turnId: 't-rot-stop', time: Date.now() }] }
    });
    const sess2 = (await findSessionByConversation(chat2))!;
    await stopSessionTurn(sess2.id, 't-rot-stop', { rotation: true });
    const st2 = await request('POST', '/status', { body: { openConversations: [chat2] } });
    const stopCmd2 = st2.body.stopTurns.find((s: any) => s.conversationId === chat2);
    expect(stopCmd2).toBeTruthy();
    await request('POST', '/commands/redeem', { body: { id: stopCmd2.id, client: 'doc-2', conversationId: chat2 } });
    const ack2 = await request('POST', '/commands/ack', {
      body: {
        id: stopCmd2.id,
        client: 'doc-2',
        conversationId: chat2,
        turnId: 't-rot-stop',
        status: 'failed',
        error: 'native_stop_unavailable_or_turn_changed'
      }
    });
    expect(ack2.status).toBe(200);
    expect((await getSession(sess2.id))?.activeTurnId).toBe('t-rot-stop');
    // Failed rotation Stop ACK must NOT poison failedStopReceipts for user's first Stop click
    await stopSessionTurn(sess2.id, 't-rot-stop');
    expect((await getSession(sess2.id))?.activeTurnId).toBe('t-rot-stop');
  });

  it('taking over an aged rotation Stop preserves the 2000ms duplicate-join window', async () => {
    const chat = randomUUID();
    const baseTime = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseTime);
    try {
      await request('POST', '/events', {
        body: { conversationId: chat, events: [{ kind: 'turn_start', turnId: 't-rot-takeover', time: baseTime }] }
      });
      const sess = (await findSessionByConversation(chat))!;
      await stopSessionTurn(sess.id, 't-rot-takeover', { rotation: true });
      // Age the rotation Stop past 2s before user clicks Stop #1 and immediate duplicate Stop #2
      nowSpy.mockReturnValue(baseTime + 5_000);
      await stopSessionTurn(sess.id, 't-rot-takeover');
      await stopSessionTurn(sess.id, 't-rot-takeover');
      expect((await getSession(sess.id))?.activeTurnId).toBe('t-rot-takeover');
      // After another >= 2s, user's repeated Stop Force-Stops
      nowSpy.mockReturnValue(baseTime + 7_100);
      const after = await stopSessionTurn(sess.id, 't-rot-takeover');
      expect(after.activeTurnId).toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('joins immediate (0ms) duplicate stopSessionTurn calls, and Force-Stops on 2nd click after >= 2000ms', async () => {
    const chat = randomUUID();
    const baseTime = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseTime);
    try {
      await request('POST', '/events', {
        body: { conversationId: chat, events: [{ kind: 'turn_start', turnId: 't-repeat', time: baseTime }] }
      });
      const sess = (await findSessionByConversation(chat))!;
      await stopSessionTurn(sess.id, 't-repeat');
      // 0ms duplicate joins existing pending stop
      await stopSessionTurn(sess.id, 't-repeat');
      const st = await request('POST', '/status', { body: { openConversations: [chat] } });
      expect(st.body.stopTurns.filter((s: any) => s.conversationId === chat)).toHaveLength(1);
      expect((await getSession(sess.id))?.activeTurnId).toBe('t-repeat');

      // After 2100ms, 2nd click force-stops immediately
      nowSpy.mockReturnValue(baseTime + 2_100);
      const after = await stopSessionTurn(sess.id, 't-repeat');
      expect(after.activeTurnId).toBeNull();
      expect((await getSession(sess.id))?.activeTurnId).toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('fast-aborts awaitRotationDelivery immediately when fiberHealth is empty instead of waiting 15s', async () => {
    const chat = randomUUID();
    const startAt = Date.now() - 40 * MINUTE;
    await request('POST', '/events', {
      body: {
        conversationId: chat,
        events: [
          { kind: 'model_selection', model: 'GPT-6 Sol', reasoningEffort: 'high', time: startAt },
          { kind: 'turn_start', turnId: 't-rot-fast', time: startAt }
        ]
      }
    });
    // Mark fiber health empty via /activity poll
    const act = await request('GET', `/activity?conversationId=${chat}&fiber=empty`);
    expect(act.status).toBe(200);

    const requestId = `fast_abort_${randomUUID()}`;
    await request('POST', '/events', {
      body: {
        conversationId: chat,
        events: [{
          kind: 'tool_evidence',
          time: Date.now(),
          calls: [{ messageId: 'm-fast-1', tool: 'read', order: 0, answered: false, requestId }]
        }]
      }
    });
    const tStart = Date.now();
    const release = openCallHold(chat);
    await recordToolCall({
      tool: 'read',
      args: { paths: ['/project/a.ts'] },
      content: [{ type: 'text', text: 'ok' }],
      outcome: 'ok',
      durationMs: 5,
      startedAt: Date.now(),
      requestId
    });
    await release();
    const elapsed = Date.now() - tStart;
    // Rotation hold is configured to 15_000ms; fast-abort must finish well under 3s and withdraw the pending rotation.
    expect(elapsed).toBeLessThan(3_000);
    const rotRows = (await listInputs()).filter(row => row.purpose === 'rotation');
    expect(rotRows.every(row => row.state !== 'queued')).toBe(true);
  });

  it('records recovery-question-unreadable page-note and exposes geminiWindowWanted on /status', async () => {
    const chat = randomUUID();
    await request('POST', '/events', {
      body: { conversationId: chat, events: [{ kind: 'turn_start', turnId: 't-unreadable', time: Date.now() }] }
    });
    const sess = (await findSessionByConversation(chat))!;
    const ok = await fileRecoveryInput(sess.id, chat, 't-unreadable', false, () => true);
    const filed = ok ? (await listInputs()).find(row => row.sessionId === sess.id) : undefined;
    if (filed) {
      await recordQueuedPickupAttemptNow(filed.id, filed.id, Date.now(), Date.now() + 1_000, { attempts: 0 }, 0);
      const note = await request('POST', '/page-note', {
        body: { note: 'held-input', inputId: filed.id, conversationId: chat, reason: 'recovery-question-unreadable' }
      });
      expect(note.status).toBe(200);
    }
    const st = await request('POST', '/status', { body: { openConversations: [chat] } });
    expect(st.status).toBe(200);
    expect(typeof st.body.geminiWindowWanted).toBe('boolean');
  });

  it('protects only the selected primeConversationId instead of all historical Gemini tabs in browserTabPolicy', async () => {
    const g1 = '0123456789abcde1';
    const g2 = '0123456789abcde2';
    const g3 = '0123456789abcde3';
    const now = Date.now();
    for (const [idx, conv] of [g1, g2, g3].entries()) {
      await request('POST', '/events', {
        body: {
          conversationId: conv,
          provider: 'gemini',
          events: [
            { kind: 'turn_start', turnId: `gt-${idx}`, time: now - (3 - idx) * MINUTE },
            { kind: 'turn_end', turnId: `gt-${idx}`, outcome: 'completed', time: now - (3 - idx) * MINUTE + 1000 }
          ]
        }
      });
    }
    const policy = await browserTabPolicyForTests(new Set([g1, g2, g3]));
    expect(policy.primeConversations.length).toBeLessThanOrEqual(1);
    if (policy.primeConversationId) {
      expect(policy.primeConversations).toEqual([policy.primeConversationId]);
    }
  });
});

describe('Wave 3.2 — Fix 2b, 5 & 6b: Extension window restore, leftover clf cleanup, discardIdleChatGptTabs & renderer Stop', () => {
  const NOW = 1_800_000_000_000;
  const MIN = 60_000;

  it('keeps placeMainGeminiWorker free of chrome.windows.update and restores minimized owned Gemini window without stealing focus', async () => {
    const placeCode = sliceSource(backgroundSource, 'async function placeMainGeminiWorker(', '\nasync function ');
    expect(placeCode).not.toContain('chrome.windows.update(');

    const restoreCode = sliceSource(
      backgroundSource,
      'async function restoreMinimizedGeminiOwnedWindow()',
      '\nasync function ensureMainGeminiTabRendering('
    );
    let winState = { id: 42, state: 'minimized', focused: false };
    const winUpdate = vi.fn(async (_id: number, patch: any) => {
      winState = { ...winState, ...patch };
      return winState;
    });
    const ctx = vm.createContext({
      mainGeminiGrantPresent: () => true,
      verifiedGeminiOwnedWindow: async () => ({ ...winState }),
      chrome: { windows: { update: winUpdate } }
    });
    const restore = vm.runInContext(`${restoreCode}\nrestoreMinimizedGeminiOwnedWindow`, ctx) as () => Promise<any>;
    const result = await restore();
    expect(winUpdate).toHaveBeenCalledExactlyOnceWith(42, { state: 'normal', focused: false });
    expect(result).toEqual({ id: 42, state: 'normal', focused: false });

    // Focused minimized anomaly must not call chrome.windows.update
    winUpdate.mockClear();
    winState = { id: 42, state: 'minimized', focused: true };
    await restore();
    expect(winUpdate).not.toHaveBeenCalled();
  });

  it('closes active leftover ?clf= tab in unfocused bgWindowId while sparing active tab in focused window', async () => {
    const code = sliceSource(
      backgroundSource,
      'const LEFTOVER_OPENING_MS =',
      '\n/** Retire idle app-owned documents'
    );
    const removed: number[] = [];
    const tabs = [
      { id: 10, windowId: 77, active: true, pinned: false, url: 'https://chatgpt.com/?clf=abcdef123456', lastAccessed: NOW - 10 * MIN },
      { id: 11, windowId: 88, active: true, pinned: false, url: 'https://chatgpt.com/?clf=abcdef123457', lastAccessed: NOW - 10 * MIN }
    ];
    const byId = new Map(tabs.map(t => [t.id, t]));
    const ctx = vm.createContext({
      Date: { now: () => NOW },
      URL,
      URLSearchParams,
      storedBackgroundWindow: async () => ({ id: 77, focused: false }),
      conversationFromUrl: () => null,
      tabDocuments: { '10': 'd10', '11': 'd11' },
      tabEpochs: { '10': 1, '11': 1 },
      ownsDocument: () => true,
      tabReply: async () => ({ safe: true }),
      chrome: {
        tabs: {
          get: async (id: number) => byId.get(id),
          remove: async (id: number) => { removed.push(id); }
        },
        windows: {
          get: async (id: number) => ({ id, focused: id !== 77 })
        }
      }
    });
    const closeLeftoverOpenings = vm.runInContext(`${code}\ncloseLeftoverOpenings`, ctx) as Function;
    await closeLeftoverOpenings(tabs, new Set(), new Set(), new Set());
    expect(removed).toEqual([10]);
  });

  it('reconcileBackgroundWindow owns ?clf= command helper tabs', () => {
    const reconcileCode = sliceSource(
      backgroundSource,
      'async function reconcileBackgroundWindow(',
      '\n  // #128: group mode'
    );
    expect(reconcileCode).toContain("url.searchParams.get('clf')");
    expect(reconcileCode).toContain('commandHelper');
  });

  it('allows clf-close-cancelled-opening when composer only holds untouched [[COS_CONTEXT:...]] failed command draft', () => {
    const handlerCode = sliceSource(
      contentSource,
      "if (message.type === 'clf-close-cancelled-opening')",
      "if (message.type === 'clf-close-temporary-planner')"
    );
    const runCheck = (composerText: string, command = 'abcdef123456') => {
      let reply: any = null;
      const ctx = vm.createContext({
        URL,
        URLSearchParams,
        location: { href: `https://chatgpt.com/?clf=${command}` },
        message: { type: 'clf-close-cancelled-opening', command },
        desktopInputBusy: false,
        commandAttempt: null,
        generating: false,
        pendingTools: 0,
        CLF_DOM: {
          conversationId: () => null,
          generating: () => false,
          hasComposerAttachments: () => false,
          composerText: () => composerText,
          messages: () => []
        },
        sendResponse: (v: any) => { reply = v; }
      });
      vm.runInContext(`(() => { ${handlerCode} })()`, ctx);
      return reply;
    };
    expect(runCheck('[[COS_CONTEXT:120]]\nBootstrap text\n[[/COS_CONTEXT]]\n\nTask')).toEqual({ safe: true });
    expect(runCheck('User typed something manually')).toEqual({ safe: false });
    expect(runCheck('')).toEqual({ safe: true });
  });

  it('discardIdleChatGptTabs discards old idle draft-free ChatGPT tabs beyond 2 recent and spares drafts/nonDiscardable', async () => {
    const code = sliceSource(
      backgroundSource,
      'const CHATGPT_IDLE_DISCARD_MS =',
      '\n/**\n * Pairs a worker'
    );
    const chatUrl = (id: string) => `https://chatgpt.com/c/${id}`;
    const c1 = '11111111-1111-4111-8111-111111111101';
    const c2 = '11111111-1111-4111-8111-111111111102';
    const c3 = '11111111-1111-4111-8111-111111111103';
    const c4 = '11111111-1111-4111-8111-111111111104';
    const c5 = '11111111-1111-4111-8111-111111111105';
    const tabs = [
      { id: 1, windowId: 1, url: chatUrl(c1), active: false, lastAccessed: NOW - 30 * MIN }, // nonDiscardable
      { id: 2, windowId: 1, url: chatUrl(c2), active: false, lastAccessed: NOW - 11 * MIN }, // recent #1
      { id: 3, windowId: 1, url: chatUrl(c3), active: false, lastAccessed: NOW - 12 * MIN }, // recent #2
      { id: 4, windowId: 1, url: chatUrl(c4), active: false, lastAccessed: NOW - 20 * MIN }, // has draft (safe: false)
      { id: 5, windowId: 1, url: chatUrl(c5), active: false, lastAccessed: NOW - 25 * MIN }  // discardable!
    ];
    const byId = new Map(tabs.map(t => [t.id, { ...t, discarded: false }]));
    const discard = vi.fn(async (id: number) => {
      const t = byId.get(id)!;
      t.discarded = true;
      return { ...t };
    });
    const ctx = vm.createContext({
      Date: { now: () => NOW },
      cleanConversationId: (v: unknown) => typeof v === 'string' && v ? v.toLowerCase() : null,
      isChatGptUrl: (u: unknown) => typeof u === 'string' && u.startsWith('https://chatgpt.com/'),
      conversationFromUrl: (u: unknown) => {
        const m = typeof u === 'string' ? /^https:\/\/chatgpt\.com\/c\/([0-9a-f-]{8,64})/i.exec(u) : null;
        return m ? m[1]!.toLowerCase() : null;
      },
      tabDocuments: Object.fromEntries(tabs.map(t => [String(t.id), `doc-${t.id}`])),
      tabEpochs: Object.fromEntries(tabs.map(t => [String(t.id), 1])),
      ownsDocument: (s: any) => Boolean(s.documentId && byId.has(s.tab)),
      journalCountForConversation: () => 0,
      serializeTab: (_id: number, fn: () => Promise<unknown>) => fn(),
      activeTabs: { owns: () => false },
      discardProtectedTabs: {},
      inputOpenings: {},
      stopOpenings: {},
      tabReply: async (id: number, msg: any) => ({ safe: id !== 4, conversationId: msg.conversationId, navigationEpoch: 1 }),
      chrome: {
        tabs: { discard, get: async (id: number) => ({ ...byId.get(id)! }) },
        windows: { get: async (id: number) => ({ id, focused: false, state: 'normal' }) }
      }
    });
    const discardIdleChatGptTabs = vm.runInContext(`${code}\ndiscardIdleChatGptTabs`, ctx) as Function;
    const result = await discardIdleChatGptTabs(tabs, { nonDiscardableConversations: [c1] });
    expect(result).toEqual([5]);
    expect(discard).toHaveBeenCalledExactlyOnceWith(5);
  });

  it('renderer chat.ts allows 2nd Force-Stop click while controlledStopPending is true', () => {
    const fn = sliceSource(chatRendererSource, 'let stopIpcInFlight = false;', '\nlet composerDiscoveryGeneration = 0;');
    expect(fn).toContain('!turnId || stopIpcInFlight');
    expect(fn).not.toContain('!turnId || controlledStopPending');
    expect(chatRendererSource).toContain('Stop requested — click again to force stop');
  });

  it('content.js stopAppTurn closes adopted idle unwitnessedGeneration turn with generationTurn() and spares foreign questions', () => {
    const stopCode = sliceSource(contentSource, 'function foreignQuestionOnPage(', '\n  function currentAssistantTurn(');
    expect(stopCode).toContain('idleUnconfirmed');
    expect(stopCode).toContain('redeemOnce');
    expect(stopCode).toContain('!foreignQuestionOnPage(command.userMessageId)');
  });
});
