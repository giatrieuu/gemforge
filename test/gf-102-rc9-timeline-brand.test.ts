import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { expect, it } from 'vitest';
import { geminiTimelineEchoes } from '../src/shared/gemini-timeline.js';
import { authoredUserMessageText, prependUserPrompt, userPromptText } from '../src/shared/user-prompt.js';
import type { SessionEvent } from '../src/shared/session.js';

const authored = 'GF_102_NATIVE_TEST\nTạo đúng một worker.\nGiữ nguyên COS_CONTEXT nếu tôi nhập.';
const rules = '# Gemini Prime in GemForge\nUse only authorized tools.';
const legacy = '[[COS_CONTEXT:' + rules.length + ']]\n' + rules + '\n[[/COS_CONTEXT]]\n\n' + authored;
const branded = '[[GF_CONTEXT:' + rules.length + ']]\n' + rules + '\n[[/GF_CONTEXT]]\n\n' + authored;
const oldCatalog = '## Local CoS MCP tools (cos-mcp v1)\nAvailable tools (JSON):\n[{"surface":"core","name":"agents"}]';
const newCatalog = '## Local GemForge MCP tools (cos-mcp v1)\nAvailable tools (JSON):\n[{"surface":"core","name":"agents"}]';
const chat = '3952f0d0b2214b9d';
type User = Extract<SessionEvent, { kind: 'user_message' }>;
function row(seq: number, id: string, text: string, fields: Partial<User> = {}): User {
  return { kind: 'user_message', source: 'extension', seq, time: seq, conversationId: chat,
    messageId: 'user:' + id, turnId: 'gemini-turn:' + id,
    message: { text, chars: text.length, truncated: false }, ...fields };
}
const confirmed = (wire = legacy) => row(1, 'original', wire, {
  source: 'app', inputId: 'exact-input', inputDelivery: 'confirmed', authoredText: authored
});
it('RC9: filters only a receipt-backed native Gemini context echo, preserving canonical bytes', () => {
  const echo = row(2, 'remounted', (legacy + '\n\n' + oldCatalog).replace(/\n/g, ''));
  const events = [confirmed(), echo];
  const before = structuredClone(events);
  expect([...geminiTimelineEchoes(events)]).toEqual([2]);
  expect(events).toEqual(before);
  expect(authoredUserMessageText(events[0]!)).toBe(authored);
});
it('RC9: never filters an authored, unconfirmed, different-chat or altered context-shaped user message', () => {
  const wire = (legacy + '\n\n' + oldCatalog).replace(/\n/g, '');
  const events = [confirmed(),
    row(2, 'manual', wire, { authoredAt: 2 }),
    row(3, 'other', wire, { conversationId: 'different' }),
    row(4, 'altered', wire.replace('một worker', 'hai workers')),
    row(5, 'truncated', wire, { message: { text: wire, chars: wire.length + 100, truncated: true } }),
    row(6, 'literal', wire, { inputId: 'person', authoredText: wire })];
  expect(geminiTimelineEchoes(events).size).toBe(0);
  expect(geminiTimelineEchoes([row(2, 'only', wire)]).size).toBe(0);
  expect(geminiTimelineEchoes([{ ...confirmed(), inputDelivery: 'offered' }, row(2, 'echo', wire)]).size).toBe(0);
});
it('RC9: emits GF context frames while both provider readers retain legacy framing and literal input', () => {
  expect(prependUserPrompt(authored, rules)).toBe(branded);
  const literal = legacy;
  for (const url of ['https://chatgpt.com/', 'https://gemini.google.com/app/' + chat]) {
    const page = new JSDOM('', { url, runScripts: 'outside-only' });
    try {
      page.window.eval(readFileSync('extension/chatgpt-dom.js', 'utf8'));
      const read = (page.window as any).CLF_DOM.userPromptText as typeof userPromptText;
      for (const reader of [read, userPromptText]) {
        expect(reader(legacy)).toBe(authored);
        expect(reader(branded)).toBe(authored);
        expect(reader(branded.replace('[[/GF_CONTEXT]]', '[[/COS_CONTEXT]]'))).toBeNull();
        expect(reader(prependUserPrompt(literal, rules))).toBe(literal);
        expect(reader(branded.replace(/\n/g, ''), branded)).toBe(authored);
      }
    } finally { page.window.close(); }
  }
});
it('RC9: new GemForge catalog and legacy catalog remain recognizable only against exact issued source', () => {
  for (const [frame, catalog] of [[legacy, oldCatalog], [branded, newCatalog]]) {
    const wire = (frame + '\n\n' + catalog).replace(/\n/g, '');
    expect(userPromptText(wire, frame)).toBe(authored);
    expect(userPromptText(wire)).toBeNull();
    expect([...geminiTimelineEchoes([confirmed(frame), row(2, 'new', wire)])]).toEqual([2]);
  }
});

it('RC9: does not consume ambiguous receipts or suppress an unlimited number of unowned native rows', () => {
  const wire = (branded + '\n\n' + newCatalog).replace(/\n/g, '');
  expect([...geminiTimelineEchoes([confirmed(branded), row(2, 'first', wire), row(3, 'second', wire)])]).toEqual([2]);
  const duplicate = { ...confirmed(branded), seq: 2, inputId: 'other-input', messageId: 'user:other-original' };
  expect(geminiTimelineEchoes([confirmed(branded), duplicate, row(3, 'echo', wire)]).size).toBe(0);
});

it('RC9: old app receipts and unowned native echoes require a proven single-chat Gemini lineage', () => {
  const wire = (branded + '\n\n' + newCatalog).replace(/\n/g, '');
  const original = { ...confirmed(branded), conversationId: undefined, turnId: undefined };
  const echo = row(2, 'reload', wire, { turnId: undefined });
  const events = [original, echo];
  const scope = { provider: 'gemini' as const, conversationId: chat, chatIds: [chat] };
  expect([...geminiTimelineEchoes(events, scope)]).toEqual([2]);
  expect(geminiTimelineEchoes(events).size).toBe(0);
  expect(geminiTimelineEchoes(events, { ...scope, chatIds: ['old', chat] }).size).toBe(0);
  expect(geminiTimelineEchoes(events, { ...scope, provider: 'chatgpt' }).size).toBe(0);
});
