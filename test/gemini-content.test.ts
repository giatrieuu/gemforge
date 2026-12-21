import { createHash, webcrypto } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';

import { startContentPage, closeGeminiContentPage, contentSource } from './gemini-content-fixture.js';
const CONVERSATION = '4f8a9b2c1d3e5f60';
const INPUT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
afterEach(closeGeminiContentPage);

const canaryCActionBar = '<message-actions><button aria-label="Câu trả lời tốt"></button>' +
  '<button aria-label="Câu trả lời không tốt"></button><button aria-label="Sao chép"></button></message-actions>';

it('reports native Gemini visibility through scheduled activity when a hidden chat is brought back', async () => {
  const fixture = startContentPage('/app/' + CONVERSATION, '<user-query><div class="query-text">Waiting.</div></user-query>',
    { hiddenWorker: true, activityData: {} });
  try {
    const activity = () => fixture.sent.filter(message => message.type === 'activity');
    await vi.waitFor(() => expect(activity().length).toBeGreaterThan(0), { timeout: 5000 });
    expect(activity().at(-1)).toMatchObject({ conversationId: CONVERSATION, visible: false });
    const before = activity().length;
    Object.defineProperty(fixture.win.document, 'visibilityState', { configurable: true, get: () => 'visible' });
    fixture.win.document.dispatchEvent(new fixture.win.Event('visibilitychange'));
    await vi.waitFor(() => expect(activity().length).toBeGreaterThan(before), { timeout: 5000 });
    expect(activity().at(-1)).toMatchObject({ conversationId: CONVERSATION, visible: true });
  } finally { fixture.win.__CLF_CONTENT_RECORDER__?.stop(); }
});

it.each(['same-document', 'reload', 'refused', 'hydrating', 'draft', 'ack-refused', 'ack-lost'] as const)('delivers a settled worker barrier through Gemini activity (%s)', async mode => {
  const data: any = {};
  let reproved = false;
  const payload = '```cos-mcp-result\n{"ok":true,"result":"worker done"}\n```';
  const fixture = startContentPage('/app/' + CONVERSATION,
    '<user-query><div class="query-text">Inspect</div></user-query>' +
    '<model-response><message-content>Waiting for workers</message-content>' + canaryCActionBar + '</model-response>' +
    '<input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>' +
    '<button class="send-button" aria-label="Send"></button></input-area-v2>', {
      activityData: data,
      barrierReply: message => {
        if (message.type === 'mcp_barrier_claim' && ['reload', 'refused'].includes(mode) && !reproved)
          return { ok: false, data: { error: 'document_provenance_mismatch' } };
        if (message.type === 'mcp_barrier_reprove') {
          reproved = mode === 'reload';
          if (reproved) data.pendingMcpBarrier.sourceAssistantTurn = { messageId: message.sourceAssistantId, turnId: message.sourceTurnId };
          return { ok: reproved, data: { ok: reproved, barrierId: message.barrierId, commandId: message.commandId } };
        }
        if (message.type === 'mcp_barrier_delivery_ack') {
          delete data.pendingMcpBarrier;
          if (mode === 'ack-lost') return undefined;
          if (mode === 'ack-refused') return { ok: true, status: 200, data: { ok: false, outcome: 'delivery_unknown' } };
          return { ok: true, status: 200, data: { ok: true, phase: 'completed', consumedMessages: 1 } };
        }
        return { ok: true, data: { ...data.pendingMcpBarrier, ok: mode !== 'refused', result: { ok: true },
          authorized: true, canonicalDeliveryText: payload } };
      }
    });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  const doc = fixture.win.document;
  const editor = doc.querySelector('.ql-editor');
  doc.querySelector('.send-button').onclick = () => {
    editor.textContent = '';
    doc.querySelector('model-response').insertAdjacentHTML('afterend', '<user-query><div class="query-text"></div></user-query>');
    for (const line of payload.split('\n')) {
      const p = doc.createElement('p');
      p.className = 'query-text-line';
      p.textContent = line;
      doc.querySelectorAll('.query-text')[1].append(p);
    }
  };
  const sourceRow = fixture.win.CLF_DOM.messages().at(-1);
  data.pendingMcpBarrier = { barrierId: 'worker-1', agentCommandId: INPUT_ID, phase: 'result_ready',
    sourceAssistantTurn: { messageId: mode === 'hydrating' ? 'missing' : sourceRow.id, turnId: sourceRow.turnId } };
  if (mode === 'draft') {
    editor.textContent = 'My unfinished question';
    await fixture.hook().pullActivity();
    await fixture.hook().pullActivity();
    expect(fixture.sent.some(m => m.type.startsWith('mcp_barrier_'))).toBe(false);
    expect(editor.textContent).toBe('My unfinished question');
    return;
  }
  await vi.waitFor(async () => {
    await fixture.hook().pullActivity();
    expect(fixture.sent.some(m => m.type === 'mcp_barrier_claim')).toBe(true);
  });
  if (mode === 'refused' || mode === 'hydrating') {
    expect(fixture.sent.some(m => ['mcp_barrier_delivery_intent', 'mcp_barrier_cancel'].includes(m.type))).toBe(false);
    expect(editor.textContent).toBe('');
    return;
  }
  await vi.waitFor(() => expect(data.pendingMcpBarrier).toBeUndefined());
  await fixture.hook().pullActivity();
  const calls = fixture.sent.filter(m => m.type.startsWith('mcp_barrier_'));
  expect(calls.map(m => m.type)).toEqual([...(mode === 'reload' ? ['mcp_barrier_claim', 'mcp_barrier_reprove'] : []),
    'mcp_barrier_claim', 'mcp_barrier_delivery_intent', 'mcp_barrier_delivery_ack']);
  expect(calls.at(-1)).toMatchObject({ clicked: true, sent: true,
    observedPayloadSha256: createHash('sha256').update(payload).digest('hex') });
  expect(doc.querySelectorAll('user-query')).toHaveLength(2);
  fixture.hook().observe();
  await fixture.hook().flush();
  const resultRows = fixture.events().filter(e => e.kind === 'user_message' && e.text?.includes('worker done'));
  expect(resultRows).toHaveLength(1);
  expect(resultRows[0]).toMatchObject({ mcpResult: true, text: payload });
  if (mode === 'ack-refused' || mode === 'ack-lost') {
    expect(fixture.events()).toContainEqual(expect.objectContaining({ kind: 'chat_error',
      text: expect.stringContaining('worker result delivery was not confirmed') }));
  }
});

