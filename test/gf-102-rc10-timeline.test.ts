import { expect, it } from 'vitest';
import { geminiTimelineEchoes } from '../src/shared/gemini-timeline.js';
import { authoredUserMessageText, prependUserPrompt } from '../src/shared/user-prompt.js';
import type { SessionEvent } from '../src/shared/session.js';

type User = Extract<SessionEvent, { kind: 'user_message' }>;
const chat = '10e6cc95cbaf9c85';
const oldChat = '3952f0d0b2214b9d';
const scope = { provider: 'gemini' as const, conversationId: chat, chatIds: [chat] };
// Native incident: authoredText retains 18 Windows line endings; the issued
// context frame has LF. Same-document synthetic ids, not native user: ids.
const authored = Array.from({ length: 19 }, (_, i) => `Line ${i}: retain two  spaces`).join('\r\n');
const rules = 'Gemini Prime context\nOnly authorized tools.';
const catalog = '## Local CoS MCP tools (cos-mcp v1)\nAvailable tools (JSON):\n' +
  JSON.stringify(Array.from({ length: 11 }, (_, i) => ({ surface: 'core', name: `tool${i}` })));
const legacy = prependUserPrompt(authored, rules).replace('[[GF_CONTEXT:', '[[COS_CONTEXT:').replace('[[/GF_CONTEXT]]', '[[/COS_CONTEXT]]');
const wire = (legacy + '\n\n' + catalog).replace(/\n/g, '');
const row = (seq: number, id: string, value: string, fields: Partial<User> = {}): User => ({
  kind: 'user_message', source: 'extension', seq, time: seq,
  conversationId: chat, turnId: id, messageId: id + ':message',
  message: { text: value, chars: value.length, truncated: false }, ...fields
});
const receipt = row(1, 'gemini-turn-4vuu74ogar-2', legacy, { source: 'app',
  inputId: 'exact-receipt', inputDelivery: 'confirmed', authoredText: authored,
  conversationId: undefined, turnId: undefined });
const echo = row(2, 'gemini-turn-4vuu74ogar-1', wire);

it('RC10: matches the native CRLF receipt and LF same-document echo without changing authored bytes', () => {
  const events = [receipt, echo];
  const before = structuredClone(events);
  expect(authored.length - authored.replace(/\r\n/g, '\n').length).toBe(18);
  expect([...geminiTimelineEchoes(events, scope)]).toEqual([2]);
  expect(events).toEqual(before);
  expect(authoredUserMessageText(receipt)).toBe(authored);
});

it('RC10: native stable ids also match only the exact issued wire after line-ending normalization', () => {
  const native = { ...echo, messageId: 'user:query-1', turnId: 'gemini-turn:query-1' };
  expect([...geminiTimelineEchoes([receipt, native], scope)]).toEqual([2]);
  expect(geminiTimelineEchoes([{ ...receipt, authoredText: authored.replace('two  spaces', 'two spaces') }, native], scope).size).toBe(0);
});

it('RC10: synthetic context echo needs an unambiguous prior receipt in the exact conversation', () => {
  const lf = { ...receipt, authoredText: authored.replace(/\r\n/g, '\n') };
  expect(geminiTimelineEchoes([lf, echo], { ...scope, chatIds: [oldChat, chat] }).size).toBe(0);
  expect(geminiTimelineEchoes([lf, echo], { ...scope, provider: 'chatgpt' }).size).toBe(0);
  expect(geminiTimelineEchoes([lf, { ...lf, seq: 2, inputId: 'second-receipt', messageId: 'gemini-turn-other-1:message' }, { ...echo, seq: 3 }], scope).size).toBe(0);
  expect(geminiTimelineEchoes([lf, { ...echo, seq: 0 }], scope).size).toBe(0);
  expect(geminiTimelineEchoes([lf, { ...echo, messageId: lf.messageId, turnId: lf.messageId!.slice(0, -8) }], scope).size).toBe(0);
});

it('RC10: literal/altered/unconfirmed and imported foreign history remain unowned, even with identical wire bytes', () => {
  const foreign = { ...echo, conversationId: oldChat, messageId: 'gemini-turn-other-1:message', turnId: 'gemini-turn-other-1' };
  const foreignScope = { ...scope, conversationId: oldChat, chatIds: [oldChat] };
  expect(geminiTimelineEchoes([foreign], foreignScope).size).toBe(0);
  expect(geminiTimelineEchoes([{ ...receipt, conversationId: chat }, foreign], foreignScope).size).toBe(0);
  expect(geminiTimelineEchoes([receipt, { ...echo, authoredAt: 2 }], scope).size).toBe(0);
  expect(geminiTimelineEchoes([receipt, { ...echo, observedAuthored: true }], scope).size).toBe(0);
  expect(geminiTimelineEchoes([receipt, { ...echo, authoredText: wire }], scope).size).toBe(0);
  expect(geminiTimelineEchoes([{ ...receipt, inputDelivery: 'offered' }, echo], scope).size).toBe(0);
  expect(geminiTimelineEchoes([receipt, row(2, echo.turnId!, wire.replace('two  spaces', 'two spaces'))], scope).size).toBe(0);
});
