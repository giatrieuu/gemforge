/**
 * Comprehensive Wave 4 verification & falsification regression suite:
 *  1. Outbox fast paths (`src/main/session/input.ts`)
 *  2. Chronology, Store, Search, Plugin Refresh, Tunnel Locator & Continuation
 *  3. Bridge ledger write coalescing, Swarm O(1) indexes & cached session controls
 *  4. Falsification regressions for real bugs B5 (AGY retry + binary path cache) & B6 (`worker-broker-ops.ts`)
 *  5. Extension hot paths (`chatgpt-dom.js`, `content.js`, `fiber.js`, `background.js`)
 */
import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

const fsHooks = vi.hoisted(() => ({
  existsSyncCount: 0,
  statSyncCount: 0
}));

const storeHooks = vi.hoisted(() => ({
  findSessionByConversationCount: 0
}));

const electronMocks = vi.hoisted(() => ({
  getPath: vi.fn((_name: string) => ''),
  getAppPath: vi.fn(() => process.cwd())
}));

const terminalMock = vi.hoisted(() => ({
  updateCalls: 0
}));

vi.mock('../src/renderer/workspace-terminal.js', () => ({
  createWorkspaceTerminal: () => ({
    update: vi.fn(() => { terminalMock.updateCalls += 1; }),
    show: vi.fn(),
    hide: vi.fn(),
    newTab: vi.fn(() => null),
    tabs: vi.fn(() => []),
    selectTab: vi.fn(),
    closeTab: vi.fn()
  })
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const existsSync = ((...args: Parameters<typeof actual.existsSync>) => {
    fsHooks.existsSyncCount += 1;
    return actual.existsSync(...args);
  }) as typeof actual.existsSync;
  const statSync = ((...args: Parameters<typeof actual.statSync>) => {
    fsHooks.statSyncCount += 1;
    return actual.statSync(...args);
  }) as typeof actual.statSync;
  return {
    ...actual,
    existsSync,
    statSync,
    default: {
      ...actual,
      existsSync,
      statSync
    }
  };
});

vi.mock('electron', () => ({
  app: {
    on: vi.fn(),
    getPath: electronMocks.getPath,
    getAppPath: electronMocks.getAppPath,
    isPackaged: false,
    getVersion: () => '2.1.54'
  },
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    getSelectedStorageBackend: vi.fn(() => 'unknown'),
    encryptStringAsync: vi.fn(async (value: string) => Buffer.from(value, 'utf8')),
    decryptStringAsync: vi.fn(async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false }))
  },
  clipboard: { readText: () => '', writeText: () => undefined },
  shell: { openExternal: async () => undefined, openPath: async () => '' },
  nativeTheme: { themeSource: 'system' }
}));

vi.mock('../src/main/browser.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/browser.js')>()),
  isPreferredBrowserRunning: async () => true,
  openInPreferredBrowser: async () => undefined
}));

vi.mock('../src/main/session/store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/session/store.js')>();
  return {
    ...actual,
    findSessionByConversation: ((...args: Parameters<typeof actual.findSessionByConversation>) => {
      storeHooks.findSessionByConversationCount += 1;
      return actual.findSessionByConversation(...args);
    }) as typeof actual.findSessionByConversation
  };
});

import { promises as fs, readFileSync } from 'node:fs';
import {
  positionOf,
  projectTimeline,
  type Chronological,
  type RequestTurns,
  type TimelineTurns
} from '../src/shared/chronology.js';
import { toAgyConversationId } from '../src/shared/agy.js';
import { transcriptEntries } from '../src/shared/markdown-export.js';
import { UNATTRIBUTED_SESSION_TITLE, type SessionEvent, type SessionSummary } from '../src/shared/session.js';
import { defaultConfig, getConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initSecretsPath } from '../src/main/secrets.js';
import { flushDurable, initDurableStore, resetDurableForTests, writeDurableNow } from '../src/main/durable.js';
import { addProject } from '../src/main/projects.js';
import { resetWorkspaces, setWorkspaceFor } from '../src/main/workspace.js';
import {
  answerUserRequest,
  appendEvent,
  createSession,
  deleteSession,
  endSession,
  evictIdleOpenSessions,
  fileUserRequest,
  flushSessions,
  getSession,
  initSessionStore,
  readActivityEvents,
  readEvents,
  readRecentEvents,
  rebindSession,
  refuseAutomaticCompactionNow,
  resetSessionStoreForTests,
  setSessionOrigin,
  summariesForBrowserTabPolicy,
  updateSessionPlan,
  upsertMessageEvent,
  workerDescendantSessions
} from '../src/main/session/store.js';
import {
  acknowledgeToolInput,
  cancelInput,
  configureInputDelivery,
  enqueueInput,
  listInputs,
  offerToolInput,
  resetInputForTests
} from '../src/main/session/input.js';
import { findInSession, resetSessionSearchForTests } from '../src/main/session/search.js';
import {
  abortContinuation,
  openContinuationNow,
  repairPrimeFromResumeShadow,
  resetContinuationsForTests,
  restoreContinuations
} from '../src/main/session/continuation.js';
import { buildLocalHistoryBrief } from '../src/main/session/local-handoff.js';
import { resetRecorderForTests } from '../src/main/session/recorder.js';
import {
  pluginRefreshPublications,
  pluginRefreshSchemaIds,
  publishPluginSurface,
  resetPluginRefreshForTests,
  unpublishPluginSurface
} from '../src/main/plugin-refresh.js';
import { bundledVersion, resetTunnelLocatorCacheForTests } from '../src/main/tunnel/locate.js';
import {
  PRIME_ID,
  agentForConversation,
  agentForOwnedConversation,
  agentInfoForOwnedConversation,
  bindConversation,
  finishAgent,
  getSwarmAuthorityStoreHealth,
  hasUnresolvedAgentRequestOwners,
  isWorkerConversation,
  onSwarmPersistNow,
  reconcileAgentRequestOwners,
  resetAgentsForTests,
  resetSwarm,
  restoreSwarm,
  retiredWorkerForConversation,
  snapshotSwarm,
  spawn as spawnAgents,
  type SwarmSnapshot
} from '../src/main/agents.js';
import {
  captureWorkerGitPorcelainSnapshot,
  resetWorkerGitSnapshotsForTest
} from '../src/main/agent-admission.js';
import { ackBrokerReports, messageBrokerWorkers, offerBrokerReports } from '../src/main/worker-broker-ops.js';
import {
  admitAgyTurn,
  probeAgyStatus,
  resetAgyForTests,
  resolveAgyBinaryPath,
  setAgySpawnerForTests,
  terminateAllAgyRuns
} from '../src/main/agy.js';
import {
  executeAgySessionInput,
  resetAgySessionRunnerForTests,
  setAgySessionHooks
} from '../src/main/agy-session-runner.js';
import { disposeAgyWorkerBroker } from '../src/main/agy-worker-broker.js';
import { observeGeminiModels, resetGeminiModelsForTests } from '../src/main/gemini-models.js';
import { mainGeminiBrowserOwner } from '../src/main/gemini-main-browser-owner.js';
import { publishBridgeMcpEndpoint } from '../src/main/mcp/bridge-endpoint.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
import {
  DEFAULT_PORTS,
  bridgePort,
  resetBridgeForTests,
  selectGeminiEnrollment,
  sessionControlsFor,
  shutdownBridge,
  startBridge
} from '../src/main/bridge.js';
import { resetBlockedChatsForTests } from '../src/main/session/blocked-chats.js';
import { resetGoalStateForTests } from '../src/main/goal.js';

(DEFAULT_PORTS as unknown as number[]).splice(0, DEFAULT_PORTS.length, 0);

const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const chatgptDomSource = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
const contentSource = readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
const fiberSource = readFileSync(new URL('../extension/fiber.js', import.meta.url), 'utf8');
const backgroundSource = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');

