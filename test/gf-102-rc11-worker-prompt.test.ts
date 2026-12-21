import { expect, it } from 'vitest';
import { workerPromptPresentation } from '../src/shared/worker-prompt-presentation.js';
import { prependUserPrompt } from '../src/shared/user-prompt.js';
import type { SessionEvent, SessionSummary } from '../src/shared/session.js';
import { workerOpeningProtocol } from '../src/shared/worker-brief.js';

const task = 'Tính 17 × 23 và giải thích ngắn gọn cách tính. Báo cáo kết quả rõ ràng.';
const conversationId = '6b1d9588-3c5c-83ec-bb46-717354410670';
const messageId = 'bfdb833a-c4b8-41f3-8fdb-9f086cbcc3e5';
const head = '[[GF_CONTEXT:21516]]You are a coding agent working with the user through GemForge.';
const tail = 'Compact notation and small e';
// The recorded RC10 row had exactly this structure and length (10,052), no closing
// boundary, no task bytes, no inputId/authoredText, and truncated=false. Use inert
// filler instead of copying private bootstrap instructions into the regression.
const incomplete = head + 'x'.repeat(10052 - head.length - tail.length) + tail;
const opening: Extract<SessionEvent, { kind: 'user_message' }> = {
  kind: 'user_message', source: 'extension', agent: 'worker-1', seq: 2, origin: 2, contentSeq: 2,
  time: 1797100935102, turnId: messageId, conversationId, messageId,
  message: { text: incomplete, chars: 10052, truncated: false }
};
const summary: Pick<SessionSummary, 'provider' | 'origin' | 'chatIds' | 'conversationId' | 'timelineTurns' | 'nativeQuestion' | 'userMessages'> = {
  provider: 'chatgpt', conversationId, chatIds: [conversationId], userMessages: 1,
  origin: { kind: 'worker', fromSessionId: '823d8555-0fc9-4690-9095-b2d96b26808f', agentId: 'worker-1', task },
  nativeQuestion: { messageId, origin: 2 },
  timelineTurns: { 'g-c7fsq9812298-0-1': { origin: 5, time: 1797100940086, questionId: messageId, endOrigin: 8, endTime: 1797100950248 } }
};

it('shows the independently recorded worker assignment with the original incomplete observation inspectable', () => {
  expect(workerPromptPresentation(opening, summary)).toEqual({
    kind: 'worker-assignment', text: task, originalText: incomplete, verifiedMessage: false
  });
  expect(workerPromptPresentation({ ...opening, seq: 12 }, summary)).toEqual({
    kind: 'worker-assignment', text: task, originalText: incomplete, verifiedMessage: false
  });
});

it('never assigns worker text to a follow-up, another worker, another conversation, or a normal GPT Prime', () => {
  for (const event of [
    { ...opening, seq: 9, origin: 9, messageId: 'followup' },
    { ...opening, agent: 'worker-2' },
    { ...opening, conversationId: 'another-chat' },
    { ...opening, messageId: 'other-message' }
  ]) expect(workerPromptPresentation(event, summary)).toEqual({ kind: 'message', text: incomplete });
  const owners: (typeof summary | null)[] = [
    null,
    { ...summary, origin: null },
    { ...summary, provider: 'gemini' as const },
    { ...summary, nativeQuestion: null, timelineTurns: {} },
    { ...summary, nativeQuestion: null, timelineTurns: { other: { origin: 5, time: 1, questionId: 'other' } } }
  ];
  for (const owner of owners) expect(workerPromptPresentation(opening, owner)).toEqual({ kind: 'message', text: incomplete });
});

