import { expect, it } from 'vitest';
import { geminiTimelineEchoes } from '../src/shared/gemini-timeline.js';
import { prependUserPrompt } from '../src/shared/user-prompt.js';
import type { SessionEvent } from '../src/shared/session.js';

const frame = prependUserPrompt('Inspect', 'Local context');
const catalog = '## Local CoS MCP tools (cos-mcp v1)Available tools (JSON):[{"surface":"core","name":"read"}]';
const result = '```cos-mcp-result\n{"callId":"one","ok":true,"result":"a b"}\n```';
const join = (text: string) => text.replace(/\n/g, '');
const user = (seq: number, doc: string, text: string, fields = {}): SessionEvent => {
  const turnId = 'gemini-turn-' + doc + '-' + seq;
  return { seq, time: seq, source: 'extension', kind: 'user_message', conversationId: 'aabbccdd',
    turnId, messageId: turnId + ':message', message: { text, chars: text.length, truncated: false }, ...fields };
};
const originals = [
  user(1, 'orig', frame, { inputId: 'one', inputDelivery: 'confirmed', authoredText: 'Inspect', source: 'app', conversationId: undefined }),
  user(2, 'orig', join(frame) + catalog),
  user(3, 'orig', result, { mcpResult: true }),
  user(4, 'orig', 'Continue', { inputId: 'two', inputDelivery: 'confirmed', authoredText: 'Continue' })
];

it('projects a Gemini F5 batch once per receipt and document without changing the original history', () => {
  const events = [...originals, user(5, 'orig', result, { mcpResult: true }), user(6, 'new', join(frame) + catalog),
    user(7, 'new', join(result)), user(8, 'new', 'Continue'), user(9, 'new', join(result)),
    user(10, 'new', 'Continue'), user(11, 'again', join(result)), user(12, 'again', 'Continue')];
  const before = structuredClone(events);
  expect([...geminiTimelineEchoes(events, { provider: 'gemini', conversationId: 'aabbccdd', chatIds: ['aabbccdd'] })]).toEqual([2, 6, 7, 8, 9, 11]);
  expect(events).toEqual(before);
});

it('preserves literal pastes, altered content, other conversations, and authored repeats', () => {
  const events = [originals[2]!, originals[3]!, user(5, 'new', 'Continue'),
    user(6, 'new', join(result).replace('a b', 'ab')), user(7, 'new', join(result), { conversationId: 'other' }),
    user(8, 'new', join(result), { inputId: 'literal' }), user(9, 'new', join(result), { authoredAt: 10 }),
    user(10, 'new', join(frame) + catalog), user(11, 'new', join(result) + ' extra')];
  expect(geminiTimelineEchoes(events).size).toBe(0);
});