function sliceSource(src: string, startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  if (start < 0) throw new Error(`Missing start marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  if (end < 0) throw new Error(`Missing end marker: ${endMarker}`);
  return src.slice(start, end);
}

const noopDeliveryHooks = {
  applyAutomation: async () => undefined,
  changed: () => undefined
};

function stored(text: string) {
  return { text, chars: text.length, truncated: false };
}

async function initTempRuntime(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  electronMocks.getPath.mockImplementation(() => dir);
  electronMocks.getAppPath.mockImplementation(() => process.cwd());
  initConfigPath(dir);
  initSecretsPath(dir);
  initDurableStore(dir);
  initSessionStore(dir);
  await saveConfig({
    ...defaultConfig(),
    sessions: { ...defaultConfig().sessions, record: true },
    multiAgent: { ...defaultConfig().multiAgent, enabled: true, allowUnattributedCalls: false, autoWorktrees: false }
  });
  return dir;
}

async function teardownTempRuntime(dir: string | null): Promise<void> {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetInputForTests();
  configureInputDelivery(noopDeliveryHooks);
  resetAgentsForTests();
  resetWorkerGitSnapshotsForTest();
  resetContinuationsForTests();
  resetSessionSearchForTests();
  resetRecorderForTests();
  resetPluginRefreshForTests();
  resetTunnelLocatorCacheForTests();
  resetGeminiModelsForTests();
  resetBlockedChatsForTests();
  resetGoalStateForTests();
  resetWorkspaces();
  resetAgySessionRunnerForTests();
  setAgySessionHooks({});
  await disposeAgyWorkerBroker().catch(() => undefined);
  await terminateAllAgyRuns().catch(() => undefined);
  resetAgyForTests();
  await flushSessions().catch(() => undefined);
  resetSessionStoreForTests();
  await flushDurable().catch(() => undefined);
  resetDurableForTests();
  if (dir) await removeTempDir(dir);
}

// ============================================================================
// 1. Outbox fast paths (`src/main/session/input.ts`)
// ============================================================================
describe('Wave 4.1 — Outbox fast paths (input.ts)', () => {
  let dir: string | null = null;

  beforeEach(async () => {
    dir = await initTempRuntime('gf-w4-input-');
    resetInputForTests();
    configureInputDelivery(noopDeliveryHooks);
  });

  afterEach(async () => {
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('skips disk I/O and redundant sweeps in acknowledgeToolInput / offerToolInput when idle', async () => {
    const conv = '11111111-1111-4111-8111-111111111101';
    const session = await createSession({ conversationId: conv, title: 'Idle outbox' });
    // Prime entries !== null with an empty outbox.
    expect(await listInputs()).toEqual([]);

    const readSpy = vi.spyOn(fs, 'readFile');
    const writeSpy = vi.spyOn(fs, 'writeFile');
    const renameSpy = vi.spyOn(fs, 'rename');
    const openSpy = vi.spyOn(fs, 'open');

    await acknowledgeToolInput(session.id, conv, 'req-idle-1', Date.now());
    const emptyBatch = await offerToolInput(session.id, conv, 'req-idle-1', Date.now());
    expect(emptyBatch).toEqual({ messages: [], reminder: '' });
    expect(readSpy).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
    expect(renameSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();

    // Enqueue and cancel a row so entries is non-empty but strictly terminal with no pending history.
    const row = await enqueueInput({
      id: randomUUID(),
      sessionId: session.id,
      text: 'cancelled message',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'gpt-6-thinking',
      reasoningEffort: 'high'
    });
    expect(await cancelInput(row.id)).toBe(true);
    readSpy.mockClear();
    writeSpy.mockClear();
    renameSpy.mockClear();
    openSpy.mockClear();

    await acknowledgeToolInput(session.id, conv, 'req-idle-2', Date.now());
    const afterTerminal = await offerToolInput(session.id, conv, 'req-idle-2', Date.now());
    expect(afterTerminal).toEqual({ messages: [], reminder: '' });
    expect(readSpy).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
    expect(renameSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('runs a single load/expireQueued pass in listInputs() and returns exact ordered rows', async () => {
    const conv = '11111111-1111-4111-8111-111111111102';
    const session = await createSession({ conversationId: conv, title: 'Ordered outbox' });
    const now = Date.now();
    const recordDelivered = vi.fn(async () => true);
    configureInputDelivery({ ...noopDeliveryHooks, recordDelivered });

    const rLate = await enqueueInput({
      id: randomUUID(),
      sessionId: session.id,
      text: 'third due',
      mode: 'after-turn',
      dueAt: now + 30_000,
      model: 'gpt-6-thinking',
      reasoningEffort: 'high'
    });
    const rEarly = await enqueueInput({
      id: randomUUID(),
      sessionId: session.id,
      text: 'first due',
      mode: 'after-turn',
      dueAt: now + 10_000,
      model: 'gpt-6-thinking',
      reasoningEffort: 'high'
    });
    const rMid = await enqueueInput({
      id: randomUUID(),
      sessionId: session.id,
      text: 'second due',
      mode: 'after-turn',
      dueAt: now + 20_000,
      model: 'gpt-6-thinking',
      reasoningEffort: 'high'
    });

    // Cold reload from disk so listInputs() performs load -> publishHistory(next) -> ordered(published).
    await flushDurable();
    resetInputForTests();
    const readSpy = vi.spyOn(fs, 'readFile');
    const listed = await listInputs();
    const inputReads = readSpy.mock.calls.filter(([file]) => String(file).endsWith('input.json'));
    expect(inputReads.length).toBe(1);
    expect(listed.map(r => r.id)).toEqual([rEarly.id, rMid.id, rLate.id]);

    // Warm repeat call reads disk 0 times and preserves exact order.
    readSpy.mockClear();
    const listedAgain = await listInputs();
    expect(readSpy).not.toHaveBeenCalled();
    expect(listedAgain.map(r => r.id)).toEqual([rEarly.id, rMid.id, rLate.id]);
    expect(recordDelivered).not.toHaveBeenCalled();
  });

  it('preserves 250ms expireQueued skip guard on forward jump, backward clock jump, and resetInputForTests()', async () => {
    vi.useFakeTimers();
    const t0 = 1_800_000_000_000;
    vi.setSystemTime(t0);
    const conv = '11111111-1111-4111-8111-111111111103';
    const session = await createSession({ conversationId: conv, provider: 'gemini', title: 'Expire guard' });

    const row = await enqueueInput({
      id: randomUUID(),
      sessionId: session.id,
      provider: 'gemini',
      text: 'auto browser message that should expire at +60s',
      mode: 'auto',
      dueAt: t0,
      model: 'neon',
      reasoningEffort: 'high'
    });

    // Warm pass sets lastExpireAt = t0, nextExpireDueAt = t0 + 60_000.
    const initial = await listInputs();
    expect(initial.find(r => r.id === row.id)?.state).toBe('queued');

    // Within 250ms skip window -> stays queued without rewriting input.json.
    const renameSpy = vi.spyOn(fs, 'rename');
    vi.setSystemTime(t0 + 100);
    expect((await listInputs()).find(r => r.id === row.id)?.state).toBe('queued');
    expect(renameSpy).not.toHaveBeenCalled();

    // Jump backward (now < lastExpireAt) -> guard MUST NOT skip sweep (re-anchors lastExpireAt cleanly).
    const nowSpy = vi.spyOn(Date, 'now');
    vi.setSystemTime(t0 - 500);
    nowSpy.mockClear();
    const afterBackward = await listInputs();
    expect(afterBackward.find(r => r.id === row.id)?.state).toBe('queued');
    // load() reads Date.now() once, then expireQueued() reads Date.now() when it runs (>= 2 calls vs 1 on skip).
    expect(nowSpy.mock.calls.length).toBeGreaterThanOrEqual(2);

    // Jump forward past dueAt + 60_000 -> must expire cleanly to 'failed'.
    vi.setSystemTime(t0 + 60_005);
    const expired = await listInputs();
    expect(expired.find(r => r.id === row.id)?.state).toBe('failed');
    expect(expired.find(r => r.id === row.id)?.error).toContain('60 seconds');

    // Also verify exact deadline just inside 250ms of the previous sweep (now - lastExpireAt < 250 but now >= nextExpireDueAt).
    await flushDurable();
    resetInputForTests();
    const t1 = t0 + 200_000;
    vi.setSystemTime(t1);
    const row2 = await enqueueInput({
      id: randomUUID(),
      sessionId: session.id,
      provider: 'gemini',
      text: 'expires 50ms after warm sweep',
      mode: 'auto',
      dueAt: t1,
      model: 'neon',
      reasoningEffort: 'high'
    });
    vi.setSystemTime(t1 + 59_950);
    expect((await listInputs()).find(r => r.id === row2.id)?.state).toBe('queued');
    // Only +50ms later (< 250ms guard), yet now >= nextExpireDueAt (t1 + 60_000)!
    vi.setSystemTime(t1 + 60_000);
    expect((await listInputs()).find(r => r.id === row2.id)?.state).toBe('failed');

    // resetInputForTests() resets guard variables so a subsequent call at an earlier timestamp reloads cleanly.
    resetInputForTests();
    vi.setSystemTime(t0);
    const reloaded = await listInputs();
    expect(reloaded.some(r => r.id === row2.id && r.state === 'failed')).toBe(true);
  });
});

// ============================================================================
// 2. Chronology, Store, Search, Plugin Refresh, Tunnel Locator & Continuation
// ============================================================================
describe('Wave 4.2 — Chronology, Store, Search, Refresh, Locator & Continuation', () => {
  let dir: string | null = null;

  beforeEach(async () => {
    dir = await initTempRuntime('gf-w4-store-');
    storeHooks.findSessionByConversationCount = 0;
  });

  afterEach(async () => {
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('projectTimeline returns [] on empty, skips eager sorts/scans on tagged entries, and matches baseline on mixed/continued histories', () => {
    expect(projectTimeline([], {}, {})).toEqual([]);

    const turns: TimelineTurns = {
      t1: { origin: 1, time: 1000, endTime: 2000, endOrigin: 10 },
      t2: { origin: 11, time: 3000, endTime: 4000, endOrigin: 20 },
      t3: { origin: 21, time: 5000, endTime: 6000, endOrigin: 30 }
    };
    const taggedEntries: Chronological[] = [
      { seq: 1, time: 1000, kind: 'turn_start', turnId: 't1' },
      { seq: 2, time: 1100, kind: 'user_message', turnId: 't1', messageId: 'u1' },
      { seq: 3, time: 1200, kind: 'tool_call', turnId: 't1', source: 'mcp' },
      { seq: 4, time: 1500, kind: 'assistant_message', turnId: 't1', messageId: 'a1', final: true },
      { seq: 11, time: 3000, kind: 'turn_start', turnId: 't2' },
      { seq: 12, time: 3500, kind: 'assistant_message', turnId: 't2', messageId: 'a2', final: true }
    ];

    let messageIterations = 0;
    const lazyMessages: Iterable<Chronological> = {
      [Symbol.iterator]() {
        messageIterations += 1;
        return taggedEntries[Symbol.iterator]();
      }
    };
    const sortSpy = vi.spyOn(Array.prototype, 'sort');
    const projectedTagged = projectTimeline(taggedEntries, turns, {}, lazyMessages);
    expect(sortSpy).not.toHaveBeenCalled();
    expect(messageIterations).toBe(0);
    expect(projectedTagged).toHaveLength(taggedEntries.length);
    expect(projectedTagged.every(item => typeof item.turnOrigin === 'number')).toBe(true);
    sortSpy.mockRestore();

    // Mixed history: tagged + untagged response-key anchor + untagged late authored assistant + untagged tool + continued turn.
    const mixedTurns: TimelineTurns = {
      c2: { origin: 20, time: 2000, endTime: 2900, endOrigin: 29 },
      c1: { origin: 1, time: 1000, endTime: 1900, endOrigin: 10, continued: true },
      c3: { origin: 30, time: 3000, endTime: 3900, endOrigin: 39 }
    };
    const requests: RequestTurns = {
      'req-c1': { turnId: 'c1', conversationId: 'conv-mix', origin: 5 }
    };
    const workUuid = '11111111-1111-4111-8111-111111111111';
    const exchUuid = '22222222-2222-4222-8222-222222222222';
    const anchorMsg: Chronological = {
      seq: 6, time: 1300, source: 'extension', kind: 'assistant_message', turnId: 'c1',
      messageId: `assistant:${workUuid}:${exchUuid}:1700000001300`,
      final: false, contentSeq: 6
    };
    const mixedEntries: Chronological[] = [
      anchorMsg,
      // Continued final message from c1 settled after c2 opened -> moves into c2 (origin 20).
      {
        seq: 25, origin: 7, settledAtSeq: 25, time: 2500, kind: 'assistant_message',
        turnId: 'c1', messageId: 'a-cont', final: true, contentSeq: 25
      },
      // Untagged sibling sharing native response working/exchange UUIDs with anchorMsg -> resolves via responses map to c1 (origin 1).
      {
        seq: 35, time: 3400, source: 'extension', kind: 'assistant_message',
        messageId: `assistant:33333333-3333-4333-8333-333333333333:${workUuid}:${exchUuid}`,
        final: true
      },
      // Untagged late assistant message authored during c2 (time 2200) written at seq 36.
      {
        seq: 36, time: 3600, authoredAt: 2200, kind: 'assistant_message',
        messageId: 'a-late', final: true
      },
      // Untagged tool_call with request proof pointing to c1.
      {
        seq: 37, time: 3700, kind: 'tool_call', source: 'mcp',
        call: { attribution: 'request_id', requestId: 'req-c1', conversationId: 'conv-mix' }
      },
      // Untagged tool_call without request proof placed by binary search into c2 (origin 20..29).
      {
        seq: 24, time: 2400, kind: 'tool_call', source: 'app'
      }
    ];
    const mixedOut = projectTimeline(mixedEntries, mixedTurns, requests, [anchorMsg]);
    expect(mixedOut.map(e => ({ seq: e.seq, turnOrigin: e.turnOrigin }))).toEqual([
      { seq: 6, turnOrigin: 1 },
      { seq: 25, turnOrigin: 20 },
      { seq: 35, turnOrigin: 1 },
      { seq: 36, turnOrigin: 20 },
      { seq: 37, turnOrigin: 1 },
      { seq: 24, turnOrigin: 20 }
    ]);
  });

  it('readRecentEvents(id, 1) preserves exact chronological semantics across many events and turns (in-memory & disk)', async () => {
    const conv = '22222222-2222-4222-8222-222222222201';
    const session = await createSession({ conversationId: conv, title: 'Large recent events' });
    const baseTime = 1_750_000_000_000;
    for (let t = 0; t < 40; t++) {
      const turnId = `turn-${t}`;
      await appendEvent(session.id, { time: baseTime + t * 100, source: 'extension', turnId, kind: 'turn_start' });
      for (let e = 0; e < 5; e++) {
        await appendEvent(session.id, {
          time: baseTime + t * 100 + e + 1,
          source: 'app',
          turnId,
          kind: 'note',
          message: stored(`work-${t}-${e}`)
        });
      }
      await appendEvent(session.id, { time: baseTime + t * 100 + 50, source: 'extension', turnId, kind: 'turn_end', outcome: 'completed' });
    }
    const all = await readEvents(session.id);
    expect(all.length).toBe(40 * 7);
    const newest = all[all.length - 1]!;

    const recentMem = await readRecentEvents(session.id, 1);
    expect(recentMem).toHaveLength(1);
    expect(recentMem[0]!.seq).toBe(newest.seq);
    expect(recentMem[0]!.kind).toBe('turn_end');

    // Verify from-disk backwards scan returns identical event after evicting open session.
    await flushSessions();
    await evictIdleOpenSessions(0, Date.now() + 60_000);
    const recentDisk = await readRecentEvents(session.id, 1);
    expect(recentDisk).toHaveLength(1);
    expect(recentDisk[0]!.seq).toBe(newest.seq);
    expect(recentDisk[0]!.kind).toBe('turn_end');
  });

  it('readActivityEvents O(1) empty poll fast path, read-after-write barrier when pendingWrites > 0, and binary-search delta', async () => {
    const conv = '22222222-2222-4222-8222-222222222202';
    const session = await createSession({ conversationId: conv, title: 'Activity polling' });
    const openMsg = await upsertMessageEvent(session.id, {
      time: 1000,
      source: 'extension',
      kind: 'user_message',
      messageId: 'u-open',
      message: stored('Opening prompt')
    });
    for (let i = 0; i < 60; i++) {
      await appendEvent(session.id, {
        time: 1100 + i,
        source: 'app',
        kind: 'note',
        message: stored(`tick-${i}`)
      });
    }
    const initial = await readActivityEvents(session.id, 0);
    expect(initial.events.length).toBe(61);
    expect(initial.openingUserMessage?.messageId).toBe(openMsg.event.messageId);
    const nextCursor = Math.max(...initial.events.map(e => e.seq)) + 1;

    // 1. O(1) empty-poll fast path (no sort, no disk read).
    const sortSpy = vi.spyOn(Array.prototype, 'sort');
    const readSpy = vi.spyOn(fs, 'readFile');
    const emptyPoll = await readActivityEvents(session.id, nextCursor);
    expect(emptyPoll.events).toEqual([]);
    expect(emptyPoll.reset).toBe(false);
    expect(emptyPoll.openingUserMessage?.messageId).toBe('u-open');
    expect(emptyPoll.resumeBoundary).toBe(0);
    expect(sortSpy).not.toHaveBeenCalled();
    expect(readSpy).not.toHaveBeenCalled();
    sortSpy.mockRestore();
    readSpy.mockRestore();

    // 2. Read-after-write barrier when pendingWrites > 0 (do NOT await append before calling readActivityEvents).
    const writePromise = appendEvent(session.id, {
      time: 2000,
      source: 'app',
      kind: 'note',
      message: stored('concurrent-barrier-event')
    });
    const barrierPoll = await readActivityEvents(session.id, nextCursor);
    const appended = await writePromise;
    expect(barrierPoll.events.map(e => e.seq)).toEqual([appended.seq]);
    expect(barrierPoll.events[0]!.kind === 'note' && barrierPoll.events[0]!.message.text).toBe('concurrent-barrier-event');

    // 3. Incremental binary search returns exact delta slice including canonical message revisions.
    const a1 = await appendEvent(session.id, { time: 2010, source: 'app', kind: 'note', message: stored('delta-a') });
    const m1 = await upsertMessageEvent(session.id, {
      time: 2020,
      source: 'extension',
      kind: 'assistant_message',
      messageId: 'a-msg-1',
      final: true,
      message: stored('Final delta reply')
    });
    const a2 = await appendEvent(session.id, { time: 2030, source: 'app', kind: 'note', message: stored('delta-b') });

    const delta = await readActivityEvents(session.id, a1.seq);
    expect(delta.reset).toBe(false);
    expect(delta.events.map(e => e.seq)).toEqual([a1.seq, m1.event.seq, a2.seq]);
    const capped = await readActivityEvents(session.id, a1.seq, 2);
    expect(capped.events.map(e => e.seq)).toEqual([a1.seq, m1.event.seq]);
  });

  it('writeSummary skips fsync/durable file writes when serialized === cachedCurrentJson', async () => {
    const conv = '22222222-2222-4222-8222-222222222203';
    const session = await createSession({ conversationId: conv, title: 'Summary dedup' });
    await flushSessions();

    const openSpy = vi.spyOn(fs, 'open');
    const renameSpy = vi.spyOn(fs, 'rename');

    await refuseAutomaticCompactionNow(session.id, conv, 'turn-1');
    const metaRenamesFirst = renameSpy.mock.calls.filter(([, dest]) => String(dest).endsWith('meta.json'));
    const metaOpensFirst = openSpy.mock.calls.filter(([file]) => String(file).includes('meta.json'));
    expect(metaRenamesFirst.length).toBeGreaterThanOrEqual(1);
    expect(metaOpensFirst.length).toBeGreaterThanOrEqual(1);

    // Repeating with identical payload yields serialized === cachedCurrentJson -> 0 durable writes.
    openSpy.mockClear();
    renameSpy.mockClear();
    await refuseAutomaticCompactionNow(session.id, conv, 'turn-1');
    expect(renameSpy.mock.calls.filter(([, dest]) => String(dest).endsWith('meta.json'))).toHaveLength(0);
    expect(openSpy.mock.calls.filter(([file]) => String(file).includes('meta.json'))).toHaveLength(0);

    // Mutating the refusal turnId triggers a real write again.
    await refuseAutomaticCompactionNow(session.id, conv, 'turn-2');
    expect(renameSpy.mock.calls.filter(([, dest]) => String(dest).endsWith('meta.json'))).toHaveLength(1);
  });

  it('findInSession computes exact match positions matching multi-revision/non-final legacy reference in O(E)', async () => {
    const conv = '22222222-2222-4222-8222-222222222204';
    const session = await createSession({ conversationId: conv, title: 'Find positions' });
    // User message matching query.
    await upsertMessageEvent(session.id, {
      time: 1000,
      source: 'extension',
      kind: 'user_message',
      messageId: 'u-1',
      message: stored('Find alpha-token in the code')
    });
    // Canonical assistant message revised later (keeps earlier origin!).
    await upsertMessageEvent(session.id, {
      time: 1100,
      source: 'extension',
      kind: 'assistant_message',
      messageId: 'a-canon',
      final: false,
      message: stored('Draft without keyword')
    });
    await appendEvent(session.id, { time: 1150, source: 'app', kind: 'note', message: stored('spacer-1') });
    await appendEvent(session.id, { time: 1160, source: 'app', kind: 'note', message: stored('spacer-2') });
    await upsertMessageEvent(session.id, {
      time: 1200,
      source: 'extension',
      kind: 'assistant_message',
      messageId: 'a-canon',
      final: true,
      message: stored('Revised **alpha-token:** `found`')
    });
    // Legacy multi-revision non-final + final rows appended directly to events.jsonl (no canonical shard).
    const legacyEarly = await appendEvent(session.id, {
      time: 1300,
      source: 'extension',
      kind: 'assistant_message',
      messageId: 'a-legacy',
      final: false,
      message: stored('streaming...')
    });
    await appendEvent(session.id, { time: 1350, source: 'app', kind: 'note', message: stored('spacer-3') });
    const legacyFinal = await appendEvent(session.id, {
      time: 1400,
      source: 'extension',
      kind: 'assistant_message',
      messageId: 'a-legacy',
      final: true,
      message: stored('Legacy completed alpha-token answer')
    });

    const events = await readEvents(session.id, { kinds: ['user_message', 'assistant_message'] });
    const expected = transcriptEntries(events).map(entry => {
      const ev = events.find(candidate => candidate.seq === entry.seq) as Extract<SessionEvent, { kind: 'user_message' | 'assistant_message' }>;
      const messageId = ev.messageId ?? null;
      const position = Math.min(
        ...events
          .filter(other => other === ev || (messageId !== null && other.kind === ev.kind && other.messageId === messageId))
          .map(other => positionOf(other))
      );
      return { seq: ev.seq, kind: ev.kind, messageId, position };
    });

    const found = await findInSession(session.id, 'alpha-token');
    expect(found).toEqual(expected);
    // Explicitly assert the legacy multi-revision entry reports the earlier non-final position.
    const legacyMatch = found.find(m => m.messageId === 'a-legacy');
    expect(legacyMatch).toEqual({
      seq: legacyFinal.seq,
      kind: 'assistant_message',
      messageId: 'a-legacy',
      position: positionOf(legacyEarly)
    });
  });

  it('pluginRefreshSchemaIds() matches pluginRefreshPublications() without calling structuredClone', () => {
    resetPluginRefreshForTests();
    publishPluginSurface('core', 'GemForge Core', '2.1.54', 'inst', [
      { name: 'read', description: 'Read files', inputSchema: { type: 'object', properties: { paths: { type: 'array' } } } }
    ]);
    publishPluginSurface('desktop', 'GemForge Desktop', '2.1.54', 'inst', [
      { name: 'screenshot', description: 'Capture', inputSchema: { type: 'object', properties: {} } }
    ]);

    const cloneSpy = vi.spyOn(globalThis, 'structuredClone');
    const ids = pluginRefreshSchemaIds();
    expect(cloneSpy).not.toHaveBeenCalled();

    const pubs = pluginRefreshPublications();
    expect(cloneSpy).toHaveBeenCalledTimes(1);
    const expected = Object.fromEntries(pubs.map(p => [p.surface, p.schemaId]));
    expect(ids).toEqual(expected);

    unpublishPluginSurface('desktop');
    expect(pluginRefreshSchemaIds()).toEqual({ core: expected['core'] });
  });

  it('bundledVersion() caches value without repeating fs.existsSync and resets cleanly', async () => {
    const fakeApp = path.join(dir!, 'fake-app');
    const tunnelDir = path.join(fakeApp, 'resources', 'tunnel');
    await fs.mkdir(tunnelDir, { recursive: true });
    await fs.writeFile(path.join(tunnelDir, 'VERSION'), '9.8.7\n', 'utf8');
    electronMocks.getAppPath.mockReturnValue(fakeApp);

    resetTunnelLocatorCacheForTests();
    fsHooks.existsSyncCount = 0;
    expect(bundledVersion()).toBe('9.8.7');
    expect(fsHooks.existsSyncCount).toBeGreaterThan(0);

    // Mutate file on disk; second call must return cached value with 0 existsSync calls.
    await fs.writeFile(path.join(tunnelDir, 'VERSION'), '9.9.9\n', 'utf8');
    fsHooks.existsSyncCount = 0;
    expect(bundledVersion()).toBe('9.8.7');
    expect(fsHooks.existsSyncCount).toBe(0);

    // After reset, cache misses and reads updated VERSION.
    resetTunnelLocatorCacheForTests();
    fsHooks.existsSyncCount = 0;
    expect(bundledVersion()).toBe('9.9.9');
    expect(fsHooks.existsSyncCount).toBeGreaterThan(0);

    // Negative cache (missing directory) also skips existsSync on repeat calls.
    electronMocks.getAppPath.mockReturnValue(path.join(dir!, 'no-tunnel-app'));
    resetTunnelLocatorCacheForTests();
    fsHooks.existsSyncCount = 0;
    expect(bundledVersion()).toBeNull();
    expect(fsHooks.existsSyncCount).toBeGreaterThan(0);
    fsHooks.existsSyncCount = 0;
    expect(bundledVersion()).toBeNull();
    expect(fsHooks.existsSyncCount).toBe(0);
  });

  it('workerDescendantSessions returns exact BFS descendants excluding root, tracks parent changes/deletes, and clears on reset', async () => {
    const root = await createSession({ conversationId: 'conv-root', title: 'Root Prime' });
    const otherRoot = await createSession({ conversationId: 'conv-other', title: 'Other Prime' });
    const c1 = await createSession({ conversationId: 'conv-c1', title: 'Child 1' });
    const c2 = await createSession({ conversationId: 'conv-c2', title: 'Child 2' });
    const gc1 = await createSession({ conversationId: 'conv-gc1', title: 'Grandchild 1' });
    const helper = await createSession({ conversationId: 'conv-hlp', title: 'Helper' });

    await setSessionOrigin(c1.id, { kind: 'worker', agentId: 'worker-1', task: 'child 1', fromSessionId: root.id }, 'Child 1');
    await setSessionOrigin(c2.id, { kind: 'worker', agentId: 'worker-2', task: 'child 2', fromSessionId: root.id }, 'Child 2');
    await setSessionOrigin(gc1.id, { kind: 'worker', agentId: 'worker-3', task: 'grandchild 1', fromSessionId: c1.id }, 'Grandchild 1');
    await setSessionOrigin(helper.id, { kind: 'helper', agentId: 'helper-1', task: 'assist', fromSessionId: root.id }, 'Helper');

    const desc = await workerDescendantSessions(root.id, 50);
    expect(desc.map(d => d.id)).not.toContain(root.id);
    expect(desc.map(d => d.id)).not.toContain(helper.id);
    expect(new Set(desc.slice(0, 2).map(d => d.id))).toEqual(new Set([c1.id, c2.id]));
    expect(desc[2]!.id).toBe(gc1.id);

    // Limit cap respected.
    expect(await workerDescendantSessions(root.id, 2)).toHaveLength(2);

    // Reparent c1 (and thus subtree gc1) under otherRoot.
    await setSessionOrigin(c1.id, { kind: 'worker', agentId: 'worker-1', task: 'child 1', fromSessionId: otherRoot.id }, 'Child 1');
    expect((await workerDescendantSessions(root.id, 50)).map(d => d.id)).toEqual([c2.id]);
    expect((await workerDescendantSessions(otherRoot.id, 50)).map(d => d.id)).toEqual([c1.id, gc1.id]);

    // Deleting c2 removes it immediately.
    await deleteSession(c2.id);
    expect(await workerDescendantSessions(root.id, 50)).toEqual([]);

    // Evict to ensure catalog index (not only open overlay) stays synchronized, then reset into empty root.
    await flushSessions();
    await evictIdleOpenSessions(0, Date.now() + 60_000);
    expect((await workerDescendantSessions(otherRoot.id, 50)).map(d => d.id)).toEqual([c1.id, gc1.id]);

    const freshDir = await makeTempDir('gf-w4-empty-store-');
    try {
      resetSessionStoreForTests();
      initSessionStore(freshDir);
      expect(await workerDescendantSessions(otherRoot.id, 50)).toEqual([]);
    } finally {
      resetSessionStoreForTests();
      initSessionStore(dir!);
      await removeTempDir(freshDir);
    }
  });

  it('summariesForBrowserTabPolicy returns open bound, extraSessionId, and retained Gemini without closed ChatGPT/AGY sessions', async () => {
    const openGpt = await createSession({ conversationId: 'conv-open-gpt', provider: 'chatgpt', title: 'Open GPT' });
    const closedGpt = await createSession({ conversationId: 'conv-closed-gpt', provider: 'chatgpt', title: 'Closed GPT' });
    const closedAgy = await createSession({ conversationId: toAgyConversationId('11111111-1111-4111-8111-111111111199'), provider: 'agy', title: 'Closed AGY' });
    const extraClosedGpt = await createSession({ conversationId: 'conv-extra-gpt', provider: 'chatgpt', title: 'Extra GPT' });
    const retainedGemPrime = await createSession({ conversationId: 'a000000000000001', provider: 'gemini', title: 'Closed Gemini Prime' });
    const closedGemWorker = await createSession({ conversationId: 'a000000000000002', provider: 'gemini', title: 'Closed Gemini Worker' });
    await setSessionOrigin(closedGemWorker.id, { kind: 'worker', agentId: 'worker-1', task: 'worker task', fromSessionId: retainedGemPrime.id }, 'Closed Gemini Worker');

    await endSession(closedGpt.id);
    await endSession(closedAgy.id);
    await endSession(extraClosedGpt.id);
    await endSession(retainedGemPrime.id);
    await endSession(closedGemWorker.id);
    await flushSessions();
    await evictIdleOpenSessions(0, Date.now() + 60_000);

    const openSet = new Set(['conv-open-gpt']);
    const picked = await summariesForBrowserTabPolicy(openSet, extraClosedGpt.id);
    const ids = new Set(picked.map(s => s.id));
    expect(ids.has(openGpt.id)).toBe(true);
    expect(ids.has(extraClosedGpt.id)).toBe(true);
    expect(ids.has(retainedGemPrime.id)).toBe(true);
    expect(ids.has(closedGpt.id)).toBe(false);
    expect(ids.has(closedAgy.id)).toBe(false);
    expect(ids.has(closedGemWorker.id)).toBe(false);
  });

  it('repairPrimeFromResumeShadow caches non-shadow lookups and clears on continuation changes, rebind, and reset', async () => {
    const conv = '33333333-3333-4333-8333-333333333301';
    const session = await createSession({ conversationId: conv, title: 'Ordinary Prime' });
    storeHooks.findSessionByConversationCount = 0;

    // First lookup hits findSessionByConversation and caches conv.
    expect(await repairPrimeFromResumeShadow(conv)).toBe(false);
    expect(storeHooks.findSessionByConversationCount).toBe(1);

    // Subsequent lookups hit verifiedNonShadowChats without calling findSessionByConversation.
    for (let i = 0; i < 5; i++) {
      expect(await repairPrimeFromResumeShadow(conv)).toBe(false);
    }
    expect(storeHooks.findSessionByConversationCount).toBe(1);

    // Unknown conversation (no session) is NOT cached.
    expect(await repairPrimeFromResumeShadow('33333333-3333-4333-8333-999999999999')).toBe(false);
    expect(await repairPrimeFromResumeShadow('33333333-3333-4333-8333-999999999999')).toBe(false);
    expect(storeHooks.findSessionByConversationCount).toBe(3);

    // Opening / aborting a continuation clears verifiedNonShadowChats.
    const opened = await openContinuationNow(session.id, conv, false, null);
    expect(await repairPrimeFromResumeShadow(conv)).toBe(false);
    expect(storeHooks.findSessionByConversationCount).toBe(4);
    abortContinuation(opened.token, 'test cleanup');
    expect(await repairPrimeFromResumeShadow(conv)).toBe(false);
    expect(storeHooks.findSessionByConversationCount).toBe(5);

    // restoreContinuations also clears cache.
    await restoreContinuations(null);
    expect(await repairPrimeFromResumeShadow(conv)).toBe(false);
    expect(storeHooks.findSessionByConversationCount).toBe(6);

    // resetContinuationsForTests clears cache.
    resetContinuationsForTests();
    expect(await repairPrimeFromResumeShadow(conv)).toBe(false);
    expect(storeHooks.findSessionByConversationCount).toBe(7);

    // rebindSession bumps sessionAttachmentFence() and invalidates cache.
    const conv2 = '33333333-3333-4333-8333-333333333302';
    await rebindSession(session.id, conv2, 'manual');
    expect(await repairPrimeFromResumeShadow(conv2)).toBe(false);
    expect(storeHooks.findSessionByConversationCount).toBe(8);
  });
});

// ============================================================================
// 3. Bridge ledger coalescing, Swarm O(1) indexes & cached sessionControlsFor
// ============================================================================
describe('Wave 4.3 — Bridge ledger coalescing, Swarm O(1) indexes & sessionControlsFor cache', () => {
  let dir: string | null = null;
  let workspaceDir = '';
  let mcpEndpoint: McpEndpoint | null = null;
  let baseUrl = '';
  let bridgeToken = '';

  function bridgeRequest(
    method: string,
    routePath: string,
    options: { auth?: string | null; body?: unknown; browser?: string; geminiProof?: string } = {}
  ): Promise<{ status: number; body: any }> {
    return new Promise((resolve, reject) => {
      const data = options.body === undefined ? undefined : JSON.stringify(options.body);
      const url = new URL(routePath, baseUrl);
      const authHeader = options.auth === null ? undefined : `Bearer ${options.auth ?? bridgeToken}`;
      const headers: Record<string, string> = {
        origin: EXTENSION_ORIGIN,
        ...(authHeader ? { authorization: authHeader } : {}),
        'x-extension-version': APP_VERSION,
        'x-extension-protocol': String(BRIDGE_PROTOCOL),
        'x-extension-host': 'browser',
        ...(options.browser ? { 'x-extension-browser': options.browser } : {}),
        ...(options.geminiProof ? { 'x-extension-gemini-proof': options.geminiProof } : {}),
        ...(data ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(data)) } : {})
      };
      const req = http.request(url, { method, headers }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null });
        });
      });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }

  beforeEach(async () => {
    dir = await initTempRuntime('gf-w4-bridge-');
    workspaceDir = path.join(dir, 'workspace');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(path.join(workspaceDir, 'sample.txt'), 'wave4-content\n', 'utf8');
    await saveConfig({
      ...getConfig(),
      roots: [{ name: 'workspace', path: workspaceDir }],
      capabilities: {
        ...getConfig().capabilities,
        read: true,
        edit: true
      }
    });
    mainGeminiBrowserOwner.revoke();
    resetBridgeForTests();
    const listeningPort = await startBridge();
    expect(listeningPort).toBeGreaterThan(0);
    baseUrl = `http://127.0.0.1:${listeningPort}`;
    const hello = await bridgeRequest('GET', '/hello', { auth: null });
    const paired = await bridgeRequest('POST', '/pair', {
      auth: null,
      body: { nonce: hello.body.pairNonce }
    });
    bridgeToken = paired.body.token;
  });

  afterEach(async () => {
    if (mcpEndpoint) {
      await mcpEndpoint.stop().catch(() => undefined);
      mcpEndpoint = null;
    }
    publishBridgeMcpEndpoint({});
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('coalesces concurrent /mcp-bridge/call durable ledger writes (< 2*N), enforces 409 conflict, and replays completed results', async () => {
    const browserId = 'w4burstbrowser000001';
    const slotId = 'slot-w4burst111111';
    const profileDir = path.join(dir!, slotId, 'gemini-staging-chrome-profile');
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(
      path.join(profileDir, '.cos-staging-profile.json'),
      JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile: profileDir }),
      'utf8'
    );
    const proof = mainGeminiBrowserOwner.enrollAfterNativeApproval({
      approved: true,
      profilePath: profileDir,
      extensionOrigin: EXTENSION_ORIGIN,
      browserId,
      bridgePort: bridgePort()!,
      tier: 'pro',
      slotId,
      label: 'Pro Burst'
    })!;
    expect(proof).toBeTruthy();
    expect(mainGeminiBrowserOwner.selectSlot(slotId)).toBe(true);
    await selectGeminiEnrollment(slotId);
    observeGeminiModels(
      { ok: true, state: 'open', modes: [{ modeId: 'neon-w4', label: '4 Neon', enabled: true, efforts: ['high'] }] },
      { slotId, accountTier: 'pro', passive: true }
    );

    mcpEndpoint = await startMcpServer(() => {
      const cfg = getConfig();
      return { roots: cfg.roots, caps: cfg.capabilities, readOnly: cfg.readOnly, sessionTools: cfg.sessions.record, agentTools: false };
    });
    publishBridgeMcpEndpoint({ core: mcpEndpoint.urls.core });

    const conv = 'f400000000000001';
    const inputId = randomUUID();
    await enqueueInput({
      id: inputId,
      sessionId: null,
      provider: 'gemini',
      geminiChatMode: 'chat',
      text: 'Drive Wave 4 burst test',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'neon',
      reasoningEffort: 'high'
    });
    const source = { tab: 101, documentId: `doc-${conv}`, navigationEpoch: 0 };
    const owner = `${source.tab}:${source.documentId}:0`;
    expect((await bridgeRequest('POST', '/input/claim', {
      browser: browserId, geminiProof: proof,
      body: { id: inputId, owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source }
    })).status).toBe(200);
    expect((await bridgeRequest('POST', '/input/claim', {
      browser: browserId, geminiProof: proof,
      body: { id: inputId, owner, conversationId: null, authorize: true }
    })).body).toEqual({ ok: true });
    const ackSource = { ...source, navigationEpoch: 1 };
    expect((await bridgeRequest('POST', '/input/ack', {
      browser: browserId, geminiProof: proof,
      body: { id: inputId, owner, conversationId: conv, messageId: `u-${conv}`, provider: 'gemini', source: ackSource }
    })).body).toEqual({ ok: true, geminiPrime: true });

    // Count durable renames to `mcp-bridge-calls.json` across an 8-call concurrent burst.
    const realRename = fs.rename.bind(fs);
    let ledgerWrites = 0;
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (String(newPath).endsWith('mcp-bridge-calls.json')) {
        ledgerWrites += 1;
        // Brief realistic NTFS fsync/rename window so concurrent callers overlap deterministically.
        await new Promise(resolve => setTimeout(resolve, 12));
      }
      return realRename(oldPath, newPath);
    });

    const N = 8;
    const replies = await Promise.all(
      Array.from({ length: N }, (_, i) =>
        bridgeRequest('POST', '/mcp-bridge/call', {
          browser: browserId,
          geminiProof: proof,
          body: {
            callId: `w4-burst-${i}`,
            conversationId: conv,
            surface: 'core',
            name: 'read',
            arguments: { paths: ['/workspace/sample.txt'] },
            agentCommandId: inputId,
            provider: 'gemini',
            source: ackSource
          }
        })
      )
    );
    renameSpy.mockRestore();

    for (const reply of replies) {
      expect(reply.status).toBe(200);
      expect(reply.body.ok).toBe(true);
      expect(JSON.stringify(reply.body.content)).toContain('wave4-content');
    }
    // Without coalescing, N calls × 2 ledger mutations (admit + complete) = 16 writes.
    expect(ledgerWrites).toBeGreaterThanOrEqual(1);
    expect(ledgerWrites).toBeLessThan(2 * N);

    // 409 call_id_conflict on mismatched retry arguments.
    const conflict = await bridgeRequest('POST', '/mcp-bridge/call', {
      browser: browserId,
      geminiProof: proof,
      body: {
        callId: 'w4-burst-0',
        conversationId: conv,
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/workspace/other.txt'] },
        agentCommandId: inputId,
        provider: 'gemini',
        source: ackSource
      }
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error).toBe('call_id_conflict');

    // Overwrite file on disk -> exact replay of w4-burst-0 returns cached durable result (never re-reads disk!).
    await fs.writeFile(path.join(workspaceDir, 'sample.txt'), 'mutated-after-complete\n', 'utf8');
    const replay = await bridgeRequest('POST', '/mcp-bridge/call', {
      browser: browserId,
      geminiProof: proof,
      body: {
        callId: 'w4-burst-0',
        conversationId: conv,
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/workspace/sample.txt'] },
        agentCommandId: inputId,
        provider: 'gemini',
        source: ackSource
      }
    });
    expect(replay.status).toBe(200);
    expect(JSON.stringify(replay.body.content)).toContain('wave4-content');
    expect(JSON.stringify(replay.body.content)).not.toContain('mutated-after-complete');
  });

  it('rolls back failed persistMcpBridgeLedger() admission cleanly (503) without poisoning mcpBridgeLedgerDrain for subsequent concurrent batches', async () => {
    const browserId = 'w4failbrowser0000001';
    const slotId = 'slot-w4fail1111111';
    const profileDir = path.join(dir!, slotId, 'gemini-staging-chrome-profile');
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(
      path.join(profileDir, '.cos-staging-profile.json'),
      JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile: profileDir }),
      'utf8'
    );
    const proof = mainGeminiBrowserOwner.enrollAfterNativeApproval({
      approved: true,
      profilePath: profileDir,
      extensionOrigin: EXTENSION_ORIGIN,
      browserId,
      bridgePort: bridgePort()!,
      tier: 'pro',
      slotId,
      label: 'Pro Fail Recovery'
    })!;
    expect(mainGeminiBrowserOwner.selectSlot(slotId)).toBe(true);
    await selectGeminiEnrollment(slotId);
    observeGeminiModels(
      { ok: true, state: 'open', modes: [{ modeId: 'neon-w4', label: '4 Neon', enabled: true, efforts: ['high'] }] },
      { slotId, accountTier: 'pro', passive: true }
    );

    mcpEndpoint = await startMcpServer(() => {
      const cfg = getConfig();
      return { roots: cfg.roots, caps: cfg.capabilities, readOnly: cfg.readOnly, sessionTools: cfg.sessions.record, agentTools: false };
    });
    publishBridgeMcpEndpoint({ core: mcpEndpoint.urls.core });

    const conv = 'f400000000000002';
    const inputId = randomUUID();
    await enqueueInput({
      id: inputId,
      sessionId: null,
      provider: 'gemini',
      geminiChatMode: 'chat',
      text: 'Drive Wave 4 ledger failure recovery',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'neon',
      reasoningEffort: 'high'
    });
    const source = { tab: 102, documentId: `doc-${conv}`, navigationEpoch: 0 };
    const owner = `${source.tab}:${source.documentId}:0`;
    expect((await bridgeRequest('POST', '/input/claim', {
      browser: browserId, geminiProof: proof,
      body: { id: inputId, owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source }
    })).status).toBe(200);
    expect((await bridgeRequest('POST', '/input/claim', {
      browser: browserId, geminiProof: proof,
      body: { id: inputId, owner, conversationId: null, authorize: true }
    })).body).toEqual({ ok: true });
    const ackSource = { ...source, navigationEpoch: 1 };
    expect((await bridgeRequest('POST', '/input/ack', {
      browser: browserId, geminiProof: proof,
      body: { id: inputId, owner, conversationId: conv, messageId: `u-${conv}`, provider: 'gemini', source: ackSource }
    })).body).toEqual({ ok: true, geminiPrime: true });

    // Inject EIO once on durable rename of `mcp-bridge-calls.json`.
    const realRename = fs.rename.bind(fs);
    let injectedFailures = 0;
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (String(newPath).endsWith('mcp-bridge-calls.json') && injectedFailures === 0) {
        injectedFailures += 1;
        throw Object.assign(new Error('injected EIO on mcp-bridge-calls'), { code: 'EIO' });
      }
      return realRename(oldPath, newPath);
    });

    const failedReply = await bridgeRequest('POST', '/mcp-bridge/call', {
      browser: browserId,
      geminiProof: proof,
      body: {
        callId: 'w4-ledger-fail-retry',
        conversationId: conv,
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/workspace/sample.txt'] },
        agentCommandId: inputId,
        provider: 'gemini',
        source: ackSource
      }
    });
    renameSpy.mockRestore();

    expect(injectedFailures).toBe(1);
    expect(failedReply.status).toBe(503);
    expect(failedReply.body.error).toBe('idempotency_state_unavailable');

    // Subsequent concurrent batch (including reusing the rolled-back `w4-ledger-fail-retry` id) succeeds & persists durably.
    const batchIds = ['w4-ledger-fail-retry', 'w4-ledger-rec-1', 'w4-ledger-rec-2', 'w4-ledger-rec-3'];
    const recovered = await Promise.all(
      batchIds.map(callId =>
        bridgeRequest('POST', '/mcp-bridge/call', {
          browser: browserId,
          geminiProof: proof,
          body: {
            callId,
            conversationId: conv,
            surface: 'core',
            name: 'read',
            arguments: { paths: ['/workspace/sample.txt'] },
            agentCommandId: inputId,
            provider: 'gemini',
            source: ackSource
          }
        })
      )
    );
    for (const reply of recovered) {
      expect(reply.status).toBe(200);
      expect(reply.body.ok).toBe(true);
      expect(JSON.stringify(reply.body.content)).toContain('wave4-content');
    }

    const persistedLedger = JSON.parse(
      await fs.readFile(path.join(dir!, 'state', 'mcp-bridge-calls.json'), 'utf8')
    ) as { calls: Array<{ callId: string; state: string }> };
    for (const id of batchIds) {
      expect(persistedLedger.calls.some(entry => entry.callId === id && entry.state === 'completed')).toBe(true);
    }
  });

  it('keeps agents.ts O(1) indexed lookups synchronized across spawn, bind, retire, reset, restore, and fail-closed duplicates', async () => {
    resetAgentsForTests();
    expect(hasUnresolvedAgentRequestOwners()).toBe(false);

    // Standard bound prime + worker lifecycle.
    const primeConv = '44444444-4444-4444-8444-444444444401';
    const workerConv = '44444444-4444-4444-8444-444444444402';
    const spawned = spawnAgents({
      caller: { conversationId: primeConv },
      workers: [{ label: 'Worker A', task: 'Implement feature' }]
    });
    const workerId = spawned.created[0]!.id;
    expect(hasUnresolvedAgentRequestOwners()).toBe(false);
    await expect(reconcileAgentRequestOwners()).resolves.toBeUndefined();
    expect(agentForOwnedConversation(primeConv)).toBe(PRIME_ID);
    expect(agentForConversation(primeConv)).toBe(PRIME_ID);
    expect(agentInfoForOwnedConversation(primeConv)?.role).toBe('prime');
    expect(isWorkerConversation(primeConv)).toBe(false);
    expect(isWorkerConversation(workerConv)).toBe(false);

    expect(bindConversation(workerId, workerConv, spawned.runId)).toBe(true);
    expect(agentForOwnedConversation(workerConv)).toBe(workerId);
    expect(agentForConversation(workerConv)).toBe(workerId);
    expect(agentInfoForOwnedConversation(workerConv)).toMatchObject({ id: workerId, role: 'worker', conversationId: workerConv });
    expect(isWorkerConversation(workerConv)).toBe(true);
    expect(retiredWorkerForConversation(workerConv)).toBeNull();

    // Snapshot before retirement for restore, unresolved prime-request check, and cross-run duplicate check.
    const snapBeforeRetire = snapshotSwarm()!;
    expect(snapBeforeRetire).toBeTruthy();

    // Retiring the swarm removes active worker index and records retiredWorkerForConversation.
    resetSwarm();
    expect(agentForOwnedConversation(workerConv)).toBeNull();
    expect(agentForConversation(workerConv)).toBeNull();
    expect(isWorkerConversation(workerConv)).toBe(false);
    expect(retiredWorkerForConversation(workerConv)).toMatchObject({ id: workerId, conversationId: workerConv });

    // Full test reset clears retired workers too.
    resetAgentsForTests();
    expect(retiredWorkerForConversation(workerConv)).toBeNull();
    expect(agentForOwnedConversation(primeConv)).toBeNull();

    // Restore valid snapshot repopulates O(1) indexes.
    restoreSwarm(snapBeforeRetire);
    expect(agentForOwnedConversation(primeConv)).toBe(PRIME_ID);
    expect(agentForOwnedConversation(workerConv)).toBe(workerId);
    expect(isWorkerConversation(workerConv)).toBe(true);

    // Restoring a run with primeConversationId === null and primeRequestId set flips hasUnresolvedAgentRequestOwners() === true.
    const baseRun = snapBeforeRetire.activeRuns?.[0];
    expect(baseRun).toBeTruthy();
    const unresolvedRun = structuredClone(baseRun!);
    unresolvedRun.primeConversationId = null;
    unresolvedRun.primeRequestId = 'req-anon-prime-1';
    for (const agent of unresolvedRun.agents) {
      delete agent.info.primeConversationId;
      if (agent.info.role === 'prime') agent.info.conversationId = null;
    }
    resetAgentsForTests();
    restoreSwarm({ ...snapBeforeRetire, version: 7, activeRuns: [unresolvedRun] });
    expect(hasUnresolvedAgentRequestOwners()).toBe(true);
    resetSwarm();
    expect(hasUnresolvedAgentRequestOwners()).toBe(false);

    // Cross-run duplicate worker conversation fails closed during restoreSwarm (FA-02: `malformed`, preserving prior live runs).
    const dupWorkerRun = structuredClone(baseRun!);
    dupWorkerRun.runId = '44444444-4444-4444-8444-444444444498';
    dupWorkerRun.primeConversationId = '44444444-4444-4444-8444-444444444499';
    for (const agent of dupWorkerRun.agents) {
      agent.info.runId = dupWorkerRun.runId;
      agent.info.primeConversationId = dupWorkerRun.primeConversationId;
      if (agent.info.role === 'prime') agent.info.conversationId = dupWorkerRun.primeConversationId;
    }
    const dupWorkerSnapshot: SwarmSnapshot = {
      ...snapBeforeRetire,
      version: 7,
      activeRuns: [structuredClone(baseRun!), dupWorkerRun]
    };
    resetAgentsForTests();
    restoreSwarm(snapBeforeRetire);
    restoreSwarm(dupWorkerSnapshot);
    expect(getSwarmAuthorityStoreHealth()).toMatchObject({
      status: 'malformed',
      healthy: false,
      reason: 'conflicting_worker_conversation'
    });
    expect(agentForOwnedConversation(workerConv)).toBe(workerId);
    expect(agentForOwnedConversation(dupWorkerRun.primeConversationId)).toBeNull();
    expect(isWorkerConversation(workerConv)).toBe(true);

    // Multi-run shared primeConversationId (v7 with distinct primeRequestId): activeRunByConversation fails closed (`runId: undefined`) while publishedPrimesByConversation stays indexed!
    const sharedPrimeA = structuredClone(baseRun!);
    sharedPrimeA.runId = '44444444-4444-4444-8444-4444444444a1';
    sharedPrimeA.primeRequestId = 'req-shared-a';
    for (const agent of sharedPrimeA.agents) agent.info.runId = sharedPrimeA.runId;
    const sharedPrimeB = structuredClone(baseRun!);
    sharedPrimeB.runId = '44444444-4444-4444-8444-4444444444b2';
    sharedPrimeB.primeRequestId = 'req-shared-b';
    for (const agent of sharedPrimeB.agents) {
      agent.info.runId = sharedPrimeB.runId;
      if (agent.info.role === 'worker') agent.info.conversationId = '44444444-4444-4444-8444-444444444409';
    }
    resetAgentsForTests();
    restoreSwarm({ ...snapBeforeRetire, version: 7, activeRuns: [sharedPrimeA, sharedPrimeB] });
    const aggPrime = agentInfoForOwnedConversation(primeConv);
    expect(aggPrime?.id).toBe(PRIME_ID);
    expect(aggPrime?.runId).toBeUndefined();
    expect(isWorkerConversation(workerConv)).toBe(true);
    expect(isWorkerConversation('44444444-4444-4444-8444-444444444409')).toBe(true);
  });

  it('keeps sessionControlsFor cached plan & userRequests consistent across mutations and external corruption', async () => {
    const conv = '55555555-5555-4555-8555-555555555501';
    const session = await createSession({ conversationId: conv, title: 'Controls cache' });

    const c0 = await sessionControlsFor(session.id);
    expect(c0.plan).toBeNull();
    expect(c0.userRequests).toEqual([]);

    // Update plan -> immediately reflected, and repeated reads skip fs.readFile on plan.json.
    const now = Date.now();
    expect(await updateSessionPlan(
      session.id,
      conv,
      { plan: [{ step: 'Write tests', status: 'in_progress' }], explanation: 'Wave 4' },
      now
    )).toBe(true);

    const readSpy = vi.spyOn(fs, 'readFile');
    const c1 = await sessionControlsFor(session.id);
    expect(c1.plan?.plan).toEqual([{ step: 'Write tests', status: 'in_progress' }]);
    const c1Repeat = await sessionControlsFor(session.id);
    expect(c1Repeat.plan?.plan).toEqual([{ step: 'Write tests', status: 'in_progress' }]);
    const planReads = readSpy.mock.calls.filter(([file]) => String(file).endsWith('plan.json'));
    expect(planReads).toHaveLength(0);

    // File + answer user request -> immediately reflected without stale cache.
    const filed = await fileUserRequest(session.id, {
      command: 'npm run deploy',
      folder: '/workspace',
      remote: false,
      purpose: 'Confirm deployment',
      expected: [],
      conversationId: conv
    });
    expect('request' in filed).toBe(true);
    const reqId = 'request' in filed ? filed.request.id : '';
    const c2 = await sessionControlsFor(session.id);
    expect(c2.userRequests ?? []).toHaveLength(1);
    expect(c2.userRequests?.[0]).toMatchObject({ id: reqId, state: 'open' });

    readSpy.mockClear();
    const c2Repeat = await sessionControlsFor(session.id);
    expect(c2Repeat.userRequests?.[0]).toMatchObject({ id: reqId, state: 'open' });
    expect(readSpy.mock.calls.filter(([file]) => String(file).endsWith('requests.json'))).toHaveLength(0);

    const answered = await answerUserRequest(session.id, reqId, 'done');
    expect(answered?.changed).toBe(true);
    const c3 = await sessionControlsFor(session.id);
    expect(c3.userRequests?.[0]).toMatchObject({ id: reqId, state: 'done' });
    readSpy.mockRestore();

    // External corruption detection: overwrite plan.json and requests.json with invalid JSON of different byte length.
    const sessDir = path.join(dir!, 'sessions', session.id);
    await fs.writeFile(path.join(sessDir, 'plan.json'), '{corrupt-plan-json-payload!!!', 'utf8');
    await fs.writeFile(path.join(sessDir, 'requests.json'), '{corrupt-requests-json-payload!!!', 'utf8');

    const cCorrupt = await sessionControlsFor(session.id);
    expect(cCorrupt.plan).toBeNull();
    expect(cCorrupt.userRequests).toEqual([]);

    // Next write to requests.json must still quarantine the unreadable file aside.
    const afterCorrupt = await fileUserRequest(session.id, {
      command: 'echo post-corrupt',
      folder: '/workspace',
      remote: false,
      purpose: 'Post-corrupt step',
      expected: [],
      conversationId: conv
    });
    expect('request' in afterCorrupt).toBe(true);
    const filesInSession = await fs.readdir(sessDir);
    expect(filesInSession.some(name => name.startsWith('requests.') && name !== 'requests.json')).toBe(true);
    const cRecovered = await sessionControlsFor(session.id);
    expect((cRecovered.userRequests ?? []).map(r => r.purpose)).toEqual(['Post-corrupt step']);
  });
});