it('keeps a literal marker, complete unproven frame, and confirmed authored input exact', () => {
  for (const text of ['[[GF_CONTEXT:5]]literal', 'Ordinary worker follow-up', prependUserPrompt(task, 'rules')]) {
    const event = { ...opening, message: { text, chars: text.length, truncated: false } };
    expect(workerPromptPresentation(event, summary)).toEqual({ kind: 'message', text });
  }
  expect(workerPromptPresentation({ ...opening, authoredText: 'Literal authored task' }, summary)).toEqual({ kind: 'message', text: 'Literal authored task' });
  expect(workerPromptPresentation({ ...opening, inputId: 'input-1' }, summary)).toEqual({ kind: 'message', text: incomplete });
});

// Literal fixture for the current worker producer in bridge.ts bootstrapText(),
// deliberately independent of the presentation helper. No actual native send.
const protocol = (agent = 'worker-1', hint = '') =>
  `(GemForge: you are ${agent}, a worker. Report to prime through the agents tool${hint} — ` +
  'action=message to="prime" as you go, action=finish once at the end. Workers cannot reach each other. ' +
  'The prime assigns your task; its later messages may update the task and assigned files, including a read-only audit becoming an edit task. ' +
  'Follow that latest assignment within the user’s permissions and standing constraints. ultrathink)';
const completeRow = (wire: string) => ({ ...opening, message: { text: wire, chars: wire.length, truncated: false } });

it('projects a complete frame only when the entire decoded suffix agrees with the recorded worker brief and protocol', () => {
  for (const hint of ['', ' of GemForge Core (GT)']) {
    const wire = prependUserPrompt(`${task}\n\n${protocol('worker-1', hint)}`, 'Core guidance');
    const result = workerPromptPresentation(completeRow(wire), summary);
    expect(result).toMatchObject({ kind: 'worker-assignment', text: task, verifiedMessage: false });
    expect(result).toHaveProperty('originalText', wire);
  }
  for (const suffix of [task, `${task}\n\n${protocol('worker-2')}`, `${task}\n\n${protocol()}\nLiteral follow-up`,
    `${task} changed\n\n${protocol()}`, `${task}\n\n${protocol('worker-1', ' of Other Core (GT)')}`]) {
    const wire = prependUserPrompt(suffix, 'Core guidance');
    expect(workerPromptPresentation(completeRow(wire), summary)).toEqual({ kind: 'message', text: wire });
  }
});

it('preserves a shared-context-shaped brief verbatim because the origin does not prove which bytes were the task alone', () => {
  const brief = 'Shared context for every worker in this run:\nKeep the literal markers.\n\nYour task:\n  ' + task + '\n';
  const owner = { ...summary, origin: { ...summary.origin!, task: brief } };
  const wire = prependUserPrompt(`${brief}\n\n${protocol()}`, 'Core guidance');
  expect(workerPromptPresentation(completeRow(wire), owner)).toMatchObject({ kind: 'worker-assignment', text: brief, originalText: wire, verifiedMessage: false });
  expect(workerPromptPresentation(opening, owner)).toMatchObject({ kind: 'worker-assignment', text: brief, originalText: incomplete, verifiedMessage: false });
});

it('RC12 accepts only the exact first-question identity, even with late worker attribution and a non-fixed origin', () => {
  const laterOpening = { ...opening, agent: undefined, seq: 11, origin: 7, parentId: 'native-root-id' };
  const owner = { ...summary, nativeQuestion: { messageId, origin: 7 } };
  expect(workerPromptPresentation(laterOpening, owner)).toMatchObject({ kind: 'worker-assignment', text: task, originalText: incomplete });
  expect(workerPromptPresentation({ ...laterOpening, messageId: 'another-question' }, owner)).toEqual({kind:'message',text:incomplete});
  expect(workerPromptPresentation({ ...laterOpening, agent:'worker-2' }, owner)).toEqual({kind:'message',text:incomplete});
  const wire = prependUserPrompt(`${task}\n\n${workerOpeningProtocol('worker-1', '', true)}`, 'Core guidance');
  expect(workerPromptPresentation(completeRow(wire), summary)).toMatchObject({kind:'worker-assignment',text:task,originalText:wire});
});
