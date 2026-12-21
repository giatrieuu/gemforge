import { expect, it, vi } from 'vitest';
import { boot, summary, text, T0, waitFor, type SessionEvent } from './renderer-timeline.harness.js';
import { chatErrorPresentation } from '../src/renderer/chat-error.js';

vi.mock('../src/renderer/workspace-terminal.js', () => ({ createWorkspaceTerminal: () => ({
  update: vi.fn(), show: vi.fn(), hide: vi.fn(), hasTabs: () => false,
  tabs: () => [], newTab: () => null, selectTab: vi.fn(), closeTab: vi.fn()
}) }));
vi.mock('../src/renderer/pet.js', () => ({ initPet: () => Object.assign(() => {}, { toggle: () => {}, isVisible: () => false }) }));
vi.mock('../src/renderer/file-code-editor.js', () => ({ createProjectDiffViewer: async () => ({ destroy: () => {}, language: 'TypeScript' }) }));

const request = '```cos-mcp\n{"cos_mcp":true,"surface":"core","name":"update_plan","arguments":{}}\n```';
const turn = (seq: number, turnId = 'job-a') => ({ seq, time: T0 + seq * 100, turnId, source: 'extension' as const });
const question: SessionEvent = { ...turn(1), kind: 'user_message', messageId: 'question', message: text('Inspect the build') };
const failure = { ...turn(2), kind: 'chat_error' as const, message: text('Temporary failure'), recoverable: true };
const answer = (seq: number, value: string, turnId?: string): Extract<SessionEvent, { kind: 'assistant_message' }> =>
  ({ ...turn(seq, turnId), kind: 'assistant_message', messageId: 'answer-' + seq, message: text(value), final: true });
const end = (seq: number, turnId?: string): SessionEvent =>
  ({ ...turn(seq, turnId), kind: 'turn_end', outcome: 'completed' });

it.each([
  ['chatgpt', 'gemini', 'Gemini reported a problem'],
  ['gemini', 'chatgpt', 'ChatGPT reported a problem']
] as const)('GF-08: %s Prime shows the %s worker error in the Conversation panel', async (provider, child, title) => {
  const parent = { ...summary([]), provider };
  const worker = { ...summary([]), id: 'child-chat', title: 'Inspect', provider: child,
    conversationId: 'f00dbabe12345678', chatIds: ['f00dbabe12345678'], updatedAt: T0 + 500,
    origin: { kind: 'worker' as const, fromSessionId: parent.id, agentId: 'worker-1', task: 'Inspect' } };
  const { w } = await boot([], true, [], [], { sessions: [parent, worker] });
  const events: SessionEvent[] = [question, failure, answer(3, request), end(4)];
  if (child === 'chatgpt') events.splice(2); // No terminal evidence in this ChatGPT worker.
  const api = (w as any).api;
  const getSession = api.getSession;
  api.getSession = (id: string, options: unknown) => id === worker.id
    ? Promise.resolve({ ok: true, data: { summary: worker, events, total: events.length } })
    : getSession(id, options);
  const click = (selector: string) => w.document.querySelector<HTMLButtonElement>(selector)!.click();
  click('.work-dock-quick[data-view="agents"]');
  click('.agent-panel-row[data-worker-session="child-chat"]');
  click('.agent-panel-view[data-view="conversation"]');
  const notice = () => w.document.querySelector('.agent-panel-body .chat-error-notice');
  await waitFor(() => expect(notice()).toBeTruthy());
  expect(notice()!.querySelector('strong')!.textContent).toBe(title);
  expect(notice()!.classList.contains('is-resolved')).toBe(false);
  if (child === 'gemini') expect(notice()!.textContent).not.toContain('ChatGPT');
});

it('GF-08: stalls and repair receipts direct Gemini users back to Gemini, without implying a resend', () => {
  const error = { ...failure, message: text('No visible progress for ten minutes. Waiting for the response.') };
  const repair: SessionEvent = { ...turn(3), source: 'app', kind: 'progress', progressId: 'browser-repair:a', message: text('Trying to reload chat') };
  for (const rows of [[question, error], [question, error, repair]]) {
    const view = chatErrorPresentation(error, rows, 'gemini');
    expect(view.resolved).toBe(false);
    expect(view.next).toContain('Gemini');
    expect(view.next).toContain('do not send it again');
    expect(view.next).not.toContain('ChatGPT');
    if (rows.length === 3) expect(view.next).toContain(repair.message.text);
  }
});

it('GF-08: identical notice metadata cannot transfer a cached recovery across providers or sessions', () => {
  const error = { ...failure, message: text('Scoped notice') };
  const rows = [question, error];
  expect(chatErrorPresentation(error, [...rows, end(3)], 'chatgpt', 'prime').resolved).toBe(true);
  expect(chatErrorPresentation(error, rows, 'chatgpt', 'prime').resolved).toBe(true);
  expect(chatErrorPresentation(error, rows, 'chatgpt', 'worker').resolved).toBe(false);
  expect(chatErrorPresentation(error, rows, 'gemini', 'prime').resolved).toBe(false);
});

it('GF-08: Gemini announces only a real reply, even if the turn ended in an earlier delta', async () => {
  const { w, append } = await boot([question], true, [], [], { summary: { provider: 'gemini' }, announceTurns: true });
  const heard = () => w.document.getElementById('turnAnnounce')!.textContent;
  await append([answer(2, request), end(3)]);
  expect(heard()).toBe('');
  await append([answer(4, 'Another turn', 'job-b'), answer(5, 'Still checking.\n' + request)]);
  expect(heard()).toBe('');
  await append([answer(6, 'The check is complete.')]);
  expect(heard()).toBe('Reply finished');
  await append([{ ...turn(7, 'job-c'), kind: 'turn_start' }, answer(8, 'Complete.', 'job-c')]);
  expect(heard()).toBe('');
  await append([end(9, 'job-c')]);
  expect(heard()).toBe('Reply finished');
});