// ============================================================================
// 4. Falsification Regressions for Real Bugs B5 & B6
// ============================================================================
describe('Wave 4.4 — Bug B5 & B6 falsification regressions', () => {
  let dir: string | null = null;
  let workspaceDir = '';
  const savedAgyBin = process.env.GF_AGY_BIN;

  beforeEach(async () => {
    dir = await initTempRuntime('gf-w4-b5b6-');
    workspaceDir = path.join(dir, 'repo');
    await fs.mkdir(workspaceDir, { recursive: true });
    onSwarmPersistNow(snapshot => writeDurableNow('swarm', snapshot));
  });

  afterEach(async () => {
    if (savedAgyBin === undefined) delete process.env.GF_AGY_BIN;
    else process.env.GF_AGY_BIN = savedAgyBin;
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('Bug B5: preserves attempt-2 step_index:0 tool_call with -r1 callId, keeps turn-1 conversation id, and preserves --sandbox', async () => {
    const fakeBin = path.join(dir!, 'fake-agy-b5.cjs');
    const CONV_1 = '11111111-aaaa-4bbb-8ccc-111111111111';
    const script = `
const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('1.5.25\\n');
  process.exit(0);
}
if (args[0] === 'models') {
  process.stdout.write('gemini-4-neon-high\\tGemini 4 Neon (High)\\n');
  process.exit(0);
}
if (args[0] === 'usage') {
  process.stdout.write('Gemini Models\\tFive Hour Limit Remaining\\t90%\\t2026-12-12T00:00:00Z\\n');
  process.exit(0);
}
const modeIdx = args.indexOf('--mode');
const cliMode = modeIdx >= 0 ? args[modeIdx + 1] : 'plan';
const convIdx = args.indexOf('--conversation');
const passedConv = convIdx >= 0 ? args[convIdx + 1] : null;
if (cliMode === 'auto') {
  process.stdout.write(JSON.stringify({
    event: 'init',
    conversation_id: '${CONV_1}',
    init: { cwd: process.cwd(), permission_mode: 'auto', model: 'gemini-4-neon-high' }
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: '${CONV_1}',
      step_index: 0,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'read_file',
      duration_seconds: 0.02,
      tool_info: { name: 'read_file', parameters: { Path: 'README.md' } }
    }
  }) + '\\n');
  setTimeout(() => {
    process.stdout.write(JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: '${CONV_1}',
        step_index: 1,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'write_file',
        duration_seconds: 0.01,
        tool_info: { name: 'write_file', error: 'headless denied', parameters: { Path: 'out.txt' } }
      }
    }) + '\\n');
    process.stderr.write('--mode auto is not available on this OS build\\n');
    process.stdout.write(JSON.stringify({
      event: 'result',
      result: {
        conversation_id: '${CONV_1}',
        status: 'SUCCESS',
        response: '',
        denied_actions: ['write_file']
      }
    }) + '\\n');
    process.exit(0);
  }, 40);
  return;
}
const activeConv = passedConv || '99999999-ffff-4eee-8ddd-999999999999';
process.stdout.write(JSON.stringify({
  event: 'init',
  conversation_id: activeConv,
  init: { cwd: process.cwd(), permission_mode: 'accept-edits', model: 'gemini-4-neon-high' }
}) + '\\n');
process.stdout.write(JSON.stringify({
  event: 'step_update',
  step_update: {
    conversation_id: activeConv,
    step_index: 0,
    state: 'DONE',
    step_type: 'tool',
    tool_name: 'write_file',
    duration_seconds: 0.03,
    tool_info: { name: 'write_file', parameters: { Path: 'out.txt' } }
  }
}) + '\\n');
process.stdout.write(JSON.stringify({
  event: 'result',
  result: {
    conversation_id: activeConv,
    status: 'SUCCESS',
    response: 'RETRY_WRITE_SUCCEEDED'
  }
}) + '\\n');
process.exit(0);
`;
    await fs.writeFile(fakeBin, script, 'utf8');
    process.env.GF_AGY_BIN = fakeBin;

    const spawnedArgs: string[][] = [];
    setAgySpawnerForTests((cmd, args, opts) => {
      if (args[0] !== '--version' && args[0] !== 'models' && args[0] !== 'usage') {
        spawnedArgs.push([...args]);
      }
      return nodeSpawn(process.execPath, [cmd, ...args], opts);
    });

    await saveConfig({
      ...getConfig(),
      roots: [{ name: 'repo', path: workspaceDir }],
      ui: {
        ...getConfig().ui,
        agyEnabled: true,
        agyMode: 'auto',
        agyEffort: 'high',
        agyModel: 'gemini-4-neon-high'
      }
    });
    const project = await addProject(workspaceDir);
    const inputId = randomUUID();
    const queued = await enqueueInput({
      id: inputId,
      sessionId: null,
      projectId: project.id,
      provider: 'agy',
      text: 'Read README.md and write out.txt',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'gemini-4-neon-high',
      reasoningEffort: 'high'
    });

    await executeAgySessionInput(queued);

    // Verify both attempts ran, attempt 2 kept CONV_1, used accept-edits + --sandbox, NEVER --dangerously-skip-permissions.
    expect(spawnedArgs).toHaveLength(2);
    expect(spawnedArgs[0]).toContain('auto');
    expect(spawnedArgs[0]).toContain('--sandbox');
    expect(spawnedArgs[1]).toContain('accept-edits');
    expect(spawnedArgs[1]).toContain('--sandbox');
    expect(spawnedArgs[1]).not.toContain('--dangerously-skip-permissions');
    const convFlagIdx = spawnedArgs[1]!.indexOf('--conversation');
    expect(convFlagIdx).toBeGreaterThanOrEqual(0);
    expect(spawnedArgs[1]![convFlagIdx + 1]).toBe(CONV_1);

    const updatedSession = await getSession(inputId);
    expect(updatedSession?.conversationId).toBe(toAgyConversationId(CONV_1));

    const events = await readEvents(inputId);
    const toolCalls = events.filter((e): e is Extract<SessionEvent, { kind: 'tool_call' }> => e.kind === 'tool_call');
    const readCall = toolCalls.find(e => e.call.tool === 'agy:read_file');
    const retryWriteCall = toolCalls.find(e => e.call.tool === 'agy:write_file' && e.call.callId.endsWith('-0-r1'));
    expect(readCall).toBeTruthy();
    expect(readCall!.call.callId).toMatch(/-0$/);
    expect(readCall!.call.outcome).toBe('ok');
    expect(retryWriteCall).toBeTruthy();
    expect(retryWriteCall!.call.outcome).toBe('ok');
    expect(retryWriteCall!.call.callId).not.toBe(readCall!.call.callId);
  });

  it('Bug B5: caches resolveAgyBinaryPath / probeAgyStatus across warm calls and invalidates on GF_AGY_BIN change, refresh, and reset', async () => {
    const binA = path.join(dir!, 'fake-agy-a.cjs');
    const binB = path.join(dir!, 'fake-agy-b.cjs');
    const miniBin = `
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('1.5.25\\n'); process.exit(0); }
if (args[0] === 'models') { process.stdout.write('gemini-4-neon-high\\tGemini 4 Neon (High)\\n'); process.exit(0); }
if (args[0] === 'usage') { process.stdout.write('Gemini Models\\tFive Hour Limit Remaining\\t85%\\t2026-12-12T00:00:00Z\\n'); process.exit(0); }
process.exit(0);
`;
    await fs.writeFile(binA, miniBin, 'utf8');
    await fs.writeFile(binB, miniBin, 'utf8');
    process.env.GF_AGY_BIN = binA;
    resetAgyForTests();
    setAgySpawnerForTests((cmd, args, opts) => nodeSpawn(process.execPath, [cmd, ...args], opts));

    // Cold call performs statSync.
    fsHooks.statSyncCount = 0;
    expect(resolveAgyBinaryPath()).toBe(binA);
    expect(fsHooks.statSyncCount).toBeGreaterThan(0);

    // Warm repeated resolveAgyBinaryPath calls hit cache (0 statSync calls).
    fsHooks.statSyncCount = 0;
    expect(resolveAgyBinaryPath()).toBe(binA);
    expect(resolveAgyBinaryPath()).toBe(binA);
    expect(fsHooks.statSyncCount).toBe(0);

    // Prime probeAgyStatus then call warm probeAgyStatus -> 0 statSync calls.
    const status1 = await probeAgyStatus({ includeUsage: false });
    expect(status1.binaryFound).toBe(true);
    expect(status1.authenticated).toBe(true);
    fsHooks.statSyncCount = 0;
    const statusWarm = await probeAgyStatus({ includeUsage: false });
    expect(statusWarm.binaryFound).toBe(true);
    expect(statusWarm.version).toBe('1.5.25');
    expect(fsHooks.statSyncCount).toBe(0);

    // Changing GF_AGY_BIN invalidates binary cache immediately.
    process.env.GF_AGY_BIN = binB;
    fsHooks.statSyncCount = 0;
    expect(resolveAgyBinaryPath()).toBe(binB);
    expect(fsHooks.statSyncCount).toBeGreaterThan(0);

    // { refresh: true } invalidates binary cache immediately.
    fsHooks.statSyncCount = 0;
    const refreshed = await probeAgyStatus({ refresh: true, includeUsage: false });
    expect(refreshed.binaryFound).toBe(true);
    expect(fsHooks.statSyncCount).toBeGreaterThan(0);

    // resetAgyForTests() clears binary cache.
    resetAgyForTests();
    fsHooks.statSyncCount = 0;
    expect(resolveAgyBinaryPath()).toBe(binB);
    expect(fsHooks.statSyncCount).toBeGreaterThan(0);
  });

  it('Bug B6: records sent/delivered agent_message into Prime history for local failover brief, appends dirty-worktree notice, and avoids misfiling localOwnerId into unrelated browser Prime', async () => {
    const repoDir = path.join(dir!, 'git-b6-repo');
    await fs.mkdir(repoDir, { recursive: true });
    execFileSync('git', ['init'], { cwd: repoDir, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@gemforge.local'], { cwd: repoDir, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'GemForge Test'], { cwd: repoDir, windowsHide: true });
    await fs.writeFile(path.join(repoDir, 'tracked.txt'), 'v1\n', 'utf8');
    execFileSync('git', ['add', 'tracked.txt'], { cwd: repoDir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, windowsHide: true });

    const agyPrimeConv = toAgyConversationId('66666666-6666-4666-8666-666666666601');
    const primeSession = await createSession({ conversationId: agyPrimeConv, provider: 'agy', title: 'AGY Prime B6' });
    await upsertMessageEvent(primeSession.id, {
      time: Date.now(),
      source: 'extension',
      kind: 'user_message',
      messageId: 'u-b6-1',
      message: stored('Coordinate worker on tracked.txt')
    });

    const primeCaller = { conversationId: agyPrimeConv, provider: 'agy' as const };
    const spawned = spawnAgents({
      caller: primeCaller,
      workers: [{ label: 'Repo Worker', task: 'Inspect tracked.txt' }]
    });
    const workerId = spawned.created[0]!.id;
    const workerConv = '66666666-6666-4666-8666-666666666602';
    expect(bindConversation(workerId, workerConv, spawned.runId)).toBe(true);

    // Worker finishes first turn (goes sleeping) and submits a report to Prime.
    const done = finishAgent({ conversationId: workerConv }, 'REPORT_FROM_WORKER_V1: inspected tracked.txt');
    expect(done.report).toBeTruthy();

    // Capture clean git snapshot, then mutate tracked.txt while worker is asleep.
    setWorkspaceFor(`agent:${spawned.runId}:${workerId}`, { virtual: '/workspace/repo', real: repoDir });
    await captureWorkerGitPorcelainSnapshot({ ...done.info, runId: spawned.runId });
    await fs.writeFile(path.join(repoDir, 'tracked.txt'), 'v2-changed\n', 'utf8');

    // 1. Offer then ack worker report -> records 'delivered' agent_message in AGY Prime session history.
    const offered = offerBrokerReports(primeCaller);
    expect(offered.messages.map(r => r.id)).toContain(done.report!.id);
    const acked = await ackBrokerReports(primeCaller, [done.report!.id], () => undefined);
    expect(acked.acknowledged).toEqual([done.report!.id]);

    // 2. Wake sleeping worker via messageBrokerWorkers -> appends dirty-worktree notice & records 'sent' agent_message.
    const sent = await messageBrokerWorkers(
      primeCaller,
      [{ to: workerId, text: 'FOLLOWUP_TO_WORKER: re-check tracked.txt' }],
      () => undefined
    );
    expect(sent.queued).toHaveLength(1);

    const primeEvents = await readEvents(primeSession.id);
    const agentMessages = primeEvents.filter(
      (e): e is Extract<SessionEvent, { kind: 'agent_message' }> => e.kind === 'agent_message'
    );
    const sentEv = agentMessages.find(e => e.delivery === 'sent');
    const deliveredEv = agentMessages.find(e => e.delivery === 'delivered');
    expect(deliveredEv).toBeTruthy();
    expect(deliveredEv!.message.text).toContain('REPORT_FROM_WORKER_V1');
    expect(sentEv).toBeTruthy();
    expect(sentEv!.message.text).toContain('FOLLOWUP_TO_WORKER');
    expect(sentEv!.message.text).toContain('[GemForge workspace notice: files changed since your previous turn (tracked.txt)');

    // Local failover brief must include `## Sub-agent activity` with both messages!
    const brief = await buildLocalHistoryBrief(primeSession.id, { reason: 'quota_failover' });
    expect(brief.text).toContain('## Sub-agent activity');
    expect(brief.text).toContain('REPORT_FROM_WORKER_V1');
    expect(brief.text).toContain('FOLLOWUP_TO_WORKER');

    // 3. Unrelated localOwnerId caller (no conversationId) must NOT misfile into an unrelated active browser Prime session!
    const browserPrimeConv = '77777777-7777-4777-8777-777777777701';
    const browserPrimeSession = await createSession({ conversationId: browserPrimeConv, provider: 'chatgpt', title: 'Unrelated Browser Prime' });
    spawnAgents({
      caller: { conversationId: browserPrimeConv },
      workers: [{ label: 'Browser Worker', task: 'Unrelated task' }]
    });

    const localOwnerCaller = { conversationId: null, localOwnerId: '88888888-8888-4888-8888-888888888888' };
    const localSpawn = spawnAgents({
      caller: localOwnerCaller,
      workers: [{ label: 'Local CLI Worker', task: 'Headless work' }]
    });
    const localWorkerId = localSpawn.created[0]!.id;
    const localWorkerConv = '88888888-8888-4888-8888-888888888802';
    expect(bindConversation(localWorkerId, localWorkerConv, localSpawn.runId)).toBe(true);
    const localDone = finishAgent({ conversationId: localWorkerConv }, 'LOCAL_OWNER_SECRET_REPORT');
    const sessionsBeforeLocalOwner = (await fs.readdir(path.join(dir!, 'sessions'))).sort();
    offerBrokerReports(localOwnerCaller);
    await ackBrokerReports(localOwnerCaller, [localDone.report!.id], () => undefined);
    await messageBrokerWorkers(
      localOwnerCaller,
      [{ to: localWorkerId, text: 'LOCAL_OWNER_SECRET_MSG' }],
      () => undefined
    );

    const browserPrimeEvents = await readEvents(browserPrimeSession.id);
    expect(browserPrimeEvents.filter(e => e.kind === 'agent_message')).toEqual([]);

    // localOwnerId without conversationId must also skip recordAgentMessage so no unattributed session is created or polluted.
    const sessionsAfterLocalOwner = (await fs.readdir(path.join(dir!, 'sessions'))).sort();
    expect(sessionsAfterLocalOwner).toEqual(sessionsBeforeLocalOwner);
    for (const sid of sessionsAfterLocalOwner) {
      const summary = await getSession(sid);
      expect(summary?.title).not.toBe(UNATTRIBUTED_SESSION_TITLE);
    }
  });

  it('Bug B5 audit: forwards live onTextDelta & onToolStep when mid-turn stderr reports --mode auto unavailable without retry', async () => {
    const fakeBin = path.join(dir!, 'fake-agy-midturn.cjs');
    const CONV_MID = '22222222-aaaa-4bbb-8ccc-222222222222';
    const script = `
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('1.5.25\\n'); process.exit(0); }
if (args[0] === 'models') { process.stdout.write('gemini-4-neon-high\\tGemini 4 Neon (High)\\n'); process.exit(0); }
if (args[0] === 'usage') { process.stdout.write('Gemini Models\\tFive Hour Limit Remaining\\t90%\\t2026-12-12T00:00:00Z\\n'); process.exit(0); }
process.stdout.write(JSON.stringify({
  event: 'init',
  conversation_id: '${CONV_MID}',
  init: { cwd: process.cwd(), permission_mode: 'auto', model: 'gemini-4-neon-high' }
}) + '\\n');
process.stdout.write(JSON.stringify({
  event: 'step_update',
  step_update: {
    conversation_id: '${CONV_MID}',
    step_index: 0,
    state: 'DONE',
    step_type: 'tool',
    tool_name: 'read_file',
    duration_seconds: 0.01,
    tool_info: { name: 'read_file', parameters: { Path: 'a.ts' } }
  }
}) + '\\n');
setTimeout(() => {
  process.stderr.write('--mode auto is not available on this OS build\\n');
  setTimeout(() => {
    process.stdout.write(JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: '${CONV_MID}',
        step_index: 1,
        state: 'ACTIVE',
        step_type: 'agent_response',
        text_delta: 'LIVE_MID_TURN_DELTA'
      }
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: '${CONV_MID}',
        step_index: 2,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'grep_search',
        duration_seconds: 0.02,
        tool_info: { name: 'grep_search', parameters: { Query: 'hello' } }
      }
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      event: 'result',
      result: {
        conversation_id: '${CONV_MID}',
        status: 'SUCCESS',
        response: 'LIVE_MID_TURN_DELTA_FINAL'
      }
    }) + '\\n');
    process.exit(0);
  }, 30);
}, 30);
`;
    await fs.writeFile(fakeBin, script, 'utf8');
    process.env.GF_AGY_BIN = fakeBin;
    await saveConfig({
      ...getConfig(),
      roots: [{ name: 'repo', path: workspaceDir }],
      ui: {
        ...getConfig().ui,
        agyEnabled: true,
        agyMode: 'auto',
        agyEffort: 'high',
        agyModel: 'gemini-4-neon-high'
      }
    });

    let turnSpawns = 0;
    setAgySpawnerForTests((cmd, args, opts) => {
      if (args[0] !== '--version' && args[0] !== 'models' && args[0] !== 'usage') {
        turnSpawns += 1;
      }
      return nodeSpawn(process.execPath, [cmd, ...args], opts);
    });

    const project = await addProject(workspaceDir);
    const deltas: string[] = [];
    const seenTools: string[] = [];
    let initCount = 0;
    const admitted = await admitAgyTurn(
      {
        prompt: 'Inspect a.ts and answer live',
        mode: 'auto',
        model: 'gemini-4-neon-high',
        effort: 'high',
        projectId: project.id
      },
      {
        callbacks: {
          onInit: () => { initCount += 1; },
          onTextDelta: (delta) => { deltas.push(delta); },
          onToolStep: (step) => { if (step.state === 'DONE') seenTools.push(step.name); }
        }
      }
    );
    expect(admitted.promise).toBeTruthy();
    const result = await admitted.promise!;
    expect(result.ok).toBe(true);
    expect(result.response).toBe('LIVE_MID_TURN_DELTA_FINAL');
    expect(turnSpawns).toBe(1);
    expect(initCount).toBe(1);
    expect(deltas).toEqual(['LIVE_MID_TURN_DELTA']);
    expect(seenTools).toEqual(['read_file', 'grep_search']);
  });

  it('Bug B5 audit: chains --mode accept-edits --sandbox retry + --effort omission retry with distinct -r2 callId, and invalidates resolveAgyBinaryPath on backward clock jump', async () => {
    const fakeBin = path.join(dir!, 'fake-agy-chained.cjs');
    const CONV_CHAIN = '33333333-aaaa-4bbb-8ccc-333333333333';
    const script = `
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('1.5.25\\n'); process.exit(0); }
if (args[0] === 'models') { process.stdout.write('custom-fixed-model\\tCustom Fixed Model\\n'); process.exit(0); }
if (args[0] === 'usage') { process.stdout.write('Gemini Models\\tFive Hour Limit Remaining\\t90%\\t2026-12-12T00:00:00Z\\n'); process.exit(0); }
const modeIdx = args.indexOf('--mode');
const cliMode = modeIdx >= 0 ? args[modeIdx + 1] : 'plan';
const hasEffort = args.includes('--effort');
const convIdx = args.indexOf('--conversation');
const passedConv = convIdx >= 0 ? args[convIdx + 1] : null;
if (cliMode === 'auto') {
  process.stdout.write(JSON.stringify({
    event: 'init',
    conversation_id: '${CONV_CHAIN}',
    init: { cwd: process.cwd(), permission_mode: 'auto', model: 'custom-fixed-model' }
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: '${CONV_CHAIN}',
      step_index: 0,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'read_file',
      duration_seconds: 0.01,
      tool_info: { name: 'read_file', parameters: { Path: 'README.md' } }
    }
  }) + '\\n');
  setTimeout(() => {
    process.stdout.write(JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: '${CONV_CHAIN}',
        step_index: 1,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'write_file',
        duration_seconds: 0.01,
        tool_info: { name: 'write_file', error: 'headless denied' }
      }
    }) + '\\n');
    process.stderr.write('--mode auto is not available on this OS build\\n');
    process.stdout.write(JSON.stringify({
      event: 'result',
      result: { conversation_id: '${CONV_CHAIN}', status: 'SUCCESS', response: '', denied_actions: ['write_file'] }
    }) + '\\n');
    process.exit(0);
  }, 40);
  return;
}
if (cliMode === 'accept-edits' && hasEffort) {
  process.stderr.write('invalid model selection: --effort is not supported for model "custom-fixed-model"\\n');
  process.exit(1);
}
const activeConv = passedConv || '99999999-ffff-4eee-8ddd-999999999998';
process.stdout.write(JSON.stringify({
  event: 'init',
  conversation_id: activeConv,
  init: { cwd: process.cwd(), permission_mode: 'accept-edits', model: 'custom-fixed-model' }
}) + '\\n');
process.stdout.write(JSON.stringify({
  event: 'step_update',
  step_update: {
    conversation_id: activeConv,
    step_index: 0,
    state: 'DONE',
    step_type: 'tool',
    tool_name: 'write_file',
    duration_seconds: 0.02,
    tool_info: { name: 'write_file', parameters: { Path: 'chained.txt' } }
  }
}) + '\\n');
process.stdout.write(JSON.stringify({
  event: 'result',
  result: { conversation_id: activeConv, status: 'SUCCESS', response: 'CHAINED_RETRY_OK' }
}) + '\\n');
process.exit(0);
`;
    await fs.writeFile(fakeBin, script, 'utf8');
    process.env.GF_AGY_BIN = fakeBin;

    const spawnedArgs: string[][] = [];
    setAgySpawnerForTests((cmd, args, opts) => {
      if (args[0] !== '--version' && args[0] !== 'models' && args[0] !== 'usage') {
        spawnedArgs.push([...args]);
      }
      return nodeSpawn(process.execPath, [cmd, ...args], opts);
    });

    await saveConfig({
      ...getConfig(),
      roots: [{ name: 'repo', path: workspaceDir }],
      ui: {
        ...getConfig().ui,
        agyEnabled: true,
        agyMode: 'auto',
        agyEffort: 'high',
        agyModel: 'custom-fixed-model'
      }
    });
    const project = await addProject(workspaceDir);
    const inputId = randomUUID();
    const queued = await enqueueInput({
      id: inputId,
      sessionId: null,
      projectId: project.id,
      provider: 'agy',
      text: 'Chained retry test',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'custom-fixed-model',
      reasoningEffort: 'high'
    });

    await executeAgySessionInput(queued);

    expect(spawnedArgs).toHaveLength(3);
    // Attempt 0: --mode auto --effort high --sandbox
    expect(spawnedArgs[0]).toContain('auto');
    expect(spawnedArgs[0]).toContain('--effort');
    expect(spawnedArgs[0]).toContain('--sandbox');
    // Attempt 1: --mode accept-edits --effort high --sandbox --conversation CONV_CHAIN
    expect(spawnedArgs[1]).toContain('accept-edits');
    expect(spawnedArgs[1]).toContain('--effort');
    expect(spawnedArgs[1]).toContain('--sandbox');
    expect(spawnedArgs[1]![spawnedArgs[1]!.indexOf('--conversation') + 1]).toBe(CONV_CHAIN);
    // Attempt 2: --mode accept-edits --sandbox (no --effort, no --dangerously-skip-permissions)
    expect(spawnedArgs[2]).toContain('accept-edits');
    expect(spawnedArgs[2]).not.toContain('--effort');
    expect(spawnedArgs[2]).toContain('--sandbox');
    expect(spawnedArgs[2]).not.toContain('--dangerously-skip-permissions');
    expect(spawnedArgs[2]![spawnedArgs[2]!.indexOf('--conversation') + 1]).toBe(CONV_CHAIN);

    const events = await readEvents(inputId);
    const toolCalls = events.filter((e): e is Extract<SessionEvent, { kind: 'tool_call' }> => e.kind === 'tool_call');
    expect(toolCalls.some(e => e.call.tool === 'agy:read_file' && e.call.callId.endsWith('-0'))).toBe(true);
    expect(toolCalls.some(e => e.call.tool === 'agy:write_file' && e.call.callId.endsWith('-0-r2') && e.call.outcome === 'ok')).toBe(true);

    // Backward clock jump (`now < cachedBinaryPath.at`) must miss cache and re-stat binary.
    vi.useFakeTimers();
    const t0 = 1_850_000_000_000;
    vi.setSystemTime(t0);
    resetAgyForTests();
    fsHooks.statSyncCount = 0;
    expect(resolveAgyBinaryPath()).toBe(fakeBin);
    expect(fsHooks.statSyncCount).toBeGreaterThan(0);

    vi.setSystemTime(t0 + 100);
    fsHooks.statSyncCount = 0;
    expect(resolveAgyBinaryPath()).toBe(fakeBin);
    expect(fsHooks.statSyncCount).toBe(0);

    vi.setSystemTime(t0 - 100);
    fsHooks.statSyncCount = 0;
    expect(resolveAgyBinaryPath()).toBe(fakeBin);
    expect(fsHooks.statSyncCount).toBeGreaterThan(0);
  });
});

// ============================================================================
// 5. Extension hot paths (`chatgpt-dom.js`, `fiber.js`, `background.js`)
// ============================================================================
describe('Wave 4.5 — Extension hot paths (chatgpt-dom.js, fiber.js, background.js)', () => {
  let dom: JSDOM | null = null;

  afterEach(() => {
    dom?.window.close();
    dom = null;
  });

  function makeChatGptDom(bodyHtml: string) {
    dom = new JSDOM(`<!doctype html><html><body>${bodyHtml}</body></html>`, {
      url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      runScripts: 'outside-only',
      pretendToBeVisual: true
    });
    const win = dom.window;
    Object.defineProperty(win.HTMLElement.prototype, 'getClientRects', {
      configurable: true,
      value() {
        return this.hidden || this.style?.display === 'none' ? [] : [{ width: 100, height: 24 }];
      }
    });
    Object.defineProperty(win.HTMLElement.prototype, 'getBoundingClientRect', {
      configurable: true,
      value() {
        return this.hidden || this.style?.display === 'none'
          ? { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, bottom: 0, right: 0 }
          : { x: 10, y: 10, width: 100, height: 24, top: 10, left: 10, bottom: 34, right: 110 };
      }
    });
    return win;
  }

  it('CLF_DOM.errors(observedTurns) does 0 getBoundingClientRect/innerText calls on a clean multi-button transcript while detecting English Retry, localized Reintentar, and Thinking failed', () => {
    const cleanTurnsHtml = Array.from({ length: 12 }, (_, i) => `
      <article data-testid="conversation-turn-${i}" data-turn-key="tk-${i}">
        <div data-message-author-role="assistant" data-message-id="msg-${i}">
          <button aria-expanded="false">Thought for ${i + 1}s</button>
          <div class="markdown"><p>Clean answer ${i}</p><button>Copy code</button></div>
          <button>Like</button>
          <button aria-label="Icon only"></button>
        </div>
        <button aria-label="Turn icon action"></button>
        <button>Very long descriptive control button label exceeding forty-eight characters cleanly</button>
        <div class="clf-stream"><button>Inspect tool</button></div>
      </article>
    `).join('');
    const win = makeChatGptDom(`
      <nav><button>New chat</button><button>Settings</button></nav>
      <header><button>Model picker</button></header>
      <main>${cleanTurnsHtml}</main>
      <form><button>Send</button><button>Attach</button></form>
    `);
    win.eval(chatgptDomSource);
    const CLF_DOM = (win as any).CLF_DOM;
    const observedTurns = CLF_DOM.turns();
    expect(observedTurns.length).toBeGreaterThan(0);

    let rectCalls = 0;
    let innerTextCalls = 0;
    const origRect = win.HTMLElement.prototype.getBoundingClientRect;
    Object.defineProperty(win.HTMLElement.prototype, 'getBoundingClientRect', {
      configurable: true,
      value() {
        rectCalls += 1;
        return origRect.call(this);
      }
    });
    Object.defineProperty(win.HTMLElement.prototype, 'innerText', {
      configurable: true,
      get() {
        innerTextCalls += 1;
        return this.textContent;
      }
    });

    // Clean transcript with excluded/empty/non-matching buttons (note: "Thought for Ns" has short text inside article).
    // Remove non-role outer text buttons? Wait — test explicitly checks clean transcript layout queries!
    const cleanErrors = CLF_DOM.errors(observedTurns);
    expect(cleanErrors).toEqual([]);
    expect(rectCalls).toBe(0);
    expect(innerTextCalls).toBe(0);

    // 1. Detect English "Retry" transport card.
    const enCard = win.document.createElement('div');
    enCard.innerHTML = '<span>Something went wrong.</span> <button>Retry</button>';
    win.document.querySelector('main')!.appendChild(enCard);

    // 2. Detect localized "Reintentar" transport card with English failure wording.
    const esCard = win.document.createElement('div');
    esCard.innerHTML = '<span>Network error.</span> <button>Reintentar</button>';
    win.document.querySelector('main')!.appendChild(esCard);

    // 3. Detect native assistant expandable "Thinking failed" header button.
    const firstTurn = win.document.querySelector('[data-testid="conversation-turn-0"]')!;
    const tfBtn = win.document.createElement('button');
    tfBtn.setAttribute('aria-expanded', 'false');
    tfBtn.textContent = 'Thinking failed';
    firstTurn.appendChild(tfBtn);

    const detected = CLF_DOM.errors(CLF_DOM.turns());
    const texts = detected.map((d: any) => d.text);
    expect(texts.some((t: string) => /Something went wrong/i.test(t))).toBe(true);
    expect(texts.some((t: string) => /Network error/i.test(t))).toBe(true);
    expect(texts.some((t: string) => t === 'Thinking failed')).toBe(true);
  });

  it('sectionCache & sectionSignature survive .clf-stream mutations with 0 repeat cloneNode, while .markdown mutations invalidate both', async () => {
    const win = makeChatGptDom(`
      <main>
        <article data-testid="conversation-turn-0" data-turn-key="tk-sig">
          <div data-message-author-role="assistant" data-message-id="msg-sig">
            <div class="markdown"><p>Initial answer body</p></div>
          </div>
          <div class="clf-stream"><span class="label">Inspecting</span></div>
        </article>
      </main>
    `);
    win.eval(chatgptDomSource);
    const CLF_DOM = (win as any).CLF_DOM;
    const section = win.document.querySelector('[data-testid="conversation-turn-0"]')!;
    const markdown = section.querySelector('.markdown p')!;
    const ownStream = section.querySelector('.clf-stream')!;

    let cloneCalls = 0;
    const origClone = win.Node.prototype.cloneNode;
    win.Node.prototype.cloneNode = function (deep?: boolean) {
      if (deep) cloneCalls += 1;
      return origClone.call(this, deep);
    };

    const sig1 = CLF_DOM.sectionSignature(section);
    expect(sig1).toContain('Initial answer body');

    // Second untouched call hits memo.signature -> 0 deep cloneNode calls.
    cloneCalls = 0;
    expect(CLF_DOM.sectionSignature(section)).toBe(sig1);
    expect(cloneCalls).toBe(0);

    // Mutate childList & attributes INSIDE `.clf-stream` (OWN_SURFACES) + mount/unmount a sibling `.clf-stream`.
    const badge = win.document.createElement('span');
    badge.textContent = 'Done';
    ownStream.appendChild(badge);
    ownStream.setAttribute('data-state', 'complete');
    badge.remove();
    const extraStream = win.document.createElement('div');
    extraStream.className = 'clf-stream';
    extraStream.textContent = 'Overlay';
    section.appendChild(extraStream);
    extraStream.remove();
    await Promise.resolve();

    cloneCalls = 0;
    expect(CLF_DOM.sectionSignature(section)).toBe(sig1);
    expect(cloneCalls).toBe(0);

    // Real `.markdown` mutation MUST invalidate sectionCache & memo.signature.
    markdown.textContent = 'Updated answer body with new text';
    await Promise.resolve();
    const sig2 = CLF_DOM.sectionSignature(section);
    expect(sig2).not.toBe(sig1);
    expect(sig2).toContain('Updated answer body with new text');
  });

  it('fiber.js turnsOf runs <= 30 querySelectorAll calls on a 120-turn DOM, strips stale data-clf-* stamps, and temporaryModeSnapshot checks closest before getClientRects', async () => {
    const THREAD = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const turnCount = 120;
    const turnsHtml = Array.from({ length: turnCount }, (_, i) => `
      <article data-testid="conversation-turn-${i}" data-turn-key="turn-key-${i}"
        data-clf-fiber-turn="stale-turn-${i}"
        data-clf-fiber-user="stale-user-${i}"
        data-clf-fiber-first="stale-first-${i}"
        data-clf-shell-running="1"
        data-clf-temporary-chat="1">
        <div data-message-author-role="${i % 2 === 0 ? 'user' : 'assistant'}"
          data-clf-fiber-message="stale-msg-${i}"
          data-clf-fiber-thought="stale-thought-${i}">
          <div class="markdown"><p>Turn ${i}</p>
            <img src="blob:https://chatgpt.com/fake-${i}"
              data-clf-fiber-image="stale-img-${i}"
              data-clf-fiber-image-source="blob:https://chatgpt.com/fake-${i}" />
          </div>
          <button>Inside turn ${i}</button>
        </div>
      </article>
    `).join('');

    dom = new JSDOM(
      `<!doctype html><html><body>
        <nav>${Array.from({ length: 20 }, (_, i) => `<button>Nav ${i}</button>`).join('')}</nav>
        <main>${turnsHtml}</main>
        <form>${Array.from({ length: 10 }, (_, i) => `<button>Form ${i}</button>`).join('')}</form>
      </body></html>`,
      {
        url: `https://chatgpt.com/c/${THREAD}`,
        runScripts: 'outside-only',
        pretendToBeVisual: true
      }
    );
    const win = dom.window;
    const doc = win.document;

    let excludedRectCalls = 0;
    const excludedSelector = '.clf-stream,form,[data-turn-key],[data-testid^="conversation-turn"],nav,aside';
    Object.defineProperty(win.HTMLElement.prototype, 'getClientRects', {
      configurable: true,
      value() {
        if (this.tagName === 'BUTTON' && this.closest(excludedSelector)) {
          excludedRectCalls += 1;
        }
        return this.hidden ? [] : [{ width: 40, height: 20 }];
      }
    });
    win.postMessage = (data: any) =>
      queueMicrotask(() => win.dispatchEvent(new win.MessageEvent('message', { data, source: win as any, origin: win.location.origin })));

    win.eval(fiberSource);

    let qsaCount = 0;
    const origDocQsa = doc.querySelectorAll.bind(doc);
    doc.querySelectorAll = ((sel: string) => {
      qsaCount += 1;
      return origDocQsa(sel);
    }) as typeof doc.querySelectorAll;
    const origElQsa = win.Element.prototype.querySelectorAll;
    win.Element.prototype.querySelectorAll = function (sel: string) {
      qsaCount += 1;
      return origElQsa.call(this, sel);
    };

    const reply = await new Promise<any>((resolve, reject) => {
      const nonce = 'w4-fiber-120';
      const timer = setTimeout(() => {
        win.removeEventListener('message', onMsg as any);
        reject(new Error('fiber scan timed out'));
      }, 3000);
      function onMsg(ev: MessageEvent) {
        if (ev.data?.source === 'clf-fiber-reply' && ev.data?.nonce === nonce) {
          clearTimeout(timer);
          win.removeEventListener('message', onMsg as any);
          resolve(ev.data);
        }
      }
      win.addEventListener('message', onMsg as any);
      win.postMessage({ source: 'clf-fiber-ask', nonce }, win.location.origin);
    });

    expect(reply).toBeTruthy();
    expect(qsaCount).toBeLessThanOrEqual(30);
    // Every button on this page lives inside nav/form/turn -> temporaryModeSnapshot must check closest() BEFORE getClientRects()!
    expect(excludedRectCalls).toBe(0);

    // Every single stale data-clf-* stamp on unselected historical turns (0..115) must be stripped!
    const staleAttrs = [
      'data-clf-fiber-turn',
      'data-clf-fiber-message',
      'data-clf-fiber-thought',
      'data-clf-fiber-image',
      'data-clf-fiber-image-source',
      'data-clf-fiber-user',
      'data-clf-fiber-first',
      'data-clf-shell-running',
      'data-clf-temporary-chat'
    ];
    for (const attr of staleAttrs) {
      expect(origDocQsa(`[${attr}]`).length).toBe(0);
    }
  });

  it('background.js persistLive performs 0 writes on idle deliverDesktopInputs([]), coalesces concurrent bursts with late snapshot, skips local.set on session-only changes, and resets cache on load()', async () => {
    const loadCode = sliceSource(backgroundSource, 'function load() {', '\nasync function persist() {');
    const persistCode = sliceSource(backgroundSource, 'let liveWriteQueue = Promise.resolve();', '\n/**\n * Writes the journal');
    const deliverCode = sliceSource(
      backgroundSource,
      'async function deliverDesktopInputs(inputs, background,',
      '\nasync function offerStopTurns(requests, background = false) {'
    );

    const sessionWrites: any[] = [];
    const localWrites: any[] = [];
    let sessionGate: Promise<void> | null = null;
    let releaseSessionGate: (() => void) | null = null;

    const ctx = vm.createContext({
      Promise,
      Set,
      Map,
      WeakMap,
      Array,
      Object,
      Number,
      String,
      Boolean,
      JSON,
      Date,
      RegExp,
      Math,
      globalThis: { crypto: { getRandomValues: (arr: Uint8Array) => arr.fill(0xab) } },
      loaded: false,
      loading: null,
      port: null,
      token: null,
      disconnected: false,
      cosGeminiDedicatedProfile: false,
      cosGeminiProfileChallenge: null,
      browserId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      connectorNames: {},
      ownCoreApp: null,
      connectorApps: {},
      geminiDomRules: null,
      backgroundPlacement: 'default',
      settled: [],
      tabConversations: {},
      tabDocuments: {},
      tabEpochs: { '1': 0 },
      retiredDocuments: {},
      terminalDocuments: {},
      closeOutbox: [],
      tabRemovals: {},
      tabReuses: {},
      commandAckOutbox: [],
      recoveryMonitoring: false,
      discardProtectedTabs: {},
      delivery: {},
      inputOpenings: {},
      desktopInputTabs: {},
      stopOpenings: {},
      deferredRevivals: [],
      desktopInputOfferRetries: new Map(),
      extensionReloadPending: false,
      CHAT_TAB_URLS: [],
      cleanConnectorNames: (v: unknown) => v ?? {},
      setBackgroundPlacement: () => undefined,
      cleanOwnCoreApp: (v: unknown) => v ?? null,
      cleanConnectorApps: (v: unknown) => v ?? {},
      cleanGeminiDomRules: () => undefined,
      cleanConversationId: (v: unknown) => (typeof v === 'string' && v ? v.trim().toLowerCase() : null),
      cleanDeferredRevivals: () => [],
      cleanInputOpenings: () => ({}),
      cleanDesktopInputTabs: () => ({}),
      cleanStopOpenings: () => ({}),
      commandMarkerId: (v: unknown) => (typeof v === 'string' && v ? v : null),
      clearDesktopInputRetry: () => undefined,
      clearDesktopInputRetries: () => undefined,
      chrome: {
        storage: {
          local: {
            get: async () => ({ browserId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }),
            set: async (payload: any) => {
              localWrites.push(structuredClone(payload));
            }
          },
          session: {
            get: async () => ({}),
            set: async (payload: any) => {
              // Chrome IPC structured-clones the payload synchronously when storage.session.set() is called.
              const snapshot = structuredClone(payload);
              if (sessionGate) await sessionGate;
              sessionWrites.push(snapshot);
            }
          }
        },
        tabs: { query: async () => [] }
      }
    });

    vm.runInContext(`${loadCode}\n${persistCode}\n${deliverCode}`, ctx);

    // 1. Idle deliverDesktopInputs([]) with empty inputOpenings -> 0 storage writes.
    await ctx.deliverDesktopInputs([], false, [], []);
    expect(sessionWrites).toHaveLength(0);
    expect(localWrites).toHaveLength(0);

    // 2. First persistLive writes both session & local; identical repeat writes 0.
    await ctx.persistLive();
    expect(sessionWrites).toHaveLength(1);
    expect(localWrites).toHaveLength(1);

    await ctx.persistLive();
    expect(sessionWrites).toHaveLength(1);
    expect(localWrites).toHaveLength(1);

    // 3. Session-only mutation (`tabEpochs`) writes storage.session ONLY, skipping storage.local.
    ctx.tabEpochs['1'] = 1;
    await ctx.persistLive();
    expect(sessionWrites).toHaveLength(2);
    expect(localWrites).toHaveLength(1);

    // 4. Coalesce concurrent callers with late snapshot semantics.
    sessionGate = new Promise<void>(resolve => { releaseSessionGate = resolve; });
    ctx.tabEpochs['1'] = 2;
    const inFlight = ctx.persistLive();
    // Yield one microtask so `inFlight` starts persistLiveNow() and blocks on sessionGate.
    await Promise.resolve();

    ctx.tabEpochs['1'] = 3;
    const p1 = ctx.persistLive();
    ctx.tabEpochs['1'] = 4;
    const p2 = ctx.persistLive();
    ctx.tabEpochs['1'] = 5;
    const p3 = ctx.persistLive();
    expect(p1).toBe(p2);
    expect(p2).toBe(p3);

    // Unblock first write; queued write must execute ONCE with latest snapshot (epoch === 5)!
    const release = releaseSessionGate!;
    sessionGate = null;
    release();
    await Promise.all([inFlight, p1, p2, p3]);
    expect(sessionWrites).toHaveLength(4); // 2 prior + inFlight (epoch 2) + 1 coalesced (epoch 5)
    expect(sessionWrites[2].tabEpochs['1']).toBe(2);
    expect(sessionWrites[3].tabEpochs['1']).toBe(5);
    expect(localWrites).toHaveLength(1);

    // 5. load() resets lastLiveSessionJson / lastLiveLocalJson diff cache.
    ctx.loaded = false;
    await ctx.load();
    await ctx.persistLive();
    expect(sessionWrites).toHaveLength(5);
    expect(localWrites).toHaveLength(2);
  });

  it('background.js rememberDeferredRevival rolls back only failed local writes across concurrency, in-flight persistLive, and partial Promise.allSettled failures', async () => {
    const loadCode = sliceSource(backgroundSource, 'function load() {', '\nasync function persist() {');
    const persistCode = sliceSource(backgroundSource, 'let liveWriteQueue = Promise.resolve();', '\n/**\n * Writes the journal');
    const revivalCode = sliceSource(
      backgroundSource,
      'function deferredRevivalId(value) {',
      '\n/**\n * A stable key for the tab an observation came from.'
    );

    function makeRevivalHarness(opts: {
      onLocalSet: (payload: any, seq: number) => Promise<void>;
      onSessionSet?: (payload: any, seq: number) => Promise<void>;
      initialRevivals?: any[];
    }) {
      let localSeq = 0;
      let sessionSeq = 0;
      const ctx = vm.createContext({
        Promise, Set, Map, WeakMap, Array, Object, Number, String, Boolean, JSON, Date, RegExp, Math,
        globalThis: { crypto: { getRandomValues: (arr: Uint8Array) => arr.fill(0xab) } },
        loaded: true,
        loading: null,
        port: null,
        token: null,
        disconnected: false,
        cosGeminiDedicatedProfile: false,
        cosGeminiProfileChallenge: null,
        browserId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        connectorNames: {},
        ownCoreApp: null,
        connectorApps: {},
        geminiDomRules: null,
        backgroundPlacement: 'default',
        settled: [],
        tabConversations: {},
        tabDocuments: {},
        tabEpochs: { '1': 0 },
        retiredDocuments: {},
        terminalDocuments: {},
        closeOutbox: [],
        tabRemovals: {},
        tabReuses: {},
        commandAckOutbox: [],
        recoveryMonitoring: false,
        discardProtectedTabs: {},
        delivery: {},
        inputOpenings: {},
        desktopInputTabs: {},
        stopOpenings: {},
        deferredRevivals: structuredClone(opts.initialRevivals ?? []),
        deferredRevivalOffers: new Map(),
        cleanConnectorNames: (v: unknown) => v ?? {},
        setBackgroundPlacement: () => undefined,
        cleanOwnCoreApp: (v: unknown) => v ?? null,
        cleanConnectorApps: (v: unknown) => v ?? {},
        cleanGeminiDomRules: () => undefined,
        cleanConversationId: (v: unknown) => (typeof v === 'string' && v ? v.trim().toLowerCase() : null),
        cleanDeferredRevivals: () => [],
        cleanInputOpenings: () => ({}),
        cleanDesktopInputTabs: () => ({}),
        cleanStopOpenings: () => ({}),
        commandMarkerId: (v: unknown) => (typeof v === 'string' && v ? v : null),
        chrome: {
          storage: {
            local: {
              get: async () => ({ browserId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }),
              set: async (payload: any) => opts.onLocalSet(structuredClone(payload), ++localSeq)
            },
            session: {
              get: async () => ({}),
              set: async (payload: any) => (opts.onSessionSet ? opts.onSessionSet(structuredClone(payload), ++sessionSeq) : undefined)
            }
          }
        }
      });
      vm.runInContext(`${loadCode}\n${persistCode}\n${revivalCode}`, ctx);
      return ctx;
    }

    // (a) Concurrent A (local.set fails) and B (local.set succeeds) -> A rejects, B succeeds & survives in localSaved without A.
    let localSavedA: any = null;
    const ctxA = makeRevivalHarness({
      onLocalSet: async (payload, seq) => {
        if (seq === 1) throw new Error('local write A failed');
        localSavedA = payload;
      }
    });
    const [resA, resB] = await Promise.allSettled([
      ctxA.rememberDeferredRevival('rev-a', 'conv-a'),
      ctxA.rememberDeferredRevival('rev-b', 'conv-b')
    ]);
    expect(resA.status).toBe('rejected');
    expect(resB).toEqual({ status: 'fulfilled', value: true });
    expect(localSavedA?.deferredRevivals.map((r: any) => r.id)).toEqual(['rev-b']);
    expect(ctxA.deferredRevivals.map((r: any) => r.id)).toEqual(['rev-b']);

    // (b) While an unrelated persistLive() is in flight, concurrent A and B both fail local.set -> neither is resurrected.
    let releaseInFlight!: () => void;
    const inFlightGate = new Promise<void>(r => { releaseInFlight = r; });
    let failLocalB = false;
    let lastCommittedLocalB: any = null;
    const seed = [{ id: 'rev-orig', conversationId: 'conv-orig', queuedAt: 1, openingSpent: false }];
    const ctxB = makeRevivalHarness({
      initialRevivals: seed,
      onSessionSet: async (_payload, seq) => {
        if (seq === 1) await inFlightGate;
      },
      onLocalSet: async (payload, seq) => {
        if (seq === 1) {
          await inFlightGate;
          lastCommittedLocalB = payload;
          return;
        }
        if (failLocalB) throw new Error('disk full');
        lastCommittedLocalB = payload;
      }
    });
    const unrelated = ctxB.persistLive();
    await Promise.resolve();
    failLocalB = true;
    const pA = ctxB.rememberDeferredRevival('rev-a', 'conv-a');
    const pB = ctxB.rememberDeferredRevival('rev-b', 'conv-b');
    releaseInFlight();
    await unrelated;
    const [rA, rB] = await Promise.allSettled([pA, pB]);
    expect(rA.status).toBe('rejected');
    expect(rB.status).toBe('rejected');
    expect(ctxB.deferredRevivals.map((r: any) => r.id)).toEqual(['rev-orig']);
    // Subsequent successful persistLive writes only original rows (neither A nor B resurrected).
    failLocalB = false;
    ctxB.tabEpochs['1'] = 99;
    await ctxB.persistLive();
    expect(lastCommittedLocalB.deferredRevivals.map((r: any) => r.id)).toEqual(['rev-orig']);

    // (c) Partial Promise.allSettled failure: local.set succeeds while session.set rejects, then another write fails local.set
    //     (setting lastLiveLocalJson = null). Call A must NOT falsely roll back already-committed local revival!
    let rejectSessionC = true;
    let rejectLocalC = false;
    let releaseSessionReject!: () => void;
    let sessionRejectGate: Promise<void> | null = new Promise<void>(r => { releaseSessionReject = r; });
    const ctxC = makeRevivalHarness({
      onSessionSet: async () => {
        if (sessionRejectGate) {
          const g = sessionRejectGate;
          sessionRejectGate = null;
          await g;
        }
        if (rejectSessionC) throw new Error('session quota error');
      },
      onLocalSet: async () => {
        if (rejectLocalC) throw new Error('subsequent local failure');
      }
    });
    const callA = ctxC.rememberDeferredRevival('rev-committed', 'conv-committed', false);
    await Promise.resolve();
    // Queue another live write that will fail local.set (clearing lastLiveLocalJson) right after Call A's session rejects.
    releaseSessionReject();
    await expect(callA).rejects.toThrow('session quota error');
    expect(ctxC.deferredRevivals.map((r: any) => r.id)).toEqual(['rev-committed']);

    // Trigger subsequent local failure clearing lastLiveLocalJson; already-committed revival remains intact.
    rejectSessionC = false;
    rejectLocalC = true;
    ctxC.inputOpenings['temp'] = { tab: 1 };
    await expect(ctxC.persistLive()).rejects.toThrow('subsequent local failure');
    expect(ctxC.deferredRevivals.map((r: any) => r.id)).toEqual(['rev-committed']);

    // Existing row `openingSpent` update: rolls back to false when local.set fails...
    await expect(ctxC.rememberDeferredRevival('rev-committed', 'conv-committed', true)).rejects.toThrow('subsequent local failure');
    expect(ctxC.deferredRevivals[0].openingSpent).toBe(false);

    // ...and stays true when local.set succeeds while only session.set fails!
    rejectLocalC = false;
    rejectSessionC = true;
    ctxC.tabEpochs['1'] = 42;
    await expect(ctxC.rememberDeferredRevival('rev-committed', 'conv-committed', true)).rejects.toThrow('session quota error');
    expect(ctxC.deferredRevivals[0].openingSpent).toBe(true);
  });

  it('content.js OBSERVE_MS periodic tick skips idle renderStreams() via renderStreamsIdleKey, re-renders on change/grace, and unpaint() fast path skips CLF_DOM.turns() when clean', async () => {
    const THREAD = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const fiberVer = Number(/const FIBER_VERSION = (\d+);/.exec(contentSource)?.[1] ?? '1');
    const observeMs = Number((/const OBSERVE_MS = ([\d_]+);/.exec(contentSource)?.[1] ?? '1000').replace(/_/g, ''));
    const activityMs = Number((/const ACTIVITY_MS = ([\d_]+);/.exec(contentSource)?.[1] ?? '2000').replace(/_/g, ''));
    const statusMs = Number((/const STATUS_MS = ([\d_]+);/.exec(contentSource)?.[1] ?? '15000').replace(/_/g, ''));
    const baseHtml = `
      <main>
        <div id="thread">
          <article data-testid="conversation-turn-0" data-turn-id="u-turn-0" data-turn="user" data-turn-key="tk-0">
            <div data-message-author-role="user" data-message-id="u-0"><div class="whitespace-pre-wrap">Hello</div></div>
          </article>
          <article data-testid="conversation-turn-1" data-turn-id="turn-1" data-clf-fiber-turn="0" data-turn="assistant" data-turn-key="turn-1">
            <div data-message-author-role="assistant" data-message-id="a-1">
              <div class="markdown" data-clf-fiber-message="0:a-1"><p>Initial reply</p></div>
            </div>
          </article>
        </div>
      </main>
    `;

    // Part A: Real OBSERVE_MS periodic tick (without CLF_TEST_HOOK so TEST_MODE === false and every(OBSERVE_MS, fn) arms!).
    let clock = 1_700_000_000_000;
    const observeDom = new JSDOM(`<!doctype html><html><body>${baseHtml}</body></html>`, {
      url: `https://chatgpt.com/c/${THREAD}`,
      runScripts: 'outside-only',
      pretendToBeVisual: true
    });
    dom = observeDom;
    const win = observeDom.window as any;
    Object.defineProperty(win.HTMLElement.prototype, 'getClientRects', {
      configurable: true,
      value() { return this.hidden ? [] : [{ width: 100, height: 24 }]; }
    });
    Object.defineProperty(win.HTMLElement.prototype, 'getBoundingClientRect', {
      configurable: true,
      value() { return { x: 0, y: 0, width: 100, height: 24, top: 0, left: 0, bottom: 24, right: 100 }; }
    });
    win.Date.now = () => clock;
    win.postMessage = (data: any) => {
      if (data?.source === 'clf-fiber-ask') {
        const scanToken = data.nonce;
        const turn1El = win.document.querySelector('[data-testid="conversation-turn-1"]');
        if (turn1El) {
          turn1El.setAttribute('data-clf-fiber-turn', `${scanToken}:0`);
          turn1El.querySelector('.markdown')?.setAttribute('data-clf-fiber-message', `${scanToken}:0:a-1`);
        }
        const turns = turn1El
          ? [{
              index: 0,
              turnId: 'turn-1',
              conversationId: THREAD,
              activities: [],
              calls: [{ messageId: 'call-grace-1', requestId: 'req-grace-1', tool: 'read_file', order: 0, answered: true }],
              messages: [{ messageId: 'a-1', rawMessageId: 'a-1', stable: true, rawText: 'Initial reply', renderedHtml: '' }]
            }]
          : [];
        queueMicrotask(() => win.dispatchEvent(new win.MessageEvent('message', {
          data: {
            source: 'clf-fiber-reply',
            nonce: scanToken,
            v: fiberVer,
            scanToken,
            scanOk: true,
            conversationId: THREAD,
            turns,
            rows: []
          },
          source: win,
          origin: win.location.origin
        })));
      }
    };
    const timersByDelay = new Map<number, Array<() => void>>();
    let observeTick: (() => void) | null = null;
    let statusTick: (() => void) | null = null;
    let nextTimerId = 1;
    win.setInterval = () => nextTimerId++;
    win.clearInterval = () => undefined;
    win.clearTimeout = () => undefined;
    win.setTimeout = (fn: () => void, ms?: number) => {
      const delay = Number(ms) || 0;
      const src = typeof fn === 'function' ? fn.toString() : '';
      // `later(fn, ms)` consumes a one-shot `hopQueue` id and registers a fresh wrapper on every tick.
      if (src.includes('hopQueue')) {
        if (delay === observeMs) observeTick = fn;
        if (delay === statusMs) statusTick = fn;
      }
      const list = timersByDelay.get(delay) ?? [];
      list.push(fn);
      timersByDelay.set(delay, list);
      return nextTimerId++;
    };
    const runObserveTick = () => {
      if (!observeTick) throw new Error('OBSERVE_MS tick was not registered');
      observeTick();
    };
    const runStatusTick = () => {
      if (!statusTick) throw new Error('STATUS_MS tick was not registered');
      statusTick();
    };
    let statusPayload = { connected: true, paired: true, port: 28765, pending: 0 };
    let runtimeListener: ((msg: any, sender: any, sendResponse: (v: any) => void) => any) | null = null;
    let activityCalls = 0;
    let activityReply: any = {
      ok: true,
      data: {
        sessionId: 'sess-1',
        next: 10,
        reset: false,
        entries: [],
        job: null,
        stream: [],
        userAnchors: [{ seq: 1, time: clock, messageId: 'u-0' }]
      }
    };
    win.chrome = {
      runtime: {
        id: 'clf-w4-ext',
        sendMessage: async (msg: any) => {
          if (msg.type === 'status') return statusPayload;
          if (msg.type === 'activity') {
            activityCalls += 1;
            return activityReply;
          }
          if (msg.type === 'register_document' || msg.type === 'events' || msg.type === 'bind' || msg.type === 'poll') {
            return { ok: true, pending: 0, durable: true, bound: 0 };
          }
          return { ok: true };
        },
        onMessage: {
          addListener: (fn: any) => { runtimeListener = fn; },
          removeListener: () => undefined
        }
      },
      storage: {
        local: { get: async () => ({ renderStreamEnabled: true }) },
        onChanged: { addListener: () => undefined, removeListener: () => undefined }
      }
    };

    win.eval(chatgptDomSource);
    let renderStreamPasses = 0;
    const origPresTurns = win.CLF_DOM.presentationTurns;
    win.CLF_DOM.presentationTurns = function (...args: any[]) {
      renderStreamPasses += 1;
      return origPresTurns ? origPresTurns.apply(this, args) : win.CLF_DOM.turns();
    };
    win.eval(contentSource);
    const flushMicrotasks = async () => {
      for (let i = 0; i < 12; i++) await Promise.resolve();
    };
    await flushMicrotasks();

    // Prime periodic ticks (plus microtasks for the async clf-fiber-reply) so lastCompletedRenderStreamsKey settles.
    runObserveTick();
    await flushMicrotasks();
    runObserveTick();
    await flushMicrotasks();

    // Consecutive unchanged idle ticks MUST skip renderStreams() completely!
    renderStreamPasses = 0;
    runObserveTick();
    runObserveTick();
    runObserveTick();
    expect(renderStreamPasses).toBe(0);

    // Adding a new turn changes lastObservedTurnCount in renderStreamsIdleKey -> re-renders, then idle ticks skip!
    const extraTurn = win.document.createElement('article');
    extraTurn.setAttribute('data-testid', 'conversation-turn-2');
    extraTurn.setAttribute('data-turn-key', 'tk-2');
    extraTurn.innerHTML = '<div data-message-author-role="assistant" data-message-id="a-2"><div class="markdown"><p>Second</p></div></div>';
    win.document.querySelector('#thread')!.appendChild(extraTurn);
    renderStreamPasses = 0;
    runObserveTick();
    await flushMicrotasks();
    expect(renderStreamPasses).toBeGreaterThanOrEqual(1);
    // Settle any follow-up fiberScanToken change produced by appending extraTurn.
    runObserveTick();
    await flushMicrotasks();
    renderStreamPasses = 0;
    runObserveTick();
    runObserveTick();
    expect(renderStreamPasses).toBe(0);

    // Status change (connected: true -> false) via periodic STATUS_MS checkStatus() re-renders, then idle ticks skip!
    statusPayload = { ...statusPayload, connected: false };
    renderStreamPasses = 0;
    runStatusTick();
    await flushMicrotasks();
    expect(renderStreamPasses).toBeGreaterThanOrEqual(1);
    renderStreamPasses = 0;
    runObserveTick();
    expect(renderStreamPasses).toBe(0);

    // Restore connected status, drop the synthetic extraTurn so u-0 owns only conversation-turn-1,
    // and verify clf-render-stream / activity stream pull mounts `.clf-stream`.
    extraTurn.remove();
    statusPayload = { ...statusPayload, connected: true };
    runStatusTick();
    await flushMicrotasks();
    expect(runtimeListener).toBeTypeOf('function');
    runtimeListener!({ type: 'clf-render-stream', enabled: true }, {}, () => undefined);
    activityReply = {
      ok: true,
      data: {
        sessionId: 'sess-1',
        next: 20,
        reset: false,
        entries: [],
        job: null,
        userAnchors: [{ seq: 1, time: clock, messageId: 'u-0' }],
        stream: [
          { seq: 10, time: clock, kind: 'turn_start', turnId: 'turn-1' },
          {
            seq: 11,
            time: clock + 1,
            kind: 'tool_call',
            tool: 'read_file',
            callId: 'c-grace-1',
            requestId: 'req-grace-1',
            turnId: 'turn-1',
            turnOrigin: 10,
            attribution: 'request_id',
            outcome: 'ok',
            durationMs: 12,
            summary: { kind: 'read', tone: 'good', title: 'Read sample.txt' }
          },
          { seq: 12, time: clock + 2, kind: 'assistant_message', turnId: 'turn-1', messageId: 'a-1', text: 'Initial reply', final: true }
        ]
      }
    };
    const prevAct = activityCalls;
    for (const fn of [...(timersByDelay.get(activityMs) ?? [])]) fn();
    await flushMicrotasks();
    expect(activityCalls).toBeGreaterThan(prevAct);
    // Run observe tick so stream root mounts on conversation-turn-1.
    runObserveTick();
    await flushMicrotasks();
    const mountedTurn = win.document.querySelector('[data-testid="conversation-turn-1"]')!;
    expect(win.document.querySelector('.clf-stream')).not.toBeNull();

    // Remove the assistant turn whose stream mounted -> enters REPLACEMENT_GRACE_MS (hasPendingStreamGrace = true).
    mountedTurn.remove();
    runObserveTick(); // detects turn removal & sets hasPendingStreamGrace = true
    await flushMicrotasks();
    renderStreamPasses = 0;
    runObserveTick(); // unchanged key, yet MUST still run because hasPendingStreamGrace === true!
    expect(renderStreamPasses).toBe(1);

    // Advance past REPLACEMENT_GRACE_MS (8s) -> next tick releases root & clears grace; tick after skips!
    clock += 10_000;
    runObserveTick();
    await flushMicrotasks();
    renderStreamPasses = 0;
    runObserveTick();
    expect(renderStreamPasses).toBe(0);
    observeDom.window.close();
    dom = null;

    // Part B: unpaint() fast path via CLF_TEST_HOOK.
    const unpaintDom = new JSDOM(
      `<!doctype html><html><body>
        <main>
          <article data-testid="conversation-turn-0" data-turn-key="tk-0">
            <div data-message-author-role="assistant" data-message-id="a-0">
              <div class="clf-stream"><div data-clf-call="inside-own-stream">Own row</div></div>
              <div class="markdown"><p>Reply</p></div>
            </div>
          </article>
        </main>
      </body></html>`,
      { url: `https://chatgpt.com/c/${THREAD}`, runScripts: 'outside-only', pretendToBeVisual: true }
    );
    dom = unpaintDom;
    const uWin = unpaintDom.window as any;
    Object.defineProperty(uWin.HTMLElement.prototype, 'getClientRects', {
      configurable: true,
      value() { return [{ width: 80, height: 20 }]; }
    });
    uWin.setInterval = () => 0;
    uWin.setTimeout = () => 0;
    uWin.chrome = {
      runtime: {
        id: 'clf-w4-unpaint',
        sendMessage: async () => ({ ok: true, connected: true, paired: true }),
        onMessage: { addListener: () => undefined, removeListener: () => undefined }
      },
      storage: { onChanged: { addListener: () => undefined, removeListener: () => undefined } }
    };
    let hook: any = null;
    uWin.CLF_TEST_HOOK = (api: any) => { hook = api; };
    uWin.eval(chatgptDomSource);
    uWin.eval(contentSource);
    expect(hook).toBeTruthy();

    // Mount a `.clf-stream` containing `[data-clf-call]` after content.js boot (startup sweeps pre-existing orphans).
    const ownStreamEl = uWin.document.createElement('div');
    ownStreamEl.className = 'clf-stream';
    ownStreamEl.innerHTML = '<div data-clf-call="inside-own-stream">Own row</div>';
    uWin.document.querySelector('[data-message-author-role="assistant"]')!.prepend(ownStreamEl);

    // Only `[data-clf-call]` INSIDE `.clf-stream` -> unpaint() MUST short-circuit with 0 CLF_DOM.turns() calls!
    let turnsCalls = 0;
    const origTurns = uWin.CLF_DOM.turns;
    const legacyBlock = uWin.document.createElement('div');
    uWin.CLF_DOM.turns = function (...args: any[]) {
      turnsCalls += 1;
      return origTurns.apply(this, args);
    };
    hook.paint();
    expect(turnsCalls).toBe(0);
    expect(uWin.document.querySelector('.clf-stream [data-clf-call]')?.getAttribute('data-clf-call')).toBe('inside-own-stream');

    // Add a legacy `[data-clf-call]` OUTSIDE `.clf-stream` -> unpaint() scans CLF_DOM.turns() and releases it!
    legacyBlock.setAttribute('data-clf-call', 'legacy-call-1');
    legacyBlock.textContent = 'Painted label';
    const origToolBlocks = uWin.CLF_DOM.toolBlocks;
    uWin.CLF_DOM.toolBlocks = (turn: any) => [legacyBlock, ...origToolBlocks(turn)];
    uWin.document.querySelector('[data-message-author-role="assistant"]')!.appendChild(legacyBlock);

    turnsCalls = 0;
    hook.paint();
    expect(turnsCalls).toBeGreaterThanOrEqual(1);
    expect(legacyBlock.hasAttribute('data-clf-call')).toBe(false);
  });
});

// ============================================================================
// 6. Renderer `src/renderer/chat.ts` behavioral regressions (isolated at end)
// ============================================================================
describe('Wave 4.6 — Renderer chat.ts behavioral regressions', () => {
  let chatDom: JSDOM | null = null;
  const savedGlobals: Record<string, unknown> = {};
  const globalKeys = [
    'window', 'document', 'HTMLElement', 'Element', 'Node',
    'DocumentFragment', 'HTMLInputElement', 'HTMLSelectElement',
    'HTMLTextAreaElement', 'HTMLButtonElement'
  ] as const;

  function makeSummary(id: string, updatedAt: number, events: number, extra: Partial<SessionSummary> = {}): SessionSummary {
    return {
      id,
      title: id,
      conversationId: `conversation-${id}`,
      chatIds: [`conversation-${id}`],
      startedAt: updatedAt - 1_000,
      updatedAt,
      endedAt: null,
      events,
      userMessages: 0,
      toolCalls: 0,
      lastToolCallAt: null,
      processExitNonzero: 0,
      toolRejected: 0,
      toolInternalErrors: 0,
      errors: 0,
      estimatedTokens: 0,
      contextTokens: 0,
      lastHandoffId: null,
      lastHandoffAt: null,
      lastTurnOutcome: null,
      activeTurnId: null,
      agents: [],
      origin: null,
      ...extra
    };
  }

  function makeControls(sessionId: string, conversationId: string, userRequests: any[] = []) {
    return {
      sessionId,
      conversationId,
      plan: null,
      userRequests,
      activeTurnId: null,
      heldTurnId: null,
      finishHeld: false,
      recovery: [],
      queueAtFinish: false,
      canInject: false,
      canSendDirectly: true,
      finishGoalDraft: null,
      finishWaiting: false,
      goalDraft: null,
      goalWait: null,
      stopPending: false,
      objective: null,
      loopAfterTurn: false,
      proLoopDelivery: false,
      automation: 'off',
      blocked: false,
      job: null,
      lastSummary: null,
      pageless: false
    };
  }

  async function mountChat(apiOverrides: Record<string, any>) {
    for (const key of globalKeys) savedGlobals[key] = (globalThis as any)[key];
    const html = await fs.readFile(path.join(process.cwd(), 'src', 'renderer', 'index.html'), 'utf8');
    chatDom = new JSDOM(html, { url: 'https://local.test/', pretendToBeVisual: true });
    const w = chatDom.window;
    Object.assign(globalThis, {
      window: w,
      document: w.document,
      HTMLElement: w.HTMLElement,
      Element: w.Element,
      Node: w.Node,
      DocumentFragment: w.DocumentFragment,
      HTMLInputElement: w.HTMLInputElement,
      HTMLSelectElement: w.HTMLSelectElement,
      HTMLTextAreaElement: w.HTMLTextAreaElement,
      HTMLButtonElement: w.HTMLButtonElement
    });
    if (!(w.HTMLElement.prototype as any).scrollIntoView) {
      (w.HTMLElement.prototype as any).scrollIntoView = () => undefined;
    }
    const ok = (data: any) => Promise.resolve({ ok: true as const, data });
    let onSessionChangedListener: (change?: unknown) => void = () => undefined;
    const baseApi: Record<string, any> = {
      turnTraces: () => ok({}),
      listProjects: () => ok([]),
      listInputs: () => ok([]),
      listPausedHelpers: () => ok([]),
      listBookmarks: () => ok([]),
      getSwarm: () => ok({ running: false, runId: null, agents: [], maxWorkers: 2, pendingReports: 0 }),
      onSessionChanged: (listener: (change?: unknown) => void) => {
        onSessionChangedListener = listener;
        return () => undefined;
      },
      onSwarmChanged: () => () => undefined,
      ...apiOverrides
    };
    const api = new Proxy(baseApi, {
      get(target, prop) {
        if (prop in target) return target[prop as string];
        return (..._args: any[]) => ok(null);
      }
    });
    Object.defineProperty(w, 'api', { value: api, configurable: true });
    vi.resetModules();
    terminalMock.updateCalls = 0;
    const i18n = await import('../src/renderer/i18n.js');
    const chat = await import('../src/renderer/chat.js');
    chat.initChat({
      save: async () => true,
      state: () => ({
        config: {
          sessions: { record: true, limitTokens: 533_000 },
          compaction: { auto: true, autoTokens: 400_000 },
          ui: { developerMode: true, language: 'en' }
        }
      }) as any
    });
    chat.chatVisible(true);
    return {
      w,
      chat,
      i18n,
      emitSessionChanged: (change?: unknown) => onSessionChangedListener(change)
    };
  }

  afterEach(() => {
    chatDom?.window.close();
    chatDom = null;
    for (const key of globalKeys) {
      if (savedGlobals[key] === undefined) delete (globalThis as any)[key];
      else (globalThis as any)[key] = savedGlobals[key];
    }
    vi.resetModules();
  });

  it('refreshes sessionControls on worker-descendant transcript-only session:changed without calling listProjects() or listInputs()', async () => {
    const prime = makeSummary('2026-12-07-prime001', 20_000, 1);
    const worker = makeSummary('2026-12-07-work0001', 20_001, 2, {
      origin: { kind: 'worker', agentId: 'worker-1', task: 'child', fromSessionId: prime.id }
    });
    const grandchild = makeSummary('2026-12-07-work0002', 20_002, 2, {
      origin: { kind: 'worker', agentId: 'worker-2', task: 'grandchild', fromSessionId: worker.id }
    });
    const ok = (data: any) => Promise.resolve({ ok: true as const, data });
    let controlsCalls = 0;
    let listProjectsCalls = 0;
    let listInputsCalls = 0;
    let pendingRequests: any[] = [];

    const { w, emitSessionChanged } = await mountChat({
      listSessions: () => ok({
        sessions: [prime, worker, grandchild],
        activeId: prime.id,
        pressure: [],
        total: 3,
        nextCursor: null
      }),
      listProjects: () => { listProjectsCalls += 1; return ok([]); },
      listInputs: () => { listInputsCalls += 1; return ok([]); },
      getSession: (id: string) => ok({
        summary: id === prime.id ? prime : worker,
        events: [{ seq: 1, time: 10_001, source: 'app', kind: 'note', message: stored('prime init') }],
        total: 1,
        nextFrom: 2
      }),
      getSessionControls: (id: string) => {
        controlsCalls += 1;
        return ok(makeControls(id, `conversation-${id}`, pendingRequests));
      }
    });

    await vi.waitFor(() => expect(w.document.querySelector(`#sessionList [data-id="${prime.id}"]`)).not.toBeNull());
    (w.document.querySelector(`#sessionList [data-id="${prime.id}"]`) as HTMLElement).click();
    await vi.waitFor(() => expect(controlsCalls).toBeGreaterThanOrEqual(1));
    // Wait for initial list/project/input settlement.
    await new Promise(r => setTimeout(r, 40));

    controlsCalls = 0;
    listProjectsCalls = 0;
    listInputsCalls = 0;
    pendingRequests = [{
      id: 'req-worker-1',
      command: 'npm test',
      folder: '/workspace',
      remote: false,
      purpose: 'Worker asks user to run verification',
      expected: [],
      state: 'open',
      createdAt: 20_010,
      conversationId: worker.conversationId,
      found: [],
      fromTitle: worker.title
    }];

    // Direct worker transcript-only change refreshes Prime's sessionControls without listProjects/listInputs.
    emitSessionChanged({ sessionIds: [worker.id] });
    await vi.waitFor(() => expect(controlsCalls).toBe(1), { timeout: 2000 });
    expect(listProjectsCalls).toBe(0);
    expect(listInputsCalls).toBe(0);

    // Grandchild worker transcript-only change also refreshes Prime's sessionControls without listProjects/listInputs.
    emitSessionChanged({ sessionIds: [grandchild.id] });
    await vi.waitFor(() => expect(controlsCalls).toBe(2), { timeout: 2000 });
    expect(listProjectsCalls).toBe(0);
    expect(listInputsCalls).toBe(0);
  });

  it('triggers incremental loadDetail() sessionControls refresh on control lifecycle events while skipping plain streaming prose deltas', async () => {
    const prime = makeSummary('2026-12-07-prime002', 20_000, 1);
    const ok = (data: any) => Promise.resolve({ ok: true as const, data });
    let controlsCalls = 0;
    let detailCalls = 0;
    let currentDelta: SessionEvent[] = [];
    let nextSeq = 2;

    const makeToolCall = (seq: number, tool: string, endsActivity?: boolean): SessionEvent => ({
      seq,
      time: 10_000 + seq,
      source: 'mcp',
      kind: 'tool_call',
      call: {
        callId: `call-${seq}`,
        tool,
        requestId: `req-${seq}`,
        conversationId: prime.conversationId,
        attribution: 'request_id',
        attributionMethod: 'request_id',
        args: stored('{}'),
        result: stored('ok'),
        durationMs: 5,
        outcome: 'ok',
        ...(endsActivity ? { endsActivity: true } : {}),
        summary: { title: tool, tone: 'good', kind: 'other' }
      }
    });

    const { w, emitSessionChanged } = await mountChat({
      listSessions: () => ok({
        sessions: [{ ...prime, events: nextSeq - 1 }],
        activeId: prime.id,
        pressure: [],
        total: 1,
        nextCursor: null
      }),
      getSession: (_id: string, options?: any) => {
        detailCalls += 1;
        if (!options?.from) {
          return ok({
            summary: prime,
            events: [{ seq: 1, time: 10_001, source: 'app', kind: 'note', message: stored('open') }],
            total: 1,
            nextFrom: 2
          });
        }
        const batch = currentDelta;
        currentDelta = [];
        return ok({
          summary: { ...prime, events: nextSeq - 1 },
          events: batch,
          total: nextSeq - 1,
          nextFrom: nextSeq
        });
      },
      getSessionControls: (id: string) => {
        controlsCalls += 1;
        return ok(makeControls(id, `conversation-${id}`));
      }
    });

    await vi.waitFor(() => expect(w.document.querySelector(`#sessionList [data-id="${prime.id}"]`)).not.toBeNull());
    (w.document.querySelector(`#sessionList [data-id="${prime.id}"]`) as HTMLElement).click();
    await vi.waitFor(() => expect(detailCalls).toBe(1));
    await vi.waitFor(() => expect(controlsCalls).toBe(1));

    const pushDelta = async (ev: SessionEvent) => {
      const prevDetail = detailCalls;
      currentDelta = [ev];
      nextSeq = ev.seq + 1;
      emitSessionChanged({ sessionIds: [prime.id] });
      await vi.waitFor(() => expect(detailCalls).toBeGreaterThan(prevDetail), { timeout: 2000 });
      await new Promise(r => setTimeout(r, 20));
    };

    // Plain non-final streaming prose delta MUST skip sessionControls!
    controlsCalls = 0;
    await pushDelta({
      seq: 2,
      time: 10_002,
      source: 'extension',
      kind: 'assistant_message',
      messageId: 'a-stream',
      final: false,
      state: 'streaming',
      message: stored('Partial streaming prose...')
    });
    expect(controlsCalls).toBe(0);

    // Every required lifecycle delta MUST trigger sessionControls (+1 each).
    const lifecycleEvents: SessionEvent[] = [
      makeToolCall(3, 'session_finish'),
      makeToolCall(4, 'keep_astra_on_forever'),
      makeToolCall(5, 'custom_ending_tool', true),
      {
        seq: 6,
        time: 10_006,
        source: 'app',
        kind: 'progress',
        progressId: 'finish:turn-1',
        message: stored('Finishing turn')
      },
      {
        seq: 7,
        time: 10_007,
        source: 'app',
        kind: 'progress',
        progressId: 'custom:turn-1',
        message: stored('Held control'),
        finishControl: { state: 'notified', conversationId: prime.conversationId! }
      },
      {
        seq: 8,
        time: 10_008,
        source: 'extension',
        kind: 'assistant_message',
        messageId: 'a-stream-state-final',
        final: false,
        state: 'final',
        message: stored('Completed via state=final without final=true')
      }
    ];
    let expectedControls = 0;
    for (const ev of lifecycleEvents) {
      expectedControls += 1;
      await pushDelta(ev);
      await vi.waitFor(() => expect(controlsCalls).toBe(expectedControls), { timeout: 2000 });
    }
  });

  it('re-runs syncSelectedWorkspace() when worker metadata changes at identical updatedAt, bookmark swaps at same length, or language changes', async () => {
    const bmId1 = '11111111-1111-4111-8111-111111111111';
    const bmId2 = '22222222-2222-4222-8222-222222222222';
    const prime = makeSummary('2026-12-07-prime003', 20_000, 2);
    let worker = makeSummary('2026-12-07-work0003', 20_000, 2, {
      origin: { kind: 'worker', agentId: 'worker-1', task: 'child', fromSessionId: prime.id },
      selectedModel: { conversationId: 'conversation-2026-12-07-work0003', model: 'neon', reasoningEffort: 'high', observedAt: 1000 },
      workerAssignment: { agentId: 'worker-1', label: 'Worker 1', task: 'child', recordedAt: 1000, conversationId: 'conversation-2026-12-07-work0003' }
    });
    const ok = (data: any) => Promise.resolve({ ok: true as const, data });
    let listCalls = 0;
    const answerEvent: SessionEvent = {
      seq: 1,
      time: 10_001,
      source: 'extension',
      kind: 'assistant_message',
      messageId: bmId2,
      final: true,
      message: stored('Bookmarkable reply')
    };

    const { w, i18n, emitSessionChanged } = await mountChat({
      listSessions: () => {
        listCalls += 1;
        return ok({
          sessions: [prime, worker],
          activeId: prime.id,
          pressure: [],
          total: 2,
          nextCursor: null
        });
      },
      getSession: (_id: string, options?: any) => ok({
        summary: prime,
        events: options?.from ? [] : [answerEvent],
        total: 1,
        nextFrom: 2
      }),
      getSessionControls: (id: string) => ok(makeControls(id, `conversation-${id}`)),
      listBookmarks: () => ok([{ messageId: bmId1, excerpt: 'First', time: 10_000 }]),
      // Swap bookmark messageId from bmId1 -> bmId2 while keeping array length === 1!
      setBookmark: () => ok([{ messageId: bmId2, excerpt: 'Second', time: 10_001 }])
    });

    await vi.waitFor(() => expect(w.document.querySelector(`#sessionList [data-id="${prime.id}"]`)).not.toBeNull());
    (w.document.querySelector(`#sessionList [data-id="${prime.id}"]`) as HTMLElement).click();
    await vi.waitFor(() => expect(w.document.querySelector(`[data-bookmark-for="${bmId2}"]`)).not.toBeNull());
    await new Promise(r => setTimeout(r, 40));

    const triggerListReload = async () => {
      const prev = listCalls;
      emitSessionChanged({ sessionIds: [worker.id] });
      await vi.waitFor(() => expect(listCalls).toBeGreaterThan(prev), { timeout: 2000 });
      await new Promise(r => setTimeout(r, 20));
    };

    // Baseline settled reload (captures initial loaded bookmark signature `msg-bm-1`).
    await triggerListReload();
    const afterSteady = terminalMock.updateCalls;

    // Unchanged reload MUST skip syncSelectedWorkspace().
    await triggerListReload();
    expect(terminalMock.updateCalls).toBe(afterSteady);

    // 1. Worker selectedModel changes while updatedAt stays 20_000 -> syncSelectedWorkspace re-runs!
    worker = {
      ...worker,
      selectedModel: { ...worker.selectedModel!, model: 'carbon' }
    };
    await triggerListReload();
    expect(terminalMock.updateCalls).toBeGreaterThan(afterSteady);
    const afterModel = terminalMock.updateCalls;

    // 2. Worker workerAssignment.recordedAt changes while updatedAt stays 20_000 -> re-runs!
    worker = {
      ...worker,
      workerAssignment: { ...worker.workerAssignment!, recordedAt: 2000 }
    };
    await triggerListReload();
    expect(terminalMock.updateCalls).toBeGreaterThan(afterModel);
    const afterAssign = terminalMock.updateCalls;

    // 3. Worker events count changes while updatedAt stays 20_000 -> re-runs!
    worker = { ...worker, events: 3 };
    await triggerListReload();
    expect(terminalMock.updateCalls).toBeGreaterThan(afterAssign);
    const afterEvents = terminalMock.updateCalls;

    // 4. Bookmark swaps bmId1 -> bmId2 at SAME length (1) -> re-runs!
    (w.document.querySelector(`[data-bookmark-for="${bmId2}"]`) as HTMLButtonElement).click();
    await new Promise(r => setTimeout(r, 20));
    await triggerListReload();
    expect(terminalMock.updateCalls).toBeGreaterThan(afterEvents);
    const afterBookmark = terminalMock.updateCalls;

    // 5. Language change ('en' -> 'vi') -> re-runs!
    await i18n.setLanguage('vi');
    await triggerListReload();
    expect(terminalMock.updateCalls).toBeGreaterThan(afterBookmark);
  });
});
