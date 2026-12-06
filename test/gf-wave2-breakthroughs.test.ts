import { promises as fs, type Dirent } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

const electronMocks = vi.hoisted(() => ({
  getPath: vi.fn((_name: string) => os.tmpdir())
}));

vi.mock('electron', () => ({
  app: {
    getPath: electronMocks.getPath,
    isPackaged: false,
    getVersion: () => '2.1.54'
  }
}));

const { defaultConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const { initDurableStore, resetDurableForTests, flushDurable } = await import('../src/main/durable.js');
const {
  appendEvent,
  createSession,
  findSessionByConversation,
  flushSessions,
  getSession,
  initSessionStore,
  readCompletedFinal,
  readLatestUserMessage,
  readRecoveryBoundary,
  resetSessionStoreForTests
} = await import('../src/main/session/store.js');
const { readSessionEvents } = await import('../src/main/session/read-model.js');
const { buildLocalHistoryBrief } = await import('../src/main/session/local-handoff.js');
const { walk, walkWith } = await import('../src/main/codex/filesystem.js');
const { walkFiles } = await import('../src/main/codex/read-backend.js');
const { onSwarmPersistNow, resetAgentsForTests, restoreSwarm, sendMessage, swarmChangeVersion } = await import('../src/main/agents.js');
const { disposeAgyWorkerBroker, openAgyWorkerLease } = await import('../src/main/agy-worker-broker.js');

const IS_BASELINE = process.env.GF_BENCH_BASELINE === '1';
const BENCH_OUT = process.env.GF_BENCH_OUT || '';
const metrics: Record<string, unknown> = { phase: IS_BASELINE ? 'before' : 'after', measuredAt: new Date().toISOString() };

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

async function flushMetrics(): Promise<void> {
  if (!BENCH_OUT) return;
  await fs.mkdir(path.dirname(BENCH_OUT), { recursive: true });
  await fs.writeFile(BENCH_OUT, JSON.stringify(metrics, null, 2), 'utf8');
}

describe('GemForge Wave 2 — Falsifiable Breakthrough Benchmarks (#3, #4, #6, #7, #8)', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await flushSessions().catch(() => undefined);
    resetSessionStoreForTests();
    await flushDurable().catch(() => undefined);
    resetDurableForTests();
    while (dirs.length) {
      const d = dirs.pop()!;
      await removeTempDir(d).catch(() => undefined);
    }
    await flushMetrics();
  });

  it('#6 cold getSession / findSessionByConversation / readSessionEvents avoid O(M) canonical shard scans', async () => {
    const dir = await makeTempDir('gf-w2-cold-');
    dirs.push(dir);
    electronMocks.getPath.mockImplementation(() => dir);
    initConfigPath(dir);
    initDurableStore(dir);
    initSessionStore(dir);

    const convId = '11111111-2222-4333-8444-555555555506';
    const sess = await createSession({
      reservedId: 'aaaaaaaa-1111-4111-8111-000000000006',
      conversationId: convId,
      provider: 'chatgpt',
      title: 'Cold shard bench',
      origin: { kind: 'desktop', fromSessionId: null, agentId: null, task: '' }
    });
    const payload = 'x'.repeat(4_000);
    const SHARDS = 300;
    for (let i = 0; i < SHARDS; i++) {
      const msg = { text: `msg-${i} ${payload}`, truncated: false, chars: payload.length + 8 };
      if (i % 2 === 0) {
        await appendEvent(sess.id, {
          time: 1_700_000_000_000 + i * 10,
          source: 'extension',
          kind: 'user_message',
          messageId: `m-${i}`,
          message: msg
        });
      } else {
        await appendEvent(sess.id, {
          time: 1_700_000_000_000 + i * 10,
          source: 'extension',
          kind: 'assistant_message',
          messageId: `m-${i}`,
          final: true,
          state: 'final',
          message: msg
        });
      }
    }
    await flushSessions();

    // Advance meta.json mtime strictly past shard/journal mtime (simulates steady-state closed session).
    const metaPath = path.join(dir, 'sessions', sess.id, 'meta.json');
    const future = new Date(Date.now() + 5_000);
    await fs.utimes(metaPath, future, future);

    resetSessionStoreForTests();
    initSessionStore(dir);

    const readSpy = vi.spyOn(fs, 'readFile');
    const readdirSpy = vi.spyOn(fs, 'readdir');

    const getTimes: number[] = [];
    for (let run = 0; run < 5; run++) {
      const t0 = performance.now();
      const s = await getSession(sess.id);
      getTimes.push(performance.now() - t0);
      expect(s?.id).toBe(sess.id);
    }
    const getReadsPerCall = Math.round(readSpy.mock.calls.length / 5);
    const getReaddirsPerCall = Math.round(readdirSpy.mock.calls.length / 5);

    readSpy.mockClear();
    readdirSpy.mockClear();
    const tFind0 = performance.now();
    const found = await findSessionByConversation(convId);
    const findMs = performance.now() - tFind0;
    expect(found?.id).toBe(sess.id);
    const findReads = readSpy.mock.calls.length;

    readSpy.mockClear();
    readdirSpy.mockClear();
    const tEv0 = performance.now();
    const ev = await readSessionEvents(sess.id, { limit: 30 });
    const readEventsMs = performance.now() - tEv0;
    expect(ev?.events.length ?? 0).toBeGreaterThan(0);
    const readEventsReaddirs = readdirSpy.mock.calls.filter(c => String(c[0]).endsWith('messages')).length;
    const readEventsShardReads = readSpy.mock.calls.filter(c => String(c[0]).includes(`${path.sep}messages${path.sep}`)).length;

    metrics.item6 = {
      shards: SHARDS,
      getSessionMedianMs: Number(median(getTimes).toFixed(2)),
      getReadsPerCall,
      getReaddirsPerCall,
      findMs: Number(findMs.toFixed(2)),
      findReads,
      readEventsMs: Number(readEventsMs.toFixed(2)),
      readEventsReaddirs,
      readEventsShardReads
    };
    console.log('BENCH_ITEM6=' + JSON.stringify(metrics.item6));

    if (!IS_BASELINE) {
      expect(getReaddirsPerCall).toBe(0);
      expect(getReadsPerCall).toBeLessThanOrEqual(2);
      expect(readEventsReaddirs).toBeLessThanOrEqual(1);
    }
  }, 60_000);

  it('#7 reopened session hydrates tail cache without /activity and recovers after external append', async () => {
    const dir = await makeTempDir('gf-w2-tail-');
    dirs.push(dir);
    electronMocks.getPath.mockImplementation(() => dir);
    initConfigPath(dir);
    initDurableStore(dir);
    initSessionStore(dir);

    const convId = 'agy-11111111-2222-4333-8444-555555555507';
    const sess = await createSession({
      reservedId: 'aaaaaaaa-1111-4111-8111-000000000007',
      conversationId: convId,
      provider: 'agy',
      title: 'Reopened tail bench',
      origin: { kind: 'desktop', fromSessionId: null, agentId: null, task: '' }
    });
    const pad = 'y'.repeat(1_800);
    await appendEvent(sess.id, {
      time: 1_700_000_000_000,
      source: 'app',
      turnId: 't-0',
      kind: 'user_message',
      messageId: 'u-0',
      authoredText: 'Initial AGY question',
      message: { text: 'Initial AGY question', truncated: false, chars: 20 }
    });
    const EVENTS = 1_400;
    for (let i = 1; i <= EVENTS; i++) {
      await appendEvent(sess.id, {
        time: 1_700_000_000_000 + i * 5,
        source: 'app',
        turnId: `t-${i}`,
        kind: 'assistant_message',
        messageId: `a-${i}`,
        final: true,
        state: 'final',
        message: { text: `step-${i} ${pad}`, truncated: false, chars: pad.length + 10 }
      });
    }
    await flushSessions();

    const journalPath = path.join(dir, 'sessions', sess.id, 'events.jsonl');
    const journalBytes = (await fs.stat(journalPath)).size;

    resetSessionStoreForTests();
    initSessionStore(dir);

    // Reopen via readRecoveryBoundary / appendEvent (like an AGY Prime session continuing after restart — never calls readActivityEvents).
    await appendEvent(sess.id, {
      time: 1_700_000_100_000,
      source: 'app',
      turnId: 't-after',
      kind: 'assistant_message',
      messageId: `a-${EVENTS}`,
      final: true,
      state: 'final',
      message: { text: `step-${EVENTS} reopened`, truncated: false, chars: 20 }
    });

    const openSpy = vi.spyOn(fs, 'open');
    const t0 = performance.now();
    const ITERS = 25;
    for (let i = 0; i < ITERS; i++) {
      const fin = await readCompletedFinal(sess.id, convId);
      expect(fin?.messageId).toBe(`a-${EVENTS}`);
      const rb = await readRecoveryBoundary(sess.id);
      expect(rb).toBeTruthy();
      const lu = await readLatestUserMessage(sess.id);
      expect(lu?.authoredText).toBe('Initial AGY question');
    }
    const reopenedMs = performance.now() - t0;
    const reopenedOpens = openSpy.mock.calls.length;

    // Simulate external journal byte change so exactAppend sees stat mismatch, then confirm subsequent reads recover!
    await flushSessions();
    await fs.appendFile(journalPath, '\n', 'utf8');
    await appendEvent(sess.id, {
      time: 1_700_000_200_005,
      source: 'app',
      turnId: 't-ext-2',
      kind: 'assistant_message',
      messageId: 'a-ext-2',
      final: true,
      state: 'final',
      message: { text: 'after external line', truncated: false, chars: 19 }
    });

    openSpy.mockClear();
    const tRec0 = performance.now();
    for (let i = 0; i < 15; i++) {
      const fin = await readCompletedFinal(sess.id, convId);
      expect(fin?.text).toBe('after external line');
    }
    const recoveredMs = performance.now() - tRec0;
    const recoveredOpens = openSpy.mock.calls.length;

    metrics.item7 = {
      events: EVENTS,
      journalBytes,
      iters: ITERS,
      reopenedMs: Number(reopenedMs.toFixed(2)),
      reopenedOpens,
      recoveredMs: Number(recoveredMs.toFixed(2)),
      recoveredOpens
    };
    console.log('BENCH_ITEM7=' + JSON.stringify(metrics.item7));

    if (!IS_BASELINE) {
      expect(reopenedOpens).toBeLessThanOrEqual(4);
      expect(recoveredOpens).toBeLessThanOrEqual(2);
    }
  }, 60_000);

  it('#8 walk / walkWith eliminates redundant serial lstat calls on local and remote trees', async () => {
    const dir = await makeTempDir('gf-w2-walk-');
    dirs.push(dir);
    const DIRS = 80;
    const FILES_PER_DIR = 25; // 2,000 files
    for (let d = 0; d < DIRS; d++) {
      const sub = path.join(dir, `pkg-${String(d).padStart(3, '0')}`);
      await fs.mkdir(sub, { recursive: true });
      await Promise.all(
        Array.from({ length: FILES_PER_DIR }, (_, f) =>
          fs.writeFile(path.join(sub, `mod-${f}.ts`), `export const n = ${f};\n`, 'utf8')
        )
      );
    }

    const lstatSpy = vi.spyOn(fs, 'lstat');
    const walkTimes: number[] = [];
    for (let run = 0; run < 3; run++) {
      lstatSpy.mockClear();
      const t0 = performance.now();
      const out = await walk(dir, {
        maxDepth: 16,
        maxDirectories: 1_000,
        maxEntries: 5_000,
        followDirectorySymlinks: false
      });
      walkTimes.push(performance.now() - t0);
      expect(out.entries.filter(e => e.kind === 'file').length).toBe(DIRS * FILES_PER_DIR);
    }
    const localLstats = lstatSpy.mock.calls.length;

    // Early-stop glob walk: stops immediately at the 21st matching file instead of walking all 2,000 files.
    const readdirSpy = vi.spyOn(fs, 'readdir');
    let seenMatches = 0;
    const tEarly0 = performance.now();
    const earlyOut = await walkFiles(dir, '/repo', {
      maxEntries: 5_000,
      exclude: [],
      shouldStop: (virtualFile) => virtualFile.endsWith('.ts') && ++seenMatches > 20
    });
    const earlyMs = performance.now() - tEarly0;
    const earlyReaddirs = readdirSpy.mock.calls.length;
    expect(earlyOut.files.length).toBe(21);
    if (!IS_BASELINE) {
      expect(earlyReaddirs).toBeLessThanOrEqual(4);
    }

    // Simulated SFTP tree (10 dirs x 30 files = 300 entries, 2ms RTT per primitive call).
    const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
    let sftpGetMetadataCalls = 0;
    let sftpReaddirCalls = 0;
    const sftpT0 = performance.now();
    const sftpOut = await walkWith(
      {
        async getMetadata(p) {
          sftpGetMetadataCalls += 1;
          await delay(2);
          return { isDirectory: p === '/repo' || /^\/repo\/d\d+$/.test(p), isFile: p.endsWith('.ts'), isSymlink: false, size: 10, createdAtMs: 0, modifiedAtMs: 0 };
        },
        async readDirectory(p) {
          sftpReaddirCalls += 1;
          await delay(2);
          if (p === '/repo') {
            return Array.from({ length: 10 }, (_, i) => ({ fileName: `d${i}`, isDirectory: true, isFile: false, isSymlink: false } as unknown as { fileName: string; isDirectory: boolean; isFile: boolean }));
          }
          return Array.from({ length: 30 }, (_, i) => ({ fileName: `f${i}.ts`, isDirectory: false, isFile: true, isSymlink: false } as unknown as { fileName: string; isDirectory: boolean; isFile: boolean }));
        },
        async canonicalize(p: string) { return p; },
        join(a: string, b: string) { return `${a.replace(/\/$/, '')}/${b}`; }
      },
      '/repo',
      { maxDepth: 16, maxDirectories: 1_000, maxEntries: 5_000, followDirectorySymlinks: false }
    );
    const sftpMs = performance.now() - sftpT0;
    expect(sftpOut.entries.filter(e => e.kind === 'file').length).toBe(300);

    metrics.item8 = {
      localFiles: DIRS * FILES_PER_DIR,
      localMedianMs: Number(median(walkTimes).toFixed(2)),
      localLstats,
      earlyStopFiles: earlyOut.files.length,
      earlyStopReaddirs: earlyReaddirs,
      earlyStopMs: Number(earlyMs.toFixed(2)),
      sftpFiles: 300,
      sftpMs: Number(sftpMs.toFixed(2)),
      sftpReaddirCalls,
      sftpGetMetadataCalls
    };
    console.log('BENCH_ITEM8=' + JSON.stringify(metrics.item8));

    if (!IS_BASELINE) {
      expect(localLstats).toBeLessThanOrEqual(1); // root check only
      expect(sftpGetMetadataCalls).toBeLessThanOrEqual(1);
    }
  }, 60_000);

  it('#3 local-handoff redistributes unused section slack instead of stranding >25% of budget', async () => {
    const dir = await makeTempDir('gf-w2-handoff-');
    dirs.push(dir);
    electronMocks.getPath.mockImplementation(() => dir);
    initConfigPath(dir);
    initDurableStore(dir);
    initSessionStore(dir);
    await saveConfig(defaultConfig());

    const sess = await createSession({
      reservedId: 'aaaaaaaa-1111-4111-8111-000000000003',
      conversationId: '11111111-2222-4333-8444-555555555503',
      provider: 'chatgpt',
      title: 'Solo handoff slack bench',
      origin: { kind: 'desktop', fromSessionId: null, agentId: null, task: '' }
    });
    // Only goal + 1 final assistant conclusion (empty follow-up requests, plan, files, tools, agents).
    await appendEvent(sess.id, {
      time: 1_700_000_000_000,
      source: 'extension',
      kind: 'user_message',
      messageId: 'u-goal',
      message: { text: 'GOAL_HEAD ' + 'g'.repeat(6_000) + ' GOAL_TAIL', truncated: false, chars: 6_020 }
    });
    await appendEvent(sess.id, {
      time: 1_700_000_010_000,
      source: 'extension',
      kind: 'assistant_message',
      messageId: 'a-final',
      final: true,
      state: 'final',
      message: { text: 'CONC_HEAD ' + 'c'.repeat(8_000) + ' CONC_TAIL', truncated: false, chars: 8_020 }
    });

    const maxChars = 8_000;
    const brief = await buildLocalHistoryBrief(sess.id, { maxChars });
    const utilizationPct = Number(((brief.text.length / maxChars) * 100).toFixed(1));
    const strandedPct = Number((((maxChars - brief.text.length) / maxChars) * 100).toFixed(1));

    metrics.item3 = {
      maxChars,
      briefChars: brief.text.length,
      utilizationPct,
      strandedPct
    };
    console.log('BENCH_ITEM3=' + JSON.stringify(metrics.item3));

    expect(brief.text.length).toBeLessThanOrEqual(maxChars);
    if (!IS_BASELINE) {
      expect(utilizationPct).toBeGreaterThanOrEqual(92);
    }
  });

  it('#4 event-driven GET /workers/wait wakes on report arrival in 1 HTTP call without offer-telemetry spin', async () => {
    const dir = await makeTempDir('gf-w2-wait-');
    dirs.push(dir);
    electronMocks.getPath.mockImplementation(() => dir);
    initConfigPath(dir);
    initDurableStore(dir);
    initSessionStore(dir);
    resetAgentsForTests();
    onSwarmPersistNow(async () => undefined);
    const cfg = defaultConfig();
    await saveConfig({
      ...cfg,
      multiAgent: { ...cfg.multiAgent, enabled: true },
      ui: { ...cfg.ui, agyEnabled: true }
    });

    const runId = 'bbbb0001-1111-4111-8111-000000000004';
    const primeConv = 'agy-bbbb0001-1111-4111-8111-000000000004';
    const workerConv = 'cccc0001-1111-4111-8111-000000000004';
    const now = Date.now();
    restoreSwarm({
      version: 7,
      savedAt: now,
      runId: null,
      primeConversationId: null,
      startedAt: 0,
      agents: [],
      activeRuns: [{
        runId,
        primeConversationId: primeConv,
        startedAt: now,
        agents: [
          { info: { id: 'prime', role: 'prime', label: 'Prime', provider: 'agy', conversationId: primeConv, state: 'active', revivable: false, pending: 0, awaitingAck: 0, contextTokens: 0, model: null, reasoningEffort: null, lastSeenAt: now, runId, primeConversationId: primeConv }, queue: [] },
          { info: { id: 'worker-1', role: 'worker', label: 'W1', provider: 'chatgpt', conversationId: workerConv, state: 'active', revivable: true, pending: 0, awaitingAck: 0, contextTokens: 0, model: 'gpt-6-thinking', reasoningEffort: 'xhigh', lastSeenAt: now, runId, primeConversationId: primeConv }, queue: [] }
        ]
      }],
      dormantRuns: []
    } as unknown as Parameters<typeof restoreSwarm>[0]);

    const lease = await openAgyWorkerLease({
      runId: 'dddd0001-1111-4111-8111-000000000004',
      sessionId: 'eeee0001-1111-4111-8111-000000000004',
      conversationId: primeConv,
      projectId: null
    });
    expect(lease).not.toBeNull();
    try {
      const ticket = JSON.parse(await fs.readFile(lease!.ticketPath, 'utf8')) as { token: string };
      const v0 = swarmChangeVersion();
      let httpCalls = 0;
      const startWait = (query: string) => new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
        httpCalls += 1;
        const req = http.request({
          host: '127.0.0.1',
          port: lease!.port,
          path: `/workers/wait?${query}`,
          method: 'GET',
          headers: { authorization: `Bearer ${ticket.token}` }
        }, res => {
          const chunks: Buffer[] = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> }));
        });
        req.on('error', reject);
        req.end();
      });

      const waitPromise = startWait(`runId=${runId}&ids=worker-1&timeoutMs=15000&sinceVersion=${v0}`);
      let sentAt = 0;
      setTimeout(() => {
        sentAt = performance.now();
        sendMessage({ conversationId: workerConv, provider: 'chatgpt', runId }, 'prime', 'REPORT_READY');
      }, 40);

      const res = await waitPromise;
      const wakeLatencyMs = Number((performance.now() - sentAt).toFixed(2));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(httpCalls).toBe(1);
      expect(res.body.timedOut).toBe(false);
      expect(res.body.changed).toBe(true);
      const msgs = res.body.messages as Array<{ text: string }>;
      expect(msgs.some(m => m.text.includes('REPORT_READY'))).toBe(true);
      expect(wakeLatencyMs).toBeLessThan(250);

      // P1-1 regression check: offering the report must NOT bump swarmChangeVersion relative to returned cursor.
      const vAfter = res.body.version as number;
      expect(swarmChangeVersion()).toBe(vAfter);

      metrics.item4 = {
        httpCalls,
        wakeLatencyMs,
        baselinePollMs: '1500-3000 (plus 2500ms premature-settle bug)',
        offerBumpedVersion: swarmChangeVersion() !== vAfter
      };
      console.log('BENCH_ITEM4=' + JSON.stringify(metrics.item4));
    } finally {
      await lease!.close();
      await disposeAgyWorkerBroker();
      onSwarmPersistNow(null);
      resetAgentsForTests();
    }
  });
});

// Keep Dirent import referenced only by type check if unused
export type _BenchUnused = Dirent;
