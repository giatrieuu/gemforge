import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import katex from 'katex';
import { afterEach, expect, it, vi } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { flushDurable, initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import { flushRecorder, recordChatObservations, resetRecorderForTests, restoreRecordedConversation } from '../src/main/session/recorder.js';
import { appendEvent, createSession, flushSessions, getSession, initSessionStore, readActivityEvents, readEvents, resetSessionStoreForTests, unsetSessionRootForTests, upsertMessageEvent } from '../src/main/session/store.js';
import { closeGeminiContentPage, startContentPage } from './gemini-content-fixture.js';

// Screenshot-derived prose with real KaTeX htmlAndMathml output. This is a
// controlled reconstruction, not a capture of the live provider's HTML.
const conversation = '3952f0d0b2214b9d';
const turnId = 'g-rc8-fidelity-1';
const question = 'Compute 17 x 23 via worker.';
const result = '~~~cos-mcp-result\n{"ok":true,"result":"worker computed 391"}\n~~~';
const markers = 'WORKER_RESULT: 391\nPRIME_VERIFIED: YES\nGF_102_OK';
const tex1 = String.raw`17 \times 23 = 17 \times (20 + 3) = 340 + 51 = 391`;
const tex2 = '(20 - 3)(20 + 3) = 400 - 9 = 391';
const math = (tex: string, displayMode = false) => katex.renderToString(tex, { output: 'htmlAndMathml', displayMode });
const answerBody = '<p style="white-space: pre-line">' + markers + '</p><ul>' +
  '<li><strong>Báo cáo từ <code>worker-1</code> (<code>gpt-6-2</code>, <code>xhigh</code>):</strong> ' + math(tex1) + '.</li>' +
  '<li><strong>Kiểm chứng độc lập:</strong> ' + math(tex2) + ' (chính xác).</li></ul>';
const expected = markers + '\n\n- **Báo cáo từ `worker-1` (`gpt-6-2`, `xhigh`):** \\(' + tex1 + '\\).\n' +
  '- **Kiểm chứng độc lập:** \\(' + tex2 + '\\) (chính xác).';
const oldText = 'WORKER_RESULT: 391 PRIME_VERIFIED: YES GF_102_OK\n\n' +
  '- **Báo cáo từ `worker-1` (`gpt-6-2`, `xhigh`):** 17×23=17×(20+3)=340+51=391' + tex1 + '17×23=17×(20+3)=340+51=391.\n' +
  '- **Kiểm chứng độc lập:** (20−3)(20+3)=400−9=391' + tex2 + '(20−3)(20+3)=400−9=391 (chính xác).';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const user = (text: string) => '<user-query><div class="query-text">' + text + '</div></user-query>';
const assistant = (body: string) => '<model-response><message-content><div class="markdown">' +
  body + '</div></message-content><message-actions><button aria-label="Good response"></button><button aria-label="Copy"></button></message-actions></model-response>';
const history = () => user(question) + assistant('Wait for worker') + user(result.replace(/\s+/g, '')) + assistant(answerBody);
const open = (body = '', data: Record<string, unknown> = {}) => startContentPage('/app/' + conversation,
  '<div id="thread">' + body + '</div><input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea><button class="send-button" aria-label="Send"></button></input-area-v2>',
  { activityData: data, settleWake: () => new Promise(() => {}) });
const noReplay = (fixture: ReturnType<typeof open>) => {
  expect(fixture.events().filter(e => ['turn_start', 'turn_end', 'user_message'].includes(e.kind))).toHaveLength(0);
  expect(fixture.sent.some(m => m.type === 'mcp_bridge_call' || m.type.startsWith('mcp_barrier_'))).toBe(false);
};
afterEach(() => { closeGeminiContentPage(); vi.restoreAllMocks(); });

it('RC8: serializes each real KaTeX expression once with original TeX and keeps visible prose lines', () => {
  const fixture = open(assistant(answerBody));
  const text = fixture.win.CLF_DOM.messages().at(-1).text;
  expect(text).toBe(expected);
  expect(fixture.win.CLF_DOM.legacyAssistantHistoryText(fixture.win.document.querySelector('model-response'))).toBe(oldText);
});

it('RC8: preserves display math, intentional repetitions, visible breaks, and literal code', () => {
  const fixture = open(assistant('<p>A ' + math('x^2') + ' and ' + math('x^2') +
    '.</p>' + math(String.raw`\frac{1}{2}`, true) +
    '<p>One<br>Two</p><p style="white-space: pre-line"><span>Three</span>\n<span>Four</span></p>' +
    '<p style="white-space: normal">Normal\nwrap</p><pre><code>literal \\times\n  &lt;math&gt;</code></pre>'));
  expect(fixture.win.CLF_DOM.messages().at(-1).text).toBe(
    'A \\(x^2\\) and \\(x^2\\).\n\n\\[\\frac{1}{2}\\]\n\nOne\nTwo\n\nThree\nFour\n\nNormal wrap\n\n```\nliteral \\times\n  <math>\n```');
});

it('RC8: fallback without TeX annotation emits only one available presentation, not all layers', () => {
  const rendered = math('x+1').replace(/<annotation[^>]*>[\s\S]*?<\/annotation>/g, '');
  const fixture = open(assistant('<p>Value ' + rendered + '.</p>'));
  expect(fixture.win.CLF_DOM.messages().at(-1).text).toBe('Value x+1.');
});

it('RC8: RC7 historical missing-final recovery publishes the corrected full answer once without replay', async () => {
  const data = {
    activeTurnId: null, recordedTurnId: null, missingFinalTurnId: turnId,
    missingFinalQuestionId: 'q1', missingFinalQuestionDigest: hash(question),
    geminiTranscriptAnchors: [
      { role: 'user', digest: hash(question) },
      { role: 'user', digest: hash(result), renderDigest: hash(result.replace(/\s+/g, '')), resultForTurn: turnId, completedMissingFinal: true }
    ]
  };
  const fixture = open('', data);
  await vi.waitFor(() => expect(fixture.sent.some(m => m.type === 'activity')).toBe(true));
  await fixture.hook().pullActivity();
  let now = fixture.win.Date.now();
  fixture.win.Date.now = () => now;
  fixture.win.document.querySelector('#thread').innerHTML = history();
  for (let i = 0; i < 4; i++) {
    fixture.hook().observe();
    await new Promise(resolve => setTimeout(resolve, 40));
    await fixture.hook().flush();
    now += 4500;
  }
  expect(fixture.events().filter(e => e.kind === 'assistant_message' && e.final)).toMatchObject([
    { turnId, text: expected, final: true, missingFinalRecovery: { questionId: 'q1', questionDigest: hash(question), resultDigest: hash(result) } }
  ]);
  noReplay(fixture);
});

it('RC8: an open recorded Gemini turn publishes complete math and line breaks before its sole completed end', async () => {
  const fixture = open('', {
    activeTurnId: null, recordedTurnId: turnId, recordedQuestionId: 'q1',
    recordedQuestionDigest: hash(question), recordedQuestionRenderDigest: hash(question.replace(/\s+/g, '')),
    geminiTranscriptAnchors: [
      { role: 'user', digest: hash(question) },
      { role: 'user', digest: hash(result), renderDigest: hash(result.replace(/\s+/g, '')), resultForTurn: turnId }
    ]
  });
  await vi.waitFor(() => expect(fixture.sent.some(m => m.type === 'activity')).toBe(true));
  await fixture.hook().pullActivity();
  let now = fixture.win.Date.now();
  fixture.win.Date.now = () => now;
  fixture.win.document.querySelector('#thread').innerHTML = history();
  for (let i = 0; i < 4; i++) {
    fixture.hook().observe();
    await new Promise(resolve => setTimeout(resolve, 40));
    await fixture.hook().flush();
    now += 4500;
  }
  const events = fixture.events();
  expect(events.filter(e => e.kind === 'assistant_message' && e.final)).toMatchObject([{ turnId, text: expected, final: true }]);
  expect(events.filter(e => e.kind === 'turn_end')).toMatchObject([{ turnId, outcome: 'completed' }]);
  expect(events.findIndex(e => e.kind === 'assistant_message' && e.final)).toBeLessThan(events.findIndex(e => e.kind === 'turn_end'));
  expect(events.filter(e => e.kind === 'user_message' || e.kind === 'turn_start')).toHaveLength(0);
  expect(fixture.bridgeCalls).toHaveLength(0);
});

it('RC8: composes native DOM, recovery observation, durable recorder and real desktop Markdown renderer, then reopens without replay', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gf-rc8-fidelity-'));
  try {
    initConfigPath(dir); initSessionStore(dir); initDurableStore(dir);
    await saveConfig(defaultConfig());
    const session = await createSession({ conversationId: conversation, provider: 'gemini' });
    const qid = 'gemini-rc8-question';
    await upsertMessageEvent(session.id, {
      kind: 'user_message', source: 'extension', time: 1001, messageId: qid,
      message: { text: question, chars: question.length, truncated: false }
    });
    await appendEvent(session.id, { kind: 'turn_start', source: 'extension', time: 1002, turnId });
    await upsertMessageEvent(session.id, {
      kind: 'user_message', source: 'extension', time: 1003, messageId: 'gemini-rc8-receipt', mcpResult: true,
      message: { text: result, chars: result.length, truncated: false }
    });
    await appendEvent(session.id, { kind: 'turn_end', source: 'extension', time: 1004, turnId, outcome: 'completed' });
    await flushSessions(); resetSessionStoreForTests();
    const activity = await readActivityEvents(session.id, 0);
    expect(activity.missingFinalTurn).toMatchObject({ turnId, questionId: qid });
    const fixture = open('', {
      activeTurnId: null, recordedTurnId: null, missingFinalTurnId: turnId,
      missingFinalQuestionId: qid, missingFinalQuestionDigest: hash(question),
      geminiTranscriptAnchors: activity.geminiTranscriptAnchors
    });
    await vi.waitFor(() => expect(fixture.sent.some(m => m.type === 'activity')).toBe(true));
    await fixture.hook().pullActivity();
    let now = fixture.win.Date.now();
    fixture.win.Date.now = () => now;
    fixture.win.document.querySelector('#thread').innerHTML = history();
    for (let i = 0; i < 4; i++) {
      fixture.hook().observe();
      await new Promise(resolve => setTimeout(resolve, 40));
      await fixture.hook().flush();
      now += 4500;
    }
    noReplay(fixture);
    const observations = fixture.events();
    expect(observations.filter(e => e.kind === 'assistant_message' && e.final)).toMatchObject([{ turnId, text: expected, final: true }]);
    await restoreRecordedConversation(conversation, Date.now());
    await recordChatObservations(conversation, observations, 'prime', 'gemini');
    await flushRecorder(); await flushSessions();
    fixture.close();
    resetSessionStoreForTests();
    const events = await readEvents(session.id);
    const finals = events.filter(e => e.kind === 'assistant_message' && e.final);
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ turnId, final: true, message: { text: expected, chars: expected.length, truncated: false } });
    expect(events.filter(e => e.kind === 'turn_end')).toMatchObject([{ turnId, outcome: 'completed' }]);
    expect(await getSession(session.id)).toMatchObject({ activeTurnId: null, lastTurnOutcome: 'completed' });
    const afterActivity = await readActivityEvents(session.id, 0);
    expect(afterActivity.missingFinalTurn).toBeUndefined();
    const reopened = open(history(), { geminiTranscriptAnchors: afterActivity.geminiTranscriptAnchors });
    await vi.waitFor(() => expect(reopened.sent.some(m => m.type === 'activity')).toBe(true));
    await reopened.hook().pullActivity();
    await vi.waitFor(async () => expect(await reopened.hook().refreshFiber()).toBe(true));
    reopened.hook().observe(); await reopened.hook().flush();
    expect(reopened.events().filter(e => e.kind === 'assistant_message')).toHaveLength(0);
    noReplay(reopened);
    // Render the exact persisted text, not a separately hand-written answer.
    const { JSDOM } = await import('jsdom');
    const desktop = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://local.test/' });
    try {
      Object.defineProperty(desktop.window, 'api', { value: {}, configurable: true });
      for (const name of ['window', 'document', 'HTMLElement', 'Element', 'Node'] as const) {
        vi.stubGlobal(name, name === 'window' ? desktop.window : desktop.window[name]);
      }
      const { renderedMarkdown } = await import('../src/renderer/chat.js');
      const saved = finals[0];
      if (saved?.kind !== 'assistant_message') throw new Error('Expected canonical assistant final');
      const rendered = renderedMarkdown(saved.message.text);
      expect(rendered.querySelectorAll('p:first-child br')).toHaveLength(2);
      expect(rendered.querySelectorAll('.math-inline .katex-html')).toHaveLength(2);
      expect(rendered.querySelectorAll('.is-source')).toHaveLength(0);
      expect([...rendered.querySelectorAll('annotation[encoding="application/x-tex"]')].map(node => node.textContent)).toEqual([tex1, tex2]);
      expect(rendered.querySelectorAll('li')).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals(); desktop.window.close();
    }
  } finally {
    closeGeminiContentPage();
    await flushRecorder().catch(() => undefined);
    await flushSessions().catch(() => undefined);
    await flushDurable().catch(() => undefined);
    resetRecorderForTests(); resetSessionStoreForTests(); resetDurableForTests(); unsetSessionRootForTests();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it('RC8: a previously persisted RC7 math answer remains an exact historical alias, not a new final', async () => {
  const data = { geminiTranscriptAnchors: [
    { role: 'user', digest: hash(question) },
    { role: 'user', digest: hash(result), renderDigest: hash(result.replace(/\s+/g, '')) },
    { role: 'assistant', digest: hash(oldText) }
  ] };
  const fixture = open(history(), data);
  await vi.waitFor(() => expect(fixture.sent.some(m => m.type === 'activity')).toBe(true));
  await fixture.hook().pullActivity();
  await vi.waitFor(async () => expect(await fixture.hook().refreshFiber()).toBe(true));
  fixture.hook().observe(); await fixture.hook().flush();
  expect(fixture.events().filter(e => e.kind === 'assistant_message')).toHaveLength(0);
  noReplay(fixture);
});

it('RC8: retries historical math alias proof when only the redundant KaTeX layer hydrates', async () => {
  const data = { geminiTranscriptAnchors: [
    { role: 'user', digest: hash(question) },
    { role: 'user', digest: hash(result), renderDigest: hash(result.replace(/\s+/g, '')) },
    { role: 'assistant', digest: hash(oldText) }
  ] };
  const fixture = open(history(), data);
  const thread = fixture.win.document.querySelector('#thread');
  const visualLayers = [...thread.querySelectorAll('.katex-html')].map((el: any) => ({ el, parent: el.parentElement }));
  for (const { el } of visualLayers) el.remove();
  expect(fixture.win.CLF_DOM.legacyAssistantHistoryText(thread.querySelector('model-response:last-child'))).not.toBe(oldText);
  await vi.waitFor(() => expect(fixture.sent.some(m => m.type === 'activity')).toBe(true));
  await fixture.hook().pullActivity();
  expect(fixture.win.CLF_DOM.messages().at(-1).text).toBe(expected);
  await fixture.hook().refreshFiber();
  await new Promise(resolve => setTimeout(resolve, 40));
  await fixture.hook().refreshFiber();
  fixture.hook().observe(); await fixture.hook().flush();
  expect(fixture.events().filter(e => e.kind === 'assistant_message')).toHaveLength(0);
  // The new canonical string and row identity remain unchanged, but RC7's
  // former (redundant) serialization has now become a complete digest match.
  for (const { el, parent } of visualLayers) parent.append(el);
  expect(fixture.win.CLF_DOM.messages().at(-1).text).toBe(expected);
  await vi.waitFor(async () => expect(await fixture.hook().refreshFiber()).toBe(true), { timeout: 900 });
  fixture.hook().observe(); await fixture.hook().flush();
  expect(fixture.events().filter(e => e.kind === 'assistant_message')).toHaveLength(0);
  noReplay(fixture);
});
