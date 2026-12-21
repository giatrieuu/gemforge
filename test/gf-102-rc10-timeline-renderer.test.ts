import { expect, it, vi } from 'vitest';
import { boot, text, toolCall, T0, waitFor, type SessionEvent } from './renderer-timeline.harness.js';

vi.mock('../src/renderer/workspace-terminal.js', () => ({ createWorkspaceTerminal: () => ({
  update: vi.fn(), show: vi.fn(), hide: vi.fn(), hasTabs: () => false,
  tabs: () => [], newTab: () => null, selectTab: vi.fn(), closeTab: vi.fn()
}) }));
vi.mock('../src/renderer/pet.js', () => ({ initPet: () => Object.assign(() => {}, { toggle: () => {}, isVisible: () => false }) }));
vi.mock('../src/renderer/file-code-editor.js', () => ({ createProjectDiffViewer: async () => ({ destroy: () => {}, language: 'TypeScript' }) }));

const chat = '3952f0d0b2214b9d';
const scope = { provider: 'gemini' as const, conversationId: chat, chatIds: [chat], origin: null };
const request = '```cos-mcp\n{"cos_mcp":true,"surface":"core","name":"read","arguments":{"path":"README.md"}}\n```';
const result = '```cos-mcp-result{"callId":"historical-call","ok":true,"result":"old result"}```';
const frame = '[[COS_CONTEXT:5]]rules[[/COS_CONTEXT]]Question## Local CoS MCP tools (cos-mcp v1)Available tools (JSON):[{"surface":"core","name":"read"}]';
const assistant = (seq: number, value: string, turnId?: string): SessionEvent => ({ seq, time: T0 + seq, source: 'extension',
  kind: 'assistant_message', messageId: 'assistant-' + seq, turnId, final: true, state: 'final', message: text(value) });
const user = (seq: number, value: string, fields: Partial<Extract<SessionEvent, { kind: 'user_message' }>> = {}): SessionEvent => ({
  seq, time: T0 + seq, source: 'extension', kind: 'user_message', conversationId: chat,
  messageId: 'gemini-turn-8kpz9lsmpe-' + seq + ':message', message: text(value), ...fields });

it('RC10: actual timeline folds only tool-only placeholders backed by an exact visible call; keeps missing-call notice, error and final', async () => {
  const call = toolCall(3, 'exact-call');
  if (call.kind !== 'tool_call') throw new Error('fixture');
  const rows: SessionEvent[] = [user(1, 'Question'), assistant(2, request, 'turn-1'),
    { ...call, turnId: 'turn-1', call: { ...call.call, conversationId: chat } },
    assistant(4, request, 'turn-2'),
    { seq: 5, time: T0 + 5, source: 'extension', kind: 'chat_error', turnId: 'turn-2', message: text('Exact failure detail') },
    assistant(6, 'WORKER_RESULT: 391\n\n\\(17 \\times 23 = 391\\)', 'turn-3')];
  const before = structuredClone(rows);
  const { w, live } = await boot(rows, true, [], [], { summary: scope });
  await waitFor(() => expect(w.document.querySelector('#timeline')!.textContent).toContain('WORKER_RESULT: 391'));
  const timeline = w.document.querySelector('#timeline')!;
  expect(timeline.textContent!.match(/Gemini requested local tools\. This is not a final answer\./g)).toHaveLength(1);
  expect(timeline.querySelectorAll('.ev-tool_call')).toHaveLength(1);
  expect(timeline.textContent).toContain('Exact failure detail');
  expect(live.events).toEqual(before);
});

it('RC10: two distinct requests in one turn never borrow one call as a receipt', async () => {
  const call = toolCall(3, 'exact-call');
  if (call.kind !== 'tool_call') throw new Error('fixture');
  const rows: SessionEvent[] = [user(1, 'Question'), assistant(2, request, 'turn-1'),
    { ...call, turnId: 'turn-1', call: { ...call.call, conversationId: chat } },
    assistant(4, request.replace('README.md', 'other.md'), 'turn-1'),
    assistant(5, 'Finished', 'turn-2')];
  const { w } = await boot(rows, true, [], [], { summary: scope });
  await waitFor(() => expect(w.document.querySelector('#timeline')!.textContent).toContain('Finished'));
  expect(w.document.querySelector('#timeline')!.textContent!.match(/Gemini requested local tools\. This is not a final answer\./g)).toHaveLength(2);
});

it('RC10: imported unverified technical-looking messages remain inspectable; witnessed literal and final stay visible', async () => {
  const rows: SessionEvent[] = [user(1, frame), user(2, result), assistant(3, request),
    user(4, frame, { observedAuthored: true }), assistant(5, 'Historical final 391')];
  const before = structuredClone(rows);
  const { w, live } = await boot(rows, true, [], [], { summary: { ...scope, toolCalls: 1, timelineTurns: {}, activeTurnId: null, lastTurnOutcome: 'completed' } });
  await waitFor(() => expect(w.document.querySelector('#timeline')!.textContent).toContain('Historical final 391'));
  const timeline = w.document.querySelector('#timeline')!;
  const disclosures = [...timeline.querySelectorAll<HTMLDetailsElement>('details.gemini-unverified-history')];
  expect(disclosures).toHaveLength(3);
  expect(disclosures.every(d => !d.open && d.querySelector('summary')!.textContent!.includes('Unverified historical'))).toBe(true);
  expect(disclosures.map(d => d.querySelector('.user-message-text')?.textContent)).toEqual([frame, result, request]);
  const literal = [...timeline.querySelectorAll('.ev-user_message')].find(row => !row.querySelector('details.gemini-unverified-history') && row.textContent!.includes(frame));
  expect(literal).toBeTruthy();
  disclosures[0]!.open = true;
  expect(disclosures[0]!.querySelector('.user-message-text')!.textContent).toBe(frame);
  expect(live.events).toEqual(before);
});
