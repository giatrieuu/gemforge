import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, expect, it, vi } from 'vitest';

const domSource = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
const contentSource = readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
const CONVERSATION = '4f8a9b2c1d3e5f60';
const INPUT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
let page: JSDOM;

afterEach(() => page?.window.close());

function startContentPage(pathname: string, markup: string, options: {
  opening?: boolean;
  toolRows?: any[];
  deferFirstBridgeCall?: boolean;
  unavailableToolsFirst?: boolean;
  mcpReply?: (message: any) => any;
  resultIntent?: (message: any) => any;
  signedOut?: boolean;
  hiddenWorker?: boolean;
  grantVisibility?: boolean;
  renderingReady?: boolean;
  keepHiddenAfterGrant?: boolean;
  visibilityError?: string;
  ackReplies?: any[];
  revivalIntentReplies?: any[];
  workerIntentReplies?: any[];
  holdStatus?: boolean;
  geminiDomRules?: any;
  geminiChatMode?: 'chat' | 'task';
  command?: { id: string; type: 'worker' | 'revive' | 'resume'; provider: 'gemini'; model?: string | null;
    reasoningEffort?: string | null; text: string; agent?: string; conversationId?: string | null };
} = {}) {
  const account = options.signedOut
    ? '<nav><button type="button">Sign in</button></nav>'
    : '<nav><a aria-label="Google Account: Gemini staging fixture" href="#account"></a></nav>';
  page = new JSDOM(`<!doctype html><title>Gemini</title>${account}<main>${markup}</main>`, {
    url: `https://gemini.google.com${pathname}`,
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const win = page.window as any;
  let nativeVisibility = options.hiddenWorker ? 'hidden' : 'visible';
  Object.defineProperty(win.document, 'visibilityState', { configurable: true, get: () => nativeVisibility });
  const sent: any[] = [];
  const bridgeCalls: any[] = [];
  let toolCatalogCalls = 0;
  let releaseFirstBridgeCall: (() => void) | null = null;
  let releaseStatus: (() => void) | null = null;
  let hook: any;
  let runtimeListener: any;
  Object.defineProperty(win.HTMLElement.prototype, 'getClientRects', { value() { return this.hidden ? [] : [{}]; } });
  win.postMessage = (data: unknown, targetOrigin: string) => queueMicrotask(() => {
    win.dispatchEvent(new win.MessageEvent('message', { data, source: win, origin: targetOrigin === '*' ? win.location.origin : targetOrigin }));
  });
  win.CLF_TEST_HOOK = (value: unknown) => { hook = value; };
  win.setInterval = () => 0;
  win.chrome = {
    runtime: {
      id: 'gemini-fixture',
      getManifest: () => ({ name: 'CoS Gemini Staging (isolated test)' }),
      onMessage: { addListener(listener: unknown) { runtimeListener = listener; }, removeListener() {} },
      sendMessage: async (message: any) => {
        sent.push(message);
        if (message.type === 'ack' && options.ackReplies?.length) {
          return options.ackReplies.shift();
        }
        if (message.type === 'command_step' && message.step === 'gemini-revival-send-intent') {
          return options.revivalIntentReplies?.length ? options.revivalIntentReplies.shift() : { ok: true, authorized: true };
        }
        if (message.type === 'command_step' && message.step === 'gemini-worker-send-intent') {
          return options.workerIntentReplies?.length ? options.workerIntentReplies.shift() : { ok: true, authorized: true };
        }
        if (message.type === 'status') {
          if (options.holdStatus) return await new Promise(resolve => {
            releaseStatus = () => resolve({ connected: true, paired: true, pending: 0, ...(options.geminiDomRules !== undefined ? { geminiDomRules: options.geminiDomRules } : {}) });
          });
          return { connected: true, paired: true, pending: 0, ...(options.geminiDomRules !== undefined ? { geminiDomRules: options.geminiDomRules } : {}) };
        }
        if (message.type === 'defer_revival') return { ok: true, deferred: true };
        if (message.type === 'redeem' && options.command) return { ok: true, command: {
          ...options.command, expiresAt: Date.now() + 60_000
        } };
        if (message.type === 'activity') return { ok: true, data: { entries: [], stream: [], pendingTools: 0 } };
        if (message.type === 'correlate') return { ok: true, data: { conversationId: CONVERSATION, confirmed: [] } };
        if (message.type === 'gemini_worker_visibility') {
          if (options.grantVisibility && !options.keepHiddenAfterGrant) nativeVisibility = 'visible';
          return options.grantVisibility ? { ok: true, active: true, ...(options.renderingReady ? { renderingReady: true } : {}) } :
            { ok: false, error: options.visibilityError ?? 'visibility_window_in_use' };
        }
        if (message.type === 'desktop_input' && message.requiresAuthorization) return { ok: true, data: { input: {
          id: message.id, owner: 'gemini-input-fixture', text: 'Summarize this page', model: null,
          sessionId: 'session-gemini-opening-0001', reasoningEffort: null, attachments: [], images: [], lifetime: 'chat',
          provider: 'gemini',
          ...(options.geminiChatMode ? { geminiChatMode: options.geminiChatMode } : {}),
          ...(options.opening ? { opening: true } : {})
        } } };
        if (message.type === 'desktop_input' && (message.authorize || message.ack)) return { ok: true, data: { ok: true } };
        if (message.type === 'compact' && (message.destinationAttempt || message.destinationDispatch)) {
          return { ok: true, data: { allowed: true, armed: true } };
        }
        if (message.type === 'mcp_bridge_tools') {
          toolCatalogCalls++;
          if (options.unavailableToolsFirst && toolCatalogCalls === 1) return { ok: false, error: 'mcp_unavailable' };
          return { ok: true, status: 200, data: {
          surfaces: [{ surface: 'core', tools: options.toolRows || [] }],
          tools: (options.toolRows || []).map(tool => ({ surface: 'core', tool }))
          } };
        }
        if (message.type === 'gemini_mcp_result_intent')
          return options.resultIntent ? options.resultIntent(message) : { ok: true, authorized: true };
        if (message.type === 'mcp_bridge_call') {
          bridgeCalls.push(message);
          if (options.mcpReply) return options.mcpReply(message);
          if (options.deferFirstBridgeCall && bridgeCalls.length === 1) {
            return await new Promise(resolve => {
              releaseFirstBridgeCall = () => resolve({ ok: true, status: 200,
                data: { ok: true, content: [{ type: 'text', text: 'mock tool output' }] } });
            });
          }
          return { ok: true, status: 200, data: {
            ok: message.name !== 'read_file',
            ...(message.name === 'read_file' ? { isError: true } : {}),
            content: [{ type: 'text', text: message.name === 'read_file' ? 'read failed safely' : `result for ${message.name}` }]
          } };
        }
        return { ok: true, pending: 0, durable: true };
      }
    },
    storage: { onChanged: { addListener() {}, removeListener() {} } }
  };
  win.eval(domSource);
  win.eval(contentSource);
  return {
    win,
    sent,
    bridgeCalls,
    releaseFirstBridgeCall: () => releaseFirstBridgeCall?.(),
    releaseStatus: () => releaseStatus?.(),
    hook: () => hook,
    events: () => sent.filter(message => message.type === 'events').flatMap(message => message.entries.map((entry: any) => entry.event)),
    runtime: (message: any) => new Promise<any>(resolve => {
      if (typeof runtimeListener !== 'function') return resolve(undefined);
      const asynchronous = runtimeListener(message, {}, resolve);
      if (asynchronous !== true) resolve(asynchronous);
    })
  };
}

it('does not hold an exact Gemini worker revival behind an unrelated pending status read', async () => {
  const commandId = 'abcdefabcdefabcd';
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send message"></button>`, {
    holdStatus: true,
    // Deliberately missing a native model lease: this regression tests pre-redeem
    // startup progress, NEVER grants a real or synthetic native Send.
    command: { id: commandId, type: 'revive', provider: 'gemini',
      conversationId: CONVERSATION, text: 'Read-only revival fixture' }
  });
  await vi.waitFor(() => expect(fixture.sent.some(message => message.type === 'status')).toBe(true));
  expect(fixture.win.CLF_DOM.composerSubmitReady()).toBe(true);
  const delivery = fixture.runtime({ type: 'clf-run-command', id: commandId, conversationId: CONVERSATION });
  await vi.waitFor(() => expect(fixture.sent.some(message => message.type === 'defer_revival')).toBe(true));
  await vi.waitFor(() => expect(fixture.sent.filter(message => message.type === 'redeem')).toHaveLength(1), { timeout: 1500 });
  expect(await delivery).toEqual({ ok: true, claimed: true });
  expect(fixture.sent.filter(message => message.type === 'ack' && message.status === 'sent')).toHaveLength(0);
  fixture.releaseStatus();
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it.each(['native-busy', 'editor-missing'] as const)(
  'waits outside the Gemini revival Send lease while %s, then redeems the same command only when ready', async reason => {
    const commandId = 'f00dcafe1234abcd';
    const markup = reason === 'native-busy'
      ? '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea><button class="stop" aria-label="Stop generating"></button>'
      : '<div class="gemini-loading-shell"></div>';
    const fixture = startContentPage(`/app/${CONVERSATION}`, markup, {
      // No native model lease in this test: reaching redeem is the only assertion,
      // and the existing fail-closed picker guard must prohibit any Send.
      command: { id: commandId, type: 'revive', provider: 'gemini',
        conversationId: CONVERSATION, text: 'Safe synthetic revival fixture' }
    });
    const delivery = fixture.runtime({ type: 'clf-run-command', id: commandId, conversationId: CONVERSATION });
    await vi.waitFor(() => expect(fixture.sent.some(message => message.type === 'defer_revival')).toBe(true));
    await vi.waitFor(() => expect(fixture.sent.some(message => message.type === 'command_step' &&
      message.step === (reason === 'native-busy' ? 'revival-busy' : 'revival-editor'))).toBe(true));
    expect(fixture.sent.filter(message => message.type === 'redeem')).toHaveLength(0);

    if (reason === 'native-busy') fixture.win.document.querySelector('.stop')?.remove();
    else {
      const host = fixture.win.document.createElement('rich-textarea');
      host.innerHTML = '<div class="ql-editor" contenteditable="true" role="textbox"></div>';
      fixture.win.document.querySelector('main')?.append(host);
    }
    fixture.hook()?.observe();
    await vi.waitFor(() => expect(fixture.sent.filter(message => message.type === 'redeem')).toHaveLength(1), { timeout: 5000 });
    expect(await delivery).toEqual({ ok: true, claimed: true });
    expect(fixture.sent.filter(message => message.type === 'ack' && message.status === 'sent')).toHaveLength(0);
    fixture.win.__CLF_CONTENT_RECORDER__?.stop();
  }
);

it('replaces only a stale-patch Gemini recorder on dynamic reinjection without reusing its old work', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`,
    '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>');
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  const first = fixture.win.__CLF_CONTENT_RECORDER__;
  const marker = first.geminiMcpRecheckPatch;
  expect(typeof marker).toBe('string');
  fixture.win.eval(contentSource);
  expect(fixture.win.__CLF_CONTENT_RECORDER__).toBe(first);
  // A manifest-injected stale recorder can have the same legacy version 22.
  // New Gemini-only dynamic registration must supersede it, but the old
  // recorder stops before the replacement begins recording.
  first.geminiMcpRecheckPatch = undefined;
  fixture.win.eval(contentSource);
  const second = fixture.win.__CLF_CONTENT_RECORDER__;
  expect(second).not.toBe(first);
  expect(first.healthy()).toBe(false);
  expect(second.geminiMcpRecheckPatch).toBe(marker);
  expect(second.healthy()).toBe(true);
  second.stop();
});

it('binds a remounted Gemini opening only from a fresh exact native receipt and one route-owned user row', async () => {
  const fixture = startContentPage('/app/4f8a9b2c1d3e5f60',
    '<user-query><div class="query-text">Read the safe staging fixture</div></user-query>');
  const hook = fixture.hook();
  await vi.waitFor(() => expect(hook).toBeTruthy());
  const node = fixture.win.document.querySelector('user-query');
  const row = { role: 'user', id: 'gemini-new-row', node, text: 'Read the safe staging fixture' };
  const accepted = { node: fixture.win.document.createElement('user-query'), id: 'old-remounted-id',
    text: 'Readthesafestagingfixture', route: null, at: Date.now() };
  const route = CONVERSATION;
  expect(hook.exactGeminiOpeningAfterRouteForTest(accepted, [row], route, row.text)).toBe(row);
  expect(hook.exactGeminiOpeningAfterRouteForTest(accepted, [row, { ...row, id: 'other' }], route, row.text)).toBeNull();
  expect(hook.exactGeminiOpeningAfterRouteForTest(accepted, [{ ...row, text: 'Changed content' }], route, row.text)).toBeNull();
  expect(hook.exactGeminiOpeningAfterRouteForTest({ ...accepted, route: 'eeeeeeeeeeeeeeee' }, [row], route, row.text)).toBeNull();
  expect(hook.exactGeminiOpeningAfterRouteForTest(accepted, [row], route, 'Different expected message')).toBeNull();
  expect(hook.exactGeminiOpeningAfterRouteForTest({ ...accepted, at: Date.now() - 41000 },
    [row], route, row.text)).toBeNull();
  expect(hook.exactGeminiOpeningAfterRouteForTest(accepted,
    [{ ...row, node: { isConnected: false } }], route, row.text)).toBeNull();
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('retries only a transport-unknown or speculative tab_closed worker ACK, not ownership denials', async () => {
  const fixture = startContentPage('/app', '<rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>');
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  const retry = fixture.hook().retryableGeminiWorkerAckForTest;
  expect(retry(null)).toBe(true);
  expect(retry(undefined)).toBe(true);
  expect(retry({ ok: false, error: 'tab_closed' })).toBe(true);
  expect(retry({ ok: false, error: 'stale_document' })).toBe(false);
  expect(retry({ ok: false, error: 'document_unregistered' })).toBe(false);
  expect(retry({ ok: false, error: 'stale_navigation' })).toBe(false);
  expect(retry({ ok: false, error: 'owner_mismatch' })).toBe(false);
  expect(retry({ ok: true, pending: 1, queued: true })).toBe(true);
  expect(retry({ ok: true, pending: 0, queued: false })).toBe(true);
  expect(retry({ ok: false, status: 503, error: 'bridge_busy' })).toBe(true);
  expect(retry({ ok: false, status: 409, error: 'invalid_gemini_document_lease' })).toBe(false);
  expect(retry({ ok: false, data: { ok: false } })).toBe(false);
  expect(retry({ ok: true, data: { ok: false } })).toBe(false);
  expect(retry({ ok: true, data: { ok: true } })).toBe(false);
  const committed = fixture.hook().committedGeminiWorkerAckForTest;
  expect(committed({ ok: true, pending: 0, queued: false })).toBe(false);
  expect(committed({ ok: true, status: 200, data: { ok: true, final: true, committed: false, outcome: 'terminal-failure' } })).toBe(false);
  expect(committed({ ok: true, status: 200, data: { ok: true, final: true, committed: true, outcome: 'committed' } })).toBe(true);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('bounds a lost MV3 ACK response and recovers only through an identical ACK receipt query', async () => {
  const id = 'abcdefabcdefabcd';
  const committed = { ok: true, status: 200, data: { ok: true, final: true,
    committed: true, outcome: 'committed' } };
  const fixture = startContentPage('/app',
    '<rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>', {
      ackReplies: [new Promise(() => undefined), committed]
    });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  const report = { type: 'ack', id, status: 'sent', conversationId: CONVERSATION,
    agent: 'worker-1', client: 'same-document-client' };
  const bounded = fixture.hook().boundedGeminiAckReplyForTest;
  expect(await bounded(report, 25)).toBeNull();
  const reply = await bounded(report, 25);
  expect(fixture.hook().committedGeminiWorkerAckForTest(reply)).toBe(true);
  const ackMessages = fixture.sent.filter((message: any) => message.type === 'ack');
  expect(ackMessages).toHaveLength(2);
  expect(ackMessages[0]).toMatchObject(report);
  expect(ackMessages[1]).toMatchObject(report);
  expect(ackMessages[0].navigationEpoch).toBe(ackMessages[1].navigationEpoch);
  expect(fixture.sent.some((message: any) => message.type === 'mcp_bridge_call')).toBe(false);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it.each([{ ok: true }, { ok: false, status: 503 }])('keeps the first Gemini worker draft unsent without explicit durable authorization %j', async reply => {
  const id = 'cafe1234cafe5678';
  const fixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    command: { id, type: 'worker', provider: 'gemini', model: 'neon', reasoningEffort: 'high',
      agent: 'worker-1', text: 'A safe synthetic first worker task' },
    workerIntentReplies: [reply]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.win.history.replaceState({}, '', `/app?clf=${id}#clf=${id}`);
  fixture.win.CLF_DOM.selectModelSettings = async () => true;
  let nativeClicks = 0;
  fixture.win.CLF_DOM.send = async (params: any) => {
    if (await params.beforeSend?.(() => true) === true) {
      nativeClicks++;
      params.onSendClick?.();
    } else params.explain?.('send-not-authorized');
    return false;
  };
  try {
    await fixture.hook().runCommand(id, true);
    expect(nativeClicks).toBe(0);
    expect(fixture.sent.filter(message => message.type === 'command_step' &&
      message.step === 'gemini-worker-send-intent')).toMatchObject([{ id }]);
    expect(fixture.sent.some(message => message.type === 'ack' && message.status === 'sent')).toBe(false);
  } finally { fixture.win.__CLF_CONTENT_RECORDER__?.stop(); }
});

it('does not arm a Gemini worker from an ACK merely queued in the browser outbox', async () => {
  const id = 'cafe1234cafe5678';
  const original = 'Read a harmless staging fixture once';
  const fixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    command: { id, type: 'worker', provider: 'gemini', model: 'argon', reasoningEffort: 'high',
      agent: 'worker-1', text: original },
    ackReplies: [
      { ok: true, queued: true, pending: 1 },
      { ok: true, status: 200, pending: 0,
        data: { ok: true, final: true, committed: true, outcome: 'committed' } }
    ]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.win.history.replaceState({}, '', `/app?clf=${id}#clf=${id}`);
  fixture.win.CLF_DOM.selectModelSettings = async () => true;
  let nativeSendCount = 0;
  fixture.win.CLF_DOM.send = async (params: any) => {
    if (await params.beforeSend?.(() => true) !== true) return false;
    nativeSendCount++;
    params.onSendClick?.();
    const editor = fixture.win.document.querySelector('.ql-editor');
    const submitted = editor.textContent;
    fixture.win.history.replaceState({}, '', `/app/${CONVERSATION}`);
    const user = fixture.win.document.createElement('user-query');
    const text = fixture.win.document.createElement('div');
    text.className = 'query-text';
    text.textContent = submitted;
    user.append(text);
    fixture.win.document.querySelector('main').append(user);
    editor.textContent = '';
    fixture.hook().observe();
    const receipt = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user');
    expect(params.acceptUserReceipt?.(receipt, CONVERSATION)).toBe(true);
    return true;
  };
  await fixture.hook().runCommand(id, true);
  expect(nativeSendCount).toBe(1);
  expect(fixture.sent.filter((message: any) => message.type === 'ack')).toHaveLength(2);
  expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic()).toMatchObject({
    arm: 'armed', armed: true, sameAgentCommand: true
  });
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it.each([false, true])('checks a delayed native Gemini wake receipt during generation (route changed: %s)', async routeChanged => {
  const id = 'aced1234babe5678';
  const prompt = 'One exact wake assignment';
  const fixture = startContentPage(`/app/${CONVERSATION}?clf=${id}`, `
    <user-query><div class="query-text">Earlier assignment</div></user-query>
    <model-response><message-content>Earlier finish</message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    command: { id, type: 'revive', provider: 'gemini', model: 'neon', reasoningEffort: 'high',
      agent: 'worker-1', conversationId: CONVERSATION, text: prompt },
    ackReplies: [{ ok: true, status: 200, data: { ok: true, final: true, committed: true, outcome: 'committed' } }]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.win.CLF_DOM.selectModelSettings = async () => true;
  const document = fixture.win.document;
  const editor = document.querySelector('.ql-editor');
  const main = document.querySelector('main');
  let clicks = 0;
  let intentsAtClick = 0;
  document.querySelector('.send-button').addEventListener('click', () => {
    clicks++;
    intentsAtClick = fixture.sent.filter(message => message.step === 'gemini-revival-send-intent').length;
    const authored = editor.textContent;
    editor.textContent = '';
    main.insertAdjacentHTML('beforeend', '<button aria-label="Stop generating"></button>');
    fixture.win.setTimeout(() => {
      if (routeChanged) fixture.win.history.replaceState({}, '', '/app/9f8a9b2c1d3e5f60');
      const row = document.createElement('user-query');
      row.innerHTML = '<div class="query-text"></div>';
      row.firstElementChild.textContent = authored;
      main.append(row);
      fixture.hook().observe();
    }, 20);
  });
  try {
    await fixture.hook().runCommand(id, true);
    await vi.waitFor(() => expect(document.querySelectorAll('user-query')).toHaveLength(2));
    const acks = fixture.sent.filter(message => message.type === 'ack' && message.id === id);
    expect(clicks).toBe(1);
    expect(intentsAtClick).toBe(1);
    if (routeChanged) {
      expect(acks.filter(message => message.status === 'sent')).toHaveLength(0);
      expect(acks).toMatchObject([{ status: 'failed', error: expect.stringContaining('chat-changed') }]);
    } else {
      expect(acks).toMatchObject([{ status: 'sent', conversationId: CONVERSATION }]);
      expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic()).toMatchObject({
        armed: true, sameAgentCommand: true
      });
    }
  } finally {
    fixture.win.__CLF_CONTENT_RECORDER__?.stop();
  }
});

it('does not arm a revived Gemini worker from queued ACK custody when the exact server receipt rejects', async () => {
  const id = 'fa1100ddcafe5678';
  const prompt = 'One new safe revival read';
  const fixture = startContentPage('/app/' + CONVERSATION + '?clf=' + id, [
    '<user-query><div class="query-text">Earlier request</div></user-query>',
    '<model-response><message-content>Earlier response</message-content></model-response>',
    '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>',
    '<button class="send-button" aria-label="Send"></button>'
  ].join(''), {
    command: { id, type: 'revive', provider: 'gemini', model: 'neon', reasoningEffort: 'high',
      agent: 'worker-1', conversationId: CONVERSATION, text: prompt },
    ackReplies: [
      { ok: true, queued: true, pending: 1 },
      { ok: false, status: 409, error: 'invalid_gemini_document_lease' }
    ]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.win.CLF_DOM.selectModelSettings = async () => true;
  let nativeSends = 0;
  fixture.win.CLF_DOM.send = async (params: any) => {
    if (await params.beforeSend?.(() => true) !== true) return false;
    nativeSends++;
    params.onSendClick?.();
    const editor = fixture.win.document.querySelector('.ql-editor');
    const user = fixture.win.document.createElement('user-query');
    const text = fixture.win.document.createElement('div');
    text.className = 'query-text';
    text.textContent = editor.textContent;
    user.append(text);
    fixture.win.document.querySelector('main').insertBefore(user, fixture.win.document.querySelector('rich-textarea'));
    editor.textContent = '';
    fixture.hook().observe();
    const accepted = fixture.win.CLF_DOM.messages().filter((row: any) => row.role === 'user').at(-1);
    expect(params.acceptUserReceipt?.(accepted, CONVERSATION)).toBe(true);
    return true;
  };
  await fixture.hook().runCommand(id, true);
  expect(nativeSends).toBe(1);
  expect(fixture.sent.filter((message: any) => message.type === 'ack').length).toBe(2);
  expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic()).toMatchObject({
    armed: false
  });
  expect(fixture.bridgeCalls).toHaveLength(0);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('arms a committed Gemini revival before optional composer cleanup can stall', async () => {
  const id = 'beef0011aabbccdd';
  const prompt = 'An approved single revival';
  const fixture = startContentPage('/app/' + CONVERSATION + '?clf=' + id, [
    '<user-query><div class="query-text">Earlier work</div></user-query>',
    '<model-response><message-content>Earlier finish</message-content></model-response>',
    '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>',
    '<button class="send-button" aria-label="Send"></button>'
  ].join(''), {
    command: { id, type: 'revive', provider: 'gemini', model: 'neon', reasoningEffort: 'high',
      agent: 'worker-1', conversationId: CONVERSATION, text: prompt },
    ackReplies: [{ ok: true, status: 200, data: {
      ok: true, final: true, committed: true, outcome: 'committed'
    } }]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.win.CLF_DOM.selectModelSettings = async () => true;
  const clearGate: { release?: () => void } = {};
  fixture.win.CLF_DOM.captureComposerDraft = () => ({
    current: () => true, clear: () => new Promise<void>(resolve => { clearGate.release = resolve; }),
    dispose: () => undefined
  });
  let nativeSends = 0;
  fixture.win.CLF_DOM.send = async (params: any) => {
    if (await params.beforeSend?.(() => true) !== true) return false;
    nativeSends++;
    params.onSendClick?.();
    const user = fixture.win.document.createElement('user-query');
    user.innerHTML = '<div class="query-text"></div>';
    user.querySelector('.query-text').textContent = fixture.win.document.querySelector('.ql-editor').textContent;
    fixture.win.document.querySelector('main').insertBefore(user,
      fixture.win.document.querySelector('rich-textarea'));
    fixture.win.document.querySelector('.ql-editor').textContent = '';
    fixture.hook().observe();
    const latest = fixture.win.CLF_DOM.messages().filter((row: any) => row.role === 'user').at(-1);
    expect(params.acceptUserReceipt?.(latest, CONVERSATION)).toBe(true);
    return true;
  };
  const delivery = fixture.hook().runCommand(id, true);
  try {
    await vi.waitFor(() => expect(nativeSends).toBe(1));
    await vi.waitFor(() => expect(clearGate.release).toBeTypeOf('function'), { timeout: 3200 });
    expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic()).toMatchObject({
      arm: 'armed', armed: true, sameAgentCommand: true
    });
  } finally {
    clearGate.release?.();
    await delivery;
    fixture.win.__CLF_CONTENT_RECORDER__?.stop();
  }
  expect(nativeSends).toBe(1);
});

it('refuses to arm on an explicit foreign-document ACK denial after one native Send', async () => {
  const id = '9988776655443322';
  const fixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    command: { id, type: 'worker', provider: 'gemini', model: 'argon',
      reasoningEffort: 'high', agent: 'worker-1', text: 'Safe fixture request' },
    ackReplies: [{ ok: false, status: 409, error: 'invalid_gemini_document_lease' }]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.win.history.replaceState({}, '', `/app?clf=${id}#clf=${id}`);
  fixture.win.CLF_DOM.selectModelSettings = async () => true;
  let nativeSends = 0;
  fixture.win.CLF_DOM.send = async (params: any) => {
    if (await params.beforeSend?.(() => true) !== true) return false;
    nativeSends++;
    params.onSendClick?.();
    const authored = fixture.win.document.querySelector('.ql-editor').textContent;
    fixture.win.history.replaceState({}, '', `/app/${CONVERSATION}`);
    const row = fixture.win.document.createElement('user-query');
    const text = fixture.win.document.createElement('div');
    text.className = 'query-text';
    text.textContent = authored;
    row.append(text);
    fixture.win.document.querySelector('main').append(row);
    fixture.win.document.querySelector('.ql-editor').textContent = '';
    fixture.hook().observe();
    const nativeRow = fixture.win.CLF_DOM.messages().find((item: any) => item.role === 'user');
    expect(params.acceptUserReceipt?.(nativeRow, CONVERSATION)).toBe(true);
    return true;
  };
  await fixture.hook().runCommand(id, true);
  expect(nativeSends).toBe(1);
  expect(fixture.sent.filter((message: any) => message.type === 'ack')).toHaveLength(1);
  expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic()).toMatchObject({
    arm: 'not-attempted', armed: false
  });
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('fails Gemini worker bootstrap before Send when model or Thinking is not pinned', async () => {
  const id = '0123456789abcdef';
  const pageFixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    command: { id, type: 'worker', provider: 'gemini', model: 'argon', reasoningEffort: null,
      agent: 'worker-1', text: 'Read a file without modifications' }
  });
  let sendClicks = 0;
  pageFixture.win.document.querySelector('.send-button').addEventListener('click', () => sendClicks++);
  await vi.waitFor(() => expect(pageFixture.hook()).toBeTruthy());
  pageFixture.win.history.replaceState({}, '', `/app?clf=${id}#clf=${id}`);
  await pageFixture.hook().runCommand(id, true);
  expect(sendClicks).toBe(0);
  expect(pageFixture.sent).toContainEqual(expect.objectContaining({
    type: 'ack', id, status: 'failed', error: expect.stringContaining('explicit available native mode and Thinking level')
  }));
  pageFixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('refuses the stale signed-out Gemini destination before the native picker or Send', async () => {
  const id = '0011223344556677';
  const pageFixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    signedOut: true,
    command: { id, type: 'worker', provider: 'gemini', model: 'argon', reasoningEffort: 'high',
      agent: 'worker-1', text: 'Read the staging README without modifying files' }
  });
  let sendClicks = 0;
  pageFixture.win.document.querySelector('.send-button').addEventListener('click', () => sendClicks++);
  await vi.waitFor(() => expect(pageFixture.hook()).toBeTruthy());
  pageFixture.win.history.replaceState({}, '', `/app?clf=${id}#clf=${id}`);
  await pageFixture.hook().runCommand(id, true);
  expect(sendClicks).toBe(0);
  expect(pageFixture.sent).toContainEqual(expect.objectContaining({
    type: 'ack', id, status: 'failed', error: expect.stringContaining('not confirmed signed in')
  }));
  expect(pageFixture.sent.some(message => message.type === 'mcp_bridge_tools')).toBe(false);
  pageFixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('reports only bounded Gemini receipt evidence and never retries a clicked ambiguous worker command', async () => {
  const id = 'cadb0000eefe1234';
  const pageFixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Gửi tin nhắn"></button>`, {
    command: { id, type: 'worker', provider: 'gemini', model: 'argon', reasoningEffort: 'high',
      agent: 'worker-1', text: 'Sensitive fixture body used only for testing' }
  });
  await vi.waitFor(() => expect(pageFixture.hook()).toBeTruthy());
  pageFixture.win.history.replaceState({}, '', `/app?clf=${id}#clf=${id}`);
  pageFixture.win.CLF_DOM.selectModelSettings = async () => true;
  let nativeClickCount = 0;
  // Isolate delivery->ACK wiring from the native DOM: no actual Send occurs.
  pageFixture.win.CLF_DOM.send = async (params: any) => {
    nativeClickCount++;
    params.onSendClick?.();
    params.onReceiptProbe?.({ state: 'visible-exact-source-rejected', newUser: true,
      exactVisible: true, contentMatched: false, receiptRejected: false,
      expectedLength: 40, observedLength: 40, conversationBound: false,
      nativeTextShape: { innerLength: 40, textLength: 46, sourcePrefix: 12, sourceSuffix: 7, sourceDifferent: true } });
    params.explain?.('not-accepted');
    return false;
  };
  await pageFixture.hook().runCommand(id, true);
  await pageFixture.hook().runCommand(id, true);
  expect(nativeClickCount).toBe(1);
  const fails = pageFixture.sent.filter(message => message.type === 'ack' && message.id === id && message.status === 'failed');
  expect(fails).toHaveLength(1);
  expect(fails[0]).toMatchObject({ id, status: 'failed',
    error: expect.stringContaining('visible-exact-source-rejected') });
  expect(fails[0].error).toContain('Gemini native Send receipt could not be confirmed');
  expect(fails[0].error).toContain('expected=40; observed=40; prefix=0; suffix=0; bound=false');
  expect(fails[0].error).toContain('nativeInner=40; nativeText=46; sourcePrefix=12; sourceSuffix=7; sourceDifferent=true');
  expect(fails[0].detail).not.toBe('transient');
  expect(JSON.stringify(fails)).not.toContain('Sensitive fixture body');
  pageFixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it.each(['page-busy', 'draft-changed', 'send-not-ready'])(
  'does not classify an irreversible Gemini native click followed by %s as transient', async reason => {
    const id = 'f0c0a0b0c0d0e0f0';
    const fixture = startContentPage('/app', `
      <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
      <button class="send-button" aria-label="Send"></button>`, {
      command: { id, type: 'worker', provider: 'gemini', model: 'neon', reasoningEffort: 'high',
        agent: 'worker-1', text: 'One uniquely owned native Send' }
    });
    await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
    fixture.win.history.replaceState({}, '', `/app?clf=${id}#clf=${id}`);
    fixture.win.CLF_DOM.selectModelSettings = async () => true;
    let clicks = 0;
    fixture.win.CLF_DOM.send = async (params: any) => {
      clicks++;
      params.onSendClick?.();
      params.onReceiptProbe?.({ state: 'chat-changed', expectedLength: 29,
        observedLength: 0, conversationBound: true });
      params.explain?.(reason);
      return false;
    };
    try {
      await fixture.hook().runCommand(id, true);
      await fixture.hook().runCommand(id, true);
      expect(clicks).toBe(1);
      const failures = fixture.sent.filter(message => message.type === 'ack' && message.id === id && message.status === 'failed');
      expect(failures).toHaveLength(1);
      expect(failures[0].detail).not.toBe('transient');
      expect(failures[0].error).toContain(reason);
    } finally {
      fixture.win.__CLF_CONTENT_RECORDER__?.stop();
    }
  }
);

it.each([
  { grantVisibility: false, keepHiddenAfterGrant: false, expectedClicks: 0 },
  { grantVisibility: true, keepHiddenAfterGrant: false, expectedClicks: 1 },
  { grantVisibility: true, keepHiddenAfterGrant: true, expectedClicks: 0 }
])('requires staging native visibility custody before a hidden worker Send: %j', async ({ grantVisibility, keepHiddenAfterGrant, expectedClicks }) => {
  const id = grantVisibility ? '1020304050607080' : '8070605040302010';
  const fixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    hiddenWorker: true, grantVisibility, keepHiddenAfterGrant,
    command: { id, type: 'worker', provider: 'gemini', model: 'argon', reasoningEffort: 'high',
      agent: 'worker-1', text: 'One read-only staging worker task' }
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.win.history.replaceState({}, '', `/app?clf=${id}#clf=${id}`);
  let modelPickerCalls = 0;
  fixture.win.CLF_DOM.selectModelSettings = async () => { modelPickerCalls++; return true; };
  let nativeClicks = 0;
  fixture.win.CLF_DOM.send = async (params: any) => {
    if (await params.beforeSend?.(() => true) === true) {
      nativeClicks++;
      params.onSendClick?.();
    }
    params.explain?.('not-accepted');
    return false;
  };
  await fixture.hook().runCommand(id, true);
  expect(fixture.sent.filter(message => message.type === 'gemini_worker_visibility')).toHaveLength(1);
  expect(nativeClicks).toBe(expectedClicks);
  expect(modelPickerCalls).toBe(grantVisibility && !keepHiddenAfterGrant ? 1 : 0);
  expect(fixture.win.document.visibilityState).toBe(grantVisibility && !keepHiddenAfterGrant ? 'visible' : 'hidden');
  await fixture.hook().runCommand(id, true);
  expect(nativeClicks).toBe(expectedClicks); // Every command ID remains single-use, even after an ambiguous click.
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('proceeds on an occluded main Gemini worker tab when FocusEmulation renderingReady is active even if visibilityState stays hidden', async () => {
  const id = '1234567890abcdef';
  const fixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    hiddenWorker: true, grantVisibility: true, renderingReady: true, keepHiddenAfterGrant: true,
    command: { id, type: 'worker', provider: 'gemini', model: 'neon', reasoningEffort: 'high',
      agent: 'worker-1', text: 'Background occluded main Gemini worker task' }
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.win.history.replaceState({}, '', `/app?clf=${id}#clf=${id}`);
  let modelPickerCalls = 0;
  fixture.win.CLF_DOM.selectModelSettings = async () => { modelPickerCalls++; return true; };
  let nativeClicks = 0;
  fixture.win.CLF_DOM.send = async (params: any) => {
    if (await params.beforeSend?.(() => true) === true) {
      nativeClicks++;
      params.onSendClick?.();
    }
    params.explain?.('not-accepted');
    return false;
  };
  await fixture.hook().runCommand(id, true);
  expect(fixture.win.document.visibilityState).toBe('hidden');
  expect(modelPickerCalls).toBe(1);
  expect(nativeClicks).toBe(1);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('reports only a bounded visibility denial code before any Gemini native Send', async () => {
  const id = 'feedfacefeedface';
  const fixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    hiddenWorker: true, visibilityError: 'visibility_window_unavailable',
    command: { id, type: 'worker', provider: 'gemini', model: 'argon', reasoningEffort: 'high',
      agent: 'worker-1', text: 'Read staging fixture' }
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.win.history.replaceState({}, '', `/app?clf=${id}#clf=${id}`);
  let nativeClicks = 0;
  fixture.win.CLF_DOM.send = async () => { nativeClicks++; return false; };
  await fixture.hook().runCommand(id, true);
  expect(nativeClicks).toBe(0);
  expect(fixture.sent).toContainEqual(expect.objectContaining({
    type: 'ack', id, status: 'failed',
    error: expect.stringContaining('(visibility_window_unavailable); nothing was sent.')
  }));
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('never silently falls back to default Gemini model during a resume after picker failure', async () => {
  const id = 'fedcba9876543210';
  const pageFixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    command: { id, type: 'resume', provider: 'gemini', model: 'argon', reasoningEffort: 'high',
      text: 'Resume the review without modifying files' }
  });
  let sendClicks = 0;
  pageFixture.win.document.querySelector('.send-button').addEventListener('click', () => sendClicks++);
  await vi.waitFor(() => expect(pageFixture.hook()).toBeTruthy());
  pageFixture.win.history.replaceState({}, '', `/app?clf=${id}#clf=${id}`);
  await pageFixture.hook().runCommand(id, true);
  expect(sendClicks).toBe(0);
  expect(pageFixture.sent).toContainEqual(expect.objectContaining({
    type: 'ack', id, status: 'failed', error: expect.stringContaining('model or reasoning is unavailable')
  }));
  pageFixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('records Gemini user and final assistant messages through the v22 DOM shim', async () => {
  const pageFixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Summarize this page</div></user-query>
    <model-response><message-content>The page is about a local project.</message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`);
  await vi.waitFor(() => expect(pageFixture.hook()).toBeTruthy());
  await pageFixture.hook().refreshFiber();
  await pageFixture.hook().pullActivity();
  pageFixture.hook().observe();
  await pageFixture.hook().flush();

  await vi.waitFor(() => {
    expect(pageFixture.events()).toContainEqual(expect.objectContaining({ kind: 'user_message', text: 'Summarize this page' }));
    expect(pageFixture.events()).toContainEqual(expect.objectContaining({ kind: 'assistant_message', text: 'The page is about a local project.', final: true }));
  });
  expect(pageFixture.sent.some(message => message.type === 'events')).toBe(true);
  pageFixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('prepares and sends app input from Gemini /app through content.js and the DOM adapter', async () => {
  const pageFixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`);
  const editor = pageFixture.win.document.querySelector('.ql-editor');
  const send = pageFixture.win.document.querySelector('.send-button');
  let sendClicks = 0;
  expect(pageFixture.win.CLF_DOM.isNewChatPage()).toBe(true);
  send.addEventListener('click', () => {
    sendClicks++;
    pageFixture.win.setTimeout(() => {
    pageFixture.win.history.replaceState({}, '', `/app/${CONVERSATION}`);
    const user = pageFixture.win.document.createElement('user-query');
    user.innerHTML = '<div class="query-text">Summarize this page</div>';
    pageFixture.win.document.querySelector('main').prepend(user);
    editor.textContent = '';
    editor.dispatchEvent(new pageFixture.win.InputEvent('input', { bubbles: true }));
    }, 0);
  });

  await vi.waitFor(() => expect(pageFixture.hook()).toBeTruthy());
  expect(await pageFixture.runtime({ type: 'clf-input-reuse-state' })).toMatchObject({ safe: true });
  expect(await pageFixture.runtime({ type: 'clf-prepare-desktop-input', id: INPUT_ID, provider: 'gemini' })).toMatchObject({ ready: true });
  expect(new URL(pageFixture.win.location.href).searchParams.get('cos-input')).toBe(INPUT_ID);
  const sentResult = await pageFixture.runtime({ type: 'clf-desktop-input', id: INPUT_ID, provider: 'gemini', conversationId: null });
  expect(sentResult, JSON.stringify({ sent: pageFixture.sent, url: pageFixture.win.location.href,
    editor: editor.textContent, clicks: send.clicked })).toEqual({ ok: true });
  expect(sendClicks).toBe(1);
  expect(pageFixture.sent).toContainEqual(expect.objectContaining({
    type: 'desktop_input', ack: true, conversationId: CONVERSATION,
    messageId: expect.any(String), owner: 'gemini-input-fixture'
  }));
  pageFixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('does not send the same Gemini input again while /app becomes /app/:id and user-query hydrates late', async () => {
  const pageFixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`);
  const send = pageFixture.win.document.querySelector('.send-button');
  let sendClicks = 0;
  send.addEventListener('click', () => {
    sendClicks++;
    pageFixture.win.history.replaceState({}, '', `/app/${CONVERSATION}`);
    pageFixture.win.setTimeout(() => {
      const user = pageFixture.win.document.createElement('user-query');
      user.innerHTML = '<div class="query-text">Summarize this page</div>';
      pageFixture.win.document.querySelector('main').prepend(user);
      const editor = pageFixture.win.document.querySelector('.ql-editor');
      editor.textContent = '';
      editor.dispatchEvent(new pageFixture.win.InputEvent('input', { bubbles: true }));
    }, 80);
  });

  await vi.waitFor(() => expect(pageFixture.hook()).toBeTruthy());
  expect(await pageFixture.runtime({ type: 'clf-prepare-desktop-input', id: INPUT_ID, provider: 'gemini' })).toMatchObject({ ready: true });
  const offer = { type: 'clf-desktop-input', id: INPUT_ID, provider: 'gemini', conversationId: null };
  const first = pageFixture.runtime(offer);
  await vi.waitFor(() => expect(sendClicks).toBe(1));

  expect(await pageFixture.runtime(offer)).toEqual({ ok: false });
  await expect(first).resolves.toEqual({ ok: true });
  expect(sendClicks).toBe(1);
  expect(pageFixture.sent.filter(message => message.type === 'desktop_input' && message.authorize)).toHaveLength(1);
  expect(pageFixture.sent.filter(message => message.type === 'desktop_input' && message.ack)).toHaveLength(1);
  pageFixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('keeps a freshly sent Gemini worker alive across exactly its first native /app conversation route', async () => {
  const pageFixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Gửi tin nhắn"></button>`);
  await vi.waitFor(() => expect(pageFixture.hook()).toBeTruthy());
  const lifetime = pageFixture.hook().submittedSendLifetimeForTest(null);
  expect(lifetime()).toBe(true);
  pageFixture.win.history.replaceState({}, '', `/app/${CONVERSATION}`);
  pageFixture.hook().observe();
  expect(lifetime()).toBe(true);
  // Gemini can transiently return to the id-less composer route while
  // rehydrating. Null never binds a conversation, but does not alone prove
  // the owned one left; the *next different concrete* route must still revoke.
  pageFixture.win.history.replaceState({}, '', '/app');
  pageFixture.hook().observe();
  expect(lifetime()).toBe(true);
  pageFixture.win.history.replaceState({}, '', `/app/${CONVERSATION}`);
  pageFixture.hook().observe();
  expect(lifetime()).toBe(true);
  pageFixture.win.history.replaceState({}, '', '/app/1111111111111111');
  pageFixture.hook().observe();
  expect(lifetime()).toBe(false);
  pageFixture.win.history.replaceState({}, '', `/app/${CONVERSATION}`);
  pageFixture.hook().observe();
  expect(lifetime()).toBe(false);
  pageFixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('classifies an unbound Gemini native route without granting receipt or inferring a retry', async () => {
  const fixture = startContentPage('/app', '<rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>');
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  const diagnose = fixture.hook().unboundGeminiRouteStateForTest;
  expect(diagnose(14_999, false, null)).toBeNull();
  expect(diagnose(Number.NaN, false, null)).toBeNull();
  expect(diagnose(15_000, true, null)).toBe('bind-route-stalled-generating');
  expect(diagnose(15_000, false, null)).toBe('bind-route-stalled-idle');
  expect(diagnose(15_000, false, 'gemini_native_request_error')).toBe('bind-native-request-error');
  expect(diagnose(15_000, true, 'gemini_native_request_unfulfilled')).toBe('bind-native-request-unfulfilled');
  expect(diagnose(14_999, false, null, true)).toBeNull();
  expect(diagnose(15_000, false, null, true)).toBe('bind-native-user-vanished');
  expect(diagnose(15_000, false, 'gemini_native_request_error', true)).toBe('bind-native-request-error');
  expect(diagnose(15_000, false, 'arbitrary-injected-error')).toBe('bind-route-stalled-idle');
  expect(fixture.sent.filter((message: any) => message.type === 'ack')).toHaveLength(0);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('bootstraps an app-owned Gemini opening once without replacing its original prompt', async () => {
  const pageFixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    opening: true,
    toolRows: [{ name: 'read_file', description: 'Read a file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }]
  });
  const editor = pageFixture.win.document.querySelector('.ql-editor');
  const send = pageFixture.win.document.querySelector('.send-button');
  let submitted = '';
  let sendClicks = 0;
  send.addEventListener('click', () => {
    sendClicks++;
    submitted = editor.textContent;
    pageFixture.win.setTimeout(() => {
      pageFixture.win.history.replaceState({}, '', `/app/${CONVERSATION}`);
      const user = pageFixture.win.document.createElement('user-query');
      const text = pageFixture.win.document.createElement('div');
      text.className = 'query-text';
      text.textContent = submitted;
      user.append(text);
      pageFixture.win.document.querySelector('main').append(user);
      editor.textContent = '';
      editor.dispatchEvent(new pageFixture.win.InputEvent('input', { bubbles: true }));
    }, 0);
  });
  await vi.waitFor(() => expect(pageFixture.hook()).toBeTruthy());
  const originalPrompt = 'Summarize this page';
  const duplicateBootstrap = await pageFixture.hook().withGeminiMcpBootstrapForTest(
    originalPrompt, 'session:session-gemini-opening-0001', () => true
  );
  expect(duplicateBootstrap).toContain(originalPrompt);
  expect(duplicateBootstrap.match(/## Local CoS MCP tools/g)).toHaveLength(1);
  expect(duplicateBootstrap).toContain('Plain JSON, an unmarked code block');
  expect(duplicateBootstrap).toContain('"cos_mcp":true');
  expect(duplicateBootstrap).toContain('END your assistant response immediately');
  expect(duplicateBootstrap).toContain('in a NEW user turn');
  expect(pageFixture.sent.filter(message => message.type === 'mcp_bridge_tools')).toHaveLength(1);
  expect(await pageFixture.runtime({ type: 'clf-prepare-desktop-input', id: INPUT_ID, provider: 'gemini' })).toMatchObject({ ready: true });
  expect(await pageFixture.runtime({ type: 'clf-desktop-input', id: INPUT_ID, provider: 'gemini', conversationId: null })).toEqual({ ok: true });
  expect(sendClicks).toBe(1);
  expect(submitted).toContain('Summarize this page');
  expect(submitted).toContain('## Local CoS MCP tools (cos-mcp v1)');
  expect(submitted).toContain('read_file');
  expect(submitted).toContain('"surface":"core"');
  expect(submitted.match(/## Local CoS MCP tools/g)).toHaveLength(1);
  expect(pageFixture.sent.filter(message => message.type === 'mcp_bridge_tools')).toHaveLength(1);
  pageFixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('accepts only complete exact cos-mcp fences and caps the result envelope at 30000 characters', async () => {
  const pageFixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`);
  await vi.waitFor(() => expect(pageFixture.hook()).toBeTruthy());
  const parsed = pageFixture.hook().parseGeminiMcpFences([
    '```cos-mcp', '{"surface":"core","name":"read_file","arguments":{}}', '```',
    '```cos-mcp extra', '{"surface":"core","name":"read_file","arguments":{}}', '```',
    '```cos-mcp', '{"surface":"core","name":"read_file","arguments":{}}'
  ].join('\n'));
  expect(parsed).toHaveLength(1);
  expect(pageFixture.hook().parseGeminiMcpCall(parsed[0])).toMatchObject({
    surface: 'core', name: 'read_file', arguments: {}
  });
  const result = pageFixture.hook().boundedGeminiMcpResult([{
    callId: 'gemini-test', surface: 'core', name: 'read_file', ok: true, output: 'x'.repeat(40_000)
  }]);
  expect(result.length).toBeLessThanOrEqual(30_000);
  expect(result).toContain('cos-mcp-result');
  expect(result).toContain('[truncated]');
  pageFixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('recognizes Angular cos-mcp headers and marked JSON without claiming ordinary JSON blocks', async () => {
  const pageFixture = startContentPage(`/app/${CONVERSATION}`, `
    <model-response><message-content>
      <code-block><div class="code-block-decoration"><span>cos-mcp</span></div><pre><code>{"surface":"core","name":"read_file","arguments":{}}</code></pre></code-block>
      <pre><code class="language-json">{"cos_mcp":true,"surface":"core","name":"list_files","arguments":{}}</code></pre>
      <pre><code class="language-json">{"surface":"core","name":"not_a_tool","arguments":{}}</code></pre>
    </message-content></model-response>`);
  await vi.waitFor(() => expect(pageFixture.hook()).toBeTruthy());
  const assistant = pageFixture.win.document.querySelector('message-content');
  const blocks = pageFixture.hook().geminiMcpBlocksFromMessageForTest({ rawText: '' }, assistant);

  expect(blocks).toHaveLength(2);
  expect(blocks[0]).toMatchObject({ marked: true, text: '{"surface":"core","name":"read_file","arguments":{}}' });
  expect(blocks[1]).toMatchObject({ marked: false, text: '{"cos_mcp":true,"surface":"core","name":"list_files","arguments":{}}' });
  expect(pageFixture.hook().parseGeminiMcpCall(blocks[0])).toMatchObject({ surface: 'core', name: 'read_file' });
  expect(pageFixture.hook().parseGeminiMcpCall(blocks[1])).toMatchObject({ surface: 'core', name: 'list_files' });
  pageFixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('extracts exact marked MCP JSON from native Gemini code-container without a pre element', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <model-response><message-content>
      <code-block><div class="code-block-decoration"><span>JSON</span></div>
        <code class="code-container formatted">{"cos_mcp":true,"surface":"core","name":"read","arguments":{"paths":["/gemini-smoke/README.md"]}}</code></code-block>
      <code-block><div class="code-block-decoration"><span>JSON</span></div>
        <code class="code-container formatted">{"surface":"core","name":"unmarked","arguments":{}}</code></code-block>
    </message-content></model-response>`);
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  const node = fixture.win.document.querySelector('model-response');
  const blocks = fixture.hook().geminiMcpBlocksFromMessageForTest({ rawText: 'JSON\nordinary rendered text' }, node);
  expect(blocks).toHaveLength(1);
  expect(blocks[0]).toMatchObject({ marked: false,
    text: '{"cos_mcp":true,"surface":"core","name":"read","arguments":{"paths":["/gemini-smoke/README.md"]}}' });
  expect(fixture.hook().parseGeminiMcpCall(blocks[0])).toMatchObject({ surface: 'core', name: 'read' });
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('auto-sends a repair request when a marked cos-mcp block contains invalid JSON', async () => {
  const pageFixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Read the project README.</div></user-query>
    <model-response><message-content><code-block><div class="code-block-decoration"><span>cos-mcp</span></div><pre><code>{"surface":"core","name":</code></pre></code-block></message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`);
  const editor = pageFixture.win.document.querySelector('.ql-editor');
  const send = pageFixture.win.document.querySelector('.send-button');
  let sendClicks = 0;
  send.addEventListener('click', () => {
    sendClicks++;
    const resultText = editor.textContent;
    pageFixture.win.setTimeout(() => {
      const user = pageFixture.win.document.createElement('user-query');
      const text = pageFixture.win.document.createElement('div');
      text.className = 'query-text';
      text.textContent = resultText;
      user.append(text);
      pageFixture.win.document.querySelector('main').append(user);
      editor.textContent = '';
      editor.dispatchEvent(new pageFixture.win.InputEvent('input', { bubbles: true }));
    }, 0);
  });
  await vi.waitFor(() => expect(pageFixture.hook()).toBeTruthy());
  pageFixture.hook().observe();
  // This is a fixture for an authenticated native worker Send: an old
  // historical code block must NEVER execute just because Fiber scanned it.
  const receiptId = pageFixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user').id;
  expect(pageFixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, 'aa11223344556677', receiptId)).toBe(true);
  await pageFixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  await new Promise(resolve => setTimeout(resolve, 1250));
  await pageFixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  await vi.waitFor(() => expect(sendClicks).toBe(1));
  await vi.waitFor(() => {
    const resultRow = pageFixture.win.document.querySelector('main')?.lastElementChild;
    expect(resultRow?.textContent).toContain('cos-mcp-result');
    expect(resultRow?.textContent).toContain('Invalid JSON in cos-mcp block:');
    expect(resultRow?.textContent).toContain('Please re-emit valid JSON.');
  });
  expect(pageFixture.bridgeCalls).toHaveLength(0);
  pageFixture.win.__CLF_CONTENT_RECORDER__?.stop();
});


it.each(['missing native receipt', 'lost grant reply', 'route moved during grant', 'source changed during grant'] as const)(
  'does not replay a completed Gemini MCP result after content restart with %s', async interruption => {
    const completed = new Map<string, any>();
    const intents = new Set<string>();
    const commandId = 'c0ffee1122334455';
    let executions = 0;
    let clicks = 0;
    const render = async (attempt: number) => {
      const initialClicks = clicks;
      const fixture = startContentPage(`/app/${CONVERSATION}`, `
        <user-query id="user-${attempt}"><div class="query-text">Read a fixture safely</div></user-query>
        <model-response id="assistant-${attempt}"><message-content><pre><code class="language-cos-mcp"></code></pre></message-content></model-response>
        <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
        <button class="send-button" aria-label="Send"></button>`, {
        toolRows: [{ name: 'read', inputSchema: { type: 'object' } }],
        mcpReply: message => {
          if (!completed.has(message.callId)) {
            executions++;
            completed.set(message.callId, { ok: true, status: 200, data: {
              ok: true, content: [{ type: 'text', text: 'durably completed read' }]
            } });
          }
          return completed.get(message.callId);
        },
        resultIntent: message => {
          const key = JSON.stringify([message.conversationId, message.agentCommandId, message.resultTurn]);
          if (intents.has(key)) return { ok: false, error: 'gemini_result_already_armed' };
          intents.add(key);
          if (attempt === 1 && interruption === 'lost grant reply') throw new Error('message port closed');
          if (attempt === 1 && interruption === 'route moved during grant') {
            fixture.win.history.replaceState({}, '', '/app/0123456789abcdef');
          }
          if (attempt === 1 && interruption === 'source changed during grant') {
            fixture.win.document.querySelector('code').textContent = JSON.stringify({
              surface: 'core', name: 'read', arguments: { paths: ['different-source.txt'] }
            });
          }
          return { ok: true, authorized: true };
        }
      });
      fixture.win.document.querySelector('code').textContent = JSON.stringify({
        surface: 'core', name: 'read', arguments: { paths: ['fixture.txt'] }
      });
      fixture.win.document.querySelector('.send-button').addEventListener('click', () => { clicks++; });
      await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
      fixture.hook().observe();
      const user = fixture.win.CLF_DOM.messages()[0];
      expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, commandId, user.id)).toBe(true);
      await vi.waitFor(() => {
        expect(fixture.bridgeCalls).toHaveLength(1);
        expect(clicks > initialClicks || fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic().dispatched).toBe(true);
      }, { timeout: 3500 });
      expect(fixture.win.document.querySelectorAll('user-query')).toHaveLength(1);
      fixture.win.__CLF_CONTENT_RECORDER__.stop();
      fixture.win.close();
    };
    await render(1);
    await render(2);
    expect(clicks).toBe(interruption === 'missing native receipt' ? 1 : 0);
    expect(intents.size).toBe(1);
    expect(executions).toBe(1);
  }
);

it.each(['unknown outcome', 'malformed result', 'denied storage', 'implicit grant'] as const)(
  'leaves the Gemini composer untouched after %s', async condition => {
    const fixture = startContentPage(`/app/${CONVERSATION}`, `
      <user-query><div class="query-text">Read a fixture</div></user-query>
      <model-response><message-content><pre><code class="language-cos-mcp"></code></pre></message-content></model-response>
      <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
      <button class="send-button" aria-label="Send"></button>`, {
      toolRows: [{ name: 'read', inputSchema: { type: 'object' } }],
      mcpReply: () => condition === 'unknown outcome'
        ? { ok: false, status: 503, data: { error: 'call_outcome_unknown' } }
        : { ok: true, status: 200, data: condition === 'malformed result'
            ? { unexpected: true } : { ok: true, content: [{ type: 'text', text: 'durable read' }] } },
      resultIntent: () => condition === 'denied storage'
        ? { ok: false, error: 'gemini_result_intent_storage_denied' } : { ok: true }
    });
    fixture.win.document.querySelector('code').textContent = JSON.stringify({
      surface: 'core', name: 'read', arguments: { paths: ['fixture.txt'] }
    });
    const clicked = vi.fn();
    fixture.win.document.querySelector('.send-button').addEventListener('click', clicked);
    await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
    fixture.hook().observe();
    const receipt = fixture.win.CLF_DOM.messages()[0].id;
    expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, 'aa11223344556677', receipt)).toBe(true);
    await vi.waitFor(() => expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic().dispatched).toBe(true),
      { timeout: 3500 });
    expect(fixture.bridgeCalls).toHaveLength(1);
    const grants = fixture.sent.filter(message => message.type === 'gemini_mcp_result_intent');
    expect(grants).toHaveLength(condition === 'unknown outcome' || condition === 'malformed result' ? 0 : 1);
    expect(clicked).not.toHaveBeenCalled();
    expect(fixture.win.CLF_DOM.composerAuthoredText()).toBe('');
    fixture.win.__CLF_CONTENT_RECORDER__.stop();
  }
);

it('arms a distinct successor from the native Gemini result receipt and sends the completed finish result', async () => {
  const commandId = 'c0ffee1122334455';
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Read a fixture</div></user-query>
    <model-response><message-content><pre><code class="language-cos-mcp"></code></pre></message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    toolRows: ['read', 'agents'].map(name => ({ name, inputSchema: { type: 'object' } })),
    mcpReply: message => ({ ok: true, status: 200, data: { ok: true,
      content: [{ type: 'text', text: message.name === 'agents' ? 'The worker finish call completed.' : 'read completed' }]
    } })
  });
  const doc = fixture.win.document;
  const editor = doc.querySelector('.ql-editor');
  doc.querySelector('code').textContent = JSON.stringify({ surface: 'core', name: 'read',
    arguments: { paths: ['fixture.txt'] } });
  const nativeResults: string[] = [];
  doc.querySelector('.send-button').addEventListener('click', () => {
    const result = editor.textContent;
    nativeResults.push(result);
    fixture.win.setTimeout(() => {
      const user = doc.createElement('user-query');
      user.innerHTML = '<div class="query-text"></div>';
      user.querySelector('.query-text').textContent = result;
      doc.querySelector('main').append(user);
      editor.textContent = '';
      editor.innerText = '';
      editor.dispatchEvent(new fixture.win.InputEvent('input', { bubbles: true }));
      if (nativeResults.length === 1) {
        const assistant = doc.createElement('model-response');
        assistant.innerHTML = '<message-content><div aria-busy="true"><pre><code class="language-cos-mcp"></code></pre></div></message-content>';
        assistant.querySelector('code').textContent = JSON.stringify({ surface: 'core', name: 'agents',
          arguments: { action: 'finish', result: 'read completed' } });
        doc.querySelector('main').append(assistant);
      }
    }, 0);
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const receipt = fixture.win.CLF_DOM.messages()[0].id;
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, commandId, receipt)).toBe(true);
  await vi.waitFor(() => expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic()).toMatchObject({
    candidate: true, signatureStarted: true, terminal: false
  }), { timeout: 3000 });
  const nativeClock = Date.now.bind(Date);
  const advance = vi.spyOn(fixture.win.Date, 'now').mockImplementation(() => nativeClock() + 16_000);
  try {
    void fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    await vi.waitFor(() => expect(nativeResults, JSON.stringify({
      state: fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic(),
      bridgeCalls: fixture.bridgeCalls.length
    })).toHaveLength(2), { timeout: 4000 });
  } finally {
    advance.mockRestore();
  }
  expect(nativeResults[0]).toContain('read completed');
  expect(nativeResults[1]).toContain('The worker finish call completed.');
  expect(fixture.bridgeCalls.map(message => message.name)).toEqual(['read', 'agents']);
  expect(fixture.sent.filter(message => message.type === 'gemini_mcp_result_intent')).toEqual([0, 1].map(resultTurn =>
    expect.objectContaining({ conversationId: CONVERSATION, agentCommandId: commandId, resultTurn })));
  fixture.win.__CLF_CONTENT_RECORDER__.stop();
});

it('executes stable final Gemini fences once and sends multiple tool results in one message', async () => {
  const toolRows = [
    { name: 'list_files', description: 'List files', inputSchema: { type: 'object' } },
    { name: 'read_file', description: 'Read a file', inputSchema: { type: 'object' } }
  ];
  const pageFixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">List then read.</div></user-query>
    <model-response><message-content></message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, { toolRows, deferFirstBridgeCall: true });
  const assistant = pageFixture.win.document.querySelector('message-content');
  assistant.innerHTML = `First call:<pre><code class="language-cos-mcp">${JSON.stringify({ surface: 'core', name: 'list_files', arguments: { path: '.' } })}</code></pre>` +
    `Then:<pre><code class="language-cos-mcp">${JSON.stringify({ surface: 'core', name: 'read_file', arguments: { path: 'README.md' } })}</code></pre>`;
  const editor = pageFixture.win.document.querySelector('.ql-editor');
  const send = pageFixture.win.document.querySelector('.send-button');
  let sendClicks = 0;
  send.addEventListener('click', () => {
    sendClicks++;
    const resultText = editor.textContent;
    pageFixture.win.setTimeout(() => {
      const user = pageFixture.win.document.createElement('user-query');
      const text = pageFixture.win.document.createElement('div');
      text.className = 'query-text';
      text.textContent = resultText;
      user.append(text);
      pageFixture.win.document.querySelector('main').append(user);
      editor.textContent = '';
      editor.dispatchEvent(new pageFixture.win.InputEvent('input', { bubbles: true }));
    }, 0);
  });
  await vi.waitFor(() => expect(pageFixture.hook()).toBeTruthy());
  pageFixture.hook().observe();
  await vi.waitFor(() => expect(pageFixture.win.CLF_DOM.conversationId()).toBe(CONVERSATION));
  const extractedBlocks = pageFixture.hook().geminiMcpBlocksFromMessageForTest(
    { rawText: assistant.textContent }, assistant.closest('model-response')
  );
  expect(extractedBlocks).toHaveLength(2);
  expect(pageFixture.hook().parseGeminiMcpCall(extractedBlocks[0])).toMatchObject({ name: 'list_files' });
  const receiptId = pageFixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user').id;
  expect(pageFixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, '9988776655443322', receiptId)).toBe(true);
  await pageFixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  await new Promise(resolve => setTimeout(resolve, 1250));
  const firstScan = pageFixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  await vi.waitFor(() => expect(pageFixture.bridgeCalls).toHaveLength(1));
  expect(pageFixture.bridgeCalls[0]).toMatchObject({
    type: 'mcp_bridge_call', surface: 'core', name: 'list_files',
    arguments: { path: '.' }, conversationId: CONVERSATION, callId: expect.stringMatching(/^gemini-/)
  });
  await pageFixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  expect(pageFixture.bridgeCalls).toHaveLength(1);
  pageFixture.releaseFirstBridgeCall();
  await firstScan;
  await vi.waitFor(() => expect(pageFixture.bridgeCalls).toHaveLength(2));
  await vi.waitFor(() => expect(sendClicks).toBe(1));
  await vi.waitFor(() => {
    const row = pageFixture.win.document.querySelector('main')?.lastElementChild;
    expect(row?.textContent).toContain('cos-mcp-result');
    expect(row?.textContent).toContain('mock tool output');
    expect(row?.textContent).toContain('read failed safely');
  });
  expect(pageFixture.bridgeCalls[1]).toMatchObject({ name: 'read_file', arguments: { path: 'README.md' } });
  const resultRow = pageFixture.win.document.querySelector('main')?.lastElementChild;
  const resultText = resultRow?.textContent || '';
  expect(resultText.match(/cos-mcp-result/g)).toHaveLength(2);
  expect(resultText).toContain('"name":"list_files"');
  expect(resultText).toContain('"ok":true');
  expect(resultText).toContain('"result":"mock tool output"');
  expect(resultText).toContain('"name":"read_file"');
  expect(resultText).toContain('"ok":false');
  expect(resultText).toContain('"result":"read failed safely"');
  expect(resultText).not.toContain('"output":');
  await pageFixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  expect(pageFixture.bridgeCalls).toHaveLength(2);
  expect(sendClicks).toBe(1);
  pageFixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('dispatches only a broker-owned, settled native Gemini assistant fence without a ChatGPT Fiber stamp', async () => {
  const markup = `
    <user-query><div class="query-text">Read the safe staging file.</div></user-query>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`;
  const fixture = startContentPage(`/app/${CONVERSATION}`, markup, {
    toolRows: [{ name: 'read', description: 'Read-only Core file', inputSchema: { type: 'object' } }]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const commandId = '1234567890abcdef';
  const receiptId = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user').id;
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, commandId)).toBe(false);
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, commandId, 'wrong-native-receipt')).toBe(false);
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, commandId, receiptId)).toBe(true);
  const node = fixture.win.document.createElement('model-response');
  const code = JSON.stringify({ cos_mcp: true, surface: 'core', name: 'read',
    arguments: { paths: ['/gemini-smoke/README.md'] }, callId: 'native-current-only-001' });
  node.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
  node.querySelector('code').textContent = code;
  fixture.win.document.querySelector('main').insertBefore(node, fixture.win.document.querySelector('rich-textarea'));
  expect(node.hasAttribute('data-clf-fiber-turn')).toBe(false);
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  expect(fixture.bridgeCalls).toHaveLength(0);
  await new Promise(resolve => setTimeout(resolve, 1250));
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1));
  expect(fixture.bridgeCalls[0]).toMatchObject({
    type: 'mcp_bridge_call', surface: 'core', name: 'read',
    conversationId: CONVERSATION, agentCommandId: commandId, callId: 'native-current-only-001',
    arguments: { paths: ['/gemini-smoke/README.md'] }
  });
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  expect(fixture.bridgeCalls).toHaveLength(1);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('automatically rechecks one stable ACK-owned Gemini assistant fence without a second DOM mutation', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Owned native read</div></user-query>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    toolRows: [{ name: 'read', description: 'Read a safe fixture', inputSchema: { type: 'object' } }]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const receipt = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user').id;
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, '1234567890abcdef', receipt)).toBe(true);
  const node = fixture.win.document.createElement('model-response');
  node.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
  node.querySelector('code').textContent = JSON.stringify({ cos_mcp: true, surface: 'core', name: 'read',
    arguments: { paths: ['/gemini-smoke/README.md'] }, callId: 'auto-owned-scan-001' });
  fixture.win.document.querySelector('main').insertBefore(node, fixture.win.document.querySelector('rich-textarea'));
  // The terminal mutation provides ONE scan. No other explicit observer call
  // or UI mutation follows: the owned stability timer must perform the recheck.
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  expect(fixture.bridgeCalls).toHaveLength(0);
  await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1), { timeout: 3000 });
  expect(fixture.bridgeCalls[0]).toMatchObject({ name: 'read', surface: 'core',
    agentCommandId: '1234567890abcdef', callId: 'auto-owned-scan-001' });
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(fixture.bridgeCalls).toHaveLength(1);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('settles an ACK-owned Gemini read first rendered after a five-minute native thinking turn', async () => {
  const commandId = 'cafe0000f00d0001';
  const markup = [
    '<user-query><div class="query-text">A slow but authorized Neon read</div></user-query>',
    '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>',
    '<button class="send-button" aria-label="Send"></button>'
  ].join('');
  const fixture = startContentPage('/app/' + CONVERSATION, markup, {
    toolRows: [{ name: 'read', description: 'Read-only fixture', inputSchema: { type: 'object' } }]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const receipt = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user').id;
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, commandId, receipt)).toBe(true);

  // Fast-forward only the synthetic document clock. The old native Send and
  // the exact broker ACK are already established and never attempted again.
  const hostNow = Date.now.bind(Date);
  const shiftStart = hostNow();
  const lateClock = vi.spyOn(fixture.win.Date, 'now').mockImplementation(() =>
    shiftStart + 6 * 60_000 + (hostNow() - shiftStart));
  try {
    await new Promise(resolve => setTimeout(resolve, 1400));
    expect(fixture.bridgeCalls).toHaveLength(0);
    const node = fixture.win.document.createElement('model-response');
    node.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
    node.querySelector('code').textContent = JSON.stringify({
      cos_mcp: true, surface: 'core', name: 'read',
      arguments: { paths: ['/gemini-smoke/README.md'] }, callId: 'late-thinking-native-001'
    });
    fixture.win.document.querySelector('main').insertBefore(
      node, fixture.win.document.querySelector('rich-textarea'));
    // Exactly one terminal observer tick. No further DOM mutation follows.
    await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1), { timeout: 3400 });
    expect(fixture.bridgeCalls[0]).toMatchObject({
      type: 'mcp_bridge_call', surface: 'core', name: 'read',
      conversationId: CONVERSATION, agentCommandId: commandId,
      callId: 'late-thinking-native-001'
    });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(fixture.bridgeCalls).toHaveLength(1);
  } finally {
    lateClock.mockRestore();
    fixture.win.__CLF_CONTENT_RECORDER__?.stop();
  }
});

it('starts a bounded MCP settlement scan when ACK arms after the exact native assistant is already final', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Late ACK-owned read</div></user-query>
    <model-response><message-content><pre><code class="language-json"></code></pre></message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>`, {
    toolRows: [{ name: 'read', inputSchema: { type: 'object' } }]
  });
  fixture.win.document.querySelector('model-response code').textContent = JSON.stringify({
    cos_mcp: true, surface: 'core', name: 'read',
    arguments: { paths: ['/gemini-smoke/README.md'] }, callId: 'late-ack-owned-001'
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe(); // Final DOM already stable BEFORE this new ACK-owned turn is armed.
  const receipt = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user').id;
  expect(fixture.bridgeCalls).toHaveLength(0);
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, 'abcdefabcdef1234', receipt)).toBe(true);
  // Never call observe() or manually dispatch again. Arm must initiate scan,
  // and the existing stability timer must recheck once after 1250ms.
  await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1), { timeout: 3000 });
  expect(fixture.bridgeCalls[0]).toMatchObject({
    type: 'mcp_bridge_call', name: 'read', agentCommandId: 'abcdefabcdef1234',
    callId: 'late-ack-owned-001'
  });
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('keeps one bounded ACK-owned scan when the native Gemini final appears after ACK without another observer tick', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Deferred native final</div></user-query>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
      toolRows: [{ name: 'read', description: 'Read-only fixture', inputSchema: { type: 'object' } }]
    });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const receipt = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user').id;
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION,
    'fedcba9876543210', receipt)).toBe(true);
  await Promise.resolve();
  // Mimic a provider final after the first empty ACK scan. Deliberately do
  // NOT call observe() or dispatch manually: only the bounded receipt retry
  // may notice the later reply and send its tool request once.
  const response = fixture.win.document.createElement('model-response');
  response.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
  response.querySelector('code').textContent = JSON.stringify({ cos_mcp: true,
    surface: 'core', name: 'read', arguments: { paths: ['/gemini-smoke/README.md'] },
    callId: 'late-native-final-001' });
  fixture.win.document.querySelector('main').append(response);
  await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1), { timeout: 5000 });
  expect(fixture.bridgeCalls[0]).toMatchObject({
    type: 'mcp_bridge_call', surface: 'core', name: 'read',
    agentCommandId: 'fedcba9876543210', callId: 'late-native-final-001'
  });
  await new Promise(resolve => setTimeout(resolve, 1450));
  expect(fixture.bridgeCalls).toHaveLength(1);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('rechecks the same ACK-owned Gemini MCP request after a temporary composer ownership guard clears', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">One committed worker read</div></user-query>
    <model-response><message-content><pre><code class="language-json"></code></pre></message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox">Temporary owner draft</div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
      toolRows: [{ name: 'read', description: 'Read-only fixture', inputSchema: { type: 'object' } }]
    });
  fixture.win.document.querySelector('model-response code').textContent = JSON.stringify({
    cos_mcp: true, surface: 'core', name: 'read',
    arguments: { paths: ['/gemini-smoke/README.md'] }, callId: 'owner-recheck-001'
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const receipt = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user').id;
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION,
    'a0b1c2d3e4f50617', receipt)).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 1400));
  expect(fixture.bridgeCalls).toHaveLength(0);
  // Do not re-arm, call observe(), or synthesize another Send after releasing
  // the temporary guard. The same one-shot ACK receipt must still be eligible.
  const editor = fixture.win.document.querySelector('.ql-editor');
  editor.textContent = '';
  editor.innerText = '';
  await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1), { timeout: 4500 });
  expect(fixture.bridgeCalls[0]).toMatchObject({
    type: 'mcp_bridge_call', name: 'read', surface: 'core',
    agentCommandId: 'a0b1c2d3e4f50617', callId: 'owner-recheck-001'
  });
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('exposes only bounded staging MCP guard diagnostics without granting a tool call', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Native owned read</div></user-query>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>`, {
    toolRows: [{ name: 'read', inputSchema: { type: 'object' } }]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const diagnostic = fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic;
  expect(typeof diagnostic).toBe('function');
  expect(diagnostic()).toMatchObject({ arm: 'not-attempted', armed: false, nativeBlocks: 0 });
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION,
    'ab12345678901234', 'wrong-receipt')).toBe(false);
  expect(diagnostic()).toMatchObject({ arm: 'native-user-receipt-refused', armed: false });
  expect(fixture.bridgeCalls).toHaveLength(0);
  expect(JSON.stringify(diagnostic())).not.toContain('Native owned read');
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
  expect(diagnostic()).toBeNull();
});

