import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { flushDurable, initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import {
  flushRecorder,
  recordChatObservations,
  resetRecorderForTests,
  restoreRecordedConversation
} from '../src/main/session/recorder.js';
import {
  appendEvent,
  createSession,
  flushSessions,
  getSession,
  initSessionStore,
  readActivityEvents,
  readCompletedFinal,
  readEvents,
  resetSessionStoreForTests,
  unsetSessionRootForTests,
  upsertMessageEvent
} from '../src/main/session/store.js';
import { geminiTimelineEchoes } from '../src/shared/gemini-timeline.js';
import { closeGeminiContentPage, startContentPage } from './gemini-content-fixture.js';

const CONVERSATION = '3952f0d0b2214b9d';
const INPUT_ID = '0df0ad81-22e5-451c-97f2-073f9766f36c';
const ACTION_BAR =
  '<message-actions><button aria-label="Good response"></button>' +
  '<button aria-label="Bad response"></button><button aria-label="Copy"></button></message-actions>';
const FINAL_TEXT = 'WORKER_RESULT: 391\nPRIME_VERIFIED: YES\nGF_102_OK';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const norm = (value: string) => value.replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').trim();
const compact = (value: string) => value.replace(/\s+/g, '');

const userRow = (text: string) => `<user-query><div class="query-text">${text}</div></user-query>`;
const assistantRow = (text: string, opts: { busy?: boolean; actions?: boolean } = {}) =>
  `<model-response><message-content${opts.busy ? ' aria-busy="true"' : ''}><div class="markdown"><p>${text.replace(/\n/g, '<br>')}</p></div></message-content>${opts.actions ? ACTION_BAR : ''}</model-response>`;

function makeSixRowTranscript(opts: { busyFinal?: boolean; busyEarlier?: boolean; actionsFinal?: boolean; finalText?: string } = {}) {
  const question = 'Compute 17 x 23 via worker and verify.';
  const r1 = '```cos-mcp-result\n{"surface":"core","name":"agents","ok":true,"result":"spawned worker-1"}\n```';
  const r2 = '```cos-mcp-result\n{"surface":"core","name":"agents","ok":true,"result":"worker-1 sleeping: 17 x 23 = 391"}\n```';
  const finalBody = opts.finalText ?? FINAL_TEXT;
  const html =
    userRow(question) +
    assistantRow('{"cos_mcp":true,"surface":"core","name":"agents","arguments":{"action":"spawn"}}', { busy: opts.busyEarlier }) +
    userRow(r1.replace(/\n/g, '')) +
    assistantRow('{"cos_mcp":true,"surface":"core","name":"agents","arguments":{"action":"wait"}}', { busy: opts.busyEarlier }) +
    userRow(r2.replace(/\n/g, '')) +
    assistantRow(finalBody, { busy: opts.busyFinal, actions: opts.actionsFinal !== false });
  return { question, r1, r2, finalBody, html };
}

function makeOpenTurnActivity(turnId: string, t: ReturnType<typeof makeSixRowTranscript>, opts: { expired?: boolean } = {}) {
  return {
    activeTurnId: opts.expired ? null : turnId,
    recordedTurnId: turnId,
    recordedQuestionId: 'orig-q-1',
    recordedQuestionDigest: sha256(norm(t.question)),
    recordedQuestionRenderDigest: sha256(compact(t.question)),
    geminiTranscriptAnchors: [
      { role: 'user', digest: sha256('app confirmed ' + t.question), renderDigest: sha256(compact('app confirmed ' + t.question)) },
      { role: 'user', digest: sha256(norm(t.question)) },
      { role: 'user', digest: sha256(norm(t.r1)), renderDigest: sha256(compact(t.r1)) },
      { role: 'user', digest: sha256(norm(t.r2)), renderDigest: sha256(compact(t.r2)), resultForTurn: turnId }
    ]
  };
}

let tmpDir = '';

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gf-rc7-recovery-'));
  initConfigPath(tmpDir);
  initSessionStore(tmpDir);
  initDurableStore(tmpDir);
  await saveConfig(defaultConfig());
});

