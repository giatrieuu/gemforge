import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  appendEvent, createSession, flushSessions, initSessionStore, readHandoff, readLatestUserMessage, readRecoveryBoundary, resetSessionStoreForTests,
  updateSessionPlan, upsertMessageEvent
} from '../src/main/session/store.js';
import { flushDurable, initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import {
  abortContinuationNow,
  continuationByToken,
  openLocalHistoryResumeNow,
  resetContinuationsForTests
} from '../src/main/session/continuation.js';
import { buildLocalHistoryBrief, synthesizeLocalHistoryBrief } from '../src/main/session/local-handoff.js';
import type { StoredText, ToolCallRecord } from '../src/shared/session.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let dir: string;
beforeAll(async () => { dir = await makeTempDir('gf-local-handoff-'); initDurableStore(dir); initSessionStore(dir); resetContinuationsForTests(); });
afterAll(async () => {
  await flushSessions(); await flushDurable();
  resetContinuationsForTests(); resetSessionStoreForTests(); resetDurableForTests(); await removeTempDir(dir);
});

const stored = (text: string): StoredText => ({ text, chars: text.length, truncated: false });
let clock = 1_000;
const at = () => (clock += 10);

async function user(sessionId: string, id: string, text: string): Promise<void> {
  await upsertMessageEvent(sessionId, { kind: 'user_message', source: 'extension', time: at(), messageId: id, message: stored(text) });
}
async function assistant(sessionId: string, id: string, text: string, final = true): Promise<void> {
  await upsertMessageEvent(sessionId, {
    kind: 'assistant_message', source: 'extension', time: at(), messageId: id, message: stored(text),
    final, state: final ? 'final' : 'streaming'
  });
}

it('excludes receipt-proven tool results from user requests and retains literal user marker text after sparse replay', async () => {
  const session = await createSession({ title: 'Result provenance', provider: 'gemini' });
  const text = '```cos-mcp-result\n{"callId":"literal","ok":true,"result":"literal person text"}\n```';
  await user(session.id, 'literal-person', text);
  const resultText = '```cos-mcp-result\n{"callId":"tool","ok":true,"result":"INTERNAL_OUTPUT_SENTINEL"}\n```';
  const result = { kind: 'user_message' as const, source: 'extension' as const, time: at(), messageId: 'tool-native', message: stored(resultText) };
  await upsertMessageEvent(session.id, result);
  expect((await readLatestUserMessage(session.id))?.messageId).toBe('tool-native');
  const receipt = await upsertMessageEvent(session.id, { ...result, mcpResult: true });
  expect(receipt.changed).toBe(true);
  await upsertMessageEvent(session.id, result);
  expect((await readLatestUserMessage(session.id))?.messageId).toBe('literal-person');
  expect((await readRecoveryBoundary(session.id))?.kind).toBe('user_message');
  expect((await readRecoveryBoundary(session.id))?.seq).not.toBe(receipt.event.seq);
  const brief = await buildLocalHistoryBrief(session.id);
  expect(brief.text).toContain('literal person text');
  expect(brief.text).not.toContain('INTERNAL_OUTPUT_SENTINEL');
});
async function tool(sessionId: string, callId: string, call: Partial<ToolCallRecord> & Pick<ToolCallRecord, 'tool' | 'summary'>): Promise<void> {
  await appendEvent(sessionId, { kind: 'tool_call', source: 'mcp', time: at(), call: {
    callId, attribution: 'agent', requestId: null, conversationId: null, attributionMethod: 'request_id',
    args: stored('{}'), result: stored('ok'), outcome: 'ok', durationMs: 5, ...call
  } });
}

it('synthesizes and persists a brief from prompts, plan, tools, workers and answers without the provider tab', async () => {
  const session = await createSession({ conversationId: 'local-handoff-a', title: 'Quota failover rewrite', provider: 'gemini' });
  await user(session.id, 'u1', 'Port the bridge to protocol 15 and keep the extension contract unchanged.');
  await assistant(session.id, 'a1', 'Reading the bridge first.', false);
  await tool(session.id, 'c1', { tool: 'read', summary: { title: 'Read src/main/bridge.ts', tone: 'neutral', kind: 'read' } });
  await tool(session.id, 'c2', {
    tool: 'apply_patch', summary: { title: 'Edited src/main/bridge.ts', metric: '+18 −4', tone: 'good', kind: 'edit' },
    changes: [{ path: 'src/main/bridge.ts', added: 18, removed: 4, approximate: false }]
  });
  await tool(session.id, 'c3', {
    tool: 'exec_command', outcome: 'process_exit_nonzero',
    summary: { title: 'Ran vitest run test/bridge.test.ts', metric: '✕ exit 1', tone: 'bad', kind: 'run' }
  });
  await tool(session.id, 'c4', { tool: 'agents', summary: { title: 'Spawned worker reviewer', tone: 'good', kind: 'session' } });
  await appendEvent(session.id, { kind: 'agent_message', source: 'app', time: at(), messageId: 'm1', from: 'reviewer', to: 'prime',
    message: stored('Two suites still fail on the cursor semantics.'), delivery: 'delivered' });
  await assistant(session.id, 'a1', 'The bridge compiles; two suites remain red because the /activity cursor advanced on read.');
  await user(session.id, 'u2', 'Fix the cursor so a peek never advances it.');
  await updateSessionPlan(session.id, 'local-handoff-a', { plan: [
    { step: 'Port routes', status: 'completed' },
    { step: 'Fix the /activity cursor', status: 'in_progress', details: 'Peek must not advance.' },
    { step: 'Run the full suite', status: 'pending' }
  ] }, 100);

  const result = await synthesizeLocalHistoryBrief(session.id, { reason: 'quota_failover' });
  expect(result.title).toBe('Quota failover rewrite');
  expect(result.turnCount).toBe(2);
  const text = result.summary;
  expect(text).toContain('reason: quota_failover');
  expect(text).toContain('hit its provider quota');
  expect(text).toContain('Port the bridge to protocol 15');
  expect(text).toContain('- Fix the cursor so a peek never advances it.');
  expect(text).toContain('3 steps: 1 completed, 1 in_progress, 1 pending. Current: Fix the /activity cursor.');
  expect(text).toContain('- src/main/bridge.ts (+18 −4)');
  expect(text).toContain('✓ Read src/main/bridge.ts');
  expect(text).toContain('✕ process_exit_nonzero Ran vitest run test/bridge.test.ts (✕ exit 1)');
  expect(text).toContain('✓ Spawned worker reviewer');
  expect(text).toContain('reviewer → prime: Two suites still fail on the cursor semantics.');
  expect(text).toContain('two suites remain red because the /activity cursor advanced on read');
  expect(text).not.toContain('Reading the bridge first.');
  expect(text).toContain('NEXT / DO NOT');
  // prepareHandoff froze the full plan checklist with the brief.
  expect(text).toContain('[in_progress] Fix the /activity cursor\nPeek must not advance.');
  expect(text.indexOf('## Original goal')).toBeLessThan(text.indexOf('## Latest assistant conclusions'));

  const saved = await readHandoff(session.id, result.handoffId);
  expect(saved?.text).toBe(text);
  expect(saved?.notes).toContain('local-history synthesis (quota_failover)');
  expect(saved?.provenance?.sourceConversationId).toBe('local-handoff-a');

  const again = await buildLocalHistoryBrief(session.id, { reason: 'quota_failover' });
  const repeat = await buildLocalHistoryBrief(session.id, { reason: 'quota_failover' });
  expect(again.text).toBe(repeat.text);
});

it('bounds the brief by maxChars while keeping the goal, the newest work and the closing instructions', async () => {
  const session = await createSession({ conversationId: 'local-handoff-b', title: 'Long session' });
  await user(session.id, 'goal', `GOAL-START ${'requirement detail '.repeat(800)}`);
  for (let index = 0; index < 60; index++) {
    await user(session.id, `q${index}`, `Follow-up request ${index}: ${'context '.repeat(40)}`);
    await tool(session.id, `t${index}`, { tool: 'exec_command', summary: { title: `Ran step ${index} ${'x'.repeat(80)}`, tone: 'good', kind: 'run' } });
    await assistant(session.id, `a${index}`, `Answer ${index}: ${'finding '.repeat(120)}`);
  }
  await assistant(session.id, 'final', `LATEST-CONCLUSION ${'verified '.repeat(50)}`);

  for (const maxChars of [3_000, 8_000]) {
    const result = await synthesizeLocalHistoryBrief(session.id, { maxChars });
    expect(result.summary.length).toBeLessThanOrEqual(maxChars);
    expect(result.summary.length).toBeGreaterThan(maxChars * 0.6);
    expect(result.summary).toContain('GOAL-START');
    expect(result.summary).toContain('chars omitted');
    expect(result.summary).toContain('LATEST-CONCLUSION');
    expect(result.summary).toContain('Ran step 59');
    expect(result.summary).toContain('Follow-up request 59');
    expect(result.summary).toMatch(/earlier tool calls omitted/);
    expect(result.summary.trimEnd().endsWith('Keep the saved plan current with update_plan and report what you verify.')).toBe(true);
    expect(result.turnCount).toBe(61);
  }
  const defaults = await buildLocalHistoryBrief(session.id);
  expect(defaults.text.length).toBeLessThanOrEqual(24_000);
  expect(defaults.text.length).toBeGreaterThan(8_000);
});

it('refuses a session that does not exist without writing anything', async () => {
  await expect(synthesizeLocalHistoryBrief('2026-01-01-deadbeef')).rejects.toThrow('does not exist');
});

it('supports automatic 400k compaction reason and automatic continuation lifecycle', async () => {
  const session = await createSession({ conversationId: 'local-handoff-auto', title: 'Gemini 400k Auto', provider: 'gemini' });
  await user(session.id, 'u-auto-1', 'Analyze the whole workspace and refactor the parser.');
  await assistant(session.id, 'a-auto-1', 'Parser modules updated; running verification next.');

  const result = await synthesizeLocalHistoryBrief(session.id, { reason: 'auto_compaction' });
  expect(result.summary).toContain('reason: auto_compaction');
  expect(result.summary).toContain('crossed its automatic compaction token threshold and was compacted locally.');
  const saved = await readHandoff(session.id, result.handoffId);
  expect(saved?.notes).toContain('local-history synthesis (auto_compaction)');

  const opened = await openLocalHistoryResumeNow(session.id, { reason: 'auto_compaction', automatic: true });
  expect(opened).toMatchObject({
    sessionId: session.id,
    automatic: true,
    state: 'awaiting-chat',
    sourceSend: { state: 'sent', messageId: null }
  });
  expect(continuationByToken(opened!.token)?.automatic).toBe(true);

  expect(await abortContinuationNow(opened!.token, 'cancelled')).toBe(true);
  expect(continuationByToken(opened!.token)?.state).toBe('aborted');
});
