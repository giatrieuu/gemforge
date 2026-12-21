import { expect, it } from 'vitest';
import * as timeline from '../src/shared/gemini-timeline.js';
import { prependUserPrompt } from '../src/shared/user-prompt.js';
import type { SessionEvent } from '../src/shared/session.js';

type User = Extract<SessionEvent, { kind: 'user_message' }>;
const conversationId = '101aaf9e47fb89f8';
const scope = { provider: 'gemini' as const, conversationId, chatIds: [conversationId] };
const messageId = 'gemini-turn-h4ufl1v4jm-2:message';
const aliasId = 'gemini-turn-h4ufl1v4jm-1:message';
const authoredText = 'Verify exact receipts.\r\nKeep literal text and lifecycle identities.';
const frame = prependUserPrompt(authoredText, 'Gemini Prime context\nAuthorized tools only.');
const catalog = '## Local CoS MCP tools (cos-mcp v1)\nAvailable tools (JSON):\n' +
  JSON.stringify(Array.from({ length: 11 }, (_, i) => ({ surface: 'core', name: `tool${i}` })));
const wire = (frame + '\n\n' + catalog).replace(/\n/g, '');
const stored = (text: string) => ({ text, chars: text.length, truncated: false });
const receipt: User = { kind: 'user_message', seq: 1, time: 1780000003000, source: 'app', messageId,
  message: stored(frame), inputId: '0c20a8d4-732f-4e61-aa75-0f07e1ca4a7e', inputDelivery: 'confirmed', authoredText };
const echo: User = { kind: 'user_message', seq: 2, time: receipt.time - 2534, source: 'extension', messageId: aliasId,
  conversationId, turnId: aliasId.slice(0, -8), observedAuthored: true, message: stored(wire) };

it('RC11: legacy incident is explicitly inspectable as a possible alias, not a proven duplicate', () => {
  const rows = [receipt, echo];
  const before = structuredClone(rows);
  expect(timeline.geminiTimelineEchoes(rows, scope).size).toBe(0);
  expect(timeline.geminiUnverifiedReceiptAliases(rows, scope)).toEqual(new Set([2]));
  expect(rows).toEqual(before);
});

it('RC11: an exact producer-linked receipt can fold the witnessed alias without changing the lifecycle id', () => {
  const linked = { ...receipt, conversationId, geminiObservedAlias: aliasId };
  const rows = [linked, echo];
  const before = structuredClone(rows);
  expect(timeline.geminiTimelineEchoes(rows, scope)).toEqual(new Set([2]));
  expect(rows).toEqual(before);
  expect(echo.turnId).toBe('gemini-turn-h4ufl1v4jm-1');
});

it('RC11: no ambiguous, foreign, unrelated or changed literal can spend a receipt alias', () => {
  const linked = { ...receipt, conversationId, geminiObservedAlias: aliasId };
  const other = { ...echo, seq: 3, messageId: 'gemini-turn-h4ufl1v4jm-3:message', turnId: 'gemini-turn-h4ufl1v4jm-3' };
  expect(timeline.geminiTimelineEchoes([linked, other], scope).size).toBe(0);
  expect(timeline.geminiTimelineEchoes([linked, { ...echo, conversationId: '3952f0d0b2214b9d' }], scope).size).toBe(0);
  expect(timeline.geminiTimelineEchoes([linked, { ...echo, authoredText: wire }], scope).size).toBe(0);
  expect(timeline.geminiTimelineEchoes([linked, { ...echo, message: stored(wire + ' literal') }], scope).size).toBe(0);
  expect(timeline.geminiTimelineEchoes([linked, { ...linked, seq: 3, inputId: 'different-input', messageId: other.messageId }, echo], scope).size).toBe(0);
});