it('arms a committed native Gemini MCP turn after exact Angular user-row remount, never from a second user', async () => {
  const prompt = 'ExactnativeGeminiopeningreceipt';
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">${prompt}</div></user-query>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>`);
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const old = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user');
  const accepted = { node: old.node, id: old.id, text: prompt, route: null, at: Date.now() };
  const bound = { conversationId: CONVERSATION, epoch: 0, messageId: old.id };
  const newUser = fixture.win.document.createElement('user-query');
  newUser.innerHTML = `<div class="query-text">${prompt}</div>`;
  old.node.replaceWith(newUser);
  const current = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user');
  expect(current.id).not.toBe(old.id);
  expect(fixture.hook().armGeminiMcpAfterCommittedWorkerAckForTest(CONVERSATION,
    '9876543210abcdef', bound, accepted, prompt)).toBe(true);
  expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic()).toMatchObject({
    arm: 'armed', armed: true, sameAgentCommand: true, sameConversation: true
  });
  expect(fixture.bridgeCalls).toHaveLength(0);
  const extraUser = fixture.win.document.createElement('user-query');
  extraUser.innerHTML = `<div class="query-text">${prompt}</div>`;
  fixture.win.document.querySelector('main').append(extraUser);
  expect(fixture.hook().armGeminiMcpAfterCommittedWorkerAckForTest(CONVERSATION,
    '9876543210abcdef', bound, accepted, prompt)).toBe(false);
  expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic().arm).toBe('committed-ack-remount-refused');
  expect(fixture.bridgeCalls).toHaveLength(0);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('re-proves one committed Gemini revival after the latest native user row remounts in an existing chat', async () => {
  const prompt = 'Unique approved revival content';
  const fixture = startContentPage('/app/' + CONVERSATION, [
    '<user-query><div class="query-text">Earlier distinct task</div></user-query>',
    '<model-response><message-content>Earlier result</message-content></model-response>',
    '<user-query><div class="query-text">' + prompt + '</div></user-query>',
    '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>'
  ].join(''), { toolRows: [{ name: 'read', inputSchema: { type: 'object' } }] });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const old = fixture.win.CLF_DOM.messages().filter((row: any) => row.role === 'user').at(-1);
  const accepted = { node: old.node, id: old.id, text: prompt.replace(/\s+/g, ''), route: CONVERSATION, at: Date.now() };
  const remounted = fixture.win.document.createElement('user-query');
  remounted.innerHTML = '<div class="query-text">' + prompt + '</div>';
  old.node.replaceWith(remounted);
  const current = fixture.win.CLF_DOM.messages().filter((row: any) => row.role === 'user').at(-1);
  expect(current.id).not.toBe(old.id);
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, '1122334455667788', old.id)).toBe(false);
  const remountArmed = fixture.hook().armGeminiMcpAfterCommittedRevivalAckForTest(
    CONVERSATION, '1122334455667788', accepted, prompt);
  expect(remountArmed, JSON.stringify(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic())).toBe(true);
  expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic()).toMatchObject({
    arm: 'armed', armed: true, sameAgentCommand: true, sameConversation: true
  });
  const response = fixture.win.document.createElement('model-response');
  response.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
  response.querySelector('code').textContent = JSON.stringify({
    cos_mcp: true, surface: 'core', name: 'read',
    arguments: { paths: ['/gemini-smoke/README.md'] }, callId: 'revival-remounted-read-001'
  });
  fixture.win.document.querySelector('main').insertBefore(response, fixture.win.document.querySelector('rich-textarea'));
  await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1), { timeout: 3400 });
  expect(fixture.bridgeCalls[0]).toMatchObject({
    type: 'mcp_bridge_call', surface: 'core', name: 'read',
    conversationId: CONVERSATION, agentCommandId: '1122334455667788',
    callId: 'revival-remounted-read-001'
  });
  const unrelated = fixture.win.document.createElement('user-query');
  unrelated.innerHTML = '<div class="query-text">An unrelated later user</div>';
  fixture.win.document.querySelector('main').append(unrelated);
  expect(fixture.hook().armGeminiMcpAfterCommittedRevivalAckForTest(
    CONVERSATION, '1122334455667788', accepted, prompt)).toBe(false);
  expect(fixture.bridgeCalls).toHaveLength(1);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('recovers the exact SECOND committed Gemini MCP turn when Angular unmounts the new user row during revival ACK', async () => {
  const commandId = '546540f9ecc6db16';
  const firstTask = 'Earlier completed independent MCP assignment';
  const secondTask = 'NEON-V19-SECOND-20261120-01 read only line three from the approved fixture';
  const firstHistory = [
    `<user-query><div class="query-text">${firstTask}</div></user-query>`,
    '<model-response><message-content>Earlier authenticated Core.read request</message-content></model-response>',
    '<user-query><div class="query-text">Earlier cos-mcp-result Core.read</div></user-query>',
    '<model-response><message-content>Earlier authenticated agents.message request</message-content></model-response>',
    '<user-query><div class="query-text">Earlier cos-mcp-result agents.message</div></user-query>',
    '<model-response><message-content>Earlier authenticated agents.finish request</message-content></model-response>',
    '<user-query><div class="query-text">Earlier cos-mcp-result agents.finish</div></user-query>',
    '<model-response><message-content>First task completed, worker sleeping</message-content></model-response>',
    '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>',
    '<button class="send-button" aria-label="Send"></button>'
  ].join('');
  let releaseCommittedAck!: (receipt: any) => void;
  const committedAck = new Promise<any>(resolve => { releaseCommittedAck = resolve; });
  const fixture = startContentPage(`/app/${CONVERSATION}?clf=${commandId}`, firstHistory, {
    command: { id: commandId, type: 'revive', provider: 'gemini', model: 'neon',
      reasoningEffort: 'high', agent: 'worker-32', conversationId: CONVERSATION, text: secondTask },
    ackReplies: [committedAck],
    toolRows: [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.win.CLF_DOM.selectModelSettings = async () => true;
  let nativeSendCount = 0;
  let acceptedNativeRow: any = null;
  fixture.win.CLF_DOM.send = async (params: any) => {
    if (await params.beforeSend?.(() => true) !== true) return false;
    nativeSendCount++;
    params.onSendClick?.();
    const user = fixture.win.document.createElement('user-query');
    const text = fixture.win.document.createElement('div');
    text.className = 'query-text';
    text.textContent = fixture.win.document.querySelector('.ql-editor').textContent;
    user.append(text);
    fixture.win.document.querySelector('main').insertBefore(user,
      fixture.win.document.querySelector('rich-textarea'));
    fixture.win.document.querySelector('.ql-editor').textContent = '';
    fixture.win.document.querySelector('.ql-editor').innerText = '';
    fixture.hook().observe();
    acceptedNativeRow = fixture.win.CLF_DOM.messages().filter((row: any) => row.role === 'user').at(-1);
    expect(params.acceptUserReceipt?.(acceptedNativeRow, CONVERSATION)).toBe(true);
    return true;
  };
  const delivery = fixture.hook().runCommand(commandId, true);
  try {
    await vi.waitFor(() => expect(fixture.sent.filter((msg: any) => msg.type === 'ack')).toHaveLength(1));
    expect(nativeSendCount).toBe(1);
    expect(acceptedNativeRow?.node?.isConnected).toBe(true);
    // The committed app ACK arrives while Angular has temporarily removed the
    // exact new user-query. The old completed chain is still in this document.
    // Unlike a historical duplicate, the new receipt's node was connected and
    // accepted by THIS native Send before the remount began.
    acceptedNativeRow.node.remove();
    releaseCommittedAck({ ok: true, status: 200, data: {
      ok: true, final: true, committed: true, outcome: 'committed'
    } });
    await delivery;
    expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic()).toMatchObject({
      workerAckPhase: 'committed-revival-row-settling',
      arm: 'revival-ack-row-settling', revivalReproofTimerActive: true, armed: false
    });
    expect(fixture.bridgeCalls).toHaveLength(0);
    const remounted = fixture.win.document.createElement('user-query');
    const text = fixture.win.document.createElement('div');
    text.className = 'query-text';
    text.textContent = secondTask;
    remounted.append(text);
    const response = fixture.win.document.createElement('model-response');
    response.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
    response.querySelector('code').textContent = JSON.stringify({
      cos_mcp: true, surface: 'core', name: 'read',
      arguments: { paths: ['/gemini-smoke/README.md'], start_line: 3, end_line: 3 },
      callId: 'v19-second-committed-read-001'
    });
    const composer = fixture.win.document.querySelector('rich-textarea');
    fixture.win.document.querySelector('main').insertBefore(remounted, composer);
    fixture.win.document.querySelector('main').insertBefore(response, composer);
    // No second native Send, no synthetic ACK, and no direct test-hook arm.
    // A finite same-document re-proof must recover the committed MCP observer.
    await vi.waitFor(() => expect(fixture.bridgeCalls, JSON.stringify({
      diagnostic: fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic(),
      messages: fixture.win.CLF_DOM.messages().map((row: any) => ({
        role: row.role, id: row.id, textLength: row.text.length
      })),
      sentKinds: fixture.sent.map((item: any) => item.type),
      nativeSendCount
    })).toHaveLength(1), { timeout: 4500 });
    expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic()).toMatchObject({
      workerAckPhase: 'committed-revival-armed',
      arm: 'armed', revivalReproofTimerActive: false
    });
    expect(fixture.bridgeCalls[0]).toMatchObject({
      type: 'mcp_bridge_call', surface: 'core', name: 'read',
      conversationId: CONVERSATION, agentCommandId: commandId,
      callId: 'v19-second-committed-read-001'
    });
    // A second native Send is the authenticated cos-mcp-result, not a replay
    // of the already committed worker instruction.
    expect(nativeSendCount).toBe(2);
    await new Promise(resolve => setTimeout(resolve, 1400));
    expect(fixture.bridgeCalls).toHaveLength(1);
  } finally {
    fixture.win.__CLF_CONTENT_RECORDER__?.stop();
  }
});

it.each([{ ok: false }, { ok: true }])('requires explicit durable Gemini Send authorization for %j', async reply => {
  const commandId = 'aaccbbdd11223344';
  const fixture = startContentPage(`/app/${CONVERSATION}?clf=${commandId}`, [
    '<user-query><div class="query-text">Earlier completed task</div></user-query>',
    '<model-response><message-content>Prior final</message-content></model-response>',
    '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>',
    '<button class="send-button" aria-label="Send"></button>'
  ].join(''), {
    command: { id: commandId, type: 'revive', provider: 'gemini', model: 'neon', reasoningEffort: 'high',
      agent: 'worker-1', conversationId: CONVERSATION, text: 'New native task requires durable intent' },
    revivalIntentReplies: [reply]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.win.CLF_DOM.selectModelSettings = async () => true;
  let clicks = 0;
  fixture.win.CLF_DOM.send = async (params: any) => {
    if (await params.beforeSend?.(() => true) === true) {
      clicks++;
      params.onSendClick?.();
    } else params.explain?.('send-not-authorized');
    return false;
  };
  try {
    await fixture.hook().runCommand(commandId, true);
    expect(fixture.sent.filter(message => message.type === 'command_step' &&
      message.step === 'gemini-revival-send-intent')).toHaveLength(1);
    expect(fixture.sent.find(message => message.step === 'gemini-revival-send-intent')).toMatchObject({
      conversationId: CONVERSATION, id: commandId
    });
    expect(clicks).toBe(0);
    expect(fixture.sent.filter(message => message.type === 'ack' && message.status === 'sent')).toHaveLength(0);
  } finally { fixture.win.__CLF_CONTENT_RECORDER__?.stop(); }
});

it('refuses a committed revival remount when an identical historical prompt makes the row ambiguous', async () => {
  const commandId = 'bbaa998877665544';
  const repeated = 'Repeated exact assignment';
  let releaseAck!: (receipt: any) => void;
  const ack = new Promise<any>(resolve => { releaseAck = resolve; });
  const fixture = startContentPage(`/app/${CONVERSATION}?clf=${commandId}`, [
    `<user-query><div class="query-text">${repeated}</div></user-query>`,
    '<model-response><message-content>Completed previous assignment</message-content></model-response>',
    '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>',
    '<button class="send-button" aria-label="Send"></button>'
  ].join(''), {
    command: { id: commandId, type: 'revive', provider: 'gemini', model: 'neon',
      reasoningEffort: 'high', agent: 'worker-32', conversationId: CONVERSATION, text: repeated },
    ackReplies: [ack],
    toolRows: [{ name: 'read', inputSchema: { type: 'object' } }]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.win.CLF_DOM.selectModelSettings = async () => true;
  let nativeSends = 0;
  let submittedNode: any;
  fixture.win.CLF_DOM.send = async (params: any) => {
    if (await params.beforeSend?.(() => true) !== true) return false;
    nativeSends++;
    params.onSendClick?.();
    const node = fixture.win.document.createElement('user-query');
    node.innerHTML = `<div class="query-text">${repeated}</div>`;
    fixture.win.document.querySelector('main').insertBefore(node,
      fixture.win.document.querySelector('rich-textarea'));
    const editor = fixture.win.document.querySelector('.ql-editor');
    editor.textContent = '';
    editor.innerText = '';
    fixture.hook().observe();
    const user = fixture.win.CLF_DOM.messages().filter((row: any) => row.role === 'user').at(-1);
    submittedNode = user.node;
    expect(params.acceptUserReceipt?.(user, CONVERSATION)).toBe(true);
    return true;
  };
  const delivery = fixture.hook().runCommand(commandId, true);
  try {
    await vi.waitFor(() => expect(fixture.sent.filter((m: any) => m.type === 'ack')).toHaveLength(1));
    expect(nativeSends).toBe(1);
    expect(fixture.win.CLF_DOM.messages().filter((r: any) => r.role === 'user' &&
      r.text === repeated).length, 'duplicate historical and accepted user before unmount').toBe(2);
    submittedNode.remove();
    releaseAck({ ok: true, status: 200, data: { ok: true, final: true,
      committed: true, outcome: 'committed' } });
    await delivery;
    expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic().armed,
      JSON.stringify(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic())).toBe(false);
    const replacement = fixture.win.document.createElement('user-query');
    replacement.innerHTML = `<div class="query-text">${repeated}</div>`;
    const response = fixture.win.document.createElement('model-response');
    response.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
    response.querySelector('code').textContent = JSON.stringify({ cos_mcp: true,
      surface: 'core', name: 'read', arguments: { paths: ['/gemini-smoke/README.md'] } });
    const composer = fixture.win.document.querySelector('rich-textarea');
    fixture.win.document.querySelector('main').insertBefore(replacement, composer);
    fixture.win.document.querySelector('main').insertBefore(response, composer);
    expect(fixture.win.CLF_DOM.messages().filter((r: any) => r.role === 'user' &&
      r.text === repeated).length, 'duplicate historical and remounted user after ACK').toBe(2);
    await new Promise(resolve => setTimeout(resolve, 1550));
    expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic()).toMatchObject({
      arm: 'revival-ack-proof-refused', armed: false
    });
    expect(fixture.bridgeCalls).toHaveLength(0);
    expect(nativeSends).toBe(1);
  } finally {
    fixture.win.__CLF_CONTENT_RECORDER__?.stop();
  }
});

it.each([
  ['outbox-queued', { ok: true, queued: true, pending: 1 }],
  ['server-denied', { ok: false, status: 409, error: 'invalid_gemini_document_lease' }]
] as const)('never arms a remounted revival after %s without a committed server ACK', async (_case, ackReply) => {
  const commandId = 'ccdd112233445566';
  const task = 'New independent assignment with committed-ACK requirement';
  let releaseAck!: (receipt: any) => void;
  const ack = new Promise<any>(resolve => { releaseAck = resolve; });
  const fixture = startContentPage(`/app/${CONVERSATION}?clf=${commandId}`, [
    '<user-query><div class="query-text">Earlier completed task</div></user-query>',
    '<model-response><message-content>Earlier tool result</message-content></model-response>',
    '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>',
    '<button class="send-button" aria-label="Send"></button>'
  ].join(''), {
    command: { id: commandId, type: 'revive', provider: 'gemini', model: 'neon',
      reasoningEffort: 'high', agent: 'worker-32', conversationId: CONVERSATION, text: task },
    ackReplies: [ack],
    toolRows: [{ name: 'read', inputSchema: { type: 'object' } }]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.win.CLF_DOM.selectModelSettings = async () => true;
  let nativeSends = 0;
  let acceptedNode: any;
  fixture.win.CLF_DOM.send = async (params: any) => {
    if (await params.beforeSend?.(() => true) !== true) return false;
    nativeSends++;
    params.onSendClick?.();
    const node = fixture.win.document.createElement('user-query');
    node.innerHTML = `<div class="query-text">${task}</div>`;
    const editor = fixture.win.document.querySelector('.ql-editor');
    fixture.win.document.querySelector('main').insertBefore(node,
      fixture.win.document.querySelector('rich-textarea'));
    editor.textContent = '';
    editor.innerText = '';
    fixture.hook().observe();
    const row = fixture.win.CLF_DOM.messages().filter((r: any) => r.role === 'user').at(-1);
    acceptedNode = row.node;
    expect(params.acceptUserReceipt?.(row, CONVERSATION)).toBe(true);
    return true;
  };
  const delivery = fixture.hook().runCommand(commandId, true);
  try {
    await vi.waitFor(() => expect(fixture.sent.filter((msg: any) => msg.type === 'ack')).toHaveLength(1));
    expect(nativeSends).toBe(1);
    acceptedNode.remove();
    releaseAck(ackReply);
    if (_case === 'outbox-queued') {
      // The existing transport may requery the identical ACK; it must never
      // generate another native worker Send or treat custody as commitment.
      await vi.waitFor(() => expect(fixture.sent.filter((m: any) => m.type === 'ack').length).toBeGreaterThan(1),
        { timeout: 3000 });
    } else {
      await delivery;
    }
    const remounted = fixture.win.document.createElement('user-query');
    remounted.innerHTML = `<div class="query-text">${task}</div>`;
    const assistant = fixture.win.document.createElement('model-response');
    assistant.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
    assistant.querySelector('code').textContent = JSON.stringify({ cos_mcp: true, surface: 'core',
      name: 'read', arguments: { paths: ['/gemini-smoke/README.md'] } });
    const composer = fixture.win.document.querySelector('rich-textarea');
    fixture.win.document.querySelector('main').insertBefore(remounted, composer);
    fixture.win.document.querySelector('main').insertBefore(assistant, composer);
    await new Promise(resolve => setTimeout(resolve, 1200));
    expect(fixture.bridgeCalls).toHaveLength(0);
    expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic().armed).toBe(false);
    expect(nativeSends).toBe(1);
  } finally {
    fixture.win.__CLF_CONTENT_RECORDER__?.stop();
  }
});

it.each(['recorder-stopped', 'foreign-route', 'expired-window'] as const)(
  'revival remount timer cannot dispatch an authenticated MCP after %s', async ending => {
    const id = 'deadcafe11223344';
    const task = 'One approved revival before the recorder owner disappears';
    let releaseAck!: (receipt: any) => void;
    const ack = new Promise<any>(resolve => { releaseAck = resolve; });
    const fixture = startContentPage(`/app/${CONVERSATION}?clf=${id}`, [
      '<user-query><div class="query-text">Prior independent task</div></user-query>',
      '<model-response><message-content>Prior completed worker reply</message-content></model-response>',
      '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>',
      '<button class="send-button" aria-label="Send"></button>'
    ].join(''), {
      command: { id, type: 'revive', provider: 'gemini', model: 'neon',
        reasoningEffort: 'high', agent: 'worker-32', conversationId: CONVERSATION, text: task },
      ackReplies: [ack],
      toolRows: [{ name: 'read', inputSchema: { type: 'object' } }]
    });
    await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
    fixture.win.CLF_DOM.selectModelSettings = async () => true;
    let sends = 0;
    let accepted: any;
    fixture.win.CLF_DOM.send = async (params: any) => {
      if (await params.beforeSend?.(() => true) !== true) return false;
      sends++;
      params.onSendClick?.();
      const row = fixture.win.document.createElement('user-query');
      row.innerHTML = `<div class="query-text">${task}</div>`;
      fixture.win.document.querySelector('main').insertBefore(row,
        fixture.win.document.querySelector('rich-textarea'));
      const editor = fixture.win.document.querySelector('.ql-editor');
      editor.textContent = '';
      editor.innerText = '';
      fixture.hook().observe();
      accepted = fixture.win.CLF_DOM.messages().filter((r: any) => r.role === 'user').at(-1).node;
      expect(params.acceptUserReceipt?.(fixture.win.CLF_DOM.messages().at(-1), CONVERSATION)).toBe(true);
      return true;
    };
    const delivery = fixture.hook().runCommand(id, true);
    try {
      await vi.waitFor(() => expect(fixture.sent.filter((msg: any) => msg.type === 'ack')).toHaveLength(1));
      accepted.remove();
      releaseAck({ ok: true, status: 200, data: { ok: true, final: true,
        committed: true, outcome: 'committed' } });
      await delivery;
      expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic()).toMatchObject({
        arm: 'revival-ack-row-settling', armed: false, revivalReproofTimerActive: true
      });
      if (ending === 'foreign-route') {
        fixture.win.history.replaceState({}, '', '/app/ffffffffffffffff');
        fixture.hook().observe();
      } else if (ending === 'expired-window') {
        const naturalNow = fixture.win.Date.now.bind(fixture.win.Date);
        const dateStub = vi.spyOn(fixture.win.Date, 'now').mockImplementation(() => naturalNow() + 9_000);
        try {
          await vi.waitFor(() => expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic()).toMatchObject({
            workerAckPhase: 'committed-revival-row-expired',
            arm: 'revival-ack-row-settle-expired', revivalReproofTimerActive: false, armed: false
          }), { timeout: 2000 });
        } finally {
          dateStub.mockRestore();
        }
      } else {
        fixture.win.__CLF_CONTENT_RECORDER__.stop();
      }
      const newRow = fixture.win.document.createElement('user-query');
      newRow.innerHTML = `<div class="query-text">${task}</div>`;
      const response = fixture.win.document.createElement('model-response');
      response.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
      response.querySelector('code').textContent = JSON.stringify({ cos_mcp: true,
        surface: 'core', name: 'read', arguments: { paths: ['/gemini-smoke/README.md'] } });
      const composer = fixture.win.document.querySelector('rich-textarea');
      fixture.win.document.querySelector('main').insertBefore(newRow, composer);
      fixture.win.document.querySelector('main').insertBefore(response, composer);
      await new Promise(resolve => setTimeout(resolve, 1000));
      expect(fixture.bridgeCalls).toHaveLength(0);
      expect(sends).toBe(1);
    } finally {
      fixture.win.__CLF_CONTENT_RECORDER__?.stop();
    }
  }
);

it('re-proves and dispatches a committed Gemini revival when Angular remounts the user row AFTER fast ACK arming', async () => {
  const id = 'cafe998877665544';
  const task = 'Follow-up check after fast localhost revival ACK';
  const fixture = startContentPage(`/app/${CONVERSATION}?clf=${id}`, [
    '<user-query><div class="query-text">Prior wave 1 task</div></user-query>',
    '<model-response><message-content>Prior wave 1 completed reply</message-content></model-response>',
    '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>',
    '<button class="send-button" aria-label="Send"></button>'
  ].join(''), {
    command: { id, type: 'revive', provider: 'gemini', model: 'neon',
      reasoningEffort: 'high', agent: 'worker-1', conversationId: CONVERSATION, text: task },
    ackReplies: [{ ok: true, status: 200, data: { ok: true, final: true, committed: true, outcome: 'committed' } }],
    toolRows: [{ name: 'read', inputSchema: { type: 'object' } }]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.win.CLF_DOM.selectModelSettings = async () => true;
  let optimisticNode: any = null;
  let resultSends = 0;
  fixture.win.CLF_DOM.send = async (params: any) => {
    if (await params.beforeSend?.(() => true) !== true) return false;
    params.onSendClick?.();
    if (!optimisticNode) {
      const row = fixture.win.document.createElement('user-query');
      row.innerHTML = `<div class="query-text">${task}</div>`;
      fixture.win.document.querySelector('main').insertBefore(row, fixture.win.document.querySelector('rich-textarea'));
      optimisticNode = row;
    } else {
      resultSends++;
      const editor = fixture.win.document.querySelector('.ql-editor');
      const row = fixture.win.document.createElement('user-query');
      row.innerHTML = `<div class="query-text">${editor.textContent || ''}</div>`;
      fixture.win.document.querySelector('main').insertBefore(row, fixture.win.document.querySelector('rich-textarea'));
    }
    const editor = fixture.win.document.querySelector('.ql-editor');
    editor.textContent = '';
    editor.innerText = '';
    fixture.hook().observe();
    const lastUser = fixture.win.CLF_DOM.messages().filter((r: any) => r.role === 'user').at(-1);
    expect(params.acceptUserReceipt?.(lastUser, CONVERSATION)).toBe(true);
    return true;
  };
  try {
    await fixture.hook().runCommand(id, true);
    expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic()).toMatchObject({ armed: true });
    // Now simulate Gemini Neon High finishing thinking 10s AFTER ACK already armed optimisticNode:
    // Angular replaces optimisticNode with a brand-new user-query DOM element + assistant tool call.
    const canonicalUser = fixture.win.document.createElement('user-query');
    canonicalUser.innerHTML = `<div class="query-text">${task}</div>`;
    optimisticNode.replaceWith(canonicalUser);
    const response = fixture.win.document.createElement('model-response');
    response.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
    response.querySelector('code').textContent = JSON.stringify({
      cos_mcp: true, surface: 'core', name: 'read', arguments: { paths: ['/gemini-smoke/README.md'] }
    });
    fixture.win.document.querySelector('main').insertBefore(response, fixture.win.document.querySelector('rich-textarea'));
    fixture.hook().observe();
    await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1), { timeout: 3000 });
    await vi.waitFor(() => expect(resultSends).toBe(1), { timeout: 3000 });
  } finally {
    fixture.win.__CLF_CONTENT_RECORDER__?.stop();
  }
});

it('refuses to re-prove a Gemini revival from a duplicate historic text or stale native receipt', async () => {
  const prompt = 'Repeated content';
  const fixture = startContentPage('/app/' + CONVERSATION, [
    '<user-query><div class="query-text">' + prompt + '</div></user-query>',
    '<model-response><message-content>Historic result</message-content></model-response>',
    '<user-query><div class="query-text">' + prompt + '</div></user-query>',
    '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>'
  ].join(''));
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const old = fixture.win.CLF_DOM.messages().filter((row: any) => row.role === 'user').at(-1);
  const accepted = { node: old.node, id: old.id, text: prompt.replace(/\s+/g, ''), route: CONVERSATION, at: Date.now() };
  const remounted = fixture.win.document.createElement('user-query');
  remounted.innerHTML = '<div class="query-text">' + prompt + '</div>';
  old.node.replaceWith(remounted);
  const arm = fixture.hook().armGeminiMcpAfterCommittedRevivalAckForTest;
  expect(arm(CONVERSATION, 'abcdef0011223344', accepted, prompt)).toBe(false);
  expect(arm(CONVERSATION, 'abcdef0011223344',
    { ...accepted, at: Date.now() - 41_000 }, prompt)).toBe(false);
  expect(arm(CONVERSATION, 'abcdef0011223344',
    { ...accepted, route: 'ffffffffffffffff' }, prompt)).toBe(false);
  expect(fixture.bridgeCalls).toHaveLength(0);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('rejects expired native-click receipt and mismatched broker ACK when re-proving an Angular remount', async () => {
  const prompt = 'OneverifiednativeSend';
  const fixture = startContentPage(`/app/${CONVERSATION}`,
    `<user-query><div class="query-text">${prompt}</div></user-query>`);
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const user = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user');
  const accepted = { node: user.node, id: user.id, text: prompt, route: null, at: Date.now() };
  const bound = { conversationId: CONVERSATION, epoch: 0, messageId: user.id };
  const arm = fixture.hook().armGeminiMcpAfterCommittedWorkerAckForTest;
  expect(arm(CONVERSATION, '9876543210abcdef', { ...bound, conversationId: 'ffffffffffffffff' },
    accepted, prompt)).toBe(false);
  expect(arm(CONVERSATION, '9876543210abcdef', bound,
    { ...accepted, at: Date.now() - 41000 }, prompt)).toBe(false);
  expect(arm(CONVERSATION, '9876543210abcdef', bound,
    { ...accepted, text: 'ChangedNativeSend' }, prompt)).toBe(false);
  expect(fixture.bridgeCalls).toHaveLength(0);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('dispatches only the exact second Gemini MCP request after an authenticated result user remount', async () => {
  const resultText = '```cos-mcp-result\n{"ok":true,"result":"read completed"}\n```';
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Initial broker-owned request</div></user-query>
    <model-response><message-content><div>Previous authenticated read</div></message-content></model-response>
    <user-query><div class="query-text"></div></user-query>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>`, {
    toolRows: [{ name: 'agents', inputSchema: { type: 'object' } }]
  });
  fixture.win.document.querySelectorAll('user-query .query-text')[1].textContent = resultText;
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const original = fixture.win.CLF_DOM.messages();
  const priorAssistantId = original[1].id;
  const resultUserId = original[2].id;
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, 'f00dbabecafe0001', resultUserId)).toBe(true);
  fixture.hook().setGeminiResultReceiptForTest({ at: Date.now(), text: resultText, priorAssistantId });
  const remounted = fixture.win.document.createElement('user-query');
  remounted.innerHTML = `<div class="query-text"></div>`;
  remounted.querySelector('.query-text').textContent = resultText;
  fixture.win.document.querySelectorAll('user-query')[1].replaceWith(remounted);
  const final = fixture.win.document.createElement('model-response');
  final.innerHTML = `<message-content><pre><code class="language-json"></code></pre></message-content>`;
  final.querySelector('code').textContent = JSON.stringify({ cos_mcp: true, surface: 'core', name: 'agents',
    arguments: { action: 'message', to: 'prime', text: 'Authenticated read completed' } });
  fixture.win.document.querySelector('main').insertBefore(final, fixture.win.document.querySelector('rich-textarea'));
  await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1), { timeout: 3000 });
  expect(fixture.bridgeCalls[0]).toMatchObject({ type: 'mcp_bridge_call', surface: 'core', name: 'agents',
    agentCommandId: 'f00dbabecafe0001' });
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('arms the second authenticated Gemini MCP tool turn when its accepted result user remounts before arming', async () => {
  const resultText = 'One unique authenticated result for the first Core.read';
  const fixture = startContentPage('/app/' + CONVERSATION, [
    '<user-query><div class="query-text">Original worker request</div></user-query>',
    '<model-response><message-content>Prior authenticated read request</message-content></model-response>',
    '<user-query><div class="query-text"></div></user-query>',
    '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>'
  ].join(''), { toolRows: [{ name: 'agents', inputSchema: { type: 'object' } }] });
  fixture.win.document.querySelectorAll('user-query .query-text')[1].textContent = resultText;
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const rows = fixture.win.CLF_DOM.messages();
  const owner = { conversationId: CONVERSATION, epoch: 0, messageId: rows[1].id };
  const accepted = { id: rows[2].id, node: rows[2].node, at: Date.now(),
    conversationId: CONVERSATION, priorAssistantId: rows[1].id,
    text: resultText.replace(/\s+/g, '') };
  const replacement = fixture.win.document.createElement('user-query');
  replacement.innerHTML = '<div class="query-text"></div>';
  replacement.querySelector('.query-text').textContent = resultText;
  rows[2].node.replaceWith(replacement);
  expect(fixture.win.CLF_DOM.messages()[2].id).not.toBe(accepted.id);
  expect(fixture.hook().armGeminiMcpAfterAcceptedResultSendForTest(owner,
    '33221100ffeeddcc', accepted, resultText)).toBe(true);
  const assistant = fixture.win.document.createElement('model-response');
  assistant.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
  assistant.querySelector('code').textContent = JSON.stringify({
    cos_mcp: true, surface: 'core', name: 'agents',
    arguments: { action: 'message', to: 'prime', text: 'Verified read result' }
  });
  fixture.win.document.querySelector('main').insertBefore(assistant,
    fixture.win.document.querySelector('rich-textarea'));
  await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1), { timeout: 3200 });
  expect(fixture.bridgeCalls[0]).toMatchObject({
    type: 'mcp_bridge_call', surface: 'core', name: 'agents',
    agentCommandId: '33221100ffeeddcc', conversationId: CONVERSATION
  });
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('refuses result pre-arm remount when its source, lifetime or original assistant is not exact', async () => {
  const text = 'Authenticated unique tool result';
  const fixture = startContentPage('/app/' + CONVERSATION, [
    '<user-query><div class="query-text">Worker request</div></user-query>',
    '<model-response><message-content>Prior authenticated tool call</message-content></model-response>',
    '<user-query><div class="query-text"></div></user-query>',
    '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>'
  ].join(''));
  fixture.win.document.querySelectorAll('user-query .query-text')[1].textContent = text;
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const rows = fixture.win.CLF_DOM.messages();
  const owner = { conversationId: CONVERSATION, epoch: 0, messageId: rows[1].id };
  const accepted = { id: rows[2].id, node: rows[2].node, at: Date.now(),
    conversationId: CONVERSATION, priorAssistantId: rows[1].id,
    text: text.replace(/\s+/g, '') };
  const replacement = fixture.win.document.createElement('user-query');
  replacement.innerHTML = '<div class="query-text"></div>';
  replacement.querySelector('.query-text').textContent = text;
  rows[2].node.replaceWith(replacement);
  const arm = fixture.hook().armGeminiMcpAfterAcceptedResultSendForTest;
  expect(arm(owner, 'eeff001122334455', { ...accepted, at: Date.now() - 41_000 }, text)).toBe(false);
  expect(arm(owner, 'eeff001122334455',
    { ...accepted, conversationId: 'ffffffffffffffff' }, text)).toBe(false);
  expect(arm({ ...owner, messageId: 'other-assistant' }, 'eeff001122334455', accepted, text)).toBe(false);
  expect(arm(owner, 'eeff001122334455', accepted, 'other result payload')).toBe(false);
  expect(fixture.bridgeCalls).toHaveLength(0);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it.each(['different-result', 'extra-user', 'old-receipt', 'other-conversation'])(
  'refuses Gemini MCP result remount when %s breaks receipt ownership', async condition => {
    const resultText = '```cos-mcp-result\n{"ok":true}\n```';
    const fixture = startContentPage(`/app/${CONVERSATION}`, `
      <user-query><div class="query-text">Initial original</div></user-query>
      <model-response><message-content>Previous read</message-content></model-response>
      <user-query><div class="query-text"></div></user-query>
      <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>`, {
      toolRows: [{ name: 'agents', inputSchema: { type: 'object' } }]
    });
    fixture.win.document.querySelectorAll('user-query .query-text')[1].textContent = resultText;
    await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
    fixture.hook().observe();
    const rows = fixture.win.CLF_DOM.messages();
    expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, 'f00dbabecafe0001', rows[2].id)).toBe(true);
    fixture.hook().setGeminiResultReceiptForTest({
      at: Date.now() - (condition === 'old-receipt' ? 41000 : 0),
      text: resultText, priorAssistantId: rows[1].id
    });
    const remount = fixture.win.document.createElement('user-query');
    remount.innerHTML = `<div class="query-text"></div>`;
    remount.querySelector('.query-text').textContent = condition === 'different-result' ? 'wrong payload' : resultText;
    fixture.win.document.querySelectorAll('user-query')[1].replaceWith(remount);
    if (condition === 'extra-user') {
      const extra = fixture.win.document.createElement('user-query');
      extra.innerHTML = '<div class="query-text">Unrelated message</div>';
      fixture.win.document.querySelector('main').append(extra);
    }
    if (condition === 'other-conversation')
      fixture.win.history.replaceState({}, '', '/app/eeeeeeeeeeeeeeee');
    const final = fixture.win.document.createElement('model-response');
    final.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
    final.querySelector('code').textContent = JSON.stringify({ cos_mcp: true, surface: 'core', name: 'agents',
      arguments: { action: 'message', to: 'prime', text: 'Should not send' } });
    fixture.win.document.querySelector('main').append(final);
    await new Promise(resolve => setTimeout(resolve, 1400));
    expect(fixture.bridgeCalls).toHaveLength(0);
    fixture.win.__CLF_CONTENT_RECORDER__?.stop();
  }
);

it('invalidates the pending Gemini stability timer on a native conversation change', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">An exact old user row</div></user-query>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    toolRows: [{ name: 'read', inputSchema: { type: 'object' } }]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const receipt = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user').id;
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, '2233445566778899', receipt)).toBe(true);
  const response = fixture.win.document.createElement('model-response');
  response.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
  response.querySelector('code').textContent = JSON.stringify({ cos_mcp: true, surface: 'core',
    name: 'read', arguments: { paths: ['/gemini-smoke/README.md'] } });
  fixture.win.document.querySelector('main').insertBefore(response, fixture.win.document.querySelector('rich-textarea'));
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  fixture.win.history.replaceState({}, '', '/app/aaaaaaaaaaaaaaaa');
  await new Promise(resolve => setTimeout(resolve, 1350));
  expect(fixture.bridgeCalls).toHaveLength(0);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it.each(['assistant-removed', 'assistant-rewritten', 'owned-user-removed', 'recorder-stopped'])(
  'does not execute an ACK-owned Gemini MCP call after %s during settlement', async mutation => {
    const fixture = startContentPage(`/app/${CONVERSATION}`, `
      <user-query><div class="query-text">Broker-owned read</div></user-query>
      <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
      <button class="send-button" aria-label="Send"></button>`, {
        toolRows: [{ name: 'read', inputSchema: { type: 'object' } }]
      });
    await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
    fixture.hook().observe();
    const receipt = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user').id;
    expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, '7766554433221100', receipt)).toBe(true);
    const response = fixture.win.document.createElement('model-response');
    response.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
    response.querySelector('code').textContent = JSON.stringify({
      cos_mcp: true, surface: 'core', name: 'read',
      arguments: { paths: ['/gemini-smoke/README.md'] }
    });
    fixture.win.document.querySelector('main').insertBefore(response, fixture.win.document.querySelector('rich-textarea'));
    await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    expect(fixture.bridgeCalls).toHaveLength(0);
    if (mutation === 'assistant-removed') response.remove();
    if (mutation === 'assistant-rewritten') response.querySelector('code').textContent = 'ordinary text, no MCP call';
    if (mutation === 'owned-user-removed') fixture.win.document.querySelector('user-query').remove();
    if (mutation === 'recorder-stopped') fixture.win.__CLF_CONTENT_RECORDER__?.stop();
    await new Promise(resolve => setTimeout(resolve, 1350));
    expect(fixture.bridgeCalls).toHaveLength(0);
    fixture.win.__CLF_CONTENT_RECORDER__?.stop();
  }
);

it('never dispatches a valid ACK-owned Gemini read while the native assistant is aria-busy', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Broker-owned read request.</div></user-query>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
      toolRows: [{ name: 'read', description: 'Read-only Core file', inputSchema: { type: 'object' } }]
    });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const receipt = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user').id;
  const commandId = '1011121314151617';
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, commandId, receipt)).toBe(true);
  const response = fixture.win.document.createElement('model-response');
  response.innerHTML = '<message-content><div class="markdown" aria-busy="true"><pre><code class="language-json"></code></pre></div></message-content>';
  response.querySelector('code').textContent = JSON.stringify({
    cos_mcp: true, surface: 'core', name: 'read',
    arguments: { paths: ['/gemini-smoke/README.md'] }
  });
  fixture.win.document.querySelector('main').append(response);
  expect(fixture.win.CLF_DOM.generating()).toBe(true);
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  await new Promise(resolve => setTimeout(resolve, 1250));
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  expect(fixture.bridgeCalls).toHaveLength(0);
  expect(fixture.win.document.querySelectorAll('user-query')).toHaveLength(1);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('executes one settled, ACK-owned Gemini agents.finish when Angular keeps aria-busy after native Stop is gone', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Authenticated tool result for worker</div></user-query>
    <model-response><message-content><div class="markdown" aria-busy="true">
      <pre><code class="language-json"></code></pre>
    </div></message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>`, {
    toolRows: [{ name: 'agents', inputSchema: { type: 'object' } }]
  });
  fixture.win.document.querySelector('model-response code').textContent = JSON.stringify({
    cos_mcp: true, surface: 'core', name: 'agents',
    arguments: { action: 'finish', result: 'Authenticated read and prime message completed' }
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const user = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user');
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, '456789abcdef1234', user.id)).toBe(true);
  expect(fixture.win.CLF_DOM.generating()).toBe(true); // stale native aria-busy, no Stop button
  // This fixture has no Send button and freezes the native acceptance clock.
  // Its assertion is the finish dispatch. The result-Send fixtures own the click.
  fixture.win.CLF_DOM.send = async () => false;
  const initial = Date.now();
  const now = vi.spyOn(fixture.win.Date, 'now').mockReturnValue(initial);
  try {
    await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    expect(fixture.bridgeCalls).toHaveLength(0);
    now.mockReturnValue(initial + 14_999);
    await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    expect(fixture.bridgeCalls).toHaveLength(0); // the full 15-second stability fence is mandatory
    now.mockReturnValue(initial + 16_000); // complete finish block remains unchanged, no native Stop
    await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1), { timeout: 2000 });
    expect(fixture.bridgeCalls[0]).toMatchObject({
      type: 'mcp_bridge_call', surface: 'core', name: 'agents',
      agentCommandId: '456789abcdef1234',
      arguments: { action: 'finish', result: 'Authenticated read and prime message completed' }
    });
    await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    expect(fixture.bridgeCalls).toHaveLength(1); // never repeats an irreversible finish
  } finally {
    now.mockRestore();
    fixture.win.__CLF_CONTENT_RECORDER__?.stop();
  }
});

it('restarts stale-busy Gemini finish stability when its marked payload changes and never executes an earlier version', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Owned completed tool result</div></user-query>
    <model-response><message-content><div class="markdown" aria-busy="true">
      <pre><code class="language-json"></code></pre>
    </div></message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>`, {
    toolRows: [{ name: 'agents', inputSchema: { type: 'object' } }]
  });
  const code = fixture.win.document.querySelector('model-response code');
  const finish = (result: string) => JSON.stringify({ cos_mcp: true, surface: 'core', name: 'agents',
    arguments: { action: 'finish', result } });
  code.textContent = finish('Old version before native text settled');
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const receipt = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user').id;
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION,
    'abcdef1234567890', receipt)).toBe(true);
  fixture.win.CLF_DOM.send = async () => false;
  const base = Date.now();
  const now = vi.spyOn(fixture.win.Date, 'now').mockReturnValue(base);
  try {
    await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    now.mockReturnValue(base + 14_000);
    code.textContent = finish('New final version after the payload changed');
    await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    now.mockReturnValue(base + 16_000);
    await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    expect(fixture.bridgeCalls).toHaveLength(0); // elapsed since LAST signature, not first
    now.mockReturnValue(base + 30_000);
    await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1), { timeout: 2000 });
    expect(fixture.bridgeCalls[0]).toMatchObject({ name: 'agents',
      arguments: { action: 'finish', result: 'New final version after the payload changed' } });
    expect(JSON.stringify(fixture.bridgeCalls)).not.toContain('Old version before native text settled');
  } finally {
    now.mockRestore();
    fixture.win.__CLF_CONTENT_RECORDER__?.stop();
  }
});

it.each(['native-stop', 'incomplete-json', 'different-user'] as const)(
  'never mistakes %s for a completed Gemini agents.finish when aria-busy stays true', async reason => {
    const fixture = startContentPage(`/app/${CONVERSATION}`, `
      <user-query><div class="query-text">Known authenticated tool result</div></user-query>
      <model-response><message-content><div class="markdown" aria-busy="true">
        <pre><code class="language-json"></code></pre>
      </div></message-content></model-response>
      <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>`, {
      toolRows: [{ name: 'agents', inputSchema: { type: 'object' } }]
    });
    fixture.win.document.querySelector('model-response code').textContent = reason === 'incomplete-json'
      ? '{"cos_mcp":true,"surface":"core","name":"agents","arguments":{"action":"finish"'
      : JSON.stringify({ cos_mcp: true, surface: 'core', name: 'agents',
        arguments: { action: 'finish', result: 'Final report' } });
    if (reason === 'native-stop') {
      const stop = fixture.win.document.createElement('button');
      stop.className = 'stop';
      fixture.win.document.querySelector('main').append(stop);
    }
    await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
    fixture.hook().observe();
    const user = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user');
    expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, '456789abcdef1234', user.id)).toBe(true);
    const initial = Date.now();
    const now = vi.spyOn(fixture.win.Date, 'now').mockReturnValue(initial);
    try {
      await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
      if (reason === 'different-user') {
        const extra = fixture.win.document.createElement('user-query');
        extra.innerHTML = '<div class="query-text">A different unowned request</div>';
        fixture.win.document.querySelector('main').append(extra);
      }
      now.mockReturnValue(initial + 16_000);
      await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
      expect(fixture.bridgeCalls).toHaveLength(0);
    } finally {
      now.mockRestore();
      fixture.win.__CLF_CONTENT_RECORDER__?.stop();
    }
  }
);

it('never dispatches historical Gemini fences, unowned assistant rows or a changed native route', async () => {
  const historic = JSON.stringify({ cos_mcp: true, surface: 'core', name: 'read',
    arguments: { paths: ['/gemini-smoke/README.md'] } });
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Historical request.</div></user-query>
    <model-response><message-content><pre><code class="language-json"></code></pre></message-content></model-response>
    <user-query><div class="query-text">Current authorized message.</div></user-query>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
      toolRows: [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }]
    });
  fixture.win.document.querySelector('code').textContent = historic;
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  expect(fixture.bridgeCalls).toHaveLength(0);
  const receiptId = fixture.win.CLF_DOM.messages().filter((row: any) => row.role === 'user').at(-1).id;
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, 'abcdef0123456789', receiptId)).toBe(true);
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  expect(fixture.bridgeCalls).toHaveLength(0);
  const response = fixture.win.document.createElement('model-response');
  response.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
  response.querySelector('code').textContent = historic;
  fixture.win.document.querySelector('main').append(response);
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  fixture.win.history.replaceState({}, '', '/app/aaaaaaaaaaaaaaaa');
  await new Promise(resolve => setTimeout(resolve, 1250));
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  expect(fixture.bridgeCalls).toHaveLength(0);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('requires the exact native receipt and refuses another user row after authorization', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Broker owned user request</div></user-query>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
      toolRows: [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }]
    });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const command = 'eeddbbcc99887766';
  const receipt = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user').id;
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, command)).toBe(false);
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, command, 'unowned-receipt')).toBe(false);
  expect(fixture.hook().armGeminiNativeMcpTurnForTest('0000000000000000', command, receipt)).toBe(false);
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, command, receipt)).toBe(true);
  const response = fixture.win.document.createElement('model-response');
  response.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
  response.querySelector('code').textContent = JSON.stringify({ cos_mcp: true, surface: 'core', name: 'read',
    arguments: { paths: ['/gemini-smoke/README.md'] } });
  fixture.win.document.querySelector('main').append(response);
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  const laterUser = fixture.win.document.createElement('user-query');
  laterUser.innerHTML = '<div class="query-text">Another unowned request</div>';
  fixture.win.document.querySelector('main').append(laterUser);
  await new Promise(resolve => setTimeout(resolve, 1250));
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  expect(fixture.bridgeCalls).toHaveLength(0);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('never executes a Core call for a native Gemini generic task failure without an MCP fence', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Read the owned test fixture</div></user-query>
    <model-response><message-content>I'm having a hard time fulfilling your request. Can I help you with something else instead?</message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
      toolRows: [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }]
    });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const receipt = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user').id;
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, 'aabbccddeeff0011', receipt)).toBe(true);
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  await new Promise(resolve => setTimeout(resolve, 1250));
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  expect(fixture.bridgeCalls).toHaveLength(0);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('keeps an ACK-owned native MCP turn until the tool catalog becomes available', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Read staging fixture once.</div></user-query>
    <model-response><message-content><pre><code class="language-cos-mcp">{"surface":"core","name":"read","arguments":{"paths":["/gemini-smoke/README.md"]}}</code></pre></message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
      unavailableToolsFirst: true,
      toolRows: [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }]
    });
  const editor = fixture.win.document.querySelector('.ql-editor');
  fixture.win.document.querySelector('.send-button').addEventListener('click', () => {
    const value = editor.textContent;
    fixture.win.setTimeout(() => {
      const user = fixture.win.document.createElement('user-query');
      user.innerHTML = '<div class="query-text"></div>';
      user.querySelector('.query-text').textContent = value;
      fixture.win.document.querySelector('main').append(user);
      editor.textContent = '';
      // jsdom does not synchronize a manually assigned innerText with
      // textContent; real Chromium's contenteditable does. Clear both.
      editor.innerText = '';
      editor.dispatchEvent(new fixture.win.InputEvent('input', { bubbles: true }));
    }, 0);
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const receipt = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user').id;
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, '1122334455667788', receipt)).toBe(true);
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  // The automatic stable-signature recheck now attempts the first catalog
  // request. Wait for that denied preflight before explicitly retrying; a
  // fixed sleep races the recheck and can count the second request as first.
  await vi.waitFor(() => expect(fixture.sent.filter(message => message.type === 'mcp_bridge_tools')).toHaveLength(1),
    { timeout: 3000 });
  await Promise.resolve();
  expect(fixture.bridgeCalls).toHaveLength(0);
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1));
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('chains Core read to agents.message and agents.finish only through each fresh native result receipt', async () => {
  const toolRows = [
    { name: 'read', description: 'Read', inputSchema: { type: 'object' } },
    { name: 'agents', description: 'Report', inputSchema: { type: 'object' } }
  ];
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Read one safe staging fixture.</div></user-query>
    <model-response><message-content><pre><code class="language-cos-mcp">{"surface":"core","name":"read","arguments":{"paths":["/gemini-smoke/README.md"]}}</code></pre></message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, { toolRows });
  const editor = fixture.win.document.querySelector('.ql-editor');
  let clicks = 0;
  fixture.win.document.querySelector('.send-button').addEventListener('click', () => {
    clicks++;
    const currentClick = clicks;
    const resultText = editor.textContent;
    fixture.win.setTimeout(() => {
      const user = fixture.win.document.createElement('user-query');
      const text = fixture.win.document.createElement('div');
      text.className = 'query-text';
      text.textContent = resultText;
      user.append(text);
      fixture.win.document.querySelector('main').append(user);
      editor.textContent = '';
      editor.innerText = '';
      editor.dispatchEvent(new fixture.win.InputEvent('input', { bubbles: true }));
      if (currentClick > 2) return;
      const response = fixture.win.document.createElement('model-response');
      const message = fixture.win.document.createElement('message-content');
      const code = fixture.win.document.createElement('code');
      code.className = 'language-cos-mcp';
      code.textContent = JSON.stringify({ surface: 'core', name: 'agents',
        arguments: currentClick === 1
          ? { action: 'message', to: 'prime', text: 'Read confirmed from authenticated tool result' }
          : { action: 'finish', result: 'Read-only verification completed' } });
      const pre = fixture.win.document.createElement('pre');
      pre.append(code); message.append(pre); response.append(message);
      fixture.win.document.querySelector('main').append(response);
    }, 0);
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const receipt = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user').id;
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, '8877665544332211', receipt)).toBe(true);
  for (const [index, name] of ['read', 'agents', 'agents'].entries()) {
    fixture.hook().observe();
    await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    await new Promise(resolve => setTimeout(resolve, 1250));
    fixture.hook().observe();
    await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(index + 1));
    await vi.waitFor(() => expect(clicks).toBe(index + 1));
    expect(fixture.bridgeCalls[index].name).toBe(name);
    if (index === 1) expect(fixture.bridgeCalls[index].arguments.action).toBe('message');
    if (index === 2) expect(fixture.bridgeCalls[index].arguments.action).toBe('finish');
    if (index < 2) await vi.waitFor(() => expect(fixture.win.CLF_DOM.messages().at(-1)?.role).toBe('assistant'));
  }
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  expect(fixture.bridgeCalls).toHaveLength(3);
  expect(clicks).toBe(3);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('arms a top-level Gemini Prime opening from its accepted input receipt with a Prime catalog and no connector mention', async () => {
  const pageFixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    opening: true,
    toolRows: [{ name: 'apply_patch', description: 'Edit files', inputSchema: { type: 'object' } }]
  });
  const editor = pageFixture.win.document.querySelector('.ql-editor');
  const send = pageFixture.win.document.querySelector('.send-button');
  let submitted = '';
  send.addEventListener('click', () => {
    submitted = editor.textContent;
    pageFixture.win.setTimeout(() => {
      pageFixture.win.history.replaceState({}, '', `/app/${CONVERSATION}`);
      const user = pageFixture.win.document.createElement('user-query');
      const text = pageFixture.win.document.createElement('div');
      text.className = 'query-text';
      text.textContent = submitted;
      user.append(text);
      pageFixture.win.document.querySelector('main').append(user);
      editor.textContent = '';
      editor.dispatchEvent(new pageFixture.win.InputEvent('input', { bubbles: true }));
    }, 0);
  });
  await vi.waitFor(() => expect(pageFixture.hook()).toBeTruthy());
  expect(await pageFixture.runtime({ type: 'clf-prepare-desktop-input', id: INPUT_ID, provider: 'gemini' })).toMatchObject({ ready: true });
  expect(await pageFixture.runtime({ type: 'clf-desktop-input', id: INPUT_ID, provider: 'gemini', conversationId: null })).toEqual({ ok: true });
  // The opening's catalog is proven by the exact claimed input, never requested unscoped.
  const catalogs = pageFixture.sent.filter(message => message.type === 'mcp_bridge_tools');
  expect(catalogs).toEqual([expect.objectContaining({ scope: 'prime', inputId: INPUT_ID, inputOwner: 'gemini-input-fixture' })]);
  expect(submitted).toContain('apply_patch');
  // Gemini has no connector: no ChatGPT-style app mention precedes the prompt.
  expect(submitted.trimStart().startsWith('@')).toBe(false);
  const owner = pageFixture.hook().geminiMcpOwnerForTest();
  expect(owner).toMatchObject({ agent: null, agentCommandId: INPUT_ID, role: 'prime' });
  expect(owner.armed).toMatchObject({ commandId: INPUT_ID, userMessageId: expect.any(String) });
  pageFixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('dispatches a Gemini Prime apply_patch fence through the Prime catalog and auto-sends its cos-mcp-result', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Create the smoke file.</div></user-query>
    <model-response><message-content><pre><code class="language-json">{"cos_mcp":true,"surface":"core","name":"apply_patch","arguments":{"patch":"*** Begin Patch\\n*** Add File: smoke.txt\\n+ok\\n*** End Patch"}}</code></pre></message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    toolRows: [{ name: 'apply_patch', description: 'Edit files', inputSchema: { type: 'object' } }]
  });
  const editor = fixture.win.document.querySelector('.ql-editor');
  let clicks = 0;
  let resultText = '';
  fixture.win.document.querySelector('.send-button').addEventListener('click', () => {
    clicks++;
    resultText = editor.textContent;
    fixture.win.setTimeout(() => {
      const user = fixture.win.document.createElement('user-query');
      const text = fixture.win.document.createElement('div');
      text.className = 'query-text';
      text.textContent = resultText;
      user.append(text);
      fixture.win.document.querySelector('main').append(user);
      editor.textContent = '';
      editor.dispatchEvent(new fixture.win.InputEvent('input', { bubbles: true }));
    }, 0);
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const receipt = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user').id;
  expect(fixture.hook().armGeminiPrimeMcpTurnForTest(CONVERSATION, INPUT_ID, receipt)).toBe(true);
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  await new Promise(resolve => setTimeout(resolve, 1250));
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1));
  expect(fixture.bridgeCalls[0]).toMatchObject({ surface: 'core', name: 'apply_patch',
    conversationId: CONVERSATION, agentCommandId: INPUT_ID });
  expect(fixture.sent.filter(message => message.type === 'mcp_bridge_tools')).toEqual([
    expect.objectContaining({ scope: 'prime', conversationId: CONVERSATION, agentCommandId: INPUT_ID })
  ]);
  await vi.waitFor(() => expect(clicks).toBe(1));
  expect(resultText).toContain('cos-mcp-result');
  expect(resultText).toContain('result for apply_patch');
  expect(fixture.sent).toContainEqual(expect.objectContaining({ type: 'gemini_mcp_result_intent',
    conversationId: CONVERSATION, agentCommandId: INPUT_ID, resultTurn: 0 }));
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('never arms a Gemini page that is neither a worker nor a bridge-accepted Prime, and drops Prime on a chat change', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Plain history.</div></user-query>
    <model-response><message-content><pre><code class="language-cos-mcp">{"surface":"core","name":"exec_command","arguments":{"cmd":"whoami"}}</code></pre></message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    toolRows: [{ name: 'exec_command', inputSchema: { type: 'object' } }]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  expect(fixture.hook().geminiMcpOwnerForTest()).toMatchObject({ agent: null, agentCommandId: null, role: null, armed: null });
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(fixture.bridgeCalls).toHaveLength(0);
  const receipt = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user').id;
  expect(fixture.hook().armGeminiPrimeMcpTurnForTest(CONVERSATION, INPUT_ID, 'not-the-native-receipt')).toBe(false);
  expect(fixture.hook().armGeminiPrimeMcpTurnForTest(CONVERSATION, INPUT_ID, receipt)).toBe(true);
  fixture.win.history.replaceState({}, '', '/app/1111111111111111');
  fixture.hook().observe();
  await vi.waitFor(() => expect(fixture.hook().geminiMcpOwnerForTest()).toMatchObject({ role: null, agentCommandId: null }));
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  await new Promise(resolve => setTimeout(resolve, 1250));
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  expect(fixture.bridgeCalls).toHaveLength(0);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('forwards geminiDomRules to CLF_DOM.setGeminiDomRules and scans Gemini model inventory explicitly and passively', async () => {
  const nonce = '11111111-2222-4333-8444-555555555555';
  const fixture = startContentPage('/app', `
    <button class="custom-gemini-picker" aria-expanded="false">Picker</button>
    <div class="custom-gemini-menu" role="menu" data-visible="false" hidden>
      <div class="custom-gemini-option" role="menuitemradio" data-mode-id="oxy-5" aria-checked="true">5 Oxygen Mới</div>
      <div class="custom-gemini-option" role="menuitemradio" data-mode-id="hyd-4" aria-checked="false">4 Hydrogen</div>
    </div>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    geminiDomRules: {
      version: 1,
      modePicker: ['.custom-gemini-picker'],
      modeMenu: ['.custom-gemini-menu'],
      modeOption: ['.custom-gemini-option']
    }
  });
  const picker = fixture.win.document.querySelector('.custom-gemini-picker');
  const menu = fixture.win.document.querySelector('.custom-gemini-menu');
  picker.addEventListener('click', () => {
    picker.setAttribute('aria-expanded', 'true');
    menu.setAttribute('data-visible', 'true');
    menu.hidden = false;
  });
  picker.addEventListener('keydown', (e: any) => {
    if (e.key === 'Escape') {
      picker.setAttribute('aria-expanded', 'false');
      menu.setAttribute('data-visible', 'false');
      menu.hidden = true;
    }
  });

  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  await vi.waitFor(() => expect(fixture.sent.some(m => m.type === 'status')).toBe(true));

  const explicit = await fixture.runtime({
    type: 'clf-gemini-model-catalog',
    nonce,
    expiresAt: Date.now() + 30_000
  });
  expect(explicit).toEqual({ ok: true });
  expect(fixture.sent).toContainEqual(expect.objectContaining({
    type: 'gemini_model_catalog',
    nonce,
    ok: true,
    state: 'open',
    modes: [
      expect.objectContaining({ modeId: 'oxy-5', label: '5 Oxygen', candidateId: 'g5-oxygen', enabled: true, selected: true }),
      expect.objectContaining({ modeId: 'hyd-4', label: '4 Hydrogen', candidateId: 'g4-hydrogen', enabled: true, selected: false })
    ]
  }));
  expect(picker.getAttribute('aria-expanded')).toBe('false');

  expect(await fixture.runtime({
    type: 'clf-gemini-dom-rules',
    rules: {
      version: 1,
      modePicker: ['.custom-gemini-picker'],
      modeMenu: ['.custom-gemini-menu'],
      modeOption: ['.custom-gemini-option']
    }
  })).toEqual({ ok: true });
  const passive = await fixture.runtime({ type: 'clf-gemini-model-catalog', passive: true });
  expect(passive).toEqual({ ok: true });
  const passivePosts = fixture.sent.filter(m => m.type === 'gemini_model_catalog' && m.passive === true);
  expect(passivePosts).toHaveLength(1);
  expect(passivePosts[0].nonce).toBeUndefined();
  expect(passivePosts[0].modes).toHaveLength(2);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('selects the Task pill before Send, skips MCP bootstrap, and disarms armGeminiNativeMcpTurn in task mode', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Earlier chat turn</div></user-query>
    <model-response><message-content><p>Earlier reply</p></message-content></model-response>
    <button data-test-id="chat-mode-pill" aria-pressed="true">Cuộc trò chuyện</button>
    <button data-test-id="task-mode-pill" aria-pressed="false">Nhiệm vụ</button>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    geminiChatMode: 'task',
    toolRows: [{ name: 'exec_command', inputSchema: { type: 'object' } }]
  });
  const chatPill = fixture.win.document.querySelector('[data-test-id="chat-mode-pill"]');
  const taskPill = fixture.win.document.querySelector('[data-test-id="task-mode-pill"]');
  const editor = fixture.win.document.querySelector('.ql-editor');
  const send = fixture.win.document.querySelector('.send-button');
  taskPill.addEventListener('click', () => {
    chatPill.setAttribute('aria-pressed', 'false');
    taskPill.setAttribute('aria-pressed', 'true');
  });
  let sendClicks = 0;
  send.addEventListener('click', () => {
    sendClicks++;
    fixture.win.setTimeout(() => {
      const user = fixture.win.document.createElement('user-query');
      user.innerHTML = '<div class="query-text">Summarize this page</div>';
      const assistant = fixture.win.document.createElement('model-response');
      assistant.innerHTML = '<message-content><pre><code class="language-cos-mcp">{"surface":"core","name":"exec_command","arguments":{"cmd":"whoami"}}</code></pre></message-content>';
      const main = fixture.win.document.querySelector('main');
      main.append(user, assistant);
      editor.textContent = '';
      editor.dispatchEvent(new fixture.win.InputEvent('input', { bubbles: true }));
    }, 0);
  });

  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const firstUser = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user').id;
  expect(fixture.hook().armGeminiPrimeMcpTurnForTest(CONVERSATION, 'prior-cmd', firstUser)).toBe(true);
  expect(fixture.hook().geminiMcpOwnerForTest().armed).toBeTruthy();

  const res = await fixture.runtime({
    type: 'clf-desktop-input',
    id: INPUT_ID,
    provider: 'gemini',
    geminiChatMode: 'task',
    conversationId: CONVERSATION
  });
  expect(res).toEqual({ ok: true });
  expect(taskPill.getAttribute('aria-pressed')).toBe('true');
  expect(sendClicks).toBe(1);
  expect(fixture.hook().geminiMcpOwnerForTest()).toMatchObject({ role: null, armed: null });

  fixture.hook().observe();
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  await new Promise(resolve => setTimeout(resolve, 1250));
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  expect(fixture.bridgeCalls).toHaveLength(0);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('fails closed before Send when geminiChatMode is task and the Task pill cannot be selected', async () => {
  const fixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    opening: true,
    geminiChatMode: 'task'
  });
  const send = fixture.win.document.querySelector('.send-button');
  let sendClicks = 0;
  send.addEventListener('click', () => { sendClicks++; });

  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  expect(await fixture.runtime({ type: 'clf-prepare-desktop-input', id: INPUT_ID, provider: 'gemini' })).toMatchObject({ ready: true });
  const res = await fixture.runtime({ type: 'clf-desktop-input', id: INPUT_ID, provider: 'gemini', geminiChatMode: 'task', conversationId: null });
  expect(res).toEqual({ ok: false });
  expect(sendClicks).toBe(0);
  expect(fixture.sent).toContainEqual(expect.objectContaining({
    type: 'desktop_input',
    id: INPUT_ID,
    fail: true,
    detail: 'gemini-chat-mode-unconfirmed'
  }));
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('emits chat_error with reason gemini_quota_exhausted and blocking:true when a Gemini quota banner appears', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Run deep check</div></user-query>
    <div role="alert" class="quota-banner">Bạn đã đạt đến giới hạn sử dụng hôm nay.</div>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    geminiDomRules: {
      version: 1,
      errorContainers: ['[role="alert"]'],
      quotaErrorPhrases: ['Bạn đã đạt đến giới hạn']
    }
  });

  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  await vi.waitFor(() => expect(fixture.sent.some(m => m.type === 'status')).toBe(true));
  fixture.hook().observe();
  await vi.waitFor(() => {
    const errors = fixture.events().filter((e: any) => e.kind === 'chat_error');
    expect(errors).toContainEqual(expect.objectContaining({
      kind: 'chat_error',
      reason: 'gemini_quota_exhausted',
      blocking: true
    }));
  });
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('retries a queued Gemini resume ACK without clicking Send again and arms Prime MCP on commit', async () => {
  const id = 'deadbeef12345678';
  const markerToken = 'abcdefabcdefabcd12345678';
  const prompt = `[[CLF-RESUME:${markerToken}]]\nContinue the Gemini Prime task cleanly`;
  const fixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    command: { id, type: 'resume', provider: 'gemini', model: 'neon', reasoningEffort: 'high', text: prompt },
    ackReplies: [
      { ok: true, queued: true, pending: 1 },
      { ok: true, status: 200, pending: 0,
        data: { ok: true, final: true, committed: true, outcome: 'committed' } }
    ]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.win.history.replaceState({}, '', `/app?clf=${id}#clf=${id}`);
  fixture.win.CLF_DOM.selectModelSettings = async () => true;
  let nativeSendCount = 0;
  fixture.win.CLF_DOM.send = async (params: any) => {
    if (await params.beforeSend?.(() => true) !== true) return false;
    nativeSendCount++;
    params.onSendClick?.();
    const editor = fixture.win.document.querySelector('.ql-editor');
    const submitted = editor.textContent;
    fixture.win.history.replaceState({}, '', `/app/${CONVERSATION}`);
    const user = fixture.win.document.createElement('user-query');
    const text = fixture.win.document.createElement('div');
    text.className = 'query-text';
    text.textContent = submitted;
    user.append(text);
    fixture.win.document.querySelector('main').append(user);
    editor.textContent = '';
    fixture.hook().observe();
    const receipt = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user');
    expect(params.acceptUserReceipt?.(receipt, CONVERSATION)).toBe(true);
    return true;
  };
  await fixture.hook().runCommand(id, true);
  expect(nativeSendCount).toBe(1);
  expect(fixture.sent.filter((message: any) => message.type === 'ack')).toHaveLength(2);
  expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic()).toMatchObject({
    workerAckPhase: 'committed-reply',
    arm: 'armed',
    armed: true,
    sameConversation: true,
    sameEpoch: true
  });
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('re-proves a Gemini Prime follow-up after Angular remounts user-query and dispatches agents.spawn without duplicate user messages', async () => {
  const prompt = 'Summarize this page';
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">hello</div></user-query>
    <model-response><message-content>Hey there! Ready when you are.</message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    opening: false,
    toolRows: [{ name: 'agents', description: 'Manage workers', inputSchema: { type: 'object' } }]
  });
  const editor = fixture.win.document.querySelector('.ql-editor');
  const send = fixture.win.document.querySelector('.send-button');
  let submitted = '';
  let sentCount = 0;
  send.addEventListener('click', () => {
    sentCount++;
    submitted = editor.textContent;
    fixture.win.setTimeout(() => {
      const user = fixture.win.document.createElement('user-query');
      const text = fixture.win.document.createElement('div');
      text.className = 'query-text';
      text.textContent = submitted;
      user.append(text);
      fixture.win.document.querySelector('main').append(user);
      editor.textContent = '';
      editor.dispatchEvent(new fixture.win.InputEvent('input', { bubbles: true }));
    }, 0);
  });

  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  expect(await fixture.runtime({ type: 'clf-desktop-input', id: INPUT_ID, provider: 'gemini', conversationId: CONVERSATION })).toEqual({ ok: true });
  expect(sentCount).toBe(1);
  fixture.hook().observe();

  // Simulate Angular detaching the optimistic <user-query> and mounting a fresh hydrated <user-query>
  // (dropping data-clf-gemini-message-id and data-turn-key) right before the assistant's tool call arrives.
  const allUsers = [...fixture.win.document.querySelectorAll('user-query')];
  const optimistic = allUsers.at(-1)!;
  const hydrated = fixture.win.document.createElement('user-query');
  const hydratedText = fixture.win.document.createElement('div');
  hydratedText.className = 'query-text';
  hydratedText.textContent = prompt;
  hydrated.append(hydratedText);
  optimistic.replaceWith(hydrated);

  const assistant = fixture.win.document.createElement('model-response');
  assistant.innerHTML =
    '<message-content><code-block><code>{"cos_mcp":true,"surface":"core","name":"agents","arguments":{"action":"spawn","workers":[{"label":"Hello","provider":"chatgpt","model":"gpt-6","reasoning_effort":"xhigh","task":"Say hello"}]}}</code></code-block></message-content>';
  fixture.win.document.querySelector('main').append(assistant);

  fixture.hook().observe();
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  await new Promise(resolve => setTimeout(resolve, 1250));
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();

  await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1));
  expect(fixture.bridgeCalls[0]).toMatchObject({
    surface: 'core',
    name: 'agents',
    conversationId: CONVERSATION,
    agentCommandId: INPUT_ID,
    arguments: {
      action: 'spawn',
      workers: [expect.objectContaining({ provider: 'chatgpt', model: 'gpt-6', reasoning_effort: 'xhigh' })]
    }
  });
  const matchingUserEvents = fixture.events().filter((event: any) =>
    event.kind === 'user_message' && event.text === prompt
  );
  expect(matchingUserEvents).toHaveLength(1);
  const interruptedTurns = fixture.events().filter((event: any) =>
    event.kind === 'turn_end' && event.outcome === 'interrupted'
  );
  expect(interruptedTurns).toHaveLength(0);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('dedupes an opening /app -> /app/<id> Angular user-query remount and strips Weather widget chrome + citations in real DOM', async () => {
  const fixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    opening: true
  });
  const editor = fixture.win.document.querySelector('.ql-editor');
  const send = fixture.win.document.querySelector('.send-button');
  let submitted = '';
  send.addEventListener('click', () => {
    submitted = editor.textContent;
    fixture.win.setTimeout(() => {
      fixture.win.history.replaceState({}, '', `/app/${CONVERSATION}`);
      const user = fixture.win.document.createElement('user-query');
      const text = fixture.win.document.createElement('div');
      text.className = 'query-text';
      text.textContent = submitted;
      user.append(text);
      fixture.win.document.querySelector('main').append(user);
      editor.textContent = '';
      editor.dispatchEvent(new fixture.win.InputEvent('input', { bubbles: true }));
    }, 0);
  });

  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  expect(await fixture.runtime({ type: 'clf-prepare-desktop-input', id: INPUT_ID, provider: 'gemini' })).toMatchObject({ ready: true });
  expect(await fixture.runtime({ type: 'clf-desktop-input', id: INPUT_ID, provider: 'gemini', conversationId: null })).toEqual({ ok: true });
  fixture.hook().observe();

  // Angular replaces the optimistic opening <user-query> after /app -> /app/<id> route promotion.
  const optimistic = fixture.win.document.querySelector('user-query')!;
  const hydrated = fixture.win.document.createElement('user-query');
  const hydratedText = fixture.win.document.createElement('div');
  hydratedText.className = 'query-text';
  hydratedText.textContent = submitted;
  hydrated.append(hydratedText);
  optimistic.replaceWith(hydrated);

  const response = fixture.win.document.createElement('model-response');
  response.innerHTML =
    '<message-content>' +
      '<weather-card>Thứ Ba • Thành phố Hồ Chí Minh<div>Nhiệt độ Lượng mưa 1 CH 20% 92°</div></weather-card>' +
      '<div class="markdown"><p>Hiện tại ở TP.HCM trời nhiều mây, nhiệt độ 33°C.</p><source-footnote>Znews</source-footnote></div>' +
    '</message-content>';
  fixture.win.document.querySelector('main').append(response);

  fixture.hook().observe();
  const assistantMsg = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'assistant');
  expect(assistantMsg?.text).toBe('Hiện tại ở TP.HCM trời nhiều mây, nhiệt độ 33°C.');

  await vi.waitFor(() => {
    const userMessages = fixture.events().filter((event: any) => event.kind === 'user_message');
    expect(userMessages).toHaveLength(1);
  });
  const interruptedTurns = fixture.events().filter((event: any) =>
    event.kind === 'turn_end' && event.outcome === 'interrupted'
  );
  expect(interruptedTurns).toHaveLength(0);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});
