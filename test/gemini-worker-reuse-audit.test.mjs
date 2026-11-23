import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { auditGeminiWorkerReuse } from '../scripts/gemini-worker-reuse-audit.mjs';

const roots = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

const conversationId = '22f18210a257c4a9';
const primeConversationId = '6affe7a1-d694-83ec-8b1f-f03d6981d61c';
const offeredAt = 200000;
const writeJson = async (file, value) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value));
};

async function fixture(options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-reuse-audit-'));
  roots.push(root);
  const info = {
    id: 'worker-30', role: 'worker', provider: 'gemini', model: 'neon',
    reasoningEffort: 'high', primeConversationId, conversationId,
    state: 'active', runId: 'run-1', lastRevivalCommandId: 'command-1',
    pending: 1, awaitingAck: 1, result: null, ...options.info
  };
  const queue = options.queue ?? [{ id: 'pending-1', offeredAt, ackedAt: null }];
  const swarm = { activeRuns: [{ agents: [{ info, queue }] }], dormantRuns: [] };
  const receipts = options.receipts ?? [{
    id: 'command-1', conversationId, committed: true, outcome: 'committed',
    completedAt: offeredAt
  }];
  const sessionMeta = {
    id: 'session-1', conversationId, activeTurnId: 'turn-10',
    lastTurnOutcome: 'interrupted', lastToolCallAt: offeredAt - 10000,
    contextTokens: 5724, ...options.sessionMeta
  };
  const events = options.events ?? [
    { kind: 'turn_start', time: offeredAt - 2000, turnId: 'turn-10' },
    { kind: 'chat_error', time: offeredAt + 600000, turnId: 'turn-10',
      message: { text: 'No visible progress for ten minutes. The app could not confirm that this turn finished.' } },
    { kind: 'progress', time: offeredAt + 605000, turnId: 'turn-10',
      message: { text: 'Reopened chat to recover an interrupted response.' } }
  ];
  const stateFile = path.join(root, 'state', 'swarm.json');
  await writeJson(stateFile, swarm);
  await writeJson(path.join(root, 'state', 'bridge-commands.json'), { receipts });
  if (options.blocks) await writeJson(path.join(root, 'state', 'blocked-chats.json'), options.blocks);
  await writeJson(path.join(root, 'sessions', 'session-1', 'meta.json'), sessionMeta);
  await fs.writeFile(path.join(root, 'sessions', 'session-1', 'events.jsonl'),
    events.map(event => JSON.stringify(event)).join('\n') + '\n');
  return { root, stateFile };
}

test('committed Send + no visible progress + no tool is unresolved and never replayable', async () => {
  const { root, stateFile } = await fixture();
  const before = await fs.readFile(stateFile);
  const result = await auditGeminiWorkerReuse(root, 'worker-30', conversationId);
  assert.equal(result.classification, 'committed_native_send_no_progress_unacknowledged');
  assert.equal(result.nativeReceipt.committed, true);
  assert.equal(result.nativeReceipt.exactConversation, true);
  assert.equal(result.broker.queue.unacked, 1);
  assert.equal(result.session.sinceOffer.toolCalls, 0);
  assert.equal(result.session.sinceOffer.noVisibleProgressErrors, 1);
  assert.equal(result.session.sinceOffer.recoveryReloads, 1);
  assert.equal(result.block.durableFilePresent, false);
  assert.equal(result.block.exactEntryPresent, false);
  assert.deepEqual(result.safety, {
    nativeResendAuthorized: false, manualAckAuthorized: false,
    automaticBlockReleaseAuthorized: false, noMutation: true
  });
  assert.deepEqual(await fs.readFile(stateFile), before);
});

test('queued ACK or wrong conversation receipt cannot prove committed native Send', async () => {
  const { root } = await fixture({ receipts: [{
    id: 'command-1', conversationId, outcome: 'queued', committed: false
  }] });
  const queued = await auditGeminiWorkerReuse(root, 'worker-30', conversationId);
  assert.equal(queued.nativeReceipt.committed, false);
  assert.equal(queued.classification, 'incomplete_or_indeterminate');

  await writeJson(path.join(root, 'state', 'bridge-commands.json'), { receipts: [{
    id: 'command-1', conversationId: 'aaaaaaaaaaaaaaaa', outcome: 'committed', committed: true
  }] });
  const foreign = await auditGeminiWorkerReuse(root, 'worker-30', conversationId);
  assert.equal(foreign.nativeReceipt.exactConversation, false);
  assert.equal(foreign.nativeReceipt.committed, false);
});

test('actual user block is only read, never released', async () => {
  const { root, stateFile } = await fixture({
    blocks: { version: 1, entries: [{ conversationId, blockedAt: 12345 }] }
  });
  const before = await fs.readFile(stateFile);
  const result = await auditGeminiWorkerReuse(root, 'worker-30', conversationId);
  assert.equal(result.block.durableFilePresent, true);
  assert.equal(result.block.exactEntryPresent, true);
  assert.equal(result.safety.automaticBlockReleaseAuthorized, false);
  assert.equal(result.classification, 'committed_native_send_no_progress_unacknowledged');
  assert.deepEqual(await fs.readFile(stateFile), before);
});

test('mismatched worker conversation or duplicate session is fail-closed', async () => {
  const { root } = await fixture();
  const wrong = await auditGeminiWorkerReuse(root, 'worker-30', 'aaaaaaaaaaaaaaaa');
  assert.equal(wrong.classification, 'identity_or_session_unproven');
  assert.equal(wrong.broker.exactOwnership, false);

  await writeJson(path.join(root, 'sessions', 'duplicate', 'meta.json'), { conversationId });
  const duplicate = await auditGeminiWorkerReuse(root, 'worker-30', conversationId);
  assert.equal(duplicate.classification, 'identity_or_session_unproven');
  assert.equal(duplicate.sessionMatches, 2);
  assert.equal(duplicate.safety.nativeResendAuthorized, false);
});

test('completed result with clean queue is only a terminal result signal, not invented E2E tool proof', async () => {
  const { root } = await fixture({
    info: { state: 'sleeping', result: 'RESULT: Complete', pending: 0, awaitingAck: 0 },
    queue: [], events: [{ kind: 'turn_end', time: offeredAt, outcome: 'completed' }]
  });
  const result = await auditGeminiWorkerReuse(root, 'worker-30', conversationId);
  assert.equal(result.classification, 'worker_terminal_result_present');
  assert.equal(result.session.sinceOffer, undefined);
  assert.equal(result.safety.nativeResendAuthorized, false);
});
