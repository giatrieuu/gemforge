import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { closeGeminiContentPage, startContentPage } from './gemini-content-fixture.js';

const conversation = '3952f0d0b2214b9d';
const turnId = 'g-rc7-publication-1';
const question = 'Compute 17 x 23 via the worker.';
const result = '```cos-mcp-result\n{"ok":true,"result":"worker computed 391"}\n```';
const finalText = 'WORKER_RESULT: 391\nPRIME_VERIFIED: YES\nGF_102_OK';
const hash = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const actions = '<message-actions><button aria-label="Good response"></button><button aria-label="Copy"></button></message-actions>';
const user = (text: string) => `<user-query><div class="query-text">${text}</div></user-query>`;
const history = (text: string) => user(question) +
  '<model-response><message-content>Wait for worker</message-content></model-response>' +
  user(result.replace(/\s+/g, '')) +
  `<model-response><message-content><div class="markdown"><p>${text.replace(/\n/g, '<br>')}</p></div></message-content>${actions}</model-response>`;
const proof = () => ({
  activeTurnId: null, recordedTurnId: null, missingFinalTurnId: turnId,
  missingFinalQuestionId: 'q1', missingFinalQuestionDigest: hash(question),
  geminiTranscriptAnchors: [
    { role: 'user', digest: hash(question) },
    { role: 'user', digest: hash(result), renderDigest: hash(result.replace(/\s+/g, '')), resultForTurn: turnId, completedMissingFinal: true }
  ]
});
const open = (data: Record<string, any>, markup = '') => startContentPage(`/app/${conversation}`,
  `<div id="thread">${markup}</div><input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea><button aria-label="Send"></button></input-area-v2>`,
  { activityData: data, settleWake: () => new Promise(() => {}) });
const tick = async (fixture: ReturnType<typeof open>) => {
  fixture.hook().observe();
  await new Promise(resolve => setTimeout(resolve, 40));
  fixture.hook().observe();
  await fixture.hook().flush();
};
const finals = (fixture: ReturnType<typeof open>) => fixture.events().filter(e => e.kind === 'assistant_message' && e.final === true);
const noReplay = (fixture: ReturnType<typeof open>) => {
  expect(fixture.events().filter(e => ['turn_start', 'turn_end', 'user_message'].includes(e.kind))).toHaveLength(0);
  expect(fixture.sent.some(m => m.type === 'mcp_bridge_call' || m.type.startsWith('mcp_barrier_'))).toBe(false);
};
afterEach(() => { closeGeminiContentPage(); vi.restoreAllMocks(); });

it('completed missing final waits for unchanged text, then recovers the full answer once', async () => {
  const data = proof();
  const fixture = open(data);
  try {
    await vi.waitFor(() => expect(fixture.sent.some(m => m.type === 'activity')).toBe(true));
    await fixture.hook().pullActivity();
    let now = fixture.win.Date.now();
    fixture.win.Date.now = () => now;
    const thread = fixture.win.document.querySelector('#thread');
    thread.innerHTML = history('WORKER_RESULT: 391');
    expect(fixture.win.CLF_DOM.geminiResponseSettled(thread.querySelectorAll('model-response')[1])).toBe(true);
    await tick(fixture);
    expect(finals(fixture), 'a first action bar and partial text are not stable final proof').toHaveLength(0);
    thread.querySelectorAll('model-response message-content')[1].innerHTML = `<div class="markdown"><p>${finalText.replace(/\n/g, '<br>')}</p></div>`;
    await tick(fixture);
    expect(finals(fixture)).toHaveLength(0);
    for (let i = 0; i < 3; i++) { now += 4500; await tick(fixture); }
    expect(finals(fixture)).toMatchObject([{ turnId, text: finalText, final: true }]);
    noReplay(fixture);
  } finally { fixture.close(); }
});

it('completed missing final fails closed after proof is revoked on a delta before DOM hydration', async () => {
  const data: Record<string, any> = proof();
  const fixture = open(data);
  try {
    await vi.waitFor(() => expect(fixture.sent.some(m => m.type === 'activity')).toBe(true));
    await fixture.hook().pullActivity();
    delete data.missingFinalTurnId; delete data.missingFinalQuestionId; delete data.missingFinalQuestionDigest;
    delete data.geminiTranscriptAnchors;
    await fixture.hook().pullActivity();
    fixture.win.document.querySelector('#thread').innerHTML = history(finalText);
    let now = fixture.win.Date.now();
    fixture.win.Date.now = () => now;
    for (let i = 0; i < 3; i++) { now += 4500; await tick(fixture); }
    expect(finals(fixture)).toHaveLength(0);
    noReplay(fixture);
  } finally { fixture.close(); }
});

it('completed missing final cannot be published twice after a native remount and stale missing-final feed', async () => {
  const data = proof();
  const fixture = open(data);
  try {
    await vi.waitFor(() => expect(fixture.sent.some(m => m.type === 'activity')).toBe(true));
    await fixture.hook().pullActivity();
    let now = fixture.win.Date.now();
    fixture.win.Date.now = () => now;
    const thread = fixture.win.document.querySelector('#thread');
    thread.innerHTML = history(finalText);
    for (let i = 0; i < 3; i++) { now += 4500; await tick(fixture); }
    expect(finals(fixture)).toMatchObject([{ turnId, text: finalText, final: true }]);
    const firstId = finals(fixture)[0].messageId;
    // The background accepted the observation, but Main may still advertise the
    // old missing-final proof until that observation reaches its durable journal.
    const original = thread.querySelectorAll('model-response')[1];
    const replacement = fixture.win.document.createElement('model-response');
    replacement.innerHTML = original.innerHTML;
    original.replaceWith(replacement);
    await tick(fixture);
    await fixture.hook().pullActivity();
    expect(fixture.win.CLF_DOM.messages().at(-1).id).not.toBe(firstId);
    for (let i = 0; i < 3; i++) { now += 4500; await tick(fixture); }
    expect(finals(fixture), 'stale missing-final proof must not grant publication to a new DOM identity').toHaveLength(1);
    noReplay(fixture);
  } finally { fixture.close(); }
});