async function canaryCLiveTurn(options: Parameters<typeof startContentPage>[2] = {}) {
  const wakes: Array<{ ms: number; resolve: (reply: any) => void }> = [];
  const fixture = startContentPage('/app/' + CONVERSATION, '<div id="canary-thread"></div>' +
    '<input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>' +
    '<button class="send-button" aria-label="Send"></button></input-area-v2>', {
    ...options, settleWake: ms => new Promise(resolve => wakes.push({ ms, resolve }))
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  await fixture.hook().pullActivity();
  const doc = fixture.win.document;
  let now = fixture.win.Date.now();
  fixture.win.Date.now = () => now;
  const setTime = (delta: number) => { now += delta; };
  const editor = doc.querySelector('.ql-editor');
  const button = doc.querySelector('.send-button');
  editor.textContent = 'Explain Promise briefly';
  button.click();
  editor.textContent = '';
  button.classList.add('stop');
  button.setAttribute('aria-label', 'Stop response');
  doc.querySelector('#canary-thread').innerHTML =
    '<user-query><div class="query-text">Explain Promise briefly</div></user-query>' +
    '<model-response><message-content><div aria-busy="true"><p>Initial words</p></div></message-content></model-response>';
  const response = doc.querySelector('model-response');
  const body = response.querySelector('message-content');
  const answer = body.querySelector('p');
  const observe = () => fixture.hook().observe();
  observe();
  await vi.waitFor(() => {
    expect(fixture.events().filter((event: any) => event.kind === 'turn_start')).toHaveLength(1);
    expect(fixture.events()).toContainEqual(expect.objectContaining({
      kind: 'assistant_message', text: 'Initial words', final: false
    }));
  });
  const turnId = fixture.events().find((event: any) => event.kind === 'turn_start').turnId;
  const setStop = (on: boolean) => {
    button.classList.toggle('stop', on);
    button.setAttribute('aria-label', on ? 'Stop response' : 'Send');
  };
  const ends = () => fixture.events().filter((event: any) => event.kind === 'turn_end' && event.turnId === turnId);
  const finals = () => fixture.events().filter((event: any) => event.kind === 'assistant_message' && event.turnId === turnId && event.final === true);
  const snapshot = async () => {
    observe();
    await fixture.hook().refreshFiber();
    await fixture.hook().flush();
  };
  return { fixture, doc, wakes, turnId, response, body, answer, setTime, setStop, ends, finals, observe, snapshot };
}

const workerFinal = 'WORKER_RESULT: 391 PRIME_VERIFIED: YES GF_102_OK';
const resultBubble = (text: string) => '<user-query><div class="query-text">' + text.replace(/\n/g, '') + '</div></user-query>';
const finalBubble = '<model-response><message-content>' + workerFinal + '</message-content>' + canaryCActionBar + '</model-response>';

it('GF102 follows two accepted Gemini result receipts without ending on the previous assistant section', async () => {
  const t = await canaryCLiveTurn();
  t.body.innerHTML = '<p>Dispatching</p>';
  for (const result of ['spawn', 'barrier']) {
    const payload = '```cos-mcp-result\n{"result":"' + result + '"}\n```';
    const prior = t.fixture.win.CLF_DOM.messages().at(-1);
    prior.node.insertAdjacentHTML('afterend', resultBubble(payload));
    const user = t.fixture.win.CLF_DOM.messages().at(-1);
    expect(t.fixture.hook().armGeminiMcpAfterAcceptedResultSendForTest(
      { conversationId: CONVERSATION, epoch: 0, messageId: prior.id }, INPUT_ID, {
        id: user.id, node: user.node, at: t.fixture.win.Date.now(), conversationId: CONVERSATION,
        priorAssistantId: prior.id, text: payload.replace(/\s+/g, ''), emittedMcpResult: true
      }, payload)).toBe(true);
    user.node.insertAdjacentHTML('afterend', result === 'spawn'
      ? '<model-response><message-content>{"cos_mcp":true,"name":"agents"}</message-content></model-response>' : finalBubble);
    await t.snapshot();
    if (result === 'spawn') {
      t.setStop(false);
      await t.snapshot();
      t.setTime(4500);
      await t.snapshot();
      expect(t.ends()).toHaveLength(0);
    }
  }
  t.setStop(false);
  await t.snapshot();
  expect(t.ends()).toHaveLength(0);
  t.setTime(4500);
  await t.snapshot();
  await t.snapshot();
  expect(t.ends()).toMatchObject([{ outcome: 'completed' }]);
  expect(t.finals()).toMatchObject([{ text: workerFinal }]);
});

it('closes the exact active Gemini turn as failed after an unconfirmed tool result without waiting for the stall watchdog', async () => {
  const t = await canaryCLiveTurn({
    toolRows: [{ name: 'read', inputSchema: { type: 'object' } }],
    mcpReply: () => ({ ok: true, status: 200, data: { ok: true, content: [{ type: 'text', text: 'Read completed' }] } }),
    resultIntent: () => ({ ok: true, authorized: true })
  });
  const { fixture, doc } = t;
  try {
    const user = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user');
    expect(fixture.hook().armGeminiPrimeMcpTurnForTest(CONVERSATION, INPUT_ID, user.id)).toBe(true);
    const pre = doc.createElement('pre');
    const code = doc.createElement('code');
    code.className = 'language-cos-mcp';
    code.textContent = JSON.stringify({ cos_mcp: true, surface: 'core', name: 'read', arguments: {} });
    pre.append(code);
    t.body.replaceChildren(pre);
    t.response.insertAdjacentHTML('beforeend', canaryCActionBar);
    let clicks = 0;
    doc.querySelector('.send-button').onclick = () => {
      clicks++;
      doc.querySelector('.ql-editor').textContent = '';
    };
    t.setStop(false);
    await t.snapshot();
    t.setTime(1500);
    const dispatched = fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    await vi.waitFor(() => expect(clicks).toBe(1));
    t.setTime(31_000);
    await dispatched;
    await vi.waitFor(async () => {
      await fixture.hook().flush();
      expect(fixture.events()).toContainEqual(expect.objectContaining({ kind: 'chat_error', turnId: t.turnId,
        recoverable: false, text: expect.stringContaining('native result Send could not be confirmed') }));
    });
    await t.snapshot();
    t.setTime(4500);
    await t.snapshot();
    expect(t.ends()).toMatchObject([{ outcome: 'failed' }]);
    // A native-final MCP request may still be recorded as evidence; it is
    // not a user-facing final answer or a completed local turn.
    expect(t.finals().every((event: any) => /"cos_mcp"\s*:\s*true/.test(event.text))).toBe(true);
    expect(fixture.bridgeCalls).toHaveLength(1);
    expect(clicks).toBe(1);
  } finally { fixture.win.__CLF_CONTENT_RECORDER__?.stop(); }
});

it.each(['settled', 'hydrating', 'expired', 'cold-start', 'retired', 'replaced', 'changed-question',
  'conflict', 'different', 'untrusted', 'other-turn', 'waiting', 'lost-actions', 'duplicate', 'wrong-question'] as const)(
  'GF102 reload after the last worker result (%s)', async mode => {
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    const turn = 'g-test-391';
    const question = 'Catalog + compute 17 x 23';
    const results = ['spawn', 'barrier'].map(s => '```cos-mcp-result\n{"result":"' + s + '"}\n```');
    const delayed = mode === 'hydrating' || mode === 'cold-start';
    const expired = ['expired', 'cold-start', 'retired', 'replaced', 'changed-question'].includes(mode);
    const data = { activeTurnId: expired ? null : mode === 'conflict' ? 'another' : turn,
      recordedTurnId: turn as string | null, recordedQuestionId: 'old-id',
      recordedQuestionDigest: hash(mode === 'wrong-question' ? 'different question' : question),
      ...(mode === 'waiting' ? { pendingTools: 1 } : {}), geminiTranscriptAnchors: [
        { role: 'user', digest: hash('compute 17 x 23') },
        { role: 'user', digest: hash(question) },
        ...results.map((text, i) => ({ role: 'user', digest: hash(text), renderDigest: hash(text.replace(/\s+/g, '')),
          ...(i === 1 && mode !== 'untrusted' ? { resultForTurn: mode === 'other-turn' ? 'other' : turn } : {}) }))
      ] };
    const body = resultBubble(question) + '<model-response><message-content>Spawn</message-content></model-response>' +
      resultBubble(results[mode === 'duplicate' ? 1 : 0]!) + '<model-response><message-content>Wait</message-content></model-response>' +
      resultBubble(results[1]! + (mode === 'different' ? 'changed' : '')) + finalBubble;
    const fixture = startContentPage('/app/' + CONVERSATION, '<div id="thread">' + (delayed ? '' : body) +
      '</div><input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>' +
      '<button class="send-button" aria-label="Send"></button></input-area-v2>', { activityData: data });
    await vi.waitFor(() => expect(fixture.sent.some(m => m.type === 'activity')).toBe(true));
    await fixture.hook().pullActivity();
    let now = fixture.win.Date.now();
    fixture.win.Date.now = () => now;
    if (delayed) fixture.win.document.querySelector('#thread').innerHTML = body;
    for (let i = 0; i < 4; i++) {
      if (i === 1 && ['retired', 'replaced', 'changed-question'].includes(mode)) {
        if (mode === 'changed-question') data.recordedQuestionDigest = hash('replacement');
        else data.recordedTurnId = mode === 'retired' ? null : 'other';
        await fixture.hook().pullActivity();
      }
      if (mode === 'lost-actions' && i === 1) fixture.win.document.querySelector('message-actions').remove();
      fixture.hook().observe();
      await fixture.hook().refreshFiber();
      await fixture.hook().flush();
      now += 4500;
    }
    const events = fixture.events();
    expect(events.filter(e => ['turn_start', 'user_message'].includes(e.kind))).toHaveLength(0);
    const ok = mode === 'settled' || delayed || mode === 'expired';
    const trace: string[] = fixture.win.__CLF_CONTENT_RECORDER__.geminiSyncTrace();
    expect(trace.length).toBeLessThanOrEqual(24);
    expect(trace.join(' ')).not.toMatch(/391|GF_102_OK|Catalog|cos-mcp|old-id/);
    expect(trace.some(line => line.startsWith('activity '))).toBe(true);
    if (ok) {
      expect(trace).toContain('decision hold=none recovered=1');
      expect(trace).toContain('emit kind=assistant_message owned=1 alias=0');
      expect(trace.some(line => line.startsWith('events ') && line.includes('final=1'))).toBe(true);
    }
    if (mode === 'waiting') expect(trace).toContain('decision hold=pending recovered=1');
    if (ok) expect(fixture.win.CLF_DOM.geminiResponseSettled()).toBe(true);
    expect(events.filter(e => e.kind === 'turn_end')).toMatchObject(ok ? [{ turnId: turn, outcome: 'completed' }] : []);
    expect(events.filter(e => e.kind === 'assistant_message')).toMatchObject(ok ? [{ turnId: turn, text: workerFinal, final: true }] : []);
    expect(fixture.sent.some(m => m.type === 'mcp_call' || m.type.startsWith('mcp_barrier_'))).toBe(false);
  });

it('Canary C: flushes final prose immediately, supersedes the stale 17s wake, then ends only after 700ms', async () => {
  const t = await canaryCLiveTurn();
  const finalText = 'A Promise represents an eventual result.';
  t.answer.textContent = finalText;
  t.setStop(false);
  // The stale busy attribute without native actions is still a real hold.
  t.observe();
  expect(t.fixture.win.CLF_DOM.generating()).toBe(true);
  await vi.waitFor(() => expect(t.wakes.some(wake => wake.ms === 17_200)).toBe(true));
  t.response.insertAdjacentHTML('beforeend', canaryCActionBar);
  t.observe();
  expect(t.fixture.win.CLF_DOM.generating()).toBe(false);
  expect(t.fixture.hook().TURN_SETTLE_MS).toBe(4000);
  expect(t.fixture.hook().GEMINI_SETTLED_MS).toBe(700);
  await vi.waitFor(() => expect(t.wakes.some(wake => wake.ms === 800)).toBe(true));
  // No manual refresh/flush or time advance: observe's existing scan must
  // transfer the final characters before the lifecycle becomes terminal.
  await vi.waitFor(() => expect(t.fixture.events()).toContainEqual(expect.objectContaining({
    kind: 'assistant_message', text: finalText, turnId: t.turnId, final: false
  })), { timeout: 1000, interval: 10 });
  expect(t.ends()).toHaveLength(0);
  expect(t.finals()).toHaveLength(0);
  t.setTime(699);
  await t.snapshot();
  expect(t.ends()).toHaveLength(0);
  expect(t.finals()).toHaveLength(0);
  t.setTime(1);
  t.observe();
  await vi.waitFor(() => {
    expect(t.ends()).toEqual([expect.objectContaining({ outcome: 'completed' })]);
    expect(t.finals()).toEqual([expect.objectContaining({ text: finalText })]);
  });
  t.fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('Canary C: abandons the short window when Stop flickers back, including the old background wake', async () => {
  const t = await canaryCLiveTurn();
  t.answer.textContent = 'Finished words';
  t.response.insertAdjacentHTML('beforeend', canaryCActionBar);
  t.setStop(false);
  await t.snapshot();
  const oldWake = t.wakes.find(wake => wake.ms === 800);
  expect(oldWake).toBeTruthy();
  t.setTime(400);
  t.setStop(true);
  await t.snapshot();
  t.setTime(100);
  t.setStop(false);
  await t.snapshot();
  t.setTime(300);
  oldWake!.resolve({ ok: true });
  await t.snapshot();
  expect(t.ends()).toHaveLength(0);
  expect(t.finals()).toHaveLength(0);
  t.setTime(399);
  await t.snapshot();
  expect(t.ends()).toHaveLength(0);
  t.setTime(1);
  t.observe();
  await vi.waitFor(() => expect(t.ends()).toEqual([expect.objectContaining({ outcome: 'completed' })]));
  expect(t.fixture.events().filter((event: any) => event.kind === 'turn_start')).toHaveLength(1);
  t.fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it.each(['missing-bar', 'hidden-bar', 'mcp', 'lost-proof'] as const)(
  'Canary C: retains the 4000ms legacy window for %s without publishing an early synthetic final', async shape => {
    const t = await canaryCLiveTurn();
    t.body.querySelector('[aria-busy]').removeAttribute('aria-busy');
    t.answer.textContent = 'Final answer';
    if (shape !== 'missing-bar') t.response.insertAdjacentHTML('beforeend', canaryCActionBar);
    if (shape === 'hidden-bar') t.response.querySelector('message-actions').hidden = true;
    if (shape === 'mcp') {
      t.body.insertAdjacentHTML('beforeend', '<code-block><div class="code-block-decoration"><span>cos-mcp</span></div>' +
        '<pre><code>{"cos_mcp":true,"surface":"core","name":"read","arguments":{"paths":["fixture.txt"]}}</code></pre></code-block>');
    }
    t.setStop(false);
    await t.snapshot();
    if (shape === 'lost-proof') {
      t.setTime(300);
      t.response.querySelector('message-actions').remove();
      await t.snapshot();
      t.setTime(400);
    } else {
      expect(t.wakes.some(wake => wake.ms === 4150)).toBe(true);
      t.setTime(700);
    }
    await t.snapshot();
    expect(t.ends()).toHaveLength(0);
    expect(t.finals()).toHaveLength(0);
    t.setTime(3299);
    await t.snapshot();
    expect(t.ends()).toHaveLength(0);
    t.setTime(1);
    t.observe();
    await vi.waitFor(() => expect(t.ends()).toEqual([expect.objectContaining({ outcome: 'completed' })]));
    expect(t.fixture.bridgeCalls).toHaveLength(0);
    t.fixture.win.__CLF_CONTENT_RECORDER__?.stop();
  });

it('Canary C: requires unchanged prose for a fresh full 700ms and holds throughout reconnecting', async () => {
  const t = await canaryCLiveTurn();
  t.answer.textContent = 'First final-looking answer';
  t.response.insertAdjacentHTML('beforeend', canaryCActionBar);
  t.setStop(false);
  await t.snapshot();
  t.setTime(600);
  t.answer.textContent = 'Revised final-looking answer';
  await t.snapshot();
  t.setTime(100);
  await t.snapshot();
  expect(t.ends()).toHaveLength(0);
  expect(t.finals()).toHaveLength(0);
  const status = t.doc.createElement('div');
  status.setAttribute('role', 'status');
  status.textContent = 'Đang kết nối lại…';
  t.doc.body.append(status);
  await t.snapshot();
  t.setTime(4000);
  await t.snapshot();
  expect(t.ends()).toHaveLength(0);
  expect(t.finals()).toHaveLength(0);
  status.remove();
  await t.snapshot();
  t.setTime(699);
  await t.snapshot();
  expect(t.ends()).toHaveLength(0);
  t.setTime(1);
  t.observe();
  await vi.waitFor(() => expect(t.ends()).toEqual([expect.objectContaining({ outcome: 'completed' })]));
  t.fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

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

it('never uses a Gemini New Chat or Notebook button to recycle a completed conversation', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Keep this chat</div></user-query>
    <model-response><message-content>Completed response</message-content></model-response>
    <button data-test-id="new-chat-button" aria-label="New Notebook"></button>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>`);
  const click = vi.fn();
  fixture.win.document.querySelector('[data-test-id="new-chat-button"]').addEventListener('click', click);
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  expect(await fixture.runtime({ type: 'clf-prepare-desktop-input', id: INPUT_ID, provider: 'gemini' })).toMatchObject({ ready: false });
  expect(click).not.toHaveBeenCalled();
  expect(fixture.win.location.pathname).toBe(`/app/${CONVERSATION}`);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('reads a nested semantic Gemini turn only once and preserves distinct repeated authored turns', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div data-test-id="user-query" class="query-text">Same question</div></user-query>
    <model-response><div data-test-id="model-response"><message-content>Same answer</message-content></div></model-response>
    <user-query><div class="query-text">Same question</div></user-query>
    <model-response><message-content>Same answer</message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>`);
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  const rows = fixture.win.CLF_DOM.messages();
  expect(rows.map((row: any) => row.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
  expect(new Set(rows.map((row: any) => row.id)).size).toBe(4);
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

it('retires the pre-recovery v22 recorder even when its legacy Gemini patch marker is unchanged', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`,
    '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>');
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  const old = fixture.win.__CLF_CONTENT_RECORDER__;
  old.version = 22;
  // R8 and R9 shared both version 22 and this legacy patch marker. A folder
  // stamp cannot prove that this already-injected instance has the new Stop code.
  fixture.win.eval(contentSource);
  const replacement = fixture.win.__CLF_CONTENT_RECORDER__;
  expect(replacement).not.toBe(old);
  expect(old.healthy()).toBe(false);
  expect(replacement.version).toBe(23);
  fixture.win.eval(contentSource);
  expect(fixture.win.__CLF_CONTENT_RECORDER__).toBe(replacement);
  expect(fixture.sent.filter((message: any) => ['desktop_input', 'stop_redeem', 'ack', 'mcp_bridge_call'].includes(message.type))).toEqual([]);
  replacement.stop();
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

it('records literal Gemini marker text without treating it as an app frame or dropping it', async () => {
  const literal = '[[COS_CONTEXT:600000]]literal user wording[[/COS_CONTEXT]]keep the suffix';
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">${literal}</div></user-query>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`);
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  await fixture.hook().refreshFiber();
  await fixture.hook().pullActivity();
  fixture.hook().observe();
  await fixture.hook().flush();
  expect(fixture.events()).toContainEqual(expect.objectContaining({ kind: 'user_message', text: literal }));
  expect(fixture.events().some((event: any) => event.mcpResult)).toBe(false);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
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
  expect(pageFixture.events().some((event: any) => event.mcpResult)).toBe(false);
  // Angular can reconstruct both historical rows under brand-new synthetic ids.
  // Replacing them is not a new authored exchange.
  const document = pageFixture.win.document;
  for (const selector of ['user-query', 'model-response']) {
    const old = document.querySelector(selector)!;
    const fresh = document.createElement(selector);
    fresh.innerHTML = old.innerHTML;
    old.replaceWith(fresh);
  }
  pageFixture.hook().observe();
  await pageFixture.hook().refreshFiber();
  await pageFixture.hook().flush();
  expect(pageFixture.events().filter((event: any) => event.kind === 'user_message')).toHaveLength(1);
  expect(pageFixture.events().filter((event: any) => event.kind === 'assistant_message' && event.final)).toHaveLength(1);
  pageFixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('does not journal a settled Gemini transcript again after document reload, but records a distinct repeated exchange', async () => {
  const texts = ['Same question', 'Same answer'];
  const exchange = `<user-query><div class="query-text">${texts[0]}</div></user-query><model-response><message-content>${texts[1]}</message-content></model-response>`;
  const fixture = startContentPage(`/app/${CONVERSATION}`, `${exchange}${exchange}<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>`, {
    activityData: { geminiTranscriptAnchors: texts.map((text, index) => ({ role: index === 0 ? 'user' : 'assistant', digest: createHash('sha256').update(text).digest('hex') })) }
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  await fixture.hook().pullActivity();
  fixture.hook().observe();
  await fixture.hook().refreshFiber();
  await fixture.hook().flush();
  // The first automatic activity pull may still be hashing the transcript
  // when the explicit pull returns (the existing single-flight guard).
  await vi.waitFor(async () => {
    fixture.hook().observe();
    await fixture.hook().refreshFiber();
    await fixture.hook().flush();
    expect(fixture.events().filter((event: any) => event.kind === 'user_message')).toHaveLength(1);
    expect(fixture.events().filter((event: any) => event.kind === 'assistant_message' && event.final)).toHaveLength(1);
  });
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('does not publish Gemini history as new messages when the first activity response fails', async () => {
  let unavailable = true;
  const text = '```cos-mcp-result\n{"callId":"one","ok":true}\n```';
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const fixture = startContentPage('/app/' + CONVERSATION,
    '<user-query><div class="query-text">' + text.replace(/\n/g, '') + '</div></user-query>' +
    '<model-response><message-content>Done</message-content></model-response>' +
    '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>', {
      activityFailure: () => unavailable,
      activityData: { geminiTranscriptAnchors: [
        { role: 'user', digest: digest(text), renderDigest: digest(text.replace(/\s/g, '')) },
        { role: 'assistant', digest: digest('Done') }
      ] }
    });
  await vi.waitFor(() => expect(fixture.sent.some(m => m.type === 'activity')).toBe(true));
  for (const failed of [true, false]) {
    unavailable = failed;
    await fixture.hook().pullActivity();
    fixture.hook().observe();
    await fixture.hook().refreshFiber();
    await fixture.hook().flush();
    expect(fixture.events().filter((e: any) => ['user_message', 'assistant_message', 'turn_start'].includes(e.kind))).toEqual([]);
  }
  expect(fixture.bridgeCalls).toHaveLength(0);
});

it('restores Gemini reload history with collapsed authenticated results and a legacy duplicate without phantom turns', async () => {
  const result = '```cos-mcp-result\n{\n  "ok": true\n}\n```';
  const texts = ['Read fixture', 'Reading fixture', result, result, 'Fixture read'];
  const roles = ['user', 'assistant', 'user', 'user', 'assistant'];
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Read fixture</div></user-query>
    <model-response><message-content>Reading fixture</message-content></model-response>
    <user-query><div class="query-text"></div></user-query>
    <model-response><message-content>Fixture read</message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>`, {
    activityData: {
      userAnchors: [{ seq: 1, time: 1, messageId: 'old-document-user' }],
      geminiTranscriptAnchors: texts.map((text, i) => ({ role: roles[i], digest: digest(text),
        ...(i === 2 ? { renderDigest: digest(result.replace(/\s+/g, '')) } : {}) }))
    }
  });
  fixture.win.document.querySelectorAll('.query-text')[1].textContent = result.replace(/\n/g, '');
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  await fixture.hook().pullActivity();
  await vi.waitFor(async () => expect(await fixture.hook().refreshFiber()).toBe(true));
  await vi.waitFor(async () => {
    fixture.hook().observe();
    await fixture.hook().refreshFiber();
    await fixture.hook().flush();
    expect(fixture.sent.some(message => message.type === 'activity')).toBe(true);
    expect(fixture.events().filter((event: any) => ['user_message', 'assistant_message', 'turn_start'].includes(event.kind))).toEqual([]);
  });
  expect(fixture.bridgeCalls).toHaveLength(0);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it.each(['empty', 'partial'] as const)('retains Gemini history anchors across %s Angular hydration before either observer can publish', async hydration => {
  const texts = ['Read fixture', 'Reading fixture', '```cos-mcp-result\n{"ok":true}\n```', 'Read complete'];
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  const data: Record<string, unknown> = { geminiTranscriptAnchors: texts.map((text, i) => ({
    role: i % 2 ? 'assistant' : 'user', digest: digest(text),
    ...(i === 2 ? { renderDigest: digest(text.replace(/\s+/g, '')) } : {})
  })) };
  // An old journal can retain a duplicate tail absent from the provider DOM.
  (data.geminiTranscriptAnchors as any[]).push(...(data.geminiTranscriptAnchors as any[]).slice(-2));
  const fixture = startContentPage(`/app/${CONVERSATION}`, '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea><button class="send-button" aria-label="Send"></button>', { activityData: data });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  await fixture.hook().pullActivity();
  await new Promise(resolve => setTimeout(resolve, 30));
  delete data.geminiTranscriptAnchors; // cursor-zero payload is not offered again.
  const doc = fixture.win.document, root = doc.querySelector('main');
  root.insertAdjacentHTML('beforeend', '<user-query><div class="query-text">Read fixture</div></user-query><model-response><message-content></message-content></model-response>');
  if (hydration === 'partial') {
    root.querySelector('model-response message-content').textContent = 'Reading';
    fixture.hook().observe();
    await fixture.hook().refreshFiber(); await fixture.hook().flush();
    expect(fixture.events().filter((event: any) => ['user_message', 'assistant_message', 'turn_start'].includes(event.kind))).toEqual([]);
  }
  root.querySelector('model-response message-content').textContent = texts[1];
  root.insertAdjacentHTML('beforeend', '<user-query><div class="query-text"></div></user-query><model-response><message-content>Read complete</message-content></model-response>');
  root.querySelectorAll('.query-text')[1].textContent = texts[2]!.replace(/\n/g, '');
  fixture.hook().observe();
  await fixture.hook().refreshFiber();
  await vi.waitFor(async () => expect(await fixture.hook().refreshFiber()).toBe(true));
  fixture.hook().observe(); await fixture.hook().flush();
  expect(fixture.events().filter((event: any) => ['user_message', 'assistant_message', 'turn_start'].includes(event.kind))).toEqual([]);
  expect(fixture.bridgeCalls).toHaveLength(0);
  doc.querySelector('.ql-editor').textContent = texts[0];
  doc.querySelector('.send-button').click();
  const next = doc.createElement('user-query');
  next.innerHTML = '<div class="query-text">Read fixture</div>';
  root.append(next);
  fixture.hook().observe(); await fixture.hook().refreshFiber();
  await vi.waitFor(async () => {
    fixture.hook().observe(); await fixture.hook().flush();
    expect(fixture.events().filter((event: any) => event.kind === 'user_message')).toEqual([
      expect.objectContaining({ text: texts[0], authoredNow: true })
    ]);
  });
  expect(fixture.events().filter((event: any) => event.kind === 'turn_start')).toHaveLength(1);
  root.insertAdjacentHTML('beforeend', '<model-response><message-content>A new answer after the repeated Send</message-content></model-response>');
  await vi.waitFor(async () => expect(await fixture.hook().refreshFiber()).toBe(true));
  await fixture.hook().flush();
  expect(fixture.events()).toContainEqual(expect.objectContaining({ kind: 'assistant_message', text: 'A new answer after the repeated Send' }));
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it.each(['route-change', 'recorder-stop'] as const)('discards delayed Gemini history digest ownership on %s', async ending => {
  const texts = ['History A', 'Answer A'];
  const data: Record<string, unknown> = { geminiTranscriptAnchors: texts.map((text, i) => ({
    role: i ? 'assistant' : 'user', digest: createHash('sha256').update(text).digest('hex')
  })) };
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let hashes = 0;
  const fixture = startContentPage(`/app/${CONVERSATION}`, '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>', {
    activityData: data,
    historyDigest: async (algorithm, bytes) => { hashes++; await barrier; return webcrypto.subtle.digest(algorithm, bytes); }
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  await fixture.hook().pullActivity(); await new Promise(resolve => setTimeout(resolve, 30));
  delete data.geminiTranscriptAnchors;
  const root = fixture.win.document.querySelector('main');
  root.insertAdjacentHTML('beforeend', '<user-query><div class="query-text">History A</div></user-query><model-response><message-content>Answer A</message-content></model-response>');
  fixture.hook().observe();
  await vi.waitFor(() => expect(hashes).toBeGreaterThan(0));
  const scan = fixture.hook().refreshFiber();
  if (ending === 'recorder-stop') fixture.win.__CLF_CONTENT_RECORDER__.stop();
  else {
    root.querySelectorAll('user-query,model-response').forEach((node: any) => node.remove());
    fixture.win.history.replaceState({}, '', '/app/eeeeeeeeeeeeeeee');
    fixture.hook().observe();
  }
  release();
  expect(await scan).toBe(false);
  await new Promise(resolve => setTimeout(resolve, 30));
  if (ending === 'route-change') {
    root.insertAdjacentHTML('beforeend', '<user-query><div class="query-text">History A</div></user-query>');
    await fixture.hook().pullActivity();
    await vi.waitFor(async () => {
      fixture.hook().observe(); await fixture.hook().flush();
      expect(fixture.events().filter((event: any) => event.kind === 'user_message')).toEqual([expect.objectContaining({ text: 'History A' })]);
    });
    expect(fixture.events().some((event: any) => event.authoredNow || event.mcpResult)).toBe(false);
  } else expect(fixture.events().some((event: any) => ['user_message', 'assistant_message'].includes(event.kind))).toBe(false);
  expect(fixture.bridgeCalls).toHaveLength(0);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it.each(['idle', 'next-send'] as const)('matches R6-style reordered legacy echoes and app prompt variants without holding or flushing history (%s)', async stage => {
  const wire = '[[COS_CONTEXT:5]]instructions and bootstrap[[/COS_CONTEXT]]Read fixture';
  const short = 'Read fixture';
  const result1 = '```cos-mcp-result\n{"callId":"r1","ok":true}\n```';
  const result2 = '```cos-mcp-result\n{"callId":"r2","ok":true}\n```';
  const followup = '[[COS_CONTEXT:4]]\nmeta\n[[/COS_CONTEXT]]\n\nFollow up';
  const rows: [string, string, boolean?][] = [
    ['user', short, true], ['assistant', 'Call one'], ['user', result1, true], ['assistant', 'Call two'],
    ['user', result2, true], ['assistant', 'First complete'],
    ['user', wire], ['user', result1], ['user', result2], ['assistant', 'Call one'], ['assistant', 'Call two'], ['assistant', 'First complete'],
    ['user', followup, true], ['assistant', 'Followup complete']
  ];
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  const fixture = startContentPage(`/app/${CONVERSATION}`, '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea><button class="send-button" aria-label="Send"></button>', {
    activityData: { geminiTranscriptAnchors: rows.map(([role, text, render]) => ({ role, digest: digest(text),
      ...(render ? { renderDigest: digest(text.replace(/\s+/g, '')) } : {}) })) }
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  await fixture.hook().pullActivity(); await new Promise(resolve => setTimeout(resolve, 30));
  const doc = fixture.win.document, root = doc.querySelector('main');
  const actual = [['user', wire], ['assistant', 'Call one'], ['user', result1], ['assistant', 'Call two'],
    ['user', result2], ['assistant', 'First complete'], ['user', followup.replace(/\n/g, '')], ['assistant', 'Followup complete']];
  for (const [role, text] of actual) {
    const node = doc.createElement(role === 'user' ? 'user-query' : 'model-response');
    node.innerHTML = role === 'user' ? '<div class="query-text"></div>' : '<message-content></message-content>';
    node.firstChild.textContent = text; root.append(node);
  }
  fixture.hook().observe();
  if (stage === 'idle') await vi.waitFor(async () => expect(await fixture.hook().refreshFiber()).toBe(true));
  else {
    await fixture.hook().refreshFiber();
    doc.querySelector('.ql-editor').textContent = 'New witnessed question';
    doc.querySelector('.send-button').click();
    root.insertAdjacentHTML('beforeend', '<user-query><div class="query-text">New witnessed question</div></user-query>');
    fixture.hook().observe();
    await vi.waitFor(async () => expect(await fixture.hook().refreshFiber()).toBe(true));
  }
  fixture.hook().observe(); await fixture.hook().flush();
  const messages = fixture.events().filter((event: any) => ['user_message', 'assistant_message'].includes(event.kind));
  expect(messages).toEqual(stage === 'idle' ? [] : [expect.objectContaining({ kind: 'user_message', text: 'New witnessed question', authoredNow: true })]);
  if (stage === 'next-send') {
    const node = root.querySelectorAll('user-query').item(root.querySelectorAll('user-query').length - 1);
    const replacement = doc.createElement('user-query');
    replacement.innerHTML = node.innerHTML;
    node.replaceWith(replacement);
    await vi.waitFor(async () => expect(await fixture.hook().refreshFiber()).toBe(true));
    fixture.hook().observe(); await fixture.hook().flush();
    expect(fixture.events().filter((event: any) => event.kind === 'user_message')).toHaveLength(1);
  }
  expect(fixture.bridgeCalls).toHaveLength(0);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('does not turn an unmatched Gemini reload row into a new Send from synthetic ID differences', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Literal cos-mcp-result with no receipt</div></user-query>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>`, {
    activityData: { userAnchors: [{ seq: 1, time: 1, messageId: 'previous-document-id' }] }
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  await fixture.hook().pullActivity();
  await vi.waitFor(async () => {
    fixture.hook().observe();
    await fixture.hook().flush();
    expect(fixture.events()).toContainEqual(expect.objectContaining({ kind: 'user_message', text: 'Literal cos-mcp-result with no receipt' }));
  });
  expect(fixture.events().some((event: any) => event.kind === 'turn_start' || event.mcpResult || event.authoredNow)).toBe(false);
  expect(fixture.bridgeCalls).toHaveLength(0);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('keeps a witnessed repeated Gemini Send distinct from restored history', async () => {
  const texts = ['Same question', 'Same answer'];
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Same question</div></user-query>
    <model-response><message-content>Same answer</message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    activityData: { geminiTranscriptAnchors: texts.map((text, i) => ({ role: i ? 'assistant' : 'user',
      digest: createHash('sha256').update(text).digest('hex') })) }
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  await fixture.hook().pullActivity();
  // The first explicit pull may join boot's existing hash-restoration flight.
  await vi.waitFor(async () => expect(await fixture.hook().refreshFiber()).toBe(true));
  fixture.hook().observe();
  await fixture.hook().refreshFiber();
  await fixture.hook().flush();
  expect(fixture.events().some((event: any) => event.kind === 'user_message')).toBe(false);
  const doc = fixture.win.document;
  doc.querySelector('.ql-editor').textContent = 'Same question';
  expect(fixture.win.CLF_DOM.composerAuthoredText()).toBe('Same question');
  expect(fixture.win.CLF_DOM.sendButton()).toBe(doc.querySelector('.send-button'));
  doc.querySelector('.send-button').click();
  const next = doc.createElement('user-query');
  next.innerHTML = '<div class="query-text">Same question</div>';
  doc.querySelector('main').append(next);
  fixture.hook().observe();
  await fixture.hook().flush();
  await vi.waitFor(async () => {
    fixture.hook().observe();
    await fixture.hook().flush();
    expect(fixture.events().filter((event: any) => event.kind === 'user_message')).toEqual([
      expect.objectContaining({ text: 'Same question', authoredNow: true })
    ]);
  });
  expect(fixture.events().filter((event: any) => event.kind === 'turn_start')).toHaveLength(1);
  expect(fixture.bridgeCalls).toHaveLength(0);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('does not retag a matching Gemini user in another route before observe catches up', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Initial A</div></user-query>
    <model-response><message-content>Old response A</message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    activityData: { userAnchors: [{ seq: 1, time: 1, messageId: 'user:anchor' }] }
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  await fixture.hook().pullActivity();
  await vi.waitFor(async () => {
    fixture.hook().observe();
    await fixture.hook().flush();
    expect(fixture.events()).toContainEqual(expect.objectContaining({ kind: 'user_message', text: 'Initial A' }));
  });
  const doc = fixture.win.document, root = doc.querySelector('main');
  doc.querySelector('.ql-editor').textContent = 'Same literal question';
  doc.querySelector('.send-button').click();
  const a = doc.createElement('user-query');
  a.innerHTML = '<div class="query-text">Same literal question</div>';
  root.append(a);
  fixture.hook().observe();
  await fixture.hook().flush();
  expect(fixture.events().some((event: any) => event.kind === 'turn_start')).toBe(true);
  const oldId = a.getAttribute('data-clf-gemini-message-id');
  fixture.win.history.replaceState({}, '', '/app/eeeeeeeeeeeeeeee');
  root.querySelectorAll('user-query,model-response').forEach((node: any) => node.remove());
  for (const text of ['Initial B', 'Same literal question']) {
    const b = doc.createElement('user-query');
    b.innerHTML = `<div class="query-text">${text}</div>`;
    root.append(b);
  }
  const latest = fixture.win.CLF_DOM.messages().filter((row: any) => row.role === 'user').at(-1);
  expect(await fixture.hook().refreshFiber()).toBe(false);
  expect(latest.node.getAttribute('data-clf-gemini-message-id')).toBe(latest.id);
  expect(latest.id).not.toBe(oldId);
  expect(fixture.bridgeCalls).toHaveLength(0);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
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
  expect(duplicateBootstrap.match(/## Local GemForge MCP tools/g)).toHaveLength(1);
  expect(duplicateBootstrap).toContain('Plain JSON, an unmarked code block');
  expect(duplicateBootstrap).toContain('"cos_mcp":true');
  expect(duplicateBootstrap).toContain('END your assistant response immediately');
  expect(duplicateBootstrap).toContain('in a NEW user turn');
  expect(pageFixture.sent.filter(message => message.type === 'mcp_bridge_tools')).toHaveLength(1);
  expect(await pageFixture.runtime({ type: 'clf-prepare-desktop-input', id: INPUT_ID, provider: 'gemini' })).toMatchObject({ ready: true });
  expect(await pageFixture.runtime({ type: 'clf-desktop-input', id: INPUT_ID, provider: 'gemini', conversationId: null })).toEqual({ ok: true });
  expect(sendClicks).toBe(1);
  expect(submitted).toContain('Summarize this page');
  expect(submitted).toContain('## Local GemForge MCP tools (cos-mcp v1)');
  expect(submitted).toContain('read_file');
  expect(submitted).toContain('"surface":"core"');
  expect(submitted.match(/## Local GemForge MCP tools/g)).toHaveLength(1);
  expect(pageFixture.sent.filter(message => message.type === 'mcp_bridge_tools')).toHaveLength(1);
  pageFixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it.each(['exact-remount', 'truncated-remount', 'trusted-edit'] as const)(
  'guards a large Gemini Prime draft when the native composer changes: %s', async scenario => {
    const fixture = startContentPage('/app', `
      <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
      <button class="send-button" aria-label="Send"></button>`, {
      opening: true,
      inputText: 'Review this large project brief carefully.\n'.repeat(380),
      toolRows: Array.from({ length: 11 }, (_, i) => ({ name: `tool_${i}`, description: 'Tool fixture',
        inputSchema: { type: 'object', properties: { value: { type: 'string', description: 'x'.repeat(1700) } } } }))
    });
    const { win } = fixture;
    await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
    expect(await fixture.runtime({ type: 'clf-prepare-desktop-input', id: INPUT_ID, provider: 'gemini' })).toMatchObject({ ready: true });
    const editor = () => win.document.querySelector('.ql-editor');
    let original = '', replacement: any, trustedEdit: any, clicks = 0;
    const nativeAdd = win.document.addEventListener.bind(win.document);
    win.document.addEventListener = (name: string, callback: any, options: any) => {
      if (name === 'input' && options === true) trustedEdit = callback;
      return nativeAdd(name, callback, options);
    };
    const nativeUpload = win.CLF_DOM.uploadImages;
    win.CLF_DOM.uploadImages = async (...args: any[]) => {
      const old = editor();
      original = old.textContent;
      replacement = old.cloneNode(true);
      replacement.textContent = scenario === 'truncated-remount' ? original.slice(0, -100) : original;
      old.replaceWith(replacement);
      if (scenario === 'trusted-edit') trustedEdit?.({ isTrusted: true, target: replacement });
      return nativeUpload(...args);
    };
    win.document.querySelector('.send-button').addEventListener('click', () => {
      clicks++;
      const text = editor().textContent;
      win.setTimeout(() => {
        win.history.replaceState({}, '', `/app/${CONVERSATION}`);
        const user = win.document.createElement('user-query');
        const content = win.document.createElement('div');
        content.className = 'query-text'; content.textContent = text;
        user.append(content); win.document.querySelector('main').append(user);
        editor().textContent = '';
      }, 0);
    });
    const result = await fixture.runtime({ type: 'clf-desktop-input', id: INPUT_ID, provider: 'gemini', conversationId: null });
    expect(original.length).toBeGreaterThan(15_000);
    expect(original.length).toBeLessThanOrEqual(24_000);
    const authorizations = fixture.sent.filter(message => message.type === 'desktop_input' && message.authorize);
    const failures = fixture.sent.filter(message => message.type === 'desktop_input' && message.fail);
    if (scenario === 'exact-remount') {
      expect(result).toEqual({ ok: true });
      expect(clicks).toBe(1);
      expect(authorizations).toHaveLength(1);
      expect(failures).toHaveLength(0);
    } else {
      expect(clicks).toBe(0);
      expect(authorizations).toHaveLength(0);
      expect(failures).toEqual([expect.objectContaining({ detail: expect.stringMatching(
        scenario === 'truncated-remount' ? /^draft-text-mismatch \d+-\d+$/ : /^draft-user-edited \d+-\d+$/) })]);
      expect(replacement.textContent).toBe(scenario === 'truncated-remount' ? original.slice(0, -100) : original);
    }
    win.__CLF_CONTENT_RECORDER__?.stop();
  });

it('compacts oversized Gemini tool catalogs without dropping tools or changing schema constraints', async () => {
  const toolRows = Array.from({ length: 30 }, (_, i) => ({
    name: `tool_${i}`, description: 'Detailed tool guidance '.repeat(18), inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object',
      description: 'Verbose schema documentation '.repeat(32),
      properties: { description: { type: 'string', description: 'A named argument', minLength: 1 },
        choice: { anyOf: [{ const: 'a' }, { const: 'b' }] },
        literal: { const: { description: 'literal value must survive' } } },
      required: ['description', 'choice'], additionalProperties: false
    }
  }));
  const fixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, { opening: true, toolRows });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  const original = 'Summarize this page';
  const bootstrap = await fixture.hook().withGeminiMcpBootstrapForTest(original, 'budget-test', () => true);
  expect(bootstrap.startsWith(original + '\n\n')).toBe(true);
  expect(bootstrap.length).toBeLessThanOrEqual(24_000);
  const catalog = JSON.parse(bootstrap.split('Available tools (JSON):\n')[1]);
  expect(catalog.map((tool: any) => tool.name)).toEqual(toolRows.map(tool => tool.name));
  expect(catalog[0].inputSchema).toMatchObject({
    type: 'object', properties: { description: { type: 'string', minLength: 1 },
      choice: { anyOf: [{ const: 'a' }, { const: 'b' }] },
      literal: { const: { description: 'literal value must survive' } } },
    required: ['description', 'choice'], additionalProperties: false
  });
  expect(catalog[0].inputSchema.$schema).toBeUndefined();
  expect(catalog[0].inputSchema.description).toBeUndefined();
  expect(await fixture.hook().withGeminiMcpBootstrapForTest('x'.repeat(24_001), 'budget-test', () => true)).toBeNull();
  expect(await fixture.hook().withGeminiMcpBootstrapForTest(original, 'budget-test', () => true)).toBe(bootstrap);
  const editor = fixture.win.document.querySelector('.ql-editor');
  let submitted = '', clicks = 0;
  const originalUpload = fixture.win.CLF_DOM.uploadImages;
  // Reproduce the native provider's input limit after the editor accepts input.
  fixture.win.CLF_DOM.uploadImages = async (...args: any[]) => {
    editor.textContent = editor.textContent.slice(0, 30_000);
    return originalUpload(...args);
  };
  fixture.win.document.querySelector('.send-button').addEventListener('click', () => {
    clicks++; submitted = editor.textContent;
    fixture.win.setTimeout(() => {
      fixture.win.history.replaceState({}, '', `/app/${CONVERSATION}`);
      const user = fixture.win.document.createElement('user-query');
      const text = fixture.win.document.createElement('div');
      text.className = 'query-text'; text.textContent = submitted;
      user.append(text); fixture.win.document.querySelector('main').append(user);
      editor.textContent = '';
    }, 0);
  });
  expect(await fixture.runtime({ type: 'clf-prepare-desktop-input', id: INPUT_ID, provider: 'gemini' })).toMatchObject({ ready: true });
  expect(await fixture.runtime({ type: 'clf-desktop-input', id: INPUT_ID, provider: 'gemini', conversationId: null })).toEqual({ ok: true });
  expect(clicks).toBe(1);
  expect(submitted.length).toBeLessThanOrEqual(24_000);
  const submittedCatalog = submitted.split('Available tools (JSON):\n')[1];
  expect(submittedCatalog).toBeDefined();
  expect(JSON.parse(submittedCatalog ?? '')).toHaveLength(30);
  expect(fixture.sent.filter(m => m.type === 'desktop_input' && m.authorize)).toHaveLength(1);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('accepts only complete exact cos-mcp fences and caps the result envelope at 24000 characters', async () => {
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
  expect(result.length).toBeLessThanOrEqual(24_000);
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
  const finishDeliveryToken = '12345678-1234-1234-1234-123456789abc';
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Read a fixture</div></user-query>
    <model-response><message-content><pre><code class="language-cos-mcp"></code></pre></message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    toolRows: ['read', 'agents'].map(name => ({ name, inputSchema: { type: 'object' } })),
    mcpReply: message => ({ ok: true, status: 200, data: { ok: true,
      ...(message.name === 'agents' ? { finishDeliveryToken } : {}),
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
  expect(nativeResults[1]).not.toContain(finishDeliveryToken);
  expect(fixture.bridgeCalls.map(message => message.name)).toEqual(['read', 'agents']);
  expect(fixture.sent.filter(message => message.type === 'gemini_mcp_result_intent')).toEqual([0, 1].map(resultTurn =>
    expect.objectContaining({ conversationId: CONVERSATION, agentCommandId: commandId, resultTurn,
      ...(resultTurn === 1 ? { finishDeliveryToken } : {}) })));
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
    arguments: { path: '.' }, conversationId: CONVERSATION,
    callId: expect.stringMatching(/^gmc1:[A-Za-z0-9_-]+:[0-9a-f]{20}$/)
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
    conversationId: CONVERSATION, agentCommandId: commandId,
    callId: expect.stringMatching(new RegExp(`^gmc1:${Buffer.from(commandId, 'utf8').toString('base64url')}:[0-9a-f]{20}$`)),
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
    agentCommandId: '1234567890abcdef',
    callId: expect.stringMatching(new RegExp(`^gmc1:${Buffer.from('1234567890abcdef', 'utf8').toString('base64url')}:[0-9a-f]{20}$`)) });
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
      callId: expect.stringMatching(new RegExp(`^gmc1:${Buffer.from(commandId, 'utf8').toString('base64url')}:[0-9a-f]{20}$`))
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
    callId: expect.stringMatching(new RegExp(`^gmc1:${Buffer.from('abcdefabcdef1234', 'utf8').toString('base64url')}:[0-9a-f]{20}$`))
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
    agentCommandId: 'fedcba9876543210',
    callId: expect.stringMatching(new RegExp(`^gmc1:${Buffer.from('fedcba9876543210', 'utf8').toString('base64url')}:[0-9a-f]{20}$`))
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
    agentCommandId: 'a0b1c2d3e4f50617',
    callId: expect.stringMatching(new RegExp(`^gmc1:${Buffer.from('a0b1c2d3e4f50617', 'utf8').toString('base64url')}:[0-9a-f]{20}$`))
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
    callId: expect.stringMatching(new RegExp(`^gmc1:${Buffer.from('1122334455667788', 'utf8').toString('base64url')}:[0-9a-f]{20}$`))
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
      callId: expect.stringMatching(new RegExp(`^gmc1:${Buffer.from(commandId, 'utf8').toString('base64url')}:[0-9a-f]{20}$`))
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

it('LIVE-B8: re-proves and dispatches a committed Gemini worker opening turn when Angular remounts user-query after /app -> /app/<id> ACK', async () => {
  const id = '5385e9146b41d65e';
  const task = 'Read t1-single-read.txt and report the exact sentinel back to prime.';
  const fixture = startContentPage('/app', [
    '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>',
    '<button class="send-button" aria-label="Send"></button>'
  ].join(''), {
    command: {
      id, type: 'worker', provider: 'gemini', model: 'hydrogen',
      reasoningEffort: 'high', agent: 'worker-1', text: task
    },
    ackReplies: [{ ok: true, status: 200, data: { ok: true, final: true, committed: true, outcome: 'committed' } }],
    toolRows: [{ name: 'read', inputSchema: { type: 'object' } }]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.win.history.replaceState({}, '', `/app?clf=${id}#clf=${id}`);
  fixture.win.CLF_DOM.selectModelSettings = async () => true;
  let optimisticNode: any = null;
  let submittedBootstrap = '';
  let resultSends = 0;
  fixture.win.CLF_DOM.send = async (params: any) => {
    if (await params.beforeSend?.(() => true) !== true) return false;
    params.onSendClick?.();
    const editor = fixture.win.document.querySelector('.ql-editor');
    const submitted = editor.textContent || '';
    const row = fixture.win.document.createElement('user-query');
    const body = fixture.win.document.createElement('div');
    body.className = 'query-text';
    body.textContent = submitted;
    row.append(body);
    fixture.win.document.querySelector('main').insertBefore(row, fixture.win.document.querySelector('rich-textarea'));
    editor.textContent = '';
    editor.innerText = '';
    if (!optimisticNode) {
      optimisticNode = row;
      submittedBootstrap = submitted;
      // Match live T5a: native user row is observed & accepted while still on /app (route=null),
      // then SPA route promotes to /app/<id> before broker ACK commits.
      fixture.hook().observe();
      const firstUser = fixture.win.CLF_DOM.messages().find((r: any) => r.role === 'user');
      expect(params.acceptUserReceipt?.(firstUser, null)).toBe(true);
      fixture.win.history.replaceState({}, '', `/app/${CONVERSATION}?clf=${id}`);
      fixture.hook().observe();
    } else {
      resultSends++;
      fixture.hook().observe();
      const lastUser = fixture.win.CLF_DOM.messages().filter((r: any) => r.role === 'user').at(-1);
      expect(params.acceptUserReceipt?.(lastUser, CONVERSATION)).toBe(true);
    }
    return true;
  };
  try {
    await fixture.hook().runCommand(id, true);
    expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic()).toMatchObject({
      arm: 'armed', armed: true, sameConversation: true, sameEpoch: true
    });
    const armedId = fixture.hook().geminiMcpOwnerForTest().armed?.userMessageId;
    expect(armedId).toBeTruthy();

    // Simulate Angular remounting the opening <user-query> twice after committed ACK
    // (dropping synthetic data-clf-gemini-message-id, matching uIdx=-1 uConn=0 in T5a).
    const remount1 = fixture.win.document.createElement('user-query');
    const r1Body = fixture.win.document.createElement('div');
    r1Body.className = 'query-text';
    r1Body.textContent = submittedBootstrap;
    remount1.append(r1Body);
    optimisticNode.replaceWith(remount1);
    fixture.hook().observe();

    const remount2 = fixture.win.document.createElement('user-query');
    const r2Body = fixture.win.document.createElement('div');
    r2Body.className = 'query-text';
    r2Body.textContent = submittedBootstrap;
    remount2.append(r2Body);
    remount1.replaceWith(remount2);

    const response = fixture.win.document.createElement('model-response');
    response.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
    response.querySelector('code').textContent = JSON.stringify({
      cos_mcp: true, surface: 'core', name: 'read',
      arguments: { paths: ['/project/outputs/gf-t0-t7-live-20261204/fixtures/t1-single-read.txt'] }
    });
    fixture.win.document.querySelector('main').insertBefore(response, fixture.win.document.querySelector('rich-textarea'));
    // Invoke synchronously before MutationObserver flushes observe()'s rebindGeminiRemountedUser,
    // proving reproveGeminiOpeningUserRemount itself updates proof.userMessageId to the fresh id (LIVE-B8).
    const reprovePending = fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    const reprovedId = fixture.hook().geminiMcpOwnerForTest().armed?.userMessageId;
    expect(reprovedId).toBeTruthy();
    expect(reprovedId).not.toBe(armedId);
    expect(reprovedId).toBe(remount2.getAttribute('data-clf-gemini-message-id'));
    await reprovePending;
    fixture.hook().observe();

    await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1), { timeout: 4000 });
    expect(fixture.bridgeCalls[0]).toMatchObject({
      type: 'mcp_bridge_call', surface: 'core', name: 'read', conversationId: CONVERSATION, agentCommandId: id
    });
    await vi.waitFor(() => expect(resultSends).toBe(1), { timeout: 4000 });
    expect(fixture.hook().geminiMcpOwnerForTest().armed?.userMessageId).not.toBe(armedId);
  } finally {
    fixture.win.__CLF_CONTENT_RECORDER__?.stop();
  }
});

it.each([
  'altered-text',
  'extra-user',
  'ambiguous-history',
  'other-conversation',
  'expired-receipt',
  'reproof-cap'
] as const)('LIVE-B8: refuses worker opening post-ACK remount when %s breaks receipt ownership', async condition => {
  const prompt = 'WorkerOpeningExactBootstrapPrompt';
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <main>
      <user-query><div class="query-text">${prompt}</div></user-query>
    </main>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>`, {
    toolRows: [{ name: 'read', inputSchema: { type: 'object' } }]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  let nowSpy: ReturnType<typeof vi.spyOn> | null = null;
  try {
    const baseNow = fixture.win.Date.now();
    nowSpy = vi.spyOn(fixture.win.Date, 'now').mockImplementation(() => baseNow);
    fixture.hook().observe();
    const user = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user');
    const accepted = {
      node: user.node,
      id: user.id,
      text: prompt,
      route: null,
      at: baseNow,
      ambiguousHistoricalText: condition === 'ambiguous-history'
    };
    const bound = { conversationId: CONVERSATION, epoch: 0, messageId: user.id };
    expect(fixture.hook().armGeminiMcpAfterCommittedWorkerAckForTest(
      CONVERSATION, 'deadbeefcafe1122', bound, accepted, prompt
    )).toBe(true);

    const replaceOpening = (text: string) => {
      const next = fixture.win.document.createElement('user-query');
      const div = fixture.win.document.createElement('div');
      div.className = 'query-text';
      div.textContent = text;
      next.append(div);
      fixture.win.document.querySelector('user-query')!.replaceWith(next);
    };

    if (condition === 'reproof-cap') {
      // Exhaust all 6 allowed reproofs, then remount a 7th time before appending the assistant tool call.
      for (let i = 0; i < 6; i++) {
        replaceOpening(prompt);
        await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
      }
      replaceOpening(prompt);
    } else {
      replaceOpening(condition === 'altered-text' ? 'TamperedOpeningPrompt' : prompt);
    }

    if (condition === 'extra-user') {
      const extra = fixture.win.document.createElement('user-query');
      extra.innerHTML = '<div class="query-text">Second unrelated user turn</div>';
      fixture.win.document.querySelector('main')!.append(extra);
    }
    if (condition === 'other-conversation') {
      fixture.win.history.replaceState({}, '', '/app/eeeeeeeeeeeeeeee');
    }
    if (condition === 'expired-receipt') {
      nowSpy.mockImplementation(() => baseNow + 181_000);
    }

    const final = fixture.win.document.createElement('model-response');
    final.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
    final.querySelector('code')!.textContent = JSON.stringify({
      cos_mcp: true, surface: 'core', name: 'read', arguments: { paths: ['/project/README.md'] }
    });
    fixture.win.document.querySelector('main')!.append(final);

    await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    if (condition !== 'expired-receipt') {
      nowSpy.mockImplementation(() => baseNow + 2_000);
    }
    await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    expect(fixture.bridgeCalls).toHaveLength(0);
  } finally {
    nowSpy?.mockRestore();
    fixture.win.__CLF_CONTENT_RECORDER__?.stop();
  }
});

it('LIVE-B8: re-proves a resumed Gemini Prime opening turn when Angular remounts user-query after committed ACK', async () => {
  const id = 'deadbeef87654321';
  const markerToken = 'abcdefabcdefabcd87654321';
  const prompt = `[[CLF-RESUME:${markerToken}]]\nResume task and inspect fixture file`;
  const fixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    command: { id, type: 'resume', provider: 'gemini', model: 'neon', reasoningEffort: 'high', text: prompt },
    ackReplies: [{
      ok: true, status: 200, pending: 0,
      data: { ok: true, final: true, committed: true, outcome: 'committed', geminiPrime: true }
    }],
    toolRows: [{ name: 'read', inputSchema: { type: 'object' } }]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.win.history.replaceState({}, '', `/app?clf=${id}#clf=${id}`);
  fixture.win.CLF_DOM.selectModelSettings = async () => true;
  let firstNode: any = null;
  let submittedText = '';
  fixture.win.CLF_DOM.send = async (params: any) => {
    if (await params.beforeSend?.(() => true) !== true) return false;
    params.onSendClick?.();
    const editor = fixture.win.document.querySelector('.ql-editor');
    const submitted = editor.textContent || '';
    if (!firstNode) fixture.win.history.replaceState({}, '', `/app/${CONVERSATION}`);
    const user = fixture.win.document.createElement('user-query');
    const text = fixture.win.document.createElement('div');
    text.className = 'query-text';
    text.textContent = submitted;
    user.append(text);
    fixture.win.document.querySelector('main').append(user);
    editor.textContent = '';
    fixture.hook().observe();
    const row = fixture.win.CLF_DOM.messages().filter((r: any) => r.role === 'user').at(-1);
    expect(params.acceptUserReceipt?.(row, CONVERSATION)).toBe(true);
    if (!firstNode) {
      firstNode = user;
      submittedText = submitted;
    }
    return true;
  };
  try {
    await fixture.hook().runCommand(id, true);
    const remount = fixture.win.document.createElement('user-query');
    const rText = fixture.win.document.createElement('div');
    rText.className = 'query-text';
    rText.textContent = submittedText;
    remount.append(rText);
    firstNode.replaceWith(remount);
    const response = fixture.win.document.createElement('model-response');
    response.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
    response.querySelector('code').textContent = JSON.stringify({
      cos_mcp: true, surface: 'core', name: 'read', arguments: { paths: ['/project/README.md'] }
    });
    fixture.win.document.querySelector('main').append(response);
    fixture.hook().observe();
    await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1), { timeout: 4000 });
    expect(fixture.bridgeCalls[0]).toMatchObject({
      type: 'mcp_bridge_call', surface: 'core', name: 'read', conversationId: CONVERSATION, agentCommandId: id
    });
  } finally {
    fixture.win.__CLF_CONTENT_RECORDER__?.stop();
  }
});

it('LIVE-B8: arms and dispatches a resumed Gemini Prime opening turn when Angular remounts user-query during ACK', async () => {
  const id = 'deadbeef87659999';
  const markerToken = 'abcdefabcdefabcd87659999';
  const prompt = `[[CLF-RESUME:${markerToken}]]\nResume task while Angular swaps node mid-ACK`;
  const fixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    command: { id, type: 'resume', provider: 'gemini', model: 'neon', reasoningEffort: 'high', text: prompt },
    ackReplies: [
      { ok: true, queued: true, pending: 1 },
      { ok: true, status: 200, pending: 0,
        data: { ok: true, final: true, committed: true, outcome: 'committed', geminiPrime: true } }
    ],
    toolRows: [{ name: 'read', inputSchema: { type: 'object' } }]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.win.history.replaceState({}, '', `/app?clf=${id}#clf=${id}`);
  let selectModelSettingsCalls = 0;
  fixture.win.CLF_DOM.selectModelSettings = async () => { selectModelSettingsCalls++; return true; };
  let initialUserId = '';
  let initialUserNode: any = null;
  let initialSubmitted = '';
  let swappedFreshId = '';
  let armedAtCommitId = '';
  const origMessages = fixture.win.CLF_DOM.messages.bind(fixture.win.CLF_DOM);
  fixture.win.CLF_DOM.messages = () => {
    const stack = new Error().stack || '';
    if (!swappedFreshId && initialUserNode?.isConnected &&
        fixture.sent.filter((m: any) => m.type === 'ack').length >= 2 &&
        stack.includes('runCommand') && !stack.includes('reportMessages') &&
        !stack.includes('publishBootstrapSelection') && !stack.includes('bootstrapConversation')) {
      const swapped = fixture.win.document.createElement('user-query');
      const sText = fixture.win.document.createElement('div');
      sText.className = 'query-text';
      sText.textContent = initialSubmitted;
      swapped.append(sText);
      initialUserNode.replaceWith(swapped);
      const rows = origMessages();
      swappedFreshId = rows.find((r: any) => r.role === 'user')?.id || '';
      return rows;
    }
    const rows = origMessages();
    if (swappedFreshId && !armedAtCommitId) {
      const currentArmed = fixture.hook()?.geminiMcpOwnerForTest().armed?.userMessageId;
      if (currentArmed) armedAtCommitId = currentArmed;
    }
    return rows;
  };
  fixture.win.CLF_DOM.send = async (params: any) => {
    if (await params.beforeSend?.(() => true) !== true) return false;
    params.onSendClick?.();
    const editor = fixture.win.document.querySelector('.ql-editor');
    const submitted = editor.textContent || '';
    if (!initialUserId) fixture.win.history.replaceState({}, '', `/app/${CONVERSATION}`);
    const user = fixture.win.document.createElement('user-query');
    const text = fixture.win.document.createElement('div');
    text.className = 'query-text';
    text.textContent = submitted;
    user.append(text);
    fixture.win.document.querySelector('main').append(user);
    editor.textContent = '';
    fixture.hook().observe();
    const row = fixture.win.CLF_DOM.messages().filter((r: any) => r.role === 'user').at(-1);
    expect(params.acceptUserReceipt?.(row, CONVERSATION)).toBe(true);
    if (!initialUserId) {
      initialUserId = row.id;
      initialUserNode = user;
      initialSubmitted = submitted;
    }
    return true;
  };
  try {
    await fixture.hook().runCommand(id, true);
    expect(swappedFreshId).toBeTruthy();
    expect(swappedFreshId).not.toBe(initialUserId);
    expect(armedAtCommitId).toBe(swappedFreshId);
    expect(initialUserNode.isConnected).toBe(false);
    // LIVE-B10: Gemini resume must prove model/effort strictly once (pre-Send) and never
    // re-open the Angular mode picker post-ACK inside publishBootstrapSelection.
    expect(selectModelSettingsCalls).toBe(1);
    expect(fixture.win.__CLF_CONTENT_RECORDER__.geminiMcpDiagnostic()).toMatchObject({
      arm: 'armed', armed: true, sameConversation: true, sameEpoch: true
    });
    const response = fixture.win.document.createElement('model-response');
    response.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
    response.querySelector('code').textContent = JSON.stringify({
      cos_mcp: true, surface: 'core', name: 'read', arguments: { paths: ['/project/README.md'] }
    });
    fixture.win.document.querySelector('main').append(response);
    fixture.hook().observe();
    await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1), { timeout: 4000 });
    expect(fixture.bridgeCalls[0]).toMatchObject({
      type: 'mcp_bridge_call', surface: 'core', name: 'read', conversationId: CONVERSATION, agentCommandId: id
    });
  } finally {
    fixture.win.__CLF_CONTENT_RECORDER__?.stop();
  }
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
      at: Date.now() - (condition === 'old-receipt' ? 301_000 : 0),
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

it('accepts Gemini MCP result remount after 52s within the 300s reproof window', async () => {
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
    at: Date.now() - 52_000,
    text: resultText, priorAssistantId: rows[1].id
  });
  const remount = fixture.win.document.createElement('user-query');
  remount.innerHTML = `<div class="query-text"></div>`;
  remount.querySelector('.query-text').textContent = resultText;
  fixture.win.document.querySelectorAll('user-query')[1].replaceWith(remount);
  const final = fixture.win.document.createElement('model-response');
  final.innerHTML = '<message-content><pre><code class="language-json"></code></pre></message-content>';
  final.querySelector('code').textContent = JSON.stringify({ cos_mcp: true, surface: 'core', name: 'agents',
    arguments: { action: 'message', to: 'prime', text: 'Reproved at 52s' } });
  fixture.win.document.querySelector('main').append(final);
  await vi.waitFor(() => expect(fixture.bridgeCalls.length).toBeGreaterThanOrEqual(1), { timeout: 3000 });
  expect(fixture.bridgeCalls[0].name).toBe('agents');
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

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
    }, 0);
  });
  const appendNextResponse = (currentClick: number) => {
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
  };
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const receipt = fixture.win.CLF_DOM.messages().find((row: any) => row.role === 'user').id;
  expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, '8877665544332211', receipt)).toBe(true);
  for (const [index, name] of ['read', 'agents', 'agents'].entries()) {
    fixture.hook().observe();
    await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(index + 1), { timeout: 2000 });
    await vi.waitFor(() => expect(clicks).toBe(index + 1), { timeout: 2000 });
    expect(fixture.bridgeCalls[index].name).toBe(name);
    if (index === 1) expect(fixture.bridgeCalls[index].arguments.action).toBe('message');
    if (index === 2) expect(fixture.bridgeCalls[index].arguments.action).toBe('finish');
    if (index < 2) {
      await vi.waitFor(() => expect(fixture.win.CLF_DOM.messages().at(-1)?.role).toBe('user'), { timeout: 2000 });
      appendNextResponse(index + 1);
      await vi.waitFor(() => expect(fixture.win.CLF_DOM.messages().at(-1)?.role).toBe('assistant'));
    }
  }
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  expect(fixture.bridgeCalls).toHaveLength(3);
  expect(clicks).toBe(3);
  await vi.waitFor(async () => {
    await fixture.hook().flush();
    const results = fixture.events().filter((event: any) => event.kind === 'user_message' && event.mcpResult === true);
    expect(new Set(results.map((event: any) => event.messageId)).size).toBe(3);
  }, { timeout: 3000 });
  const internalResults = fixture.events().filter((event: any) => event.kind === 'user_message' && event.mcpResult === true);
  expect(internalResults.every((event: any) => event.authoredNow === true && event.text.includes('cos-mcp-result'))).toBe(true);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it.each([true, false])('arms a top-level Gemini Prime opening only from a confirmed Prime lease (%s), with a Prime catalog and no connector mention', async (confirmed) => {
  const pageFixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    opening: true,
    inputAckReply: { ok: true, data: { ok: true, ...(confirmed ? { geminiPrime: true } : {}) }, queued: false },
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
  if (confirmed) {
    expect(owner).toMatchObject({ agent: null, agentCommandId: INPUT_ID, role: 'prime' });
    expect(owner.armed).toMatchObject({ commandId: INPUT_ID, userMessageId: expect.any(String) });
  } else {
    expect(owner).toMatchObject({ agent: null, agentCommandId: null, role: null, armed: null });
    expect(pageFixture.bridgeCalls).toHaveLength(0);
  }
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
      editor.innerText = '';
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
        data: { ok: true, final: true, committed: true, outcome: 'committed', geminiPrime: true } }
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
      editor.innerText = '';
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

it.each([true, false])('requires exact attachment node through Angular remount (retained=%s) and retries only ACK', async retained => {
  const instruction = 'Read the attached original document.';
  const bytes = Buffer.from('UTF-8 fixture 🎈 Tiếng Việt\r\n'.repeat(1000));
  const file = { id: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', name: 'fixture.txt',
    size: bytes.length, mimeType: 'text/plain',
    longText: { sha256: createHash('sha256').update(bytes).digest('hex'), chars: bytes.toString('utf8').length } };
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">hello</div></user-query>
    <model-response><message-content>Ready.</message-content></model-response>
    <input-area-v2>
      <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
      <input type="file" accept=".txt">
      <button class="send-button" aria-label="Send"></button>
    </input-area-v2>`, {
    longText: { file, bytes, instruction },
    inputAckReplies: [{ ok: true, queued: true, data: { ok: true } }, { ok: true, data: { ok: true, geminiPrime: true } }],
    toolRows: [{ name: 'read_session_document', description: 'Read archived document', inputSchema: { type: 'object' } }]
  });
  const win = fixture.win;
  const doc = win.document;
  const editor = doc.querySelector('.ql-editor');
  const input = doc.querySelector('input[type=file]');
  const host = doc.querySelector('input-area-v2');
  let files: any[] = [];
  let uploads = 0, sends = 0;
  Object.defineProperty(input, 'files', { get: () => files, set: value => { files = value; } });
  win.DataTransfer = class {
    files: any[] = [];
    items = { add: (file: any) => { this.files.push(file); } };
  };
  input.addEventListener('change', () => {
    uploads++;
    expect(files[0]).toMatchObject({ name: file.name, size: file.size, type: file.mimeType });
    const tile = doc.createElement('file-preview');
    tile.setAttribute('data-file-name', file.name);
    host.append(tile);
  });
  doc.querySelector('.send-button').addEventListener('click', () => {
    sends++;
    const text = editor.textContent;
    win.setTimeout(() => {
      const user = doc.createElement('user-query');
      const query = doc.createElement('div');
      query.className = 'query-text';
      query.textContent = text;
      const tile = doc.createElement('user-query-file-preview');
      tile.setAttribute('data-file-name', file.name);
      user.append(query, tile);
      doc.querySelector('main').append(user);
      host.querySelector('file-preview')?.remove();
      files = [];
      editor.textContent = '';
      editor.innerText = '';
      editor.dispatchEvent(new win.InputEvent('input', { bubbles: true }));
    }, 0);
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  expect(await fixture.runtime({ type: 'clf-desktop-input', id: INPUT_ID, provider: 'gemini', conversationId: CONVERSATION })).toEqual({ ok: true });
  const acks = fixture.sent.filter(message => message.type === 'desktop_input' && message.ack);
  expect(acks).toHaveLength(2);
  expect(acks[0]).toEqual(acks[1]);
  expect(acks[0].attachmentProof).toEqual({ id: file.id, sha256: file.longText.sha256, bytes: file.size });
  expect(uploads).toBe(1);
  expect(sends).toBe(1);
  fixture.hook().observe();
  const optimistic = [...doc.querySelectorAll('user-query')].at(-1)!;
  const hydrated = doc.createElement('user-query');
  hydrated.append(optimistic.querySelector('.query-text').cloneNode(true));
  const tile = optimistic.querySelector('user-query-file-preview');
  hydrated.append(retained ? tile : tile.cloneNode(true));
  optimistic.replaceWith(hydrated);
  const assistant = doc.createElement('model-response');
  assistant.innerHTML = '<message-content><code-block><code>' + JSON.stringify({
    cos_mcp: true, surface: 'core', name: 'read_session_document', arguments: { attachment_id: file.id, offset: 0 }
  }) + '</code></code-block></message-content>';
  doc.querySelector('main').append(assistant);
  fixture.hook().observe();
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  await new Promise(resolve => setTimeout(resolve, 1250));
  await fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
  if (retained) await vi.waitFor(() => expect(fixture.bridgeCalls, JSON.stringify(win.__CLF_CONTENT_RECORDER__?.geminiMcpDiagnostic?.())).toHaveLength(1));
  else expect(fixture.bridgeCalls).toHaveLength(0);
  if (retained) expect(fixture.bridgeCalls[0]).toMatchObject({ name: 'read_session_document', agentCommandId: INPUT_ID });
  win.__CLF_CONTENT_RECORDER__?.stop();
});

it('M10b RED: an opening Send from an old SPA chat ACKs the adopted epoch used by its delayed MCP call', async () => {
  const old = 'aabbccddeeff0011';
  const fixture = startContentPage('/app/' + old, `
    <div id="thread"><user-query><div class="query-text">Old conversation</div></user-query><model-response><message-content>Previous completed answer</message-content>${canaryCActionBar}</model-response></div>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
      opening: true, toolRows: [{ name: 'read', inputSchema: { type: 'object' } }]
    });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  await fixture.hook().pullActivity();
  fixture.hook().observe();
  await fixture.hook().flush();
  const win = fixture.win, doc = win.document;
  win.history.replaceState({}, '', '/app');
  doc.querySelector('#thread').innerHTML = '';
  fixture.hook().observe();
  await fixture.hook().flush();
  const editor = doc.querySelector('.ql-editor');
  doc.querySelector('.send-button').addEventListener('click', () => {
    const submitted = editor.textContent;
    win.history.replaceState({}, '', '/app/' + CONVERSATION);
    const user = doc.createElement('user-query');
    const query = doc.createElement('div');
    query.className = 'query-text';
    query.textContent = submitted;
    user.append(query);
    doc.querySelector('#thread').append(user);
    editor.textContent = '';
    editor.innerText = '';
  });
  await vi.waitFor(async () => expect(await fixture.runtime({ type: 'clf-prepare-desktop-input', id: INPUT_ID, provider: 'gemini' })).toMatchObject({ ready: true }));
  expect(await fixture.runtime({ type: 'clf-desktop-input', id: INPUT_ID, provider: 'gemini', conversationId: null })).toEqual({ ok: true });
  const receipt = fixture.sent.find(message => message.type === 'desktop_input' && message.ack);
  expect(receipt).toBeTruthy();
  const assistant = doc.createElement('model-response');
  assistant.innerHTML = '<message-content><code-block><code></code></code-block></message-content>' + canaryCActionBar;
  assistant.querySelector('code').textContent = JSON.stringify({ cos_mcp: true, surface: 'core', name: 'read', arguments: { paths: ['README.md'] } });
  doc.querySelector('#thread').append(assistant);
  fixture.hook().observe();
  await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1), { timeout: 5000 });
  expect(receipt.navigationEpoch).toBe(1);
  expect(fixture.bridgeCalls[0]).toMatchObject({ conversationId: CONVERSATION, agentCommandId: INPUT_ID, navigationEpoch: receipt.navigationEpoch });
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
      editor.innerText = '';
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

it('dispatches a settled Gemini Prime cos-mcp block via unthrottled settle_wake even when page setTimeout is frozen', async () => {
  const realSetTimeout = globalThis.setTimeout;
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Call sub-agent</div></user-query>
    <model-response><message-content><code-block><div class="code-block-decoration"><span>JSON</span></div><code class="code-container formatted"></code></code-block></message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    toolRows: [{ name: 'agents', inputSchema: { type: 'object' } }],
    settleWake: (ms: number) => new Promise(resolve => realSetTimeout(() => resolve({ ok: true }), Math.min(ms, 1300)))
  });
  fixture.win.document.querySelector('code').textContent = JSON.stringify({
    cos_mcp: true, surface: 'core', name: 'agents', arguments: { action: 'status' }
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  // Simulate Chrome intensive timer throttling on a hidden/occluded Windows 11 tab:
  // page setTimeout with >= 200ms never fires, so ONLY settle_wake can wake dispatch.
  const origWinSetTimeout = fixture.win.setTimeout.bind(fixture.win);
  fixture.win.setTimeout = ((fn: any, ms?: number, ...rest: any[]) => {
    if (Number(ms) >= 200) return 999999;
    return origWinSetTimeout(fn, ms, ...rest);
  }) as any;
  const receipt = fixture.win.CLF_DOM.messages()[0].id;
  expect(fixture.hook().armGeminiPrimeMcpTurnForTest(CONVERSATION, INPUT_ID, receipt)).toBe(true);
  await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1), { timeout: 4000 });
  expect(fixture.bridgeCalls[0]).toMatchObject({
    type: 'mcp_bridge_call', surface: 'core', name: 'agents', agentCommandId: INPUT_ID
  });
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('emits chat_error instead of failing silently when mcp_bridge_call returns a non-200 error', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text">Call sub-agent</div></user-query>
    <model-response><message-content><code-block><div class="code-block-decoration"><span>JSON</span></div><code class="code-container formatted"></code></code-block></message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    toolRows: [{ name: 'agents', inputSchema: { type: 'object' } }],
    mcpReply: () => ({ ok: false, status: 409, data: { error: 'invalid_gemini_document_lease' } })
  });
  fixture.win.document.querySelector('code').textContent = JSON.stringify({
    cos_mcp: true, surface: 'core', name: 'agents', arguments: { action: 'status' }
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const receipt = fixture.win.CLF_DOM.messages()[0].id;
  expect(fixture.hook().armGeminiPrimeMcpTurnForTest(CONVERSATION, INPUT_ID, receipt)).toBe(true);
  await vi.waitFor(() => {
    const errors = fixture.events().filter((event: any) => event.kind === 'chat_error');
    expect(errors.some((event: any) => String(event.text || '').includes('invalid_gemini_document_lease'))).toBe(true);
  }, { timeout: 3500 });
  expect(fixture.win.CLF_DOM.composerAuthoredText()).toBe('');
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('preserves a newly armed Gemini Prime tool turn across an A -> B opening route transition', async () => {
  const PRIOR_CONVERSATION = '1111222233334444';
  const fixture = startContentPage(`/app/${PRIOR_CONVERSATION}`, `
    <user-query><div class="query-text">Old chat</div></user-query>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    toolRows: [{ name: 'agents', inputSchema: { type: 'object' } }]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  // Simulate opening a new chat in the same document: DOM already moved to /app/<CONVERSATION>
  // and ACK armed the Prime turn right before observe() processes the A -> B transition.
  fixture.win.history.replaceState({}, '', `/app/${CONVERSATION}`);
  fixture.win.document.querySelector('user-query')!.remove();
  const newUser = fixture.win.document.createElement('user-query');
  newUser.innerHTML = '<div class="query-text">New Prime chat</div>';
  const newAssistant = fixture.win.document.createElement('model-response');
  newAssistant.innerHTML = '<message-content><code-block><div class="code-block-decoration"><span>JSON</span></div><code class="code-container formatted"></code></code-block></message-content>';
  newAssistant.querySelector('code')!.textContent = JSON.stringify({
    cos_mcp: true, surface: 'core', name: 'agents', arguments: { action: 'status' }
  });
  fixture.win.document.body.prepend(newUser, newAssistant);
  const receipt = fixture.win.CLF_DOM.messages()[0].id;
  expect(fixture.hook().armGeminiPrimeMcpTurnForTest(CONVERSATION, INPUT_ID, receipt)).toBe(true);
  // Now observe() runs the A -> B transition (epoch++ + resetConversation).
  fixture.hook().observe();
  await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1), { timeout: 4000 });
  expect(fixture.bridgeCalls[0]).toMatchObject({
    type: 'mcp_bridge_call', surface: 'core', name: 'agents', conversationId: CONVERSATION, agentCommandId: INPUT_ID
  });
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('allows paid Gemini Pro project openings above 24k chars and condenses verbose tool schemas cleanly under 24k', async () => {
  const toolRows = Array.from({ length: 35 }, (_, i) => ({
    name: `desktop_tool_${i}`,
    description: 'Run desktop automation action on an observed window with bounds validation. '.repeat(3),
    inputSchema: {
      type: 'object',
      properties: {
        window: {
          type: 'object',
          properties: {
            app: { type: 'string', minLength: 1 },
            id: { type: 'integer', exclusiveMinimum: 0, maximum: 9007199254740991 },
            title: { type: 'string' }
          },
          required: ['app', 'id']
        },
        screenshotId: { type: 'string', minLength: 1 },
        x: { type: 'number' },
        y: { type: 'number' }
      },
      required: ['window', 'x', 'y'],
      additionalProperties: false
    }
  }));
  const fixture = startContentPage('/app', `
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    opening: true,
    geminiAccountTier: 'pro',
    toolRows
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  const projectOpening = '[[COS_CONTEXT:10500]]\n# Project AGENTS.md\n' + 'Rule line.\n'.repeat(1000) + '\n[[/COS_CONTEXT]]\n\nLàm lại video ep01 đạt 85đ+';
  // Under paid Pro (64k budget) with Prime scope: defaults straight to compact parameter signatures
  // so 35 tools + 11k project opening stays under 24k without dropping any tool.
  const primeProBoot = await fixture.hook().withGeminiMcpBootstrapForTest(projectOpening, 'pro-prime', () => true, { scope: 'prime' }, 64_000);
  expect(primeProBoot).not.toBeNull();
  expect(primeProBoot.length).toBeLessThan(24_000);
  const primeCatalog = JSON.parse(primeProBoot.split('Available tools (JSON):\n')[1]);
  expect(primeCatalog).toHaveLength(35);
  expect(primeCatalog[0].inputSchema.properties.window).toBe('object{app,id,title}');
  expect(primeCatalog[0].inputSchema.required).toEqual(['window', 'x', 'y']);
  // Under non-prime/worker scope with 64k budget: progressive compaction preserves full schemas when budget allows.
  const proBoot = await fixture.hook().withGeminiMcpBootstrapForTest(projectOpening, 'pro-project', () => true, null, 64_000);
  expect(proBoot).not.toBeNull();
  expect(proBoot.length).toBeGreaterThan(24_000);
  expect(proBoot.length).toBeLessThanOrEqual(64_000);
  const proCatalog = JSON.parse(proBoot.split('Available tools (JSON):\n')[1]);
  expect(proCatalog).toHaveLength(35);
  // Under conservative 24k budget: condenses repetitive schemas into parameter signatures instead of failing.
  const eduBoot = await fixture.hook().withGeminiMcpBootstrapForTest(projectOpening, 'edu-project', () => true, null, 24_000);
  expect(eduBoot).not.toBeNull();
  expect(eduBoot.length).toBeLessThanOrEqual(24_000);
  const eduCatalog = JSON.parse(eduBoot.split('Available tools (JSON):\n')[1]);
  expect(eduCatalog).toHaveLength(35);
  expect(eduCatalog[0].inputSchema.properties.window).toBe('object{app,id,title}');
  expect(eduCatalog[0].inputSchema.required).toEqual(['window', 'x', 'y']);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('adopts the elected route and retries Prime arming when Angular briefly unmounts user-query on an opening /app -> /app/<id> ACK', async () => {
  const realSetTimeout = globalThis.setTimeout;
  let releaseAck: (() => void) | null = null;
  const fixture = startContentPage('/app', `
    <main></main>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    opening: true,
    geminiAccountTier: 'pro',
    toolRows: [{ name: 'read', inputSchema: { type: 'object', properties: { paths: { type: 'array' } }, required: ['paths'] } }],
    inputAckReplies: [new Promise(resolve => { releaseAck = () => resolve({ ok: true, data: { ok: true, geminiPrime: true } }); }) as any]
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
      editor.innerText = '';
      editor.dispatchEvent(new fixture.win.InputEvent('input', { bubbles: true }));
      // Right before ACK resolves, Angular transiently unmounts <user-query> while hydrating /app/<id>,
      // then remounts the hydrated <user-query> + <model-response> 400ms later.
      realSetTimeout(() => {
        user.remove();
        releaseAck?.();
        realSetTimeout(() => {
          const hydrated = fixture.win.document.createElement('user-query');
          const hydratedText = fixture.win.document.createElement('div');
          hydratedText.className = 'query-text';
          hydratedText.textContent = submitted;
          hydrated.append(hydratedText);
          const assistant = fixture.win.document.createElement('model-response');
          assistant.innerHTML = '<message-content><code-block><div class="code-block-decoration"><span>JSON</span></div><code class="code-container formatted"></code></code-block></message-content>';
          assistant.querySelector('code')!.textContent = JSON.stringify({
            cos_mcp: true, surface: 'core', name: 'read', arguments: { paths: ['/project/demo'] }
          });
          fixture.win.document.querySelector('main').append(hydrated, assistant);
          fixture.hook().observe();
        }, 400);
      }, 60);
    }, 0);
  });

  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  expect(await fixture.runtime({ type: 'clf-prepare-desktop-input', id: INPUT_ID, provider: 'gemini' })).toMatchObject({ ready: true });
  expect(await fixture.runtime({ type: 'clf-desktop-input', id: INPUT_ID, provider: 'gemini', conversationId: null })).toEqual({ ok: true });
  await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1), { timeout: 5000 });
  expect(fixture.bridgeCalls[0]).toMatchObject({
    type: 'mcp_bridge_call', surface: 'core', name: 'read', conversationId: CONVERSATION, agentCommandId: INPUT_ID
  });
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('reports sameAgentCommand=true in geminiMcpDiagnostic for an armed Gemini Prime turn', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <main>
      <user-query><div class="query-text">Hello Prime</div></user-query>
    </main>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`);
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const userId = fixture.win.CLF_DOM.messages().find((row: { role: string }) => row.role === 'user')?.id;
  expect(userId).toBeTruthy();
  expect(fixture.hook().armGeminiPrimeMcpTurnForTest(CONVERSATION, INPUT_ID, userId)).toBe(true);
  const diag = fixture.win.__CLF_CONTENT_RECORDER__?.geminiMcpDiagnostic?.();
  expect(diag).toMatchObject({
    arm: 'armed',
    armed: true,
    sameAgentCommand: true,
    sameEpoch: true,
    sameConversation: true
  });
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('re-proves a Gemini Prime cos-mcp-result turn even when Angular remounts user-query twice and also remounts the prior assistant', async () => {
  const resultText = '```cos-mcp-result\n{"callId":"c-1","surface":"core","name":"read","ok":true,"result":"long payload"}\n```';
  const priorAssistantText = 'JSON\n{"cos_mcp":true,"surface":"core","name":"read","arguments":{"paths":["/project/demo"]}}';
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <main>
      <user-query><div class="query-text">Initial Prime request</div></user-query>
      <model-response><message-content></message-content></model-response>
      <user-query><div class="query-text"></div></user-query>
    </main>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    toolRows: [{ name: 'read', inputSchema: { type: 'object', properties: { paths: { type: 'array' } }, required: ['paths'] } }]
  });
  fixture.win.document.querySelector('model-response message-content')!.textContent = priorAssistantText;
  fixture.win.document.querySelectorAll('user-query .query-text')[1].textContent = resultText;
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const rows = fixture.win.CLF_DOM.messages();
  expect(fixture.hook().armGeminiPrimeMcpTurnForTest(CONVERSATION, INPUT_ID, rows[2].id)).toBe(true);
  fixture.hook().setGeminiResultReceiptForTest({
    at: Date.now(),
    text: resultText,
    priorAssistantId: rows[1].id,
    priorAssistantText: priorAssistantText.replace(/\s+/g, ''),
    reproofs: 0
  });

  // Remount #1 while response is still generating (with Stop button present) — would previously consume receipt!
  const stopBtn = fixture.win.document.createElement('button');
  stopBtn.className = 'stop';
  stopBtn.setAttribute('aria-label', 'Stop');
  fixture.win.document.body.append(stopBtn);
  const remount1 = fixture.win.document.createElement('user-query');
  remount1.innerHTML = '<div class="query-text"></div>';
  remount1.querySelector('.query-text')!.textContent = resultText;
  fixture.win.document.querySelectorAll('user-query')[1].replaceWith(remount1);
  fixture.hook().observe();

  // Remount #2: Angular remounts BOTH the prior <model-response> AND the <user-query>, then settles the new assistant!
  stopBtn.remove();
  const remountPrior = fixture.win.document.createElement('model-response');
  remountPrior.innerHTML = '<message-content></message-content>';
  remountPrior.querySelector('message-content')!.textContent = priorAssistantText;
  fixture.win.document.querySelector('model-response')!.replaceWith(remountPrior);
  const remount2 = fixture.win.document.createElement('user-query');
  remount2.innerHTML = '<div class="query-text"></div>';
  remount2.querySelector('.query-text')!.textContent = resultText;
  fixture.win.document.querySelectorAll('user-query')[1].replaceWith(remount2);

  const nextAssistant = fixture.win.document.createElement('model-response');
  nextAssistant.innerHTML = '<message-content><code-block><div class="code-block-decoration"><span>JSON</span></div><code class="code-container formatted"></code></code-block></message-content>';
  nextAssistant.querySelector('code')!.textContent = JSON.stringify({
    cos_mcp: true, surface: 'core', name: 'read', arguments: { paths: ['/project/demo/next'] }
  });
  fixture.win.document.querySelector('main')!.append(nextAssistant);
  fixture.hook().observe();

  await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1), { timeout: 5000 });
  expect(fixture.bridgeCalls[0]).toMatchObject({
    type: 'mcp_bridge_call',
    surface: 'core',
    name: 'read',
    arguments: { paths: ['/project/demo/next'] },
    conversationId: CONVERSATION,
    agentCommandId: INPUT_ID
  });
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('re-proves a Gemini Prime opening turn after double Angular user-query remount and >40s thinking', async () => {
  const prompt = 'Long opening prompt with project AGENTS.md and full tool catalog';
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <main>
      <user-query><div class="query-text">${prompt}</div></user-query>
    </main>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    toolRows: [{ name: 'read', inputSchema: { type: 'object', properties: { paths: { type: 'array' } }, required: ['paths'] } }]
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const rows = fixture.win.CLF_DOM.messages();
  expect(fixture.hook().armGeminiPrimeMcpTurnForTest(CONVERSATION, INPUT_ID, rows[0].id)).toBe(true);
  fixture.hook().setGeminiPrimeReceiptForTest({
    at: Date.now() - 65_000,
    text: prompt.replace(/\s+/g, ''),
    priorAssistantId: null,
    priorAssistantText: '',
    reproofs: 0
  });
  const remount1 = fixture.win.document.createElement('user-query');
  remount1.innerHTML = `<div class="query-text">${prompt}</div>`;
  fixture.win.document.querySelector('user-query')!.replaceWith(remount1);
  fixture.hook().observe();

  const remount2 = fixture.win.document.createElement('user-query');
  remount2.innerHTML = `<div class="query-text">${prompt}</div>`;
  fixture.win.document.querySelector('user-query')!.replaceWith(remount2);
  const assistant = fixture.win.document.createElement('model-response');
  assistant.innerHTML = '<message-content><code-block><div class="code-block-decoration"><span>JSON</span></div><code class="code-container formatted"></code></code-block></message-content>';
  assistant.querySelector('code')!.textContent = JSON.stringify({
    cos_mcp: true, surface: 'core', name: 'read', arguments: { paths: ['/project/turtle-sea-studio'] }
  });
  fixture.win.document.querySelector('main')!.append(assistant);
  fixture.hook().observe();

  await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1), { timeout: 5000 });
  expect(fixture.bridgeCalls[0]).toMatchObject({
    type: 'mcp_bridge_call', surface: 'core', name: 'read', conversationId: CONVERSATION, agentCommandId: INPUT_ID
  });
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it.each([false, true])('Gemini large result upload respects Main retirement (revoked=%s)', async revoked => {
  const bigPayload = 'FILE_SECTION_START\n' + '0123456789abcdef\n'.repeat(1600) + 'FILE_SECTION_END';
  expect(bigPayload.length).toBeGreaterThan(25_000);
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <main>
      <user-query><div class="query-text">Read all project scripts</div></user-query>
    </main>
    <input-area-v2>
      <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
      <input type="file" accept=".txt">
      <button class="send-button" aria-label="Send"></button>
    </input-area-v2>`, {
    toolRows: [
      { name: 'read', inputSchema: { type: 'object', properties: { paths: { type: 'array' } }, required: ['paths'] } },
      { name: 'update_plan', inputSchema: { type: 'object', properties: { plan: { type: 'array' } } } }
    ],
    resultAuthority: () => revoked ? { ok: false, error: 'gemini_result_authority_revoked' } : { ok: true, authorized: true },
    mcpReply: (message: any) => ({
      ok: true, status: 200,
      data: {
        ok: true,
        content: [{ type: 'text', text: message.name === 'read' ? bigPayload : 'plan updated' }],
        ...(message.name === 'read' ? { overflowDocument: { attachmentId: '11111111-2222-4333-8444-555555555555', totalChars: bigPayload.length } } : {})
      }
    })
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  const doc = fixture.win.document;
  const host = doc.querySelector('input-area-v2')!;
  const editor = doc.querySelector('.ql-editor')!;
  const fileInput = doc.querySelector('input[type="file"]') as any;
  let uploadedFiles: any[] = [];
  let capturedFile: any = null;
  let submittedText = '';
  Object.defineProperty(fileInput, 'files', { get: () => uploadedFiles, set: value => { uploadedFiles = value; } });
  fixture.win.DataTransfer = class {
    files: any[] = [];
    items = { add: (file: any) => { this.files.push(file); } };
  };
  fileInput.addEventListener('change', () => {
    capturedFile = uploadedFiles[0];
    const tile = doc.createElement('file-preview');
    tile.setAttribute('data-file-name', capturedFile.name);
    host.append(tile);
  });
  doc.querySelector('.send-button')!.addEventListener('click', () => {
    submittedText = editor.textContent || '';
    const attachedName = host.querySelector('file-preview')?.getAttribute('data-file-name');
    fixture.win.setTimeout(() => {
      const user = doc.createElement('user-query');
      const query = doc.createElement('div');
      query.className = 'query-text';
      query.textContent = submittedText;
      user.append(query);
      if (attachedName) {
        const tile = doc.createElement('user-query-file-preview');
        tile.setAttribute('data-file-name', attachedName);
        user.append(tile);
      }
      doc.querySelector('main')!.append(user);
      host.querySelector('file-preview')?.remove();
      uploadedFiles = [];
      editor.textContent = '';
      editor.innerText = '';
      editor.dispatchEvent(new fixture.win.InputEvent('input', { bubbles: true }));
    }, 0);
  });

  fixture.hook().observe();
  const initialUser = fixture.win.CLF_DOM.messages()[0];
  expect(fixture.hook().armGeminiPrimeMcpTurnForTest(CONVERSATION, INPUT_ID, initialUser.id)).toBe(true);

  const firstAssistant = doc.createElement('model-response');
  firstAssistant.innerHTML = '<message-content><code-block><div class="code-block-decoration"><span>JSON</span></div><code class="code-container formatted"></code></code-block></message-content>';
  firstAssistant.querySelector('code')!.textContent = JSON.stringify({
    cos_mcp: true, surface: 'core', name: 'read', arguments: { paths: ['/project/demo/a.py', '/project/demo/b.py'] }
  });
  doc.querySelector('main')!.append(firstAssistant);
  fixture.hook().observe();

  if (revoked) {
    await vi.waitFor(() => expect(fixture.sent).toContainEqual(expect.objectContaining({
      type: 'gemini_result_authority_check', conversationId: CONVERSATION, agentCommandId: INPUT_ID
    })), { timeout: 5000 });
    expect(capturedFile).toBeNull();
    expect(submittedText).toBe('');
    expect(fixture.sent.filter(message => message.type === 'gemini_mcp_result_intent')).toHaveLength(0);
    fixture.win.__CLF_CONTENT_RECORDER__?.stop();
    return;
  }
  await vi.waitFor(() => {
    expect(submittedText).toContain('cos-mcp-result');
    expect(fixture.win.__CLF_CONTENT_RECORDER__?.geminiMcpDiagnostic?.()).toMatchObject({ armed: true, dispatched: false, userRows: 2 });
  }, { timeout: 5000 });
  expect(capturedFile).not.toBeNull();
  expect(capturedFile.name).toMatch(/^cos-mcp-result-t0-[a-f0-9]{8}\.txt$/);
  expect(capturedFile.type).toBe('text/plain');
  expect(capturedFile.size).toBeGreaterThan(bigPayload.length);
  expect(submittedText.length).toBeLessThan(700);
  expect(submittedText).toContain(capturedFile.name);
  expect(submittedText).toContain('Read the attached file in full');

  // Successor assistant turn immediately after the .txt result must still execute cleanly.
  const secondAssistant = doc.createElement('model-response');
  secondAssistant.innerHTML = '<message-content><code-block><div class="code-block-decoration"><span>JSON</span></div><code class="code-container formatted"></code></code-block></message-content>';
  secondAssistant.querySelector('code')!.textContent = JSON.stringify({
    cos_mcp: true, surface: 'core', name: 'update_plan', arguments: { plan: [{ step: 'Done', status: 'completed' }] }
  });
  doc.querySelector('main')!.append(secondAssistant);
  fixture.hook().observe();

  await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(2), { timeout: 5000 });
  expect(fixture.bridgeCalls[1]).toMatchObject({ surface: 'core', name: 'update_plan', agentCommandId: INPUT_ID });
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('falls back cleanly to <=9.5k paged inline cos-mcp-result with read_session_document pointer when .txt upload is unavailable', async () => {
  const bigPayload = 'ALPHA_HEADER\n' + 'abcdefghij0123456789\n'.repeat(1300) + 'OMEGA_FOOTER';
  const overflowId = '22222222-3333-4444-8555-666666666666';
  // Deliberately NO input[type=file] inside input-area-v2 so uploadImages fails immediately.
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <main>
      <user-query><div class="query-text">Read huge files</div></user-query>
    </main>
    <input-area-v2>
      <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
      <button class="send-button" aria-label="Send"></button>
    </input-area-v2>`, {
    toolRows: [
      { name: 'read', inputSchema: { type: 'object', properties: { paths: { type: 'array' } }, required: ['paths'] } },
      { name: 'read_session_document', inputSchema: { type: 'object', properties: { attachment_id: { type: 'string' }, offset: { type: 'integer' } }, required: ['attachment_id'] } }
    ],
    mcpReply: (message: any) => ({
      ok: true, status: 200,
      data: {
        ok: true,
        content: [{ type: 'text', text: message.name === 'read' ? bigPayload : '{"text":"chunk-2","nextOffset":null}' }],
        ...(message.name === 'read' ? { overflowDocument: { attachmentId: overflowId, totalChars: bigPayload.length } } : {})
      }
    })
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  const doc = fixture.win.document;
  const editor = doc.querySelector('.ql-editor')!;
  let submittedText = '';
  doc.querySelector('.send-button')!.addEventListener('click', () => {
    submittedText = editor.textContent || '';
    fixture.win.setTimeout(() => {
      const user = doc.createElement('user-query');
      const query = doc.createElement('div');
      query.className = 'query-text';
      query.textContent = submittedText;
      user.append(query);
      doc.querySelector('main')!.append(user);
      editor.textContent = '';
      editor.innerText = '';
      editor.dispatchEvent(new fixture.win.InputEvent('input', { bubbles: true }));
    }, 0);
  });

  fixture.hook().observe();
  const initialUser = fixture.win.CLF_DOM.messages()[0];
  expect(fixture.hook().armGeminiPrimeMcpTurnForTest(CONVERSATION, INPUT_ID, initialUser.id)).toBe(true);

  const firstAssistant = doc.createElement('model-response');
  firstAssistant.innerHTML = '<message-content><code-block><div class="code-block-decoration"><span>JSON</span></div><code class="code-container formatted"></code></code-block></message-content>';
  firstAssistant.querySelector('code')!.textContent = JSON.stringify({
    cos_mcp: true, surface: 'core', name: 'read', arguments: { paths: ['/project/demo/huge.py'] }
  });
  doc.querySelector('main')!.append(firstAssistant);
  fixture.hook().observe();

  await vi.waitFor(() => {
    expect(submittedText).toContain('cos-mcp-result');
    expect(fixture.win.__CLF_CONTENT_RECORDER__?.geminiMcpDiagnostic?.()).toMatchObject({ armed: true, dispatched: false, userRows: 2 });
  }, { timeout: 5000 });
  expect(submittedText.length).toBeLessThanOrEqual(9_500);
  expect(submittedText).toContain('[truncated]');
  expect(submittedText).toContain('read_session_document');
  expect(submittedText).toContain(overflowId);
  expect(submittedText).toContain('ALPHA_HEADER');

  // Model follows the continuation pointer via read_session_document and executes cleanly.
  const secondAssistant = doc.createElement('model-response');
  secondAssistant.innerHTML = '<message-content><code-block><div class="code-block-decoration"><span>JSON</span></div><code class="code-container formatted"></code></code-block></message-content>';
  secondAssistant.querySelector('code')!.textContent = JSON.stringify({
    cos_mcp: true, surface: 'core', name: 'read_session_document', arguments: { attachment_id: overflowId, offset: 8000 }
  });
  doc.querySelector('main')!.append(secondAssistant);
  fixture.hook().observe();

  await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(2), { timeout: 5000 });
  expect(fixture.bridgeCalls[1]).toMatchObject({ surface: 'core', name: 'read_session_document', arguments: { attachment_id: overflowId, offset: 8000 } });
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('preserves mcpResult provenance and emits no unclassified duplicate user_message when Gemini remounts a result-send row with collapsed newlines', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <main>
      <user-query><div class="query-text">Older historical prompt</div></user-query>
      <model-response><message-content>Older historical reply</message-content></model-response>
      <user-query><div class="query-text">Run read-only status check</div></user-query>
    </main>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    toolRows: [{ name: 'agents', inputSchema: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] } }],
    mcpReply: (message: any) => ({
      ok: true, status: 200,
      data: { ok: true, content: [{ type: 'text', text: message.arguments?.action === 'status' ? 'worker-2 active' : 'ok' }] }
    })
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  const doc = fixture.win.document;
  const editor = doc.querySelector('.ql-editor')!;
  let submittedText = '';
  doc.querySelector('.send-button')!.addEventListener('click', () => {
    submittedText = editor.textContent || '';
    fixture.win.setTimeout(() => {
      const user = doc.createElement('user-query');
      const query = doc.createElement('div');
      query.className = 'query-text';
      query.textContent = submittedText;
      user.append(query);
      doc.querySelector('main')!.append(user);
      editor.textContent = '';
      editor.innerText = '';
      editor.dispatchEvent(new fixture.win.InputEvent('input', { bubbles: true }));
    }, 0);
  });

  fixture.hook().observe();
  await fixture.hook().flush();
  const initialUsers = fixture.win.CLF_DOM.messages().filter((row: any) => row.role === 'user');
  expect(fixture.hook().armGeminiPrimeMcpTurnForTest(CONVERSATION, INPUT_ID, initialUsers[1].id)).toBe(true);

  const firstAssistant = doc.createElement('model-response');
  firstAssistant.innerHTML = '<message-content><code-block><div class="code-block-decoration"><span>JSON</span></div><code class="code-container formatted"></code></code-block></message-content>';
  firstAssistant.querySelector('code')!.textContent = JSON.stringify({
    cos_mcp: true, surface: 'core', name: 'agents', arguments: { action: 'status' }
  });
  doc.querySelector('main')!.append(firstAssistant);
  fixture.hook().observe();

  await vi.waitFor(async () => {
    await fixture.hook().flush();
    expect(fixture.events().some((event: any) => event.kind === 'user_message' && event.mcpResult === true)).toBe(true);
  }, { timeout: 5000 });
  const acceptedResultEvent = fixture.events().find((event: any) => event.kind === 'user_message' && event.mcpResult === true);
  const canonicalResultId = acceptedResultEvent.messageId;
  expect(submittedText).toContain('```cos-mcp-result\n');

  // Reproduce live closure seq 105 -> seq 106:
  // 1) Angular remounts the accepted result <user-query>, dropping synthetic attributes and collapsing
  //    newlines around the cos-mcp-result fence, while an older historical turn is also virtualized away.
  // 2) refreshFiber() runs BEFORE observe() while the next <model-response> mounts.
  const collapsedResultText = submittedText.replace('```cos-mcp-result\n', '```cos-mcp-result').replace(/\n```$/, '```');
  expect(collapsedResultText.length).toBe(submittedText.length - 2);
  doc.querySelectorAll('user-query')[0].remove();
  doc.querySelectorAll('model-response')[0].remove();
  const remountedResult = doc.createElement('user-query');
  remountedResult.innerHTML = '<div class="query-text"></div>';
  remountedResult.querySelector('.query-text')!.textContent = collapsedResultText;
  const allUsersBefore = doc.querySelectorAll('user-query');
  allUsersBefore[allUsersBefore.length - 1].replaceWith(remountedResult);

  const secondAssistant = doc.createElement('model-response');
  secondAssistant.innerHTML = '<message-content><code-block><div class="code-block-decoration"><span>JSON</span></div><code class="code-container formatted"></code></code-block></message-content>';
  secondAssistant.querySelector('code')!.textContent = JSON.stringify({
    cos_mcp: true, surface: 'core', name: 'agents', arguments: { action: 'status' }
  });
  doc.querySelector('main')!.append(secondAssistant);

  await fixture.hook().refreshFiber();
  fixture.hook().observe();
  await fixture.hook().refreshFiber();
  await fixture.hook().flush();

  expect(remountedResult.getAttribute('data-clf-gemini-message-id')).toBe(canonicalResultId);
  const resultEvents = fixture.events().filter((event: any) =>
    event.kind === 'user_message' && String(event.text || '').includes('cos-mcp-result')
  );
  const firstResultEvents = resultEvents.filter((event: any) => event.messageId === canonicalResultId || !event.mcpResult);
  expect(firstResultEvents.every((event: any) => event.mcpResult === true && event.messageId === canonicalResultId)).toBe(true);
  expect(fixture.events().some((event: any) =>
    event.kind === 'user_message' && String(event.text || '').includes('cos-mcp-result') && event.mcpResult !== true
  )).toBe(false);

  await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(2), { timeout: 5000 });
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('keeps literal user-authored cos-mcp-result text unclassified when no native result receipt owns it', async () => {
  const literal = '```cos-mcp-result\n{"callId":"user-quoted","ok":true}\n```';
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <main>
      <user-query><div class="query-text"></div></user-query>
    </main>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`);
  fixture.win.document.querySelector('user-query .query-text')!.textContent = literal;
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  await fixture.hook().refreshFiber();
  await fixture.hook().pullActivity();
  fixture.hook().observe();
  await fixture.hook().refreshFiber();
  await fixture.hook().flush();

  const matching = fixture.events().filter((event: any) => event.kind === 'user_message' && event.text === literal);
  expect(matching).toHaveLength(1);
  expect(matching[0].mcpResult).toBeUndefined();
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it.each(['plain', 'native-a11y'] as const)('accepts a late Stop after adopting a streaming Gemini turn that settles while the app is reconnecting (%s)', async shape => {
  const authored = 'GF_R9_NATIVE_v1. Giữ model/High. Không gọi công cụ, shell, worker hay Goal/Loop. Hãy giải thích 12 tiêu chí kiểm thử ứng dụng desktop, mỗi tiêu chí hai câu. Kết thúc bằng GF_R9_OK.';
  const lines = ['[[COS_CONTEXT:97]]', '# Project Lock ON: edits & shell commands confined to this project folder; desktop control paused', '[[/COS_CONTEXT]]', '', authored];
  const text = lines.join('');
  const escaped = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const query = shape === 'plain' ? escaped(text) : '<h5 class="cdk-visually-hidden screen-reader-user-query-label"><span>Bạn đã nói</span> [[COS_CONTEXT:97]]\n# Project Lock ON: edits &amp; shell commands confined to this project folder; deskto… </h5>' + lines.map(value => '<p dir="auto" class="query-text-line ng-star-inserted">' + (value ? '<span class="ng-star-inserted">' + escaped(value) + '</span>' : '<br class="ng-star-inserted">') + '</p>').join('');
  const sha = (value: string) => createHash('sha256').update(value).digest('hex');
  const localTurn = 'g-r9-reconnected';
  const questionId = 'gemini-turn-before-reload-21:message';
  const activity: Record<string, any> = {
    activeTurnId: localTurn, recordedTurnId: localTurn, recordedQuestionId: questionId,
    recordedQuestionDigest: sha(text), recordedQuestionRenderDigest: sha(text.replace(/\s+/g, '')),
    geminiTranscriptAnchors: [
      { role: 'user', digest: sha(text) },
      { role: 'assistant', digest: sha('Partial answer'), partial: true }
    ]
  };
  const acks: any[] = [];
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <user-query><div class="query-text gds-body-l collapsed query-text-animated">${query}</div></user-query>
    <model-response><message-content><div class="result-streaming">Partial answer</div></message-content></model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="stop-button" aria-label="Stop response"></button>`, {
    activityData: activity,
    stopRedeem: async () => ({ ok: true, command: {
      type: 'stop', conversationId: CONVERSATION, turnId: localTurn, userMessageId: questionId,
      userMessageDigest: sha(text), userMessageRenderDigest: sha(text.replace(/\s+/g, ''))
    } }),
    stopAck: async (message: any) => { acks.push(message); return { ok: true }; }
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  const restoredQuestion = fixture.win.CLF_DOM.messages().filter((row: any) => row.role === 'user').at(-1);
  expect(restoredQuestion.text).toBe(text);
  expect(restoredQuestion.text.length).toBe(311);
  expect(sha(restoredQuestion.text)).toBe('6814dfbb568e1eba9a35219e03da60062c898f0985cf7cafa8bd42599d18e030');
  await fixture.hook().pullActivity();
  fixture.hook().observe();
  const answer = fixture.win.document.querySelector('message-content')!;
  answer.textContent = 'Complete twelve criteria. GF_R9_OK';
  fixture.win.document.querySelector('.stop-button')!.remove();
  fixture.hook().observe();
  await fixture.hook().refreshFiber();
  activity.stopTurn = { id: 'abcdef1234567890', turnId: localTurn, userMessageId: questionId,
    userMessageDigest: sha(text), userMessageRenderDigest: sha(text.replace(/\s+/g, '')) };
  await fixture.hook().pullActivity();
  const reply = await fixture.runtime({ type: 'clf-stop-turn', id: 'abcdef1234567890', conversationId: CONVERSATION, turnId: localTurn });
  expect(reply).toEqual({ ok: true });
  await fixture.hook().flush();
  expect(acks).toContainEqual(expect.objectContaining({ status: 'sent', turnId: localTurn }));
  expect(fixture.events()).toContainEqual(expect.objectContaining({ kind: 'turn_end', outcome: 'stopped', turnId: localTurn }));
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('adopts and closes a stuck Gemini turn as stopped after reload/restart with fresh ephemeral DOM IDs and collapsed mcpResult newlines, flushing zero historical duplicates', async () => {
  const sha = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
  const clean = (value: string) => value.replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').trim();
  const wsNorm = (value: string) => value.replace(/\s+/g, '');

  const earlierPrompt = 'Check /selected directory';
  const earlierReply = 'Calling read on /selected.';
  const canonicalMcpResult = '```cos-mcp-result\n{"callId":"3807b2f8","ok":true,"entries":2}\n```';
  const collapsedDomMcpResult = canonicalMcpResult.replace('```cos-mcp-result\n', '```cos-mcp-result').replace(/\n```$/, '```');
  const partialMidStreamShard = 'Partial mid-stream 533-char snapshot before Stop and Quit';
  const settledDomStoppedReply = 'Partial mid-stream 533-char snapshot before Stop and Quit\n\n(Gemini settled text on reload)';
  const stuckTurnId = 'g-px5sm217r0g7e-0-2';
  const preReloadQuestionId = 'gemini-turn-oywgv30uxi-24:message';
  const stopCommandId = '0cc8d4ffd6d2bf81';

  const stopAcks: any[] = [];
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <main>
      <user-query><div class="query-text">${earlierPrompt}</div></user-query>
      <model-response><message-content>${earlierReply}</message-content></model-response>
      <user-query><div class="query-text">${collapsedDomMcpResult}</div></user-query>
      <model-response><message-content>${settledDomStoppedReply}</message-content></model-response>
    </main>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send"></button>`, {
    activityData: {
      activeTurnId: stuckTurnId,
      recordedTurnId: stuckTurnId,
      recordedQuestionId: preReloadQuestionId,
      recordedQuestionDigest: sha(clean(canonicalMcpResult)),
      recordedQuestionRenderDigest: sha(wsNorm(canonicalMcpResult)),
      stopTurn: {
        turnId: stuckTurnId,
        userMessageId: preReloadQuestionId,
        userMessageDigest: sha(clean(canonicalMcpResult)),
        userMessageRenderDigest: sha(wsNorm(canonicalMcpResult))
      },
      // Include an extra historical duplicate anchor (like d46ba884's 49 shards vs 26 DOM rows)
      // plus the partial:true streaming assistant anchor whose text differs from reloaded DOM.
      geminiTranscriptAnchors: [
        { role: 'user', digest: sha(clean(earlierPrompt)), renderDigest: sha(wsNorm(earlierPrompt)) },
        { role: 'user', digest: sha(clean(earlierPrompt)) },
        { role: 'assistant', digest: sha(clean(earlierReply)) },
        { role: 'user', digest: sha(clean(canonicalMcpResult)), renderDigest: sha(wsNorm(canonicalMcpResult)) },
        { role: 'assistant', digest: sha(clean(partialMidStreamShard)), partial: true }
      ]
    },
    stopRedeem: async () => ({
      ok: true,
      command: {
        type: 'stop',
        kind: 'stop-turn',
        conversationId: CONVERSATION,
        turnId: stuckTurnId,
        userMessageId: preReloadQuestionId,
        userMessageDigest: sha(clean(canonicalMcpResult)),
        userMessageRenderDigest: sha(wsNorm(canonicalMcpResult)),
        held: true
      }
    }),
    stopAck: async (message: any) => {
      stopAcks.push(message);
      return { ok: true };
    }
  });

  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  await fixture.hook().pullActivity();
  fixture.hook().observe();
  await fixture.hook().refreshFiber();
  await fixture.hook().flush();

  // Before clf-stop-turn executes, reload must NEVER forge outcome:'completed' or flush duplicate rows.
  expect(fixture.events().filter((event: any) => event.kind === 'turn_end')).toEqual([]);
  expect(fixture.events().filter((event: any) => event.kind === 'user_message' || event.kind === 'assistant_message')).toEqual([]);

  const stopReply = await fixture.runtime({
    type: 'clf-stop-turn',
    id: stopCommandId,
    conversationId: CONVERSATION,
    turnId: stuckTurnId
  });
  expect(stopReply).toEqual({ ok: true });
  await fixture.hook().flush();

  expect(stopAcks).toEqual([
    expect.objectContaining({
      type: 'stop_ack',
      id: stopCommandId,
      conversationId: CONVERSATION,
      turnId: stuckTurnId,
      status: 'sent'
    })
  ]);
  expect(fixture.events().filter((event: any) => event.kind === 'turn_end')).toEqual([
    expect.objectContaining({
      kind: 'turn_end',
      turnId: stuckTurnId,
      outcome: 'stopped'
    })
  ]);
  expect(fixture.events().filter((event: any) => event.kind === 'user_message' || event.kind === 'assistant_message')).toEqual([]);
  fixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

it('clicks native Stop on a reloaded still-generating Gemini turn with fresh DOM IDs, and refuses a stale Stop when a newer unrelated Gemini question is on screen', async () => {
  const sha = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
  const clean = (value: string) => value.replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').trim();
  const wsNorm = (value: string) => value.replace(/\s+/g, '');

  const liveQuestion = 'Analyze architecture trade-offs in detail';
  const liveTurnId = 'g-live-reloaded-turn';
  const preReloadQuestionId = 'gemini-turn-oldkey-7:message';
  const liveStopId = '1111222233334444';
  const acks: any[] = [];

  const liveFixture = startContentPage(`/app/${CONVERSATION}`, `
    <main>
      <user-query><div class="query-text">${liveQuestion}</div></user-query>
      <model-response><message-content><div class="result-streaming">Streaming live output...</div></message-content></model-response>
    </main>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="stop-button" aria-label="Stop response"></button>`, {
    activityData: {
      activeTurnId: liveTurnId,
      recordedTurnId: liveTurnId,
      recordedQuestionId: preReloadQuestionId,
      recordedQuestionDigest: sha(clean(liveQuestion)),
      recordedQuestionRenderDigest: sha(wsNorm(liveQuestion)),
      stopTurn: {
        turnId: liveTurnId,
        userMessageId: preReloadQuestionId,
        userMessageDigest: sha(clean(liveQuestion)),
        userMessageRenderDigest: sha(wsNorm(liveQuestion))
      },
      geminiTranscriptAnchors: [
        { role: 'user', digest: sha(clean(liveQuestion)), renderDigest: sha(wsNorm(liveQuestion)) }
      ]
    },
    stopRedeem: async () => ({
      ok: true,
      command: {
        type: 'stop',
        kind: 'stop-turn',
        conversationId: CONVERSATION,
        turnId: liveTurnId,
        userMessageId: preReloadQuestionId,
        userMessageDigest: sha(clean(liveQuestion)),
        userMessageRenderDigest: sha(wsNorm(liveQuestion))
      }
    }),
    stopAck: async (message: any) => { acks.push(message); return { ok: true }; }
  });

  await vi.waitFor(() => expect(liveFixture.hook()).toBeTruthy());
  let stopClicks = 0;
  const stopBtn = liveFixture.win.document.querySelector('button[aria-label="Stop response"]') as HTMLButtonElement;
  stopBtn.addEventListener('click', () => {
    stopClicks++;
    stopBtn.remove();
    liveFixture.win.document.querySelector('.result-streaming')?.classList.remove('result-streaming');
  });

  await liveFixture.hook().pullActivity();
  liveFixture.hook().observe();
  expect(await liveFixture.runtime({
    type: 'clf-stop-turn',
    id: liveStopId,
    conversationId: CONVERSATION,
    turnId: liveTurnId
  })).toEqual({ ok: true });
  liveFixture.hook().observe();
  await liveFixture.hook().flush();

  expect(stopClicks).toBe(1);
  expect(acks).toEqual([expect.objectContaining({ id: liveStopId, turnId: liveTurnId, status: 'sent' })]);
  expect(liveFixture.events().filter((event: any) => event.kind === 'turn_end')).toEqual([
    expect.objectContaining({ turnId: liveTurnId, outcome: 'stopped' })
  ]);
  liveFixture.win.__CLF_CONTENT_RECORDER__?.stop();

  // Subcase 2: Stale Stop for an old turn MUST NOT adopt or click Stop on a newer unrelated Gemini question!
  const staleFixture = startContentPage(`/app/${CONVERSATION}`, `
    <main>
      <user-query><div class="query-text">${liveQuestion}</div></user-query>
      <model-response><message-content>Old answer</message-content></model-response>
      <user-query><div class="query-text">Brand new unrelated manual question</div></user-query>
      <model-response><message-content><div class="result-streaming">Answering the new question...</div></message-content></model-response>
    </main>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="stop-button" aria-label="Stop response"></button>`, {
    activityData: {
      activeTurnId: liveTurnId,
      recordedTurnId: liveTurnId,
      recordedQuestionId: preReloadQuestionId,
      recordedQuestionDigest: sha(clean(liveQuestion)),
      recordedQuestionRenderDigest: sha(wsNorm(liveQuestion)),
      stopTurn: {
        turnId: liveTurnId,
        userMessageId: preReloadQuestionId,
        userMessageDigest: sha(clean(liveQuestion)),
        userMessageRenderDigest: sha(wsNorm(liveQuestion))
      }
    },
    stopRedeem: async () => ({
      ok: true,
      command: {
        type: 'stop',
        kind: 'stop-turn',
        conversationId: CONVERSATION,
        turnId: liveTurnId,
        userMessageId: preReloadQuestionId,
        userMessageDigest: sha(clean(liveQuestion)),
        userMessageRenderDigest: sha(wsNorm(liveQuestion))
      }
    })
  });

  await vi.waitFor(() => expect(staleFixture.hook()).toBeTruthy());
  let staleClicks = 0;
  staleFixture.win.document.querySelector('button[aria-label="Stop response"]')!.addEventListener('click', () => { staleClicks++; });
  await staleFixture.hook().pullActivity();
  staleFixture.hook().observe();
  expect(await staleFixture.runtime({
    type: 'clf-stop-turn',
    id: '9999888877776666',
    conversationId: CONVERSATION,
    turnId: liveTurnId
  })).toEqual({ ok: false });
  expect(staleClicks).toBe(0);
  staleFixture.win.__CLF_CONTENT_RECORDER__?.stop();
});

type G2ContextResult = {
  name: string;
  content: string[];
  contextMode?: boolean;
  contextDocument?: boolean;
  isError?: boolean;
  overflowDocument?: {
    attachmentId: string; totalChars: number;
    sha256?: string; totalBytes?: number; exactRetrievalSafe?: boolean;
  };
};

// Exercise the shipped Gemini content script against native-shaped DOM rows.
// In particular the file picker, file tile, final Send button and resulting
// user-query are real JSDOM nodes, not replacements for CLF_DOM.send().
async function startG2ContextDeliveryFixture(options: {
  results: G2ContextResult[];
  upload?: boolean;
  contextGrant?: (message: any) => any;
  sendGrant?: (message: any) => any;
  overrideReply?: (message: any) => any;
  toolCatalog?: (message: any, callNumber: number) => any;
  onToolCall?: (message: any) => void;
  receiptMode?: 'exact' | 'missing' | 'foreign-successor';
}) {
  const order: string[] = [];
  const fixture = startContentPage('/app/' + CONVERSATION,
    '<user-query><div class="query-text">Inspect scoped history.</div></user-query>' +
    '<input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>' +
    (options.upload ? '<input type="file">' : '') +
    '<button class="send-button" data-testid="send-button" aria-label="Send"></button></input-area-v2>', {
      toolRows: options.results.map(item => ({ name: item.name, inputSchema: { type: 'object' } })),
      toolCatalog: options.toolCatalog,
      mcpReply: (message: any) => {
        order.push('tool:' + message.name);
        options.onToolCall?.(message);
        if (options.overrideReply) {
          const answer = options.overrideReply(message);
          if (answer !== undefined) return answer;
        }
        const result = options.results.find(item => item.name === message.name);
        if (!result) throw new Error('Unexpected tool: ' + message.name);
        return { ok: true, status: 200, data: {
          ok: result.isError !== true,
          ...(result.isError ? { isError: true } : {}),
          content: result.content.map(text => ({ type: 'text', text })),
          ...(result.contextMode ? { contextMode: true } : {}),
          ...(result.contextDocument ? { contextDocument: true } : {}),
          ...(result.overflowDocument ? { overflowDocument: result.overflowDocument } : {})
        } };
      },
      contextDelivery: async (message: any) => {
        order.push('context-grant');
        return options.contextGrant ? options.contextGrant(message) : { ok: true, authorized: true };
      },
      resultIntent: async (message: any) => {
        order.push('send-grant');
        return options.sendGrant ? options.sendGrant(message) : { ok: true, authorized: true };
      }
    });
  const { win } = fixture;
  win.TextEncoder = TextEncoder;
  Object.defineProperty(win.crypto, 'subtle', { configurable: true, value: webcrypto.subtle });
  const doc = win.document;
  const host = doc.querySelector('input-area-v2')!;
  const editor = doc.querySelector('.ql-editor')!;
  let file: any = null;
  let text = '';
  let sends = 0;
  let files: any[] = [];
  if (options.upload) {
    const input = host.querySelector('input[type="file"]') as any;
    Object.defineProperty(input, 'files', { configurable: true, get: () => files, set: value => { files = value; } });
    win.DataTransfer = class {
      files: any[] = [];
      items = { add: (value: any) => { this.files.push(value); } };
    };
    input.addEventListener('change', () => {
      file = files[0];
      order.push('upload');
      const tile = doc.createElement('file-preview');
      tile.setAttribute('data-file-name', file.name);
      host.append(tile);
    });
  }
  host.querySelector('.send-button')!.addEventListener('click', () => {
    sends++;
    order.push('send');
    text = editor.textContent || '';
    const fileName = file && host.querySelector('file-preview') ? file.name : null;
    win.setTimeout(() => {
      const user = doc.createElement('user-query');
      const query = doc.createElement('div');
      query.className = 'query-text';
      query.textContent = text;
      user.append(query);
      if (fileName) {
        const attachment = doc.createElement('user-query-file-preview');
        attachment.setAttribute('data-file-name', fileName);
        user.append(attachment);
      }
      if (options.receiptMode === 'foreign-successor') {
        const foreign = doc.createElement('user-query');
        foreign.innerHTML = '<div class="query-text">Unrelated manual question</div>';
        doc.querySelector('main')!.append(foreign);
      }
      if (options.receiptMode !== 'missing') doc.querySelector('main')!.append(user);
      host.querySelector('file-preview')?.remove();
      editor.textContent = '';
      editor.innerText = '';
      editor.dispatchEvent(new win.InputEvent('input', { bubbles: true }));
    }, 0);
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const priorUser = win.CLF_DOM.messages().find((row: any) => row.role === 'user');
  expect(fixture.hook().armGeminiPrimeMcpTurnForTest(CONVERSATION, INPUT_ID, priorUser.id)).toBe(true);
  const assistant = doc.createElement('model-response');
  const message = doc.createElement('message-content');
  for (const result of options.results) {
    const pre = doc.createElement('pre');
    const code = doc.createElement('code');
    code.className = 'language-cos-mcp';
    code.textContent = JSON.stringify({ cos_mcp: true, surface: 'core', name: result.name, arguments: {} });
    pre.append(code);
    message.append(pre);
  }
  assistant.append(message);
  doc.querySelector('main')!.append(assistant);
  fixture.hook().observe();
  return {
    fixture, order,
    file: () => file,
    text: () => text,
    sends: () => sends,
    stop: () => win.__CLF_CONTENT_RECORDER__?.stop()
  };
}

it('G2.2 delivers every scoped excerpt and later user/worker report in one real native .txt Send', async () => {
  const fragments = Array.from({ length: 102 }, (_, index) => 'scoped-fragment-' + index);
  const fullTail = 'latest user instruction: keep all source lines 🐢\r\nretain CRLF';
  const workerTail = 'worker report: task completed; checks passed — báo cáo ✅';
  const scopedParts = ['SCOPE_START\r\n' + 'abcdef0123456789\n'.repeat(800) + 'SCOPE_END', ...fragments, fullTail];
  const fixture = await startG2ContextDeliveryFixture({
    upload: true,
    results: [
      { name: 'read', content: scopedParts,
        contextMode: true, contextDocument: true },
      { name: 'agents', content: [workerTail], contextMode: true }
    ]
  });
  try {
    await vi.waitFor(() => expect(fixture.sends()).toBe(1), { timeout: 5000 });
    expect(fixture.fixture.bridgeCalls.map((call: any) => call.name)).toEqual(['read', 'agents']);
    expect(fixture.order).toEqual(['tool:read', 'tool:agents', 'context-grant', 'upload', 'send-grant', 'send']);
    const file = fixture.file();
    expect(file.name).toMatch(/^cos-mcp-result-t0-[a-f0-9]{8}\.txt$/);
    const full = await new Promise<string>((resolve, reject) => {
      const reader = new fixture.fixture.win.FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(file);
    });
    for (const fragment of [fragments[0], fragments[100], fragments[101], 'SCOPE_END']) {
      expect(full).toContain(fragment);
    }
    expect(full.match(/cos-mcp-result/g)).toHaveLength(2);
    const decoded = full.split("```cos-mcp-result\n").slice(1)
      .map(part => JSON.parse(part.split("\n```")[0]!) as { result: string });
    expect(decoded.map(row => row.result)).toEqual([scopedParts.join('\n'), workerTail]);
    const exactEnvelope = [
      { callId: fixture.fixture.bridgeCalls[0].callId, surface: 'core', name: 'read',
        ok: true, result: scopedParts.join('\n') },
      { callId: fixture.fixture.bridgeCalls[1].callId, surface: 'core', name: 'agents',
        ok: true, result: workerTail }
    ].map(row => `\`\`\`cos-mcp-result\n${JSON.stringify(row)}\n\`\`\``).join('\n\n');
    expect(full).toBe(exactEnvelope);
    const utf8 = Buffer.from(full, 'utf8');
    expect(file.size).toBe(utf8.byteLength);
    expect(createHash('sha256').update(utf8).digest('hex'))
      .toBe(createHash('sha256').update(Buffer.from(exactEnvelope, 'utf8')).digest('hex'));
    expect(decoded[0]!.result).toContain('🐢\r\nretain CRLF');
    expect(fixture.text()).toContain('Read the attached file in full');
    expect(fixture.text()).not.toContain('SCOPE_START');
    expect(fixture.fixture.sent.filter((message: any) => message.type === 'gemini_context_delivery_check'))
      .toEqual([expect.objectContaining({
        conversationId: CONVERSATION, agentCommandId: INPUT_ID,
        contextCallIds: [fixture.fixture.bridgeCalls[0].callId]
      })]);
    expect(fixture.fixture.sent.filter((message: any) => message.type === 'gemini_mcp_result_intent'))
      .toEqual([expect.objectContaining({
        contextCallIds: [fixture.fixture.bridgeCalls[0].callId], resultTurn: 0
      })]);
  } finally { fixture.stop(); }
});

it('routes a four-call 4-6 KiB Context Mode result through exact native TXT before a single Send and accepts the final answer', async () => {
  const values = ['A'.repeat(1400), 'B'.repeat(1450), 'Worker report: preserve the full review. ' + 'C'.repeat(700), 'Plan updated'];
  const names = ['read', 'search', 'agents', 'update_plan'];
  const fixture = await startG2ContextDeliveryFixture({ upload: true,
    results: names.map((name, index) => ({ name, content: [values[index]!], contextMode: true, contextDocument: index === 0 })) });
  try {
    await vi.waitFor(() => expect(fixture.fixture.events().some((event: any) => event.kind === 'user_message' && event.mcpResult === true)).toBe(true), { timeout: 5000 });
    const file = fixture.file();
    expect(file.size).toBeGreaterThan(4096);
    expect(file.size).toBeLessThan(6144);
    expect(fixture.sends()).toBe(1);
    expect(fixture.order.filter(item => item === 'send-grant' || item === 'upload' || item === 'send')).toEqual(['upload', 'send-grant', 'send']);
    const full = await new Promise<string>((resolve, reject) => {
      const reader = new fixture.fixture.win.FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(file);
    });
    const decoded = full.split('```cos-mcp-result\n').slice(1).map(part => JSON.parse(part.split('\n```')[0]!));
    expect(decoded.map(row => row.name)).toEqual(names);
    expect(decoded.map(row => row.result)).toEqual(values);
    const doc = fixture.fixture.win.document;
    const button = doc.querySelector('.send-button')!;
    // Native generation must actually be witnessed before an idle row can
    // count as an answer. Exercise the same Stop/action-bar lifecycle as live.
    button.classList.add('stop');
    button.setAttribute('aria-label', 'Stop response');
    const answer = doc.createElement('model-response');
    answer.innerHTML = '<message-content><div aria-busy="true" class="markdown">Review complete. Recommended implementation: improve feedback without changing simulation.</div></message-content>';
    doc.querySelector('main')!.append(answer);
    fixture.fixture.hook().observe();
    await fixture.fixture.hook().flush();
    button.classList.remove('stop');
    button.setAttribute('aria-label', 'Send');
    answer.querySelector('[aria-busy]')!.removeAttribute('aria-busy');
    answer.insertAdjacentHTML('beforeend', canaryCActionBar);
    fixture.fixture.hook().observe();
    const realNow = Date.now.bind(Date);
    const advance = vi.spyOn(fixture.fixture.win.Date, 'now').mockImplementation(() => realNow() + 4_500);
    try {
      await vi.waitFor(async () => {
        fixture.fixture.hook().observe();
        await fixture.fixture.hook().refreshFiber();
        await fixture.fixture.hook().flush();
        expect(fixture.fixture.events().some((event: any) => event.kind === 'assistant_message' && event.final === true && event.text?.includes('Recommended implementation'))).toBe(true);
        expect(fixture.fixture.events().some((event: any) => event.kind === 'turn_end' && event.outcome === 'completed')).toBe(true);
      }, { timeout: 5000 });
    } finally { advance.mockRestore(); }
    expect(fixture.fixture.bridgeCalls).toHaveLength(4);
    expect(fixture.sends()).toBe(1);
  } finally { fixture.stop(); }
});

it.each(['missing', 'foreign-successor'] as const)('reports unconfirmed Gemini MCP result delivery without replay or false acceptance (%s)', async receiptMode => {
  const fixture = await startG2ContextDeliveryFixture({ receiptMode,
    results: [{ name: 'read', content: ['exact recorded result'], contextMode: true }] });
  let advance: any;
  try {
    await vi.waitFor(() => expect(fixture.sends()).toBe(1), { timeout: 5000 });
    const now = Date.now.bind(Date);
    advance = vi.spyOn(fixture.fixture.win.Date, 'now').mockImplementation(() => now() + 31_000);
    await vi.waitFor(async () => {
      await fixture.fixture.hook().flush();
      expect(fixture.fixture.events()).toContainEqual(expect.objectContaining({ kind: 'chat_error', recoverable: false,
        text: expect.stringContaining('native result Send could not be confirmed') }));
    }, { timeout: 5000 });
    expect(fixture.fixture.events().some((event: any) => event.kind === 'user_message' && event.mcpResult === true)).toBe(false);
    await fixture.fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    expect(fixture.fixture.bridgeCalls).toHaveLength(1);
    expect(fixture.sends()).toBe(1);
  } finally { advance?.mockRestore(); fixture.stop(); }
});

it('G2.2 denies scoped delivery before attachment creation and never replays completed tools', async () => {
  const fixture = await startG2ContextDeliveryFixture({
    upload: true,
    results: [{ name: 'read', content: ['private scoped excerpt'], contextMode: true, contextDocument: true }],
    contextGrant: () => ({ ok: false, error: 'gemini_context_delivery_revoked' })
  });
  try {
    await vi.waitFor(() => expect(fixture.fixture.events().some((event: any) =>
      event.kind === 'chat_error' && /delivery was revoked/i.test(event.text))).toBe(true), { timeout: 5000 });
    expect(fixture.order).toEqual(['tool:read', 'context-grant']);
    expect(fixture.file()).toBeNull();
    expect(fixture.sends()).toBe(0);
    await fixture.fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    expect(fixture.fixture.bridgeCalls).toHaveLength(1);
  } finally { fixture.stop(); }
});

it('G2.2 rechecks scoped rights for final Send and refuses a revoked attachment without replay', async () => {
  const fixture = await startG2ContextDeliveryFixture({
    upload: true,
    results: [{ name: 'read', content: ['SCOPE_' + '123456789abcdef\n'.repeat(800)],
      contextMode: true, contextDocument: true }],
    sendGrant: () => ({ ok: false, authorized: false })
  });
  try {
    await vi.waitFor(() => expect(fixture.order).toContain('send-grant'), { timeout: 5000 });
    expect(fixture.order).toEqual(['tool:read', 'context-grant', 'upload', 'send-grant']);
    expect(fixture.file()).not.toBeNull();
    expect(fixture.sends()).toBe(0);
    await fixture.fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    expect(fixture.fixture.bridgeCalls).toHaveLength(1);
  } finally { fixture.stop(); }
});

it('G2.2 falls back to an exact inline scoped result without any prefix trimming when upload is unavailable', async () => {
  const tail = 'FINAL_REPORT_FROM_WORKER';
  const fixture = await startG2ContextDeliveryFixture({
    results: [
      { name: 'read', content: ['HEADER\n' + 'abcdef0123456789\n'.repeat(700) + '\nFOOTER', 'CURRENT_USER_NOTE'],
        contextMode: true, contextDocument: true },
      { name: 'agents', content: [tail], contextMode: true }
    ]
  });
  try {
    await vi.waitFor(() => expect(fixture.sends()).toBe(1), { timeout: 5000 });
    expect(fixture.file()).toBeNull();
    for (const marker of ['HEADER', 'FOOTER', 'CURRENT_USER_NOTE', tail, 'cos-mcp-result'])
      expect(fixture.text()).toContain(marker);
    expect(fixture.text()).not.toContain('[truncated]');
    expect(fixture.order).toEqual(['tool:read', 'tool:agents', 'context-grant', 'send-grant', 'send']);
  } finally { fixture.stop(); }
});

it('G2.2 blocks oversized scoped inline fallback explicitly without cutting data or replaying tools', async () => {
  const fixture = await startG2ContextDeliveryFixture({
    results: [{ name: 'read', content: ['SCOPED_START\n' + 'abcdef0123456789\n'.repeat(1700) + '\nSCOPED_END'],
      contextMode: true, contextDocument: true }]
  });
  try {
    await vi.waitFor(() => expect(fixture.fixture.events().some((event: any) =>
      event.kind === 'chat_error' && /could not be delivered in full/i.test(event.text))).toBe(true), { timeout: 5000 });
    expect(fixture.order).toEqual(['tool:read', 'context-grant']);
    expect(fixture.sends()).toBe(0);
    await fixture.fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    expect(fixture.fixture.bridgeCalls).toHaveLength(1);
    expect(fixture.text()).toBe('');
  } finally { fixture.stop(); }
});

it('G2.2 keeps OFF mode legacy paging and sends no scoped-delivery authorization requests', async () => {
  const overflow = '77777777-2222-4333-8444-555555555555';
  const fixture = await startG2ContextDeliveryFixture({
    results: [{ name: 'read', content: ['LEGACY_START\n' + 'abcdefghij0123456789\n'.repeat(1400) + 'LEGACY_END'],
      overflowDocument: { attachmentId: overflow, totalChars: 30_000 } }]
  });
  try {
    await vi.waitFor(() => expect(fixture.sends()).toBe(1), { timeout: 5000 });
    expect(fixture.text()).toContain('LEGACY_START');
    expect(fixture.text()).toContain('[truncated]');
    expect(fixture.text()).toContain('read_session_document');
    expect(fixture.text()).toContain(overflow);
    expect(fixture.order).toEqual(['tool:read', 'send-grant', 'send']);
    expect(fixture.fixture.sent.filter((message: any) => message.type === 'gemini_context_delivery_check')).toHaveLength(0);
  } finally { fixture.stop(); }
});

it.each([
  ['unknown', { ok: false, status: 503, data: { error: 'call_outcome_unknown' } }],
  ['durably completed', { ok: false, status: 502, data: {
    error: 'tool_result_too_large', completed: true,
    callId: 'mcp-too-large', recoveryReference: { attachmentId: '11111111-2222-4333-8444-555555555555' }
  } }]
] as const)('G2.2 retains an earlier completed scoped result when a later %s call cannot return content', async (_label, failure) => {
  const first = 'START_SCOPED' + 'FIRST_COMPLETE_RESULT\n'.repeat(650) + 'END_SCOPED';
  const fixture = await startG2ContextDeliveryFixture({
    results: [
      { name: 'read', content: [first], contextMode: true, contextDocument: true },
      { name: 'agents', content: ['never delivered'], contextMode: true }
    ],
    overrideReply: (message: any) => message.name === 'agents' ? failure : undefined
  });
  try {
    await vi.waitFor(() => expect(fixture.sends()).toBe(1), { timeout: 5000 });
    expect(fixture.order).toEqual(['tool:read', 'tool:agents', 'context-grant', 'send-grant', 'send']);
    const delivered = fixture.text();
    expect(delivered).toContain('START_SCOPED');
    expect(delivered).toContain('END_SCOPED');
    expect(delivered).toContain('FIRST_COMPLETE_RESULT');
    expect(delivered).not.toContain('never delivered');
    expect(delivered).toContain('agents');
    if (_label === 'unknown') expect(delivered).toContain('call_outcome_unknown');
    if (_label === 'durably completed') {
      expect(delivered).toContain('tool_result_too_large');
      expect(delivered).toContain('11111111-2222-4333-8444-555555555555');
    }
    await fixture.fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    expect(fixture.fixture.bridgeCalls).toHaveLength(2);
  } finally { fixture.stop(); }
});

function safeG2ArchivePointer(text: string, attachmentId: string) {
  const bytes = Buffer.from(text, 'utf8');
  return {
    attachmentId, totalChars: text.length, totalBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    exactRetrievalSafe: true
  };
}

it('G2.2 safely hands off dense no-upload archives per-call without losing status, worker suffix or original tool identity', async () => {
  const first = 'DENSE_BEGIN\r\n' + 'trace Tiếng Việt 🐢\r\n'.repeat(1700) +
    'LATEST_USER_APPENDIX\r\n' + 'WORKER_STATUS_APPENDIX\r\n' + 'DENSE_END';
  const second = 'FAILED_BEGIN\r\n' + 'Warning: expected 0, got 1\r\n'.repeat(1400) + 'FAILED_END';
  const worker = 'Worker report: resolved after check; retained as an inline suffix';
  expect(first.length).toBeGreaterThan(24_000);
  expect(second.length).toBeGreaterThan(24_000);
  const pointers = [
    safeG2ArchivePointer(first, 'dddddddd-1111-4111-8111-eeeeeeeeeeee'),
    safeG2ArchivePointer(second, 'dddddddd-2222-4222-8222-eeeeeeeeeeee')
  ];
  const fixture = await startG2ContextDeliveryFixture({
    results: [
      { name: 'read', content: [first], contextMode: true, contextDocument: true, overflowDocument: pointers[0] },
      { name: 'exec_command', content: [second], contextMode: true, contextDocument: true,
        isError: true, overflowDocument: pointers[1] },
      { name: 'agents', content: [worker], contextMode: true }
    ]
  });
  try {
    await vi.waitFor(() => expect(fixture.sends()).toBe(1), { timeout: 5000 });
    expect(fixture.file()).toBeNull();
    expect(fixture.order).toEqual([
      'tool:read', 'tool:exec_command', 'tool:agents', 'context-grant', 'send-grant', 'send'
    ]);
    const transmitted = fixture.text();
    expect(transmitted.length).toBeLessThan(24_000);
    expect(transmitted).not.toContain('[truncated]');
    expect(transmitted).not.toContain('DENSE_BEGIN');
    expect(transmitted).not.toContain('FAILED_BEGIN');
    const decoded = transmitted.split("```cos-mcp-result\n").slice(1)
      .map(part => JSON.parse(part.split("\n```")[0]!) as any);
    expect(decoded).toHaveLength(3);
    for (const [index, text] of [[0, first], [1, second]] as const) {
      expect(decoded[index]).toMatchObject({
        callId: fixture.fixture.bridgeCalls[index].callId,
        surface: 'core',
        name: index === 0 ? 'read' : 'exec_command',
        ok: index === 0,
        archivedResult: { attachmentId: pointers[index]!.attachmentId,
          sha256: pointers[index]!.sha256,
          totalChars: text.length, totalBytes: Buffer.byteLength(text, 'utf8'), offsetUnit: 'utf16' }
      });
      expect(decoded[index].result).toContain('read_session_document');
      expect(decoded[index].result).toContain('offset');
      expect(decoded[index].result).toContain(pointers[index]!.attachmentId);
    }
    expect(decoded[1].error).toBe('tool_error');
    expect(decoded[2]).toMatchObject({
      callId: fixture.fixture.bridgeCalls[2].callId,
      surface: 'core', name: 'agents', ok: true, result: worker
    });
    expect(decoded[2].archivedResult).toBeUndefined();
    // Exact source bytes, including CRLF, Unicode, user appendices and worker
    // reports, are retained in each already-durable bridge archive. Nothing
    // is reconstructed from a prefix offset or a projection excerpt.
    expect(first).toContain('LATEST_USER_APPENDIX\r\nWORKER_STATUS_APPENDIX\r\n');
    expect(Buffer.from(first, 'utf8').includes(Buffer.from('🐢', 'utf8'))).toBe(true);
    expect(fixture.fixture.sent.filter((row: any) => row.type === 'gemini_context_delivery_check'))
      .toEqual([expect.objectContaining({ contextCallIds: [
        fixture.fixture.bridgeCalls[0].callId, fixture.fixture.bridgeCalls[1].callId
      ] })]);
    expect(fixture.fixture.sent.filter((row: any) => row.type === 'gemini_mcp_result_intent'))
      .toEqual([expect.objectContaining({ contextCallIds: [
        fixture.fixture.bridgeCalls[0].callId, fixture.fixture.bridgeCalls[1].callId
      ] })]);
    await fixture.fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    expect(fixture.fixture.bridgeCalls).toHaveLength(3);
    expect(fixture.sends()).toBe(1);
  } finally { fixture.stop(); }
});

it.each([
  ['no overflow pointer', undefined],
  ['mismatched archive length', { attachmentId: 'dddddddd-1111-4111-8111-eeeeeeeeeeee', totalChars: 3 }],
  ['invalid archive identity', { attachmentId: '../cross-session', totalChars: 27_000 }],
  ['noninteger archive offset', { attachmentId: 'dddddddd-1111-4111-8111-eeeeeeeeeeee', totalChars: 27_000.5 }]
] as const)('G2.2 blocks dense no-upload output with %s rather than inventing a continuation', async (_label, pointer) => {
  const dense = 'DENSE_BEGIN\r\n' + 'abc123456789\r\n'.repeat(2100) + 'DENSE_END';
  const fixture = await startG2ContextDeliveryFixture({
    results: [
      { name: 'read', content: [dense], contextMode: true, contextDocument: true,
        ...(pointer ? { overflowDocument: pointer } : {}) }
    ]
  });
  try {
    await vi.waitFor(() => expect(fixture.fixture.events().some((event: any) =>
      event.kind === 'chat_error' && /could not be delivered in full/i.test(event.text))).toBe(true),
    { timeout: 5000 });
    expect(fixture.sends()).toBe(0);
    expect(fixture.fixture.bridgeCalls).toHaveLength(1);
    await fixture.fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    expect(fixture.fixture.bridgeCalls).toHaveLength(1);
  } finally { fixture.stop(); }
});

it.each([
  'missing exactRetrievalSafe witness',
  'explicitly unsafe result',
  'incorrect SHA-256',
  'incorrect UTF-8 byte length',
  'incorrect UTF-16 char length',
  'incorrect SHA-256 syntax'
] as const)('G2.2 refuses scoped dense archive with %s', async problem => {
  const dense = 'START\r\n' + 'Tiếng Việt 🐢\r\n'.repeat(1800) + 'END';
  const safe = safeG2ArchivePointer(dense, 'dddddddd-1111-4111-8111-eeeeeeeeeeee');
  const overflow = problem === 'missing exactRetrievalSafe witness'
    ? { ...safe, exactRetrievalSafe: undefined }
    : problem === 'explicitly unsafe result'
      ? { ...safe, exactRetrievalSafe: false }
      : problem === 'incorrect SHA-256'
        ? { ...safe, sha256: 'f'.repeat(64) }
        : problem === 'incorrect UTF-8 byte length'
          ? { ...safe, totalBytes: safe.totalBytes - 1 }
          : problem === 'incorrect UTF-16 char length'
            ? { ...safe, totalChars: safe.totalChars - 1 }
            : { ...safe, sha256: 'NOT_A_HASH' };
  const fixture = await startG2ContextDeliveryFixture({
    results: [{ name: 'read', content: [dense], contextMode: true,
      contextDocument: true, overflowDocument: overflow }]
  });
  try {
    await vi.waitFor(() => expect(fixture.fixture.events().some((event: any) =>
      event.kind === 'chat_error' && /could not be delivered in full/.test(event.text))).toBe(true),
    { timeout: 5000 });
    expect(fixture.order).toEqual(['tool:read', 'context-grant']);
    expect(fixture.sends()).toBe(0);
    await fixture.fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    expect(fixture.fixture.bridgeCalls).toHaveLength(1);
  } finally { fixture.stop(); }
});

it('G2.2 refuses a dense mixed batch when another unarchived per-call suffix would be omitted', async () => {
  const first = 'ARCHIVED_BEGIN\r\n' + '0123456789\r\n'.repeat(2300) + 'ARCHIVED_END';
  const unsaved = 'NEW_USER_SUFFIX_BEGIN\r\n' + 'unarchived worker mutation\r\n'.repeat(1200) + 'NEW_USER_SUFFIX_END';
  const fixture = await startG2ContextDeliveryFixture({
    results: [
      { name: 'read', content: [first], contextMode: true, contextDocument: true,
        overflowDocument: safeG2ArchivePointer(first, 'dddddddd-1111-4111-8111-eeeeeeeeeeee') },
      { name: 'agents', content: [unsaved], contextMode: true }
    ]
  });
  try {
    await vi.waitFor(() => expect(fixture.fixture.events().some((event: any) =>
      event.kind === 'chat_error' && /could not be delivered in full/i.test(event.text))).toBe(true),
    { timeout: 5000 });
    expect(fixture.fixture.bridgeCalls).toHaveLength(2);
    expect(fixture.sends()).toBe(0);
  } finally { fixture.stop(); }
});

it('G2.2 refuses a legacy v1 overflowDocument even when its id and text length match exactly', async () => {
  const legacy = 'LEGACY_V1_UNSCOPED\n' + 'durable but not G2 project-verified\n'.repeat(1300);
  const fixture = await startG2ContextDeliveryFixture({
    results: [{
      name: 'read', content: [legacy], contextMode: true, contextDocument: false,
      overflowDocument: { attachmentId: 'dddddddd-1111-4111-8111-eeeeeeeeeeee', totalChars: legacy.length }
    }]
  });
  try {
    await vi.waitFor(() => expect(fixture.fixture.events().some((event: any) =>
      event.kind === 'chat_error' && /could not be delivered in full/.test(event.text))).toBe(true),
    { timeout: 5000 });
    expect(fixture.fixture.sent.filter((row: any) => row.type === 'gemini_context_delivery_check')).toHaveLength(0);
    expect(fixture.sends()).toBe(0);
    await fixture.fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    expect(fixture.fixture.bridgeCalls).toHaveLength(1);
  } finally { fixture.stop(); }
});

it.each(['preupload', 'final-send'] as const)(
  'G2.2 never publishes dense archived-result pointer when its %s authority is revoked', async point => {
    const dense = 'PRIVATE_ARCHIVE\r\n' + 'read-only context\r\n'.repeat(1800);
    const fixture = await startG2ContextDeliveryFixture({
      results: [{
        name: 'read', content: [dense], contextMode: true, contextDocument: true,
        overflowDocument: safeG2ArchivePointer(dense, 'dddddddd-1111-4111-8111-eeeeeeeeeeee')
      }],
      ...(point === 'preupload'
        ? { contextGrant: () => ({ ok: false, error: 'gemini_context_delivery_revoked' }) }
        : { sendGrant: () => ({ ok: false, authorized: false }) })
    });
    try {
      if (point === 'preupload') {
        await vi.waitFor(() => expect(fixture.fixture.events().some((event: any) =>
          event.kind === 'chat_error' && /delivery was revoked/.test(event.text))).toBe(true),
        { timeout: 5000 });
        expect(fixture.order).toEqual(['tool:read', 'context-grant']);
      } else {
        await vi.waitFor(() => expect(fixture.order).toContain('send-grant'), { timeout: 5000 });
        expect(fixture.order).toEqual(['tool:read', 'context-grant', 'send-grant']);
      }
      expect(fixture.sends()).toBe(0);
      expect(fixture.fixture.bridgeCalls).toHaveLength(1);
    } finally { fixture.stop(); }
  }
);

function livePrimeCatalog(names: string[]) {
  return { ok: true, status: 200, data: { tools: names.map(name => ({
    surface: 'core', tool: { name, inputSchema: { type: 'object' } }
  })) } };
}

it('G2.2 refreshes the cached Prime catalog once when Context Mode turns OFF to ON in the same Gemini document', async () => {
  let enabled = false;
  const fixture = await startG2ContextDeliveryFixture({
    results: [
      { name: 'read', content: ['OFF mode read completed'] },
      { name: 'inspect_session_document', content: ['ON mode retrieved exact context'] }
    ],
    toolCatalog: () => livePrimeCatalog(enabled ? ['read', 'inspect_session_document'] : ['read']),
    onToolCall: message => {
      if (message.name === 'read') enabled = true;
    }
  });
  try {
    await vi.waitFor(() => expect(fixture.sends()).toBe(1), { timeout: 5000 });
    expect(fixture.fixture.win.location.pathname).toBe('/app/' + CONVERSATION);
    expect(fixture.fixture.bridgeCalls.map((call: any) => call.name))
      .toEqual(['read', 'inspect_session_document']);
    expect(fixture.fixture.sent.filter((row: any) => row.type === 'mcp_bridge_tools'))
      .toEqual([
        expect.objectContaining({ scope: 'prime', conversationId: CONVERSATION, agentCommandId: INPUT_ID }),
        expect.objectContaining({ scope: 'prime', conversationId: CONVERSATION, agentCommandId: INPUT_ID })
      ]);
    expect(fixture.fixture.sent.filter((row: any) =>
      ['mcp_bridge_tools', 'mcp_bridge_call'].includes(row.type)).map((row: any) =>
      row.type === 'mcp_bridge_call' ? row.name : 'catalog'))
      .toEqual(['catalog', 'read', 'catalog', 'inspect_session_document']);
    expect(fixture.text()).toContain('ON mode retrieved exact context');
    expect(fixture.text()).not.toContain('tool_not_listed');
    await fixture.fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    expect(fixture.fixture.bridgeCalls).toHaveLength(2);
    expect(fixture.sends()).toBe(1);
  } finally { fixture.stop(); }
});

it('G2.2 denies unavailable Context Mode tools while OFF and refreshes at most once per Prime dispatch', async () => {
  const fixture = await startG2ContextDeliveryFixture({
    results: [
      { name: 'inspect_session_document', content: ['Must not be reached while OFF'] },
      { name: 'inspect_session_document', content: ['Must not be reached twice'] },
      { name: 'read', content: ['Ordinary read remains enabled'] }
    ],
    toolCatalog: () => livePrimeCatalog(['read'])
  });
  try {
    await vi.waitFor(() => expect(fixture.sends()).toBe(1), { timeout: 5000 });
    expect(fixture.fixture.bridgeCalls.map((call: any) => call.name)).toEqual(['read']);
    expect(fixture.fixture.sent.filter((row: any) => row.type === 'mcp_bridge_tools')).toHaveLength(2);
    expect(fixture.text().match(/tool_not_listed/g)).toHaveLength(2);
    expect(fixture.text()).toContain('Ordinary read remains enabled');
    expect(fixture.text()).not.toContain('Must not be reached');
    await fixture.fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    expect(fixture.fixture.bridgeCalls).toHaveLength(1);
  } finally { fixture.stop(); }
});

it('G2.2 does not refresh existing Prime tools; the bridge still refuses OFF after an ON catalog becomes stale', async () => {
  let enabled = true;
  const fixture = await startG2ContextDeliveryFixture({
    results: [
      { name: 'read', content: ['Read completed before OFF'] },
      { name: 'inspect_session_document', content: ['Unreachable while OFF'] }
    ],
    toolCatalog: () => livePrimeCatalog(['read', 'inspect_session_document']),
    onToolCall: message => {
      if (message.name === 'read') enabled = false;
    },
    overrideReply: message => message.name === 'inspect_session_document' && !enabled
      ? { ok: false, status: 403, data: { error: 'gemini_prime_tool_disabled' } }
      : undefined
  });
  try {
    await vi.waitFor(() => expect(fixture.sends()).toBe(1), { timeout: 5000 });
    expect(fixture.fixture.sent.filter((row: any) => row.type === 'mcp_bridge_tools')).toHaveLength(1);
    expect(fixture.fixture.bridgeCalls.map((call: any) => call.name))
      .toEqual(['read', 'inspect_session_document']);
    expect(fixture.text()).toContain('Read completed before OFF');
    expect(fixture.text()).toContain('gemini_prime_tool_disabled');
    expect(fixture.text()).not.toContain('Unreachable while OFF');
    await fixture.fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    expect(fixture.fixture.bridgeCalls).toHaveLength(2);
  } finally { fixture.stop(); }
});

it('G2.2 drops a refreshed Prime tool catalog if the Gemini document changes before the missing tool is dispatched', async () => {
  let resolveRefresh: ((value: any) => void) | null = null;
  const fixture = await startG2ContextDeliveryFixture({
    results: [
      { name: 'read', content: ['Old document result'] },
      { name: 'inspect_session_document', content: ['Must never run in the new document'] }
    ],
    toolCatalog: (_message, number) => number === 1
      ? livePrimeCatalog(['read'])
      : new Promise(resolve => { resolveRefresh = resolve; })
  });
  try {
    await vi.waitFor(() => expect(fixture.fixture.sent.filter((row: any) =>
      row.type === 'mcp_bridge_tools')).toHaveLength(2), { timeout: 5000 });
    expect(fixture.fixture.bridgeCalls.map((call: any) => call.name)).toEqual(['read']);
    fixture.fixture.win.history.replaceState({}, '', '/app/0000000000000000');
    expect(fixture.fixture.win.CLF_DOM.conversationId()).toBe('0000000000000000');
    expect(resolveRefresh).not.toBeNull();
    resolveRefresh!(livePrimeCatalog(['read', 'inspect_session_document']));
    await fixture.fixture.hook().dispatchGeminiNativeMcpIfSettledForTest();
    expect(fixture.fixture.bridgeCalls.map((call: any) => call.name)).toEqual(['read']);
    expect(fixture.sends()).toBe(0);
  } finally { fixture.stop(); }
});

it.each([['drop', 0], ['paste', 0], ['drop', 2], ['paste', 2]] as const)(
  'LIVE-B1 uploads a long-text .txt attachment via composer-scoped %s with %i compatible file inputs',
  async (method, inputCount) => {
    const instruction = 'Read the attached long document.';
    const bytes = Buffer.from('Gemini live drop/paste UTF-8 🌱 Tiếng Việt\r\n'.repeat(400));
    const file = {
      id: 'cccccccc-dddd-4eee-8fff-000000000001',
      name: 'GemForge-text-live-b1.txt',
      size: bytes.length,
      mimeType: 'text/plain',
      longText: { sha256: createHash('sha256').update(bytes).digest('hex'), chars: bytes.toString('utf8').length }
    };
    const fixture = startContentPage(`/app/${CONVERSATION}`, `
      <main>
        <user-query><div class="query-text">hi</div></user-query>
        <model-response><message-content>Ready.</message-content></model-response>
      </main>
      <input-area-v2>
        <uploader xapfileselectordropzone></uploader>
        ${'<input type="file" accept="text/plain">'.repeat(inputCount)}
        <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
        <button class="send-button" aria-label="Send"></button>
      </input-area-v2>`, {
      longText: { file, bytes, instruction },
      toolRows: [{ name: 'read_session_document', description: 'Read archived document', inputSchema: { type: 'object' } }]
    });
    const { win } = fixture;
    const doc = win.document;
    const host = doc.querySelector('input-area-v2')!;
    const zone = doc.querySelector('uploader')!;
    const editor = doc.querySelector('.ql-editor')!;
    win.DataTransfer = class {
      files: any[] = [];
      items = { add: (f: any) => { this.files.push(f); } };
    };
    win.DragEvent = class extends win.Event {
      dataTransfer: any;
      constructor(type: string, init: any = {}) { super(type, init); this.dataTransfer = init.dataTransfer ?? null; }
    };
    win.ClipboardEvent = class extends win.Event {
      clipboardData: any;
      constructor(type: string, init: any = {}) { super(type, init); this.clipboardData = init.clipboardData ?? null; }
    };
    let receivedName = '', sends = 0, inputChanges = 0;
    host.querySelectorAll('input[type=file]').forEach((input: any) => input.addEventListener('change', () => { inputChanges++; }));
    const mountPreview = (attached: any) => {
      receivedName = attached.name;
      const tile = doc.createElement('uploader-file-preview');
      tile.style.display = 'contents';
      Object.defineProperty(tile, 'getClientRects', { value: () => [] });
      const inner = doc.createElement('span');
      inner.textContent = attached.name;
      Object.defineProperty(inner, 'getClientRects', { value: () => [{ width: 80, height: 20 }] });
      tile.setAttribute('data-file-name', attached.name);
      tile.append(inner);
      host.append(tile);
    };
    if (method === 'drop') {
      zone.addEventListener('dragover', (ev: any) => ev.preventDefault());
      zone.addEventListener('drop', (ev: any) => {
        // Deliberately omit drop preventDefault() to verify overPrevented + paste-first order
        // waits without dispatching a duplicate concurrent paste transfer (audit P1-1).
        win.setTimeout(() => mountPreview(ev.dataTransfer.files[0]), 25);
      });
    } else {
      let dropCalls = 0;
      zone.addEventListener('drop', () => { dropCalls++; });
      editor.addEventListener('paste', (ev: any) => {
        ev.preventDefault();
        win.setTimeout(() => {
          expect(dropCalls).toBe(0);
          mountPreview(ev.clipboardData.files[0]);
        }, 25);
      });
    }
    doc.querySelector('.send-button')!.addEventListener('click', () => {
      sends++;
      const text = editor.textContent;
      win.setTimeout(() => {
        const user = doc.createElement('user-query');
        const q = doc.createElement('div'); q.className = 'query-text'; q.textContent = text;
        const tile = doc.createElement('user-query-file-preview'); tile.setAttribute('data-file-name', file.name);
        user.append(q, tile);
        doc.querySelector('main')!.append(user);
        host.querySelector('uploader-file-preview')?.remove();
        editor.textContent = ''; editor.innerText = '';
        editor.dispatchEvent(new win.InputEvent('input', { bubbles: true }));
      }, 0);
    });
    try {
      await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
      const res = await fixture.runtime({ type: 'clf-desktop-input', id: INPUT_ID, provider: 'gemini', conversationId: CONVERSATION });
      expect(res).toEqual({ ok: true });
      expect(receivedName).toBe(file.name);
      expect(sends).toBe(1);
      expect(inputChanges).toBe(0);
      expect(win.CLF_DOM.uploadFailureReason()).toBeNull();
    } finally { win.__CLF_CONTENT_RECORDER__?.stop(); }
  });

it('LIVE-F6/F7 fails closed with Gemini wording and diagnostic detail when input-area-v2 rejects upload', async () => {
  const bytes = Buffer.from('Unaccepted upload fixture\r\n'.repeat(100));
  const file = {
    id: 'cccccccc-dddd-4eee-8fff-000000000002',
    name: 'GemForge-text-live-f6.txt',
    size: bytes.length,
    mimeType: 'text/plain',
    longText: { sha256: createHash('sha256').update(bytes).digest('hex'), chars: bytes.toString('utf8').length }
  };
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <main><user-query><div class="query-text">hi</div></user-query></main>
    <input-area-v2>
      <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
      <button class="send-button" aria-label="Send"></button>
    </input-area-v2>`, {
    longText: { file, bytes, instruction: 'Read attached document.' }
  });
  const { win } = fixture;
  win.DataTransfer = class {
    files: any[] = [];
    items = { add: (f: any) => { this.files.push(f); } };
  };
  try {
    await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
    const res = await fixture.runtime({ type: 'clf-desktop-input', id: INPUT_ID, provider: 'gemini', conversationId: CONVERSATION });
    expect(res).toMatchObject({ ok: false });
    const failures = fixture.sent.filter((m: any) => m.type === 'desktop_input' && m.fail);
    expect(failures).toHaveLength(1);
    expect(failures[0].error).toContain('Gemini');
    expect(failures[0].error).not.toContain('ChatGPT');
    expect(failures[0].error).toContain('no-file-input-or-transfer-accepted:');
    expect(failures[0].detail).toMatch(/^no-file-input-or-transfer-accepted:/);
  } finally { win.__CLF_CONTENT_RECORDER__?.stop(); }
});

it('LIVE-B1 fails closed with paste-mutated-text if synthetic paste alters composer text', async () => {
  const bytes = Buffer.from('Mutating paste fixture\r\n'.repeat(50));
  const file = {
    id: 'cccccccc-dddd-4eee-8fff-000000000003',
    name: 'GemForge-text-mutated.txt',
    size: bytes.length,
    mimeType: 'text/plain',
    longText: { sha256: createHash('sha256').update(bytes).digest('hex'), chars: bytes.toString('utf8').length }
  };
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <main><user-query><div class="query-text">hi</div></user-query></main>
    <input-area-v2>
      <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
      <button class="send-button" aria-label="Send"></button>
    </input-area-v2>`, {
    longText: { file, bytes, instruction: 'Keep exact draft text.' }
  });
  const { win } = fixture;
  const host = win.document.querySelector('input-area-v2')!;
  const editor = win.document.querySelector('.ql-editor')!;
  win.DataTransfer = class {
    files: any[] = [];
    items = { add: (f: any) => { this.files.push(f); } };
  };
  win.DragEvent = class extends win.Event {
    dataTransfer: any;
    constructor(type: string, init: any = {}) { super(type, init); this.dataTransfer = init.dataTransfer ?? null; }
  };
  win.ClipboardEvent = class extends win.Event {
    clipboardData: any;
    constructor(type: string, init: any = {}) { super(type, init); this.clipboardData = init.clipboardData ?? null; }
  };
  let dragLeaves = 0;
  host.addEventListener('dragleave', () => { dragLeaves++; });
  editor.addEventListener('paste', () => {
    const mutated = (editor.innerText || editor.textContent || '') + ' CORRUPTED';
    editor.innerText = mutated;
    editor.textContent = mutated;
  });
  try {
    await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
    const res = await fixture.runtime({ type: 'clf-desktop-input', id: INPUT_ID, provider: 'gemini', conversationId: CONVERSATION });
    expect(res).toMatchObject({ ok: false });
    const failures = fixture.sent.filter((m: any) => m.type === 'desktop_input' && m.fail);
    expect(failures).toHaveLength(1);
    expect(failures[0].detail).toBe('paste-mutated-text');
    expect(dragLeaves).toBe(0);
  } finally { win.__CLF_CONTENT_RECORDER__?.stop(); }
});

it('LIVE-B1 dispatches dragleave cleanup when unaccepted drop fails closed', async () => {
  const bytes = Buffer.from('Unaccepted drop dragleave fixture\r\n'.repeat(40));
  const file = {
    id: 'cccccccc-dddd-4eee-8fff-000000000004',
    name: 'GemForge-text-dragleave.txt',
    size: bytes.length,
    mimeType: 'text/plain',
    longText: { sha256: createHash('sha256').update(bytes).digest('hex'), chars: bytes.toString('utf8').length }
  };
  const fixture = startContentPage(`/app/${CONVERSATION}`, `
    <main><user-query><div class="query-text">hi</div></user-query></main>
    <input-area-v2>
      <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
      <button class="send-button" aria-label="Send"></button>
    </input-area-v2>`, {
    longText: { file, bytes, instruction: 'Verify dragleave cleanup.' }
  });
  const { win } = fixture;
  const host = win.document.querySelector('input-area-v2')!;
  win.DataTransfer = class {
    files: any[] = [];
    items = { add: (f: any) => { this.files.push(f); } };
  };
  win.DragEvent = class extends win.Event {
    dataTransfer: any;
    constructor(type: string, init: any = {}) { super(type, init); this.dataTransfer = init.dataTransfer ?? null; }
  };
  let dragLeaves = 0;
  host.addEventListener('dragleave', () => { dragLeaves++; });
  try {
    await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
    const res = await fixture.runtime({ type: 'clf-desktop-input', id: INPUT_ID, provider: 'gemini', conversationId: CONVERSATION });
    expect(res).toMatchObject({ ok: false });
    expect(dragLeaves).toBe(1);
  } finally { win.__CLF_CONTENT_RECORDER__?.stop(); }
});

it.each([
  'cdk-tooltip-exact',
  'cdk-tooltip-vi-wrapped-and-size',
  'chip-middle-ellipsis',
  'readonly-bare-gem-attachment',
  'tooltip-contradiction',
  'aria-label-contradiction',
  'foreign-turn-describedby',
  'wrong-ext-badge',
  'trailing-ellipsis'
] as const)(
  'LIVE-B1 tileHasName handles live Gemini UPLOADER-FILE-PREVIEW mat-basic-chip strictly: %s',
  async scenario => {
    const fileName = 'GemForge-text-a1697aab-8240-4ff0-888e-f86a3d69c623.txt';
    const bytes = Buffer.from('Live Gemini chip fixture\r\n'.repeat(20));
    const file = {
      id: 'cccccccc-dddd-4eee-8fff-000000000005',
      name: fileName,
      size: bytes.length,
      mimeType: 'text/plain',
      longText: { sha256: createHash('sha256').update(bytes).digest('hex'), chars: bytes.toString('utf8').length }
    };
    const fixture = startContentPage(`/app/${CONVERSATION}`, `
      <main>
        <user-query><div class="query-text" id="foreign-uq-text">${fileName}</div></user-query>
        <model-response><message-content>Ready.</message-content></model-response>
      </main>
      <input-area-v2>
        <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
        <button class="send-button" aria-label="Send"></button>
      </input-area-v2>`, {
      longText: { file, bytes, instruction: 'Read attached document.' }
    });
    const { win } = fixture;
    const doc = win.document;
    const host = doc.querySelector('input-area-v2')!;
    const editor = doc.querySelector('.ql-editor')!;
    win.DataTransfer = class {
      files: any[] = [];
      items = { add: (f: any) => { this.files.push(f); } };
    };
    win.ClipboardEvent = class extends win.Event {
      clipboardData: any;
      constructor(type: string, init: any = {}) { super(type, init); this.clipboardData = init.clipboardData ?? null; }
    };
    const buildChip = (tagName: string) => {
      const chip = doc.createElement(tagName);
      if (scenario === 'readonly-bare-gem-attachment') chip.setAttribute('aria-disabled', 'true');
      const wrap = doc.createElement('div');
      if (scenario === 'cdk-tooltip-exact' || scenario === 'tooltip-contradiction') {
        const desc = doc.createElement('div');
        desc.id = `cdk-describedby-msg-${tagName}`;
        desc.textContent = scenario === 'cdk-tooltip-exact'
          ? fileName
          : 'GemForge-text-00000000-0000-4000-8000-006a3d69c623.txt';
        doc.body.append(desc);
        wrap.setAttribute('aria-describedby', desc.id);
      } else if (scenario === 'cdk-tooltip-vi-wrapped-and-size') {
        const d1 = doc.createElement('div');
        d1.id = `cdk-vi-1-${tagName}`;
        d1.textContent = 'TXT · 12.5KB';
        const d2 = doc.createElement('div');
        d2.id = `cdk-vi-2-${tagName}`;
        d2.textContent = `Xóa ${fileName.replace(/\.txt$/, '.TXT')}`;
        doc.body.append(d1, d2);
        wrap.setAttribute('aria-describedby', `${d1.id} ${d2.id}`);
      } else if (scenario === 'aria-label-contradiction') {
        wrap.setAttribute('aria-label', 'GemForge-text-00000000-0000-4000-8000-006a3d69c623.txt');
      } else if (scenario === 'foreign-turn-describedby') {
        wrap.setAttribute('aria-describedby', 'foreign-uq-text');
      }
      const extSpan = doc.createElement('span');
      extSpan.textContent = scenario === 'wrong-ext-badge' ? 'PDF' : 'TXT';
      const nameSpan = doc.createElement('span');
      nameSpan.textContent = (scenario === 'trailing-ellipsis' || scenario === 'foreign-turn-describedby')
        ? 'GemForge-t...'
        : 'GemForge-t...6a3d69c623';
      wrap.append(extSpan, nameSpan);
      chip.append(wrap);
      return chip;
    };
    editor.addEventListener('paste', (ev: any) => {
      ev.preventDefault();
      host.append(buildChip(scenario === 'readonly-bare-gem-attachment' ? 'gem-attachment' : 'uploader-file-preview'));
    });
    try {
      await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
      const draft = win.CLF_DOM.captureComposerDraft('', () => true);
      const attached = new win.File([bytes], fileName, { type: 'text/plain' });
      const ok = await win.CLF_DOM.uploadImages([], () => true, draft, [attached], 150);
      const shouldPass = [
        'cdk-tooltip-exact',
        'cdk-tooltip-vi-wrapped-and-size',
        'chip-middle-ellipsis',
        'readonly-bare-gem-attachment'
      ].includes(scenario);
      if (shouldPass) {
        expect(ok).toBe(true);
        const uq = doc.createElement('user-query');
        uq.append(buildChip(scenario === 'readonly-bare-gem-attachment' ? 'gem-attachment' : 'user-query-file-preview'));
        expect(win.CLF_DOM.matchesUserAttachments(uq, [fileName])).toBe(true);
      } else {
        expect(ok).toBe(false);
        expect(win.CLF_DOM.uploadFailureReason()).toBe('tile-timeout:paste:t=1:nm=0:b=0:s=1');
      }
    } finally { win.__CLF_CONTENT_RECORDER__?.stop(); }
  });

async function startParallelPureReadBatchFixture(options: {
  blocks: Array<{ surface: string; name: string; arguments?: Record<string, unknown> }>;
  catalog?: Array<{ surface: string; name: string }>;
  role?: 'prime' | 'worker';
  mcpReply: (message: any, index: number) => any;
  activityData?: Record<string, unknown>;
  barrierReply?: (message: any) => any;
}) {
  let callIndex = 0;
  const catalog = options.catalog ?? Array.from(
    new Map(options.blocks.map(b => [`${b.surface}:${b.name}`, { surface: b.surface, name: b.name }])).values()
  );
  const fixture = startContentPage('/app/' + CONVERSATION,
    '<user-query><div class="query-text">Run tool batch.</div></user-query>' +
    '<input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>' +
    '<button class="send-button" data-testid="send-button" aria-label="Send"></button></input-area-v2>', {
      toolCatalog: () => ({
        ok: true,
        status: 200,
        data: { tools: catalog.map(entry => ({ surface: entry.surface, tool: { name: entry.name, inputSchema: { type: 'object' } } })) }
      }),
      mcpReply: (message: any) => options.mcpReply(message, callIndex++),
      activityData: options.activityData,
      barrierReply: options.barrierReply,
      resultIntent: async () => ({ ok: true, authorized: true })
    });
  const { win } = fixture;
  win.TextEncoder = TextEncoder;
  if (!win.crypto.subtle) Object.defineProperty(win.crypto, 'subtle', { configurable: true, value: webcrypto.subtle });
  const doc = win.document;
  const host = doc.querySelector('input-area-v2')!;
  const editor = doc.querySelector('.ql-editor')!;
  let sentText = '';
  let sends = 0;
  host.querySelector('.send-button')!.addEventListener('click', () => {
    sends++;
    sentText = editor.textContent || '';
    win.setTimeout(() => {
      const user = doc.createElement('user-query');
      const query = doc.createElement('div');
      query.className = 'query-text';
      query.textContent = sentText;
      user.append(query);
      doc.querySelector('main')!.append(user);
      editor.textContent = '';
      editor.innerText = '';
      editor.dispatchEvent(new win.InputEvent('input', { bubbles: true }));
    }, 0);
  });
  await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
  fixture.hook().observe();
  const priorUser = win.CLF_DOM.messages().find((row: any) => row.role === 'user');
  if (options.role === 'worker') {
    expect(fixture.hook().armGeminiNativeMcpTurnForTest(CONVERSATION, 'aa11223344556677', priorUser.id)).toBe(true);
  } else {
    expect(fixture.hook().armGeminiPrimeMcpTurnForTest(CONVERSATION, INPUT_ID, priorUser.id)).toBe(true);
  }
  const assistant = doc.createElement('model-response');
  const message = doc.createElement('message-content');
  for (const block of options.blocks) {
    const pre = doc.createElement('pre');
    const code = doc.createElement('code');
    code.className = 'language-json';
    code.textContent = JSON.stringify({ cos_mcp: true, surface: block.surface, name: block.name, arguments: block.arguments ?? {} });
    pre.append(code);
    message.append(pre);
  }
  assistant.append(message);
  doc.querySelector('main')!.append(assistant);
  fixture.hook().observe();
  return { fixture, sends: () => sends, text: () => sentText, stop: () => win.__CLF_CONTENT_RECORDER__?.stop() };
}

const parallelOkReply = (text: string) => ({ ok: true, status: 200, data: { ok: true, content: [{ type: 'text', text }] } });

it('binds a suspended Prime worker wait to the ordered Gemini transcript without another Send', async () => {
  const run = await startParallelPureReadBatchFixture({
    blocks: [{ surface: 'core', name: 'agents', arguments: { action: 'wait', mode: 'all_terminal' } }],
    mcpReply: () => ({ ok: true, status: 202, data: { suspended: true, barrierId: 'wait-proof' } })
  });
  await vi.waitFor(() => expect(run.fixture.bridgeCalls).toHaveLength(1), { timeout: 3000 });
  const rows = run.fixture.win.CLF_DOM.messages();
  const transcript = JSON.stringify(rows.map((r: any) => [r.role, r.text]));
  expect(run.fixture.bridgeCalls[0]).toMatchObject({
    transcriptSha256: createHash('sha256').update(transcript).digest('hex'),
    sourceAssistantTurn: { messageId: rows.at(-1).id }
  });
  expect(run.sends()).toBe(0);
  run.stop();
});

it.each(['wake', 'poll'] as const)('delivers the completed native agents wait through the regular activity %s after suspension', async (path) => {
  const data: Record<string, any> = {};
  const payload = '```cos-mcp-result\n{"ok":true,"result":"worker done"}\n```';
  const run = await startParallelPureReadBatchFixture({
    blocks: [{ surface: 'core', name: 'agents', arguments: { action: 'wait', mode: 'all_terminal' } }],
    mcpReply: () => ({ ok: true, status: 202, data: { suspended: true, barrierId: 'wait-proof' } }),
    activityData: data,
    barrierReply: message => {
      if (message.type === 'mcp_barrier_delivery_ack') {
        delete data.pendingMcpBarrier;
        return { ok: true, status: 200, data: { ok: true, phase: 'completed', consumedMessages: 1 } };
      }
      return { ok: true, status: 200, data: { ...data.pendingMcpBarrier, ok: true,
        result: { ok: true }, authorized: true, canonicalDeliveryText: payload } };
    }
  });
  try {
    await vi.waitFor(() => expect(run.fixture.bridgeCalls).toHaveLength(1), { timeout: 3000 });
    expect(run.sends()).toBe(0);
    run.fixture.hook().setActivityWakeForTest(true);
    const call = run.fixture.bridgeCalls[0];
    const before = run.fixture.sent.filter(m => m.type === 'activity').length;
    data.pendingMcpBarrier = { barrierId: 'wait-proof', agentCommandId: INPUT_ID,
      phase: 'result_ready', sourceAssistantTurn: call.sourceAssistantTurn };
    if (path === 'wake') {
      expect(await run.fixture.runtime({ type: 'clf-activity-wake', conversationId: CONVERSATION })).toEqual({ ok: true });
    }
    await vi.waitFor(() => expect(data.pendingMcpBarrier).toBeUndefined(), { timeout: 12000 });
    expect(run.fixture.sent.filter(m => m.type === 'activity').length).toBeGreaterThan(before);
    const calls = run.fixture.sent.filter(m => m.type.startsWith('mcp_barrier_'));
    expect(calls.map(m => m.type)).toEqual(['mcp_barrier_claim', 'mcp_barrier_delivery_intent', 'mcp_barrier_delivery_ack']);
    expect(calls.at(-1)).toMatchObject({ clicked: true, sent: true,
      observedPayloadSha256: createHash('sha256').update(payload).digest('hex') });
    expect(run.sends()).toBe(1);
    expect(run.text()).toBe(payload);
    expect(run.fixture.bridgeCalls).toHaveLength(1);
  } finally { run.stop(); }
}, 16_000);

it('dispatches 4 contiguous Prime core pure reads concurrently and preserves strict fence order on out-of-order resolution', async () => {
  const resolvers: Array<() => void> = [];
  const run = await startParallelPureReadBatchFixture({
    blocks: [
      { surface: 'core', name: 'read', arguments: { paths: ['a.ts'] } },
      { surface: 'core', name: 'find', arguments: { query: 'foo' } },
      { surface: 'core', name: 'read', arguments: { paths: ['c.ts'] } },
      { surface: 'core', name: 'read', arguments: { paths: ['d.ts'] } }
    ],
    mcpReply: (_msg, idx) => new Promise(resolve => {
      resolvers[idx] = () => resolve(parallelOkReply(`OUT_${idx}`));
    })
  });
  try {
    await vi.waitFor(() => expect(resolvers.filter(Boolean)).toHaveLength(4), { timeout: 5000 });
    resolvers[3]!();
    resolvers[1]!();
    resolvers[0]!();
    resolvers[2]!();
    await vi.waitFor(() => expect(run.sends()).toBe(1), { timeout: 5000 });
    const body = run.text();
    expect(body.indexOf('OUT_0')).toBeLessThan(body.indexOf('OUT_1'));
    expect(body.indexOf('OUT_1')).toBeLessThan(body.indexOf('OUT_2'));
    expect(body.indexOf('OUT_2')).toBeLessThan(body.indexOf('OUT_3'));
  } finally { run.stop(); }
});

it('splits 5 contiguous Prime pure reads into 4 concurrent then 1 trailing call', async () => {
  const resolvers: Array<() => void> = [];
  const run = await startParallelPureReadBatchFixture({
    blocks: Array.from({ length: 5 }, (_, i) => ({ surface: 'core', name: 'read', arguments: { paths: [`f${i}.ts`] } })),
    mcpReply: (_msg, idx) => new Promise(resolve => {
      resolvers[idx] = () => resolve(parallelOkReply(`FIVE_${idx}`));
    })
  });
  try {
    await vi.waitFor(() => expect(resolvers.filter(Boolean)).toHaveLength(4), { timeout: 5000 });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(resolvers[4]).toBeUndefined();
    for (let i = 0; i < 4; i++) resolvers[i]!();
    await vi.waitFor(() => expect(resolvers[4]).toBeDefined(), { timeout: 5000 });
    resolvers[4]!();
    await vi.waitFor(() => expect(run.sends()).toBe(1), { timeout: 5000 });
    expect(run.fixture.bridgeCalls).toHaveLength(5);
    expect(run.text()).toContain('FIVE_4');
  } finally { run.stop(); }
});

it('runs [read, read] concurrently, waits before apply_patch, then executes trailing read', async () => {
  const resolvers: Array<() => void> = [];
  const run = await startParallelPureReadBatchFixture({
    blocks: [
      { surface: 'core', name: 'read', arguments: { paths: ['r1.ts'] } },
      { surface: 'core', name: 'read', arguments: { paths: ['r2.ts'] } },
      { surface: 'core', name: 'apply_patch', arguments: { patch: 'diff' } },
      { surface: 'core', name: 'read', arguments: { paths: ['r3.ts'] } }
    ],
    mcpReply: (_msg, idx) => new Promise(resolve => {
      resolvers[idx] = () => resolve(parallelOkReply(`STEP_${idx}`));
    })
  });
  try {
    await vi.waitFor(() => expect(resolvers.filter(Boolean)).toHaveLength(2), { timeout: 5000 });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(resolvers[2]).toBeUndefined();
    resolvers[1]!();
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(resolvers[2]).toBeUndefined();
    resolvers[0]!();
    await vi.waitFor(() => expect(resolvers[2]).toBeDefined(), { timeout: 5000 });
    expect(resolvers[3]).toBeUndefined();
    resolvers[2]!();
    await vi.waitFor(() => expect(resolvers[3]).toBeDefined(), { timeout: 5000 });
    resolvers[3]!();
    await vi.waitFor(() => expect(run.sends()).toBe(1), { timeout: 5000 });
    const body = run.text();
    expect(body.indexOf('STEP_0')).toBeLessThan(body.indexOf('STEP_1'));
    expect(body.indexOf('STEP_1')).toBeLessThan(body.indexOf('STEP_2'));
    expect(body.indexOf('STEP_2')).toBeLessThan(body.indexOf('STEP_3'));
  } finally { run.stop(); }
});

it.each([
  ['core.exec', 'prime' as const, [{ surface: 'core', name: 'exec' }, { surface: 'core', name: 'read' }]],
  ['core.agents', 'prime' as const, [{ surface: 'core', name: 'agents' }, { surface: 'core', name: 'read' }]],
  ['desktop', 'prime' as const, [{ surface: 'desktop', name: 'browser_tabs' }, { surface: 'core', name: 'read' }]],
  ['plugins', 'prime' as const, [{ surface: 'plugins', name: 'lookup' }, { surface: 'core', name: 'read' }]],
  ['worker chat', 'worker' as const, [{ surface: 'core', name: 'read' }, { surface: 'core', name: 'read' }]]
])('keeps %s strictly sequential in Gemini MCP dispatch', async (_label, role, blocks) => {
  let inFlight = 0;
  let maxInFlight = 0;
  const resolvers: Array<() => void> = [];
  const run = await startParallelPureReadBatchFixture({
    role,
    blocks,
    mcpReply: (_msg, idx) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise(resolve => {
        resolvers[idx] = () => {
          inFlight--;
          resolve(parallelOkReply(`SEQ_${idx}`));
        };
      });
    }
  });
  try {
    await vi.waitFor(() => expect(resolvers[0]).toBeDefined(), { timeout: 5000 });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(resolvers[1]).toBeUndefined();
    resolvers[0]!();
    await vi.waitFor(() => expect(resolvers[1]).toBeDefined(), { timeout: 5000 });
    resolvers[1]!();
    await vi.waitFor(() => expect(run.sends()).toBe(1), { timeout: 5000 });
    expect(maxInFlight).toBe(1);
  } finally { run.stop(); }
});

it('preserves sibling 200 result on partial 503 failure inside a parallel batch and stops later blocks', async () => {
  const run = await startParallelPureReadBatchFixture({
    blocks: [
      { surface: 'core', name: 'read', arguments: { paths: ['fail.ts'] } },
      { surface: 'core', name: 'read', arguments: { paths: ['ok.ts'] } },
      { surface: 'core', name: 'apply_patch', arguments: { patch: 'must-not-run' } }
    ],
    mcpReply: (_msg, idx) => idx === 0
      ? Promise.resolve({ ok: false, status: 503, data: { error: 'call_outcome_unknown' } })
      : Promise.resolve(parallelOkReply('WORKER_INBOX_200'))
  });
  try {
    await vi.waitFor(() => expect(run.sends()).toBe(1), { timeout: 5000 });
    expect(run.fixture.bridgeCalls.map((call: any) => call.name)).toEqual(['read', 'read']);
    const body = run.text();
    expect(body).toContain('call_outcome_unknown');
    expect(body).toContain('WORKER_INBOX_200');
    expect(body.indexOf('call_outcome_unknown')).toBeLessThan(body.indexOf('WORKER_INBOX_200'));
  } finally { run.stop(); }
});