afterEach(async () => {
  closeGeminiContentPage();
  vi.restoreAllMocks();
  await flushRecorder().catch(() => undefined);
  await flushSessions().catch(() => undefined);
  await flushDurable().catch(() => undefined);
  resetRecorderForTests();
  resetSessionStoreForTests();
  resetDurableForTests();
  unsetSessionRootForTests();
  if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
});

describe('GemForge 1.0.2 RC7 — Final Answer Recovery', () => {
  it('RC7-1/2/3: reproduces RC6 F5 transient-busy hydration deadlock on expired activeTurnId and publishes final BEFORE turn_end in same batch', async () => {
    const turnId = 'g-rc7-live-0-1';
    const t = makeSixRowTranscript({ busyFinal: true, actionsFinal: false });
    const data = makeOpenTurnActivity(turnId, t, { expired: true });

    const fixture = startContentPage(`/app/${CONVERSATION}`,
      '<div id="thread"></div><input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>' +
      '<button class="send-button" aria-label="Send"></button></input-area-v2>',
      { activityData: data, settleWake: () => new Promise(() => {}) });

    try {
      await vi.waitFor(() => expect(fixture.sent.some(m => m.type === 'activity')).toBe(true));
      await fixture.hook().pullActivity();
      let now = fixture.win.Date.now();
      fixture.win.Date.now = () => now;

      // Step A: Angular hydrates all 6 rows while transient aria-busy="true" (no action bar yet)
      // makes CLF_DOM.generating() === true. This is the exact RC6 failure trigger at 16:11:41.589Z.
      fixture.win.document.querySelector('#thread')!.innerHTML = t.html;
      expect(fixture.win.CLF_DOM.generating()).toBe(true);
      fixture.hook().observe();
      // Let async SHA-256 hashing finish while DOM still looks busy.
      await new Promise(resolve => setTimeout(resolve, 40));
      fixture.hook().observe();

      // Step B: Angular drops transient aria-busy and mounts message-actions WITHOUT changing the 6 row texts.
      const lastResponse = fixture.win.document.querySelectorAll('model-response')[2]!;
      lastResponse.querySelector('message-content')!.removeAttribute('aria-busy');
      lastResponse.insertAdjacentHTML('beforeend', ACTION_BAR);
      expect(fixture.win.CLF_DOM.generating()).toBe(false);
      expect(fixture.win.CLF_DOM.geminiResponseSettled(lastResponse)).toBe(true);

      // Drive ONLY observe() + flush() (just like real Chrome — NO manual refreshFiber() cheat!).
      for (let i = 0; i < 4; i++) {
        fixture.hook().observe();
        await new Promise(resolve => setTimeout(resolve, 35));
        await fixture.hook().flush();
        now += 4500;
      }

      const events = fixture.events();
      const finals = events.filter((e: any) => e.kind === 'assistant_message' && e.final === true);
      const ends = events.filter((e: any) => e.kind === 'turn_end');

      expect(finals).toHaveLength(1);
      expect(finals[0]).toMatchObject({ turnId, final: true, state: 'final', text: FINAL_TEXT });
      expect(ends).toHaveLength(1);
      expect(ends[0]).toMatchObject({ turnId, outcome: 'completed' });

      // Final assistant_message MUST precede turn_end in the emitted event stream!
      const finalIdx = events.findIndex((e: any) => e.kind === 'assistant_message' && e.final === true);
      const endIdx = events.findIndex((e: any) => e.kind === 'turn_end');
      expect(finalIdx).toBeGreaterThanOrEqual(0);
      expect(finalIdx).toBeLessThan(endIdx);

      // Must NOT duplicate user messages or replay MCP/workers.
      expect(events.filter((e: any) => e.kind === 'user_message')).toHaveLength(0);
      expect(fixture.sent.some(m => m.type === 'mcp_bridge_call' || m.type.startsWith('mcp_barrier_'))).toBe(false);
    } finally {
      fixture.win.__CLF_CONTENT_RECORDER__?.stop();
    }
  });

  it('RC7-4/7: Angular remount replaces final model-response node mid-quiet-window and right before finish without losing ownership or final', async () => {
    const turnId = 'g-rc7-remount-0-1';
    const t = makeSixRowTranscript({ actionsFinal: true });
    const data = makeOpenTurnActivity(turnId, t, { expired: true });

    const fixture = startContentPage(`/app/${CONVERSATION}`,
      `<div id="thread">${t.html}</div><input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>` +
      '<button class="send-button" aria-label="Send"></button></input-area-v2>',
      { activityData: data, settleWake: () => new Promise(() => {}) });

    try {
      await vi.waitFor(() => expect(fixture.sent.some(m => m.type === 'activity')).toBe(true));
      await fixture.hook().pullActivity();
      let now = fixture.win.Date.now();
      fixture.win.Date.now = () => now;

      // Start quiet window on original final node.
      fixture.hook().observe();
      await new Promise(resolve => setTimeout(resolve, 30));
      now += 1500;

      // Angular tears down and remounts the final <model-response> with a brand-new DOM node (same valid content).
      const thread = fixture.win.document.querySelector('#thread')!;
      const oldFinal = thread.querySelectorAll('model-response')[2]!;
      oldFinal.remove();
      // One intermediate tick where final is momentarily absent during remount.
      fixture.hook().observe();
      await new Promise(resolve => setTimeout(resolve, 25));

      // Fresh replacement DOM node mounts with valid final text + action bar.
      thread.insertAdjacentHTML('beforeend', assistantRow(FINAL_TEXT, { actions: true }));

      for (let i = 0; i < 4; i++) {
        fixture.hook().observe();
        await new Promise(resolve => setTimeout(resolve, 35));
        await fixture.hook().flush();
        now += 4500;
      }

      const events = fixture.events();
      const finals = events.filter((e: any) => e.kind === 'assistant_message' && e.final === true);
      const ends = events.filter((e: any) => e.kind === 'turn_end');
      expect(finals).toHaveLength(1);
      expect(finals[0]).toMatchObject({ turnId, text: FINAL_TEXT, final: true });
      expect(ends).toHaveLength(1);
      expect(ends[0]).toMatchObject({ turnId, outcome: 'completed' });
      const finalIdx = events.findIndex((e: any) => e.kind === 'assistant_message' && e.final === true);
      const endIdx = events.findIndex((e: any) => e.kind === 'turn_end');
      expect(finalIdx).toBeGreaterThanOrEqual(0);
      expect(finalIdx).toBeLessThan(endIdx);
      expect(events.filter((e: any) => e.kind === 'user_message')).toHaveLength(0);
    } finally {
      fixture.win.__CLF_CONTENT_RECORDER__?.stop();
    }
  });

  it('RC7-5: partial step-by-step DOM hydration (0 -> 4 -> 6 empty -> 6 settled) waits cleanly and publishes final once', async () => {
    const turnId = 'g-rc7-partial-0-1';
    const t = makeSixRowTranscript({ actionsFinal: true });
    const data = makeOpenTurnActivity(turnId, t, { expired: true });

    const fixture = startContentPage(`/app/${CONVERSATION}`,
      '<div id="thread"></div><input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>' +
      '<button class="send-button" aria-label="Send"></button></input-area-v2>',
      { activityData: data, settleWake: () => new Promise(() => {}) });

    try {
      await vi.waitFor(() => expect(fixture.sent.some(m => m.type === 'activity')).toBe(true));
      await fixture.hook().pullActivity();
      let now = fixture.win.Date.now();
      fixture.win.Date.now = () => now;
      const thread = fixture.win.document.querySelector('#thread')!;

      // Stage 1: only first 4 rows hydrated.
      thread.innerHTML =
        userRow(t.question) +
        assistantRow('spawn') +
        userRow(t.r1.replace(/\n/g, '')) +
        assistantRow('wait');
      fixture.hook().observe();
      await new Promise(resolve => setTimeout(resolve, 30));
      now += 4500;
      fixture.hook().observe();
      await fixture.hook().flush();
      expect(fixture.events().filter((e: any) => e.kind === 'turn_end')).toHaveLength(0);

      // Stage 2: row 4 (last MCP result) + empty row 5 hydrated.
      thread.insertAdjacentHTML('beforeend', userRow(t.r2.replace(/\n/g, '')) + '<model-response><message-content></message-content></model-response>');
      fixture.hook().observe();
      await new Promise(resolve => setTimeout(resolve, 30));
      now += 4500;
      fixture.hook().observe();
      await fixture.hook().flush();
      expect(fixture.events().filter((e: any) => e.kind === 'turn_end')).toHaveLength(0);

      // Stage 3: row 5 populates final text + action bar.
      const finalResp = thread.querySelectorAll('model-response')[2]!;
      finalResp.innerHTML = `<message-content><div class="markdown"><p>${FINAL_TEXT.replace(/\n/g, '<br>')}</p></div></message-content>${ACTION_BAR}`;
      for (let i = 0; i < 3; i++) {
        fixture.hook().observe();
        await new Promise(resolve => setTimeout(resolve, 35));
        await fixture.hook().flush();
        now += 4500;
      }

      const events = fixture.events();
      expect(events.filter((e: any) => e.kind === 'assistant_message' && e.final === true)).toMatchObject([
        { turnId, text: FINAL_TEXT, final: true }
      ]);
      expect(events.filter((e: any) => e.kind === 'turn_end')).toMatchObject([
        { turnId, outcome: 'completed' }
      ]);
      const finalIdx = events.findIndex((e: any) => e.kind === 'assistant_message' && e.final === true);
      const endIdx = events.findIndex((e: any) => e.kind === 'turn_end');
      expect(finalIdx).toBeGreaterThanOrEqual(0);
      expect(finalIdx).toBeLessThan(endIdx);
      expect(events.filter((e: any) => e.kind === 'user_message')).toHaveLength(0);
    } finally {
      fixture.win.__CLF_CONTENT_RECORDER__?.stop();
    }
  });

  it('RC7-6/8/9/12/15: store + recorder safely identify and recover completed Gemini turn missing final, reject stopped/follow-up/literal cos-mcp-result, and stay idempotent across reloads', async () => {
    const turnId = 'g-8c6slz1h3joys-0-1';
    const t = makeSixRowTranscript({ actionsFinal: true });
    const session = await createSession({ conversationId: CONVERSATION, provider: 'gemini', title: 'GF_102_NATIVE_TEST' });

    // Replicate exact durable state of historical session 0df0ad81 (turn_end completed at seq 9, ZERO assistant_message!).
    await upsertMessageEvent(session.id, {
      kind: 'user_message', source: 'app', time: 1000, messageId: 'gemini-app-q', inputId: INPUT_ID, inputDelivery: 'confirmed',
      authoredText: t.question, message: { text: 'app confirmed ' + t.question, chars: ('app confirmed ' + t.question).length, truncated: false }
    });
    await upsertMessageEvent(session.id, {
      kind: 'user_message', source: 'extension', time: 1001, messageId: 'gemini-q-1',
      message: { text: t.question, chars: t.question.length, truncated: false }
    });
    await appendEvent(session.id, { kind: 'turn_start', source: 'extension', time: 1002, turnId });
    await upsertMessageEvent(session.id, {
      kind: 'user_message', source: 'extension', time: 1003, messageId: 'gemini-res-1', mcpResult: true,
      message: { text: t.r1, chars: t.r1.length, truncated: false }
    });
    await upsertMessageEvent(session.id, {
      kind: 'user_message', source: 'extension', time: 1004, messageId: 'gemini-res-2', mcpResult: true,
      message: { text: t.r2, chars: t.r2.length, truncated: false }
    });
    await appendEvent(session.id, { kind: 'turn_end', source: 'extension', time: 1005, turnId, outcome: 'completed' });
    await flushSessions();
    resetSessionStoreForTests();

    // 1. Store identifies the completed turn missing its final after authenticated mcpResult.
    const activity = await readActivityEvents(session.id, 0);
    expect(activity.missingFinalTurn).toMatchObject({ turnId, questionId: 'gemini-q-1' });
    expect(activity.geminiTranscriptAnchors?.at(-1)).toMatchObject({
      role: 'user',
      resultForTurn: turnId,
      completedMissingFinal: true
    });

    // 2. Content script recovers EXACTLY ONE final assistant_message WITHOUT emitting turn_end / turn_start / user_message / MCP!
    const completedActivityData = {
      activeTurnId: null,
      recordedTurnId: null,
      missingFinalTurnId: turnId,
      missingFinalQuestionId: 'gemini-q-1',
      missingFinalQuestionDigest: sha256(norm(t.question)),
      geminiTranscriptAnchors: activity.geminiTranscriptAnchors
    };

    const fixture = startContentPage(`/app/${CONVERSATION}`,
      `<div id="thread">${t.html}</div><input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>` +
      '<button class="send-button" aria-label="Send"></button></input-area-v2>',
      { activityData: completedActivityData });

    let recoveredObs: any[] = [];
    try {
      await vi.waitFor(() => expect(fixture.sent.some(m => m.type === 'activity')).toBe(true));
      await fixture.hook().pullActivity();
      fixture.hook().observe();
      await new Promise(resolve => setTimeout(resolve, 40));
      fixture.hook().observe();
      let now = fixture.win.Date.now();
      fixture.win.Date.now = () => now;
      for (let i = 0; i < 3; i++) {
        now += 4500;
        fixture.hook().observe();
        await new Promise(resolve => setTimeout(resolve, 40));
        fixture.hook().observe();
      }
      await fixture.hook().flush();

      recoveredObs = fixture.events();
      expect(recoveredObs.filter((e: any) => e.kind === 'assistant_message' && e.final === true)).toHaveLength(1);
      expect(recoveredObs.filter((e: any) => e.kind === 'assistant_message' && e.final === true)[0]).toMatchObject({
        turnId,
        text: FINAL_TEXT,
        final: true,
        state: 'final',
        missingFinalRecovery: {
          questionId: completedActivityData.missingFinalQuestionId,
          questionDigest: completedActivityData.missingFinalQuestionDigest,
          resultDigest: activity.geminiTranscriptAnchors!.at(-1)!.digest
        }
      });
      // Must NOT emit a second turn_end, turn_start, user_message, or MCP call!
      expect(recoveredObs.filter((e: any) => e.kind === 'turn_end')).toHaveLength(0);
      expect(recoveredObs.filter((e: any) => e.kind === 'turn_start')).toHaveLength(0);
      expect(recoveredObs.filter((e: any) => e.kind === 'user_message')).toHaveLength(0);
      expect(fixture.sent.some(m => m.type === 'mcp_bridge_call' || m.type.startsWith('mcp_barrier_'))).toBe(false);
    } finally {
      fixture.win.__CLF_CONTENT_RECORDER__?.stop();
      closeGeminiContentPage();
    }

    // 3. Feed the recovered late final into the REAL recorder AFTER seq 9 turn_end(completed).
    await restoreRecordedConversation(CONVERSATION, Date.now());
    const rec = await recordChatObservations(CONVERSATION, recoveredObs, 'prime', 'gemini');
    expect(rec.stored).toBeGreaterThanOrEqual(1);
    await flushRecorder();
    await flushSessions();

    const updatedSummary = await getSession(session.id);
    expect(updatedSummary?.activeTurnId).toBeNull();
    expect(updatedSummary?.lastTurnOutcome).toBe('completed');
    expect(updatedSummary?.lastAssistantFinalAt).toBeGreaterThan(0);
    expect(updatedSummary?.lastAnswerLine).toContain('WORKER_RESULT: 391');

    const completedFinal = await readCompletedFinal(session.id, CONVERSATION, turnId);
    expect(completedFinal).not.toBeNull();

    const timeline = await readEvents(session.id);
    const assistantRows = timeline.filter(e => e.kind === 'assistant_message');
    const turnEnds = timeline.filter(e => e.kind === 'turn_end');
    expect(assistantRows).toHaveLength(1);
    expect(assistantRows[0]).toMatchObject({ turnId, final: true, message: { text: FINAL_TEXT } });
    expect(turnEnds).toHaveLength(1);
    expect(turnEnds[0]).toMatchObject({ turnId, outcome: 'completed' });

    // 4. After recovery, readActivityEvents MUST NOT advertise missingFinalTurn anymore (idempotent across F5 #2 and #3!).
    resetSessionStoreForTests();
    const afterActivity = await readActivityEvents(session.id, 0);
    expect(afterActivity.missingFinalTurn).toBeUndefined();
    expect(afterActivity.geminiTranscriptAnchors?.some(a => a.completedMissingFinal)).toBe(false);

    // Reload #2 with updated anchors -> ZERO new assistant_message, ZERO new turn_end, ZERO duplicate!
    const fixture2 = startContentPage(`/app/${CONVERSATION}`,
      `<div id="thread">${t.html}</div><input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>` +
      '<button class="send-button" aria-label="Send"></button></input-area-v2>',
      { activityData: { activeTurnId: null, recordedTurnId: null, geminiTranscriptAnchors: afterActivity.geminiTranscriptAnchors } });
    try {
      await vi.waitFor(() => expect(fixture2.sent.some(m => m.type === 'activity')).toBe(true));
      await fixture2.hook().pullActivity();
      fixture2.hook().observe();
      await new Promise(resolve => setTimeout(resolve, 40));
      fixture2.hook().observe();
      await fixture2.hook().flush();
      expect(fixture2.events().filter((e: any) => ['assistant_message', 'turn_end', 'user_message'].includes(e.kind))).toHaveLength(0);
    } finally {
      fixture2.win.__CLF_CONTENT_RECORDER__?.stop();
    }

    // 5. Negative controls: stopped turn NEVER gets missingFinalTurn; pasted literal cos-mcp-result stays visible & never gets missingFinalTurn!
    const stoppedSession = await createSession({ conversationId: '1111222233334444', provider: 'gemini' });
    await upsertMessageEvent(stoppedSession.id, {
      kind: 'user_message', source: 'extension', time: 2001, messageId: 'q-stop',
      message: { text: 'Stop test', chars: 9, truncated: false }
    });
    await appendEvent(stoppedSession.id, { kind: 'turn_start', source: 'extension', time: 2002, turnId: 'g-stop-1' });
    await upsertMessageEvent(stoppedSession.id, {
      kind: 'user_message', source: 'extension', time: 2003, messageId: 'res-stop', mcpResult: true,
      message: { text: t.r2, chars: t.r2.length, truncated: false }
    });
    await appendEvent(stoppedSession.id, { kind: 'turn_end', source: 'extension', time: 2004, turnId: 'g-stop-1', outcome: 'stopped' });
    expect((await readActivityEvents(stoppedSession.id, 0)).missingFinalTurn).toBeUndefined();

    const literalSession = await createSession({ conversationId: '5555666677778888', provider: 'gemini' });
    const literalText = 'Here is an example:\n```cos-mcp-result\n{"ok":true}\n```';
    await upsertMessageEvent(literalSession.id, {
      kind: 'user_message', source: 'extension', time: 3001, messageId: 'gemini-turn-litdoc-1:message', turnId: 'gemini-turn-litdoc-1',
      conversationId: '5555666677778888',
      message: { text: literalText, chars: literalText.length, truncated: false }
    });
    await appendEvent(literalSession.id, { kind: 'turn_start', source: 'extension', time: 3002, turnId: 'g-lit-1' });
    await appendEvent(literalSession.id, { kind: 'turn_end', source: 'extension', time: 3003, turnId: 'g-lit-1', outcome: 'completed' });
    expect((await readActivityEvents(literalSession.id, 0)).missingFinalTurn).toBeUndefined();
    const litEvents = await readEvents(literalSession.id);
    expect(geminiTimelineEchoes(litEvents).size).toBe(0);
    expect(litEvents.some(e => e.kind === 'user_message' && e.message.text === literalText)).toBe(true);
  });

  it('RC7-10/11/12: completed-missing-final refuses wrong question, partial busy DOM, or MCP-block tail, and Stop mid-stream never marks partial as completed', async () => {
    const turnId = 'g-rc7-guard-1';
    const t = makeSixRowTranscript({ actionsFinal: true });
    const anchors = [
      { role: 'user', digest: sha256(norm(t.question)) },
      { role: 'user', digest: sha256(norm(t.r1)), renderDigest: sha256(compact(t.r1)) },
      { role: 'user', digest: sha256(norm(t.r2)), renderDigest: sha256(compact(t.r2)), resultForTurn: turnId, completedMissingFinal: true as const }
    ];

    // Wrong question digest must refuse recovery completely.
    const wrongQ = startContentPage(`/app/${CONVERSATION}`,
      `<div id="thread">${t.html}</div><input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea></input-area-v2>`,
      {
        activityData: {
          activeTurnId: null,
          recordedTurnId: null,
          missingFinalTurnId: turnId,
          missingFinalQuestionId: 'q1',
          missingFinalQuestionDigest: sha256('completely different conversation prompt'),
          geminiTranscriptAnchors: anchors
        }
      });
    try {
      await vi.waitFor(() => expect(wrongQ.sent.some(m => m.type === 'activity')).toBe(true));
      await wrongQ.hook().pullActivity();
      wrongQ.hook().observe();
      await new Promise(resolve => setTimeout(resolve, 40));
      wrongQ.hook().observe();
      await wrongQ.hook().flush();
      expect(wrongQ.events().filter((e: any) => e.kind === 'assistant_message')).toHaveLength(0);
      expect(wrongQ.events().filter((e: any) => e.kind === 'turn_end')).toHaveLength(0);
    } finally {
      wrongQ.win.__CLF_CONTENT_RECORDER__?.stop();
      closeGeminiContentPage();
    }

    // MCP-block tail (legitimate tool-only completion with no prose answer) must NOT publish tool JSON as final!
    const mcpTailHtml =
      userRow(t.question) +
      assistantRow('spawn') +
      userRow(t.r1.replace(/\n/g, '')) +
      assistantRow('wait') +
      userRow(t.r2.replace(/\n/g, '')) +
      '<model-response><message-content><code-block><div class="code-block-decoration"><span>json</span></div>' +
      '<pre><code>{"cos_mcp":true,"surface":"core","name":"agents","arguments":{"action":"status"}}</code></pre></code-block></message-content>' +
      ACTION_BAR + '</model-response>';
    const mcpTail = startContentPage(`/app/${CONVERSATION}`,
      `<div id="thread">${mcpTailHtml}</div><input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea></input-area-v2>`,
      {
        activityData: {
          activeTurnId: null,
          recordedTurnId: null,
          missingFinalTurnId: turnId,
          missingFinalQuestionId: 'q1',
          missingFinalQuestionDigest: sha256(norm(t.question)),
          geminiTranscriptAnchors: anchors
        }
      });
    try {
      await vi.waitFor(() => expect(mcpTail.sent.some(m => m.type === 'activity')).toBe(true));
      await mcpTail.hook().pullActivity();
      mcpTail.hook().observe();
      await new Promise(resolve => setTimeout(resolve, 40));
      mcpTail.hook().observe();
      await mcpTail.hook().flush();
      expect(mcpTail.events().filter((e: any) => e.kind === 'assistant_message' && e.final === true)).toHaveLength(0);
      expect(mcpTail.sent.some(m => m.type === 'mcp_bridge_call')).toBe(false);
    } finally {
      mcpTail.win.__CLF_CONTENT_RECORDER__?.stop();
      closeGeminiContentPage();
    }

    // Mid-stream Stop on an active turn with partial prose MUST emit outcome:'stopped' and ZERO final:true!
    const stopTurnId = 'g-rc7-midstop-1';
    const stopCommandId = 'a0123456789abcde';
    const stopAcks: any[] = [];
    const stopFixture = startContentPage(`/app/${CONVERSATION}`,
      `<div id="thread">${userRow(t.question)}${assistantRow('Partial streaming answer before stop...', { busy: true, actions: false })}</div>` +
      '<input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>' +
      '<button aria-label="Stop response"></button></input-area-v2>',
      {
        activityData: {
          activeTurnId: stopTurnId,
          recordedTurnId: stopTurnId,
          recordedQuestionId: 'q-stop-live',
          recordedQuestionDigest: sha256(norm(t.question)),
          recordedQuestionRenderDigest: sha256(compact(t.question)),
          stopTurn: { turnId: stopTurnId, userMessageId: 'q-stop-live',
            userMessageDigest: sha256(norm(t.question)), userMessageRenderDigest: sha256(compact(t.question)) },
          geminiTranscriptAnchors: [{ role: 'user', digest: sha256(norm(t.question)) }]
        },
        stopRedeem: async () => ({ ok: true, command: { type: 'stop', kind: 'stop-turn',
          conversationId: CONVERSATION, turnId: stopTurnId, userMessageId: 'q-stop-live',
          userMessageDigest: sha256(norm(t.question)), userMessageRenderDigest: sha256(compact(t.question)) } }),
        stopAck: async message => { stopAcks.push(message); return { ok: true }; },
        settleWake: () => new Promise(() => {})
      });
    try {
      await vi.waitFor(() => expect(stopFixture.sent.some(m => m.type === 'activity')).toBe(true));
      await stopFixture.hook().pullActivity();
      await new Promise(resolve => setTimeout(resolve, 35));
      stopFixture.hook().observe();
      // JSDOM click() is untrusted by design (noteStopClick intentionally rejects it).
      // Exercise the existing authenticated app Stop path instead of weakening the human-click guard.
      const stopBtn = stopFixture.win.document.querySelector('button[aria-label="Stop response"]') as HTMLButtonElement;
      let stopClicks = 0;
      stopBtn.addEventListener('click', () => {
        stopClicks++;
        stopBtn.remove();
        stopFixture.win.document.querySelector('message-content')?.removeAttribute('aria-busy');
      });
      expect(await stopFixture.runtime({ type: 'clf-stop-turn', id: stopCommandId,
        conversationId: CONVERSATION, turnId: stopTurnId })).toEqual({ ok: true });
      stopFixture.hook().observe();
      await new Promise(resolve => setTimeout(resolve, 35));
      await stopFixture.hook().flush();
      const stopEvents = stopFixture.events();
      expect(stopClicks).toBe(1);
      expect(stopAcks).toEqual([expect.objectContaining({ id: stopCommandId, turnId: stopTurnId, status: 'sent' })]);
      expect(stopEvents.filter((e: any) => e.kind === 'assistant_message' && e.final === true)).toHaveLength(0);
      expect(stopEvents.filter((e: any) => e.kind === 'turn_end')).toMatchObject([{ turnId: stopTurnId, outcome: 'stopped' }]);
    } finally {
      stopFixture.win.__CLF_CONTENT_RECORDER__?.stop();
    }
  });
});
