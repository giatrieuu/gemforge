import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (value: string) => Buffer.from(value, 'utf8'),
    decryptStringAsync: async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false })
  },
  clipboard: { readText: () => '', writeText: () => undefined },
  shell: { openExternal: async () => undefined }
}));

import { flushDurable, initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import {
  appendEvent,
  createSession,
  flushSessions,
  getSession,
  initSessionStore,
  readEvents,
  resetSessionStoreForTests
} from '../src/main/session/store.js';
import { releaseSessionFinish } from '../src/main/session/finish.js';
import { resumeBootstrapMatches, resumeBootstrapText } from '../src/main/session/handoff.js';
import { recordChatObservations, recordProgress, resetRecorderForTests } from '../src/main/session/recorder.js';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import type { SurfaceRegistrar, ToolResult } from '../src/main/mcp/kernel.js';
import { registerCoreTools } from '../src/main/mcp/tools-core.js';
import {
  onSwarmPersistNow,
  PRIME_ID,
  reconcileSwarmPrimeProviders,
  resetAgentsForTests,
  restoreSwarm,
  snapshotSwarm,
  spawn
} from '../src/main/agents.js';
import { spawnAgentWorkers } from '../src/main/agent-admission.js';
import {
  CODE_MODE_LIMITS,
  disposeCodeModePool,
  getCodeModePoolStats,
  runCodeMode
} from '../src/main/mcp/code-mode-runtime.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let tempRoot: string;
let workspaceDir: string;

beforeAll(async () => {
  tempRoot = await makeTempDir('gf-v11-polish-');
  workspaceDir = path.join(tempRoot, 'ws');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  fs.writeFileSync(path.join(workspaceDir, 'sample.txt'), lines, 'utf8');

  initConfigPath(path.join(tempRoot, 'config.json'));
  const cfg = defaultConfig();
  cfg.roots = [{ name: 'ws', path: workspaceDir }];
  cfg.multiAgent.enabled = true;
  cfg.multiAgent.autoWorktrees = false;
  await saveConfig(cfg);

  initDurableStore(tempRoot);
  initSessionStore(tempRoot);
  resetRecorderForTests();
  resetAgentsForTests();
});

afterEach(async () => {
  resetAgentsForTests();
  await disposeCodeModePool();
});

afterAll(async () => {
  await disposeCodeModePool();
  resetAgentsForTests();
  resetRecorderForTests();
  await flushSessions();
  await flushDurable();
  resetSessionStoreForTests();
  resetDurableForTests();
  await removeTempDir(tempRoot);
});

describe('GemForge candidate-v11 fixes (B1–B5)', () => {
  it('B1: releaseSessionFinish emits provider-aware Gemini vs ChatGPT copy', async () => {
    const gem = await createSession({ title: 'Gemini stop test', provider: 'gemini', conversationId: 'gem-conv-stop-1' });
    await appendEvent(gem.id, { kind: 'turn_start', source: 'extension', time: 1_000, turnId: 't-gem-1' });
    await recordProgress(gem.id, 'finish-wait:t-gem-1', 'Waiting for finish', undefined, 't-gem-1', {
      state: 'notified',
      conversationId: 'gem-conv-stop-1'
    });
    await releaseSessionFinish(gem.id, 't-gem-1', 'stop');
    const gemEvents = await readEvents(gem.id);
    const gemRelease = gemEvents.find(e => e.kind === 'progress' && e.progressId === 'finish-release:t-gem-1');
    expect(gemRelease?.kind === 'progress' ? gemRelease.message.text : '').toBe(
      'Stop requested. The finish hold was released; Gemini has not yet confirmed that generation stopped.'
    );

    const gpt = await createSession({ title: 'ChatGPT stop test', provider: 'chatgpt', conversationId: 'gpt-conv-stop-1' });
    await appendEvent(gpt.id, { kind: 'turn_start', source: 'extension', time: 2_000, turnId: 't-gpt-1' });
    await recordProgress(gpt.id, 'finish-wait:t-gpt-1', 'Waiting for finish', undefined, 't-gpt-1', {
      state: 'notified',
      conversationId: 'gpt-conv-stop-1'
    });
    await releaseSessionFinish(gpt.id, 't-gpt-1', 'end');
    const gptEvents = await readEvents(gpt.id);
    const gptRelease = gptEvents.find(e => e.kind === 'progress' && e.progressId === 'finish-release:t-gpt-1');
    expect(gptRelease?.kind === 'progress' ? gptRelease.message.text : '').toBe(
      'Finish hold released. ChatGPT may finish its answer; generation has not been stopped.'
    );
  });

  it('B1: recorder promotes generic "Gemini session" title and all 12 locales carry Gemini stopped string', async () => {
    const gem = await createSession({ title: 'Gemini session', provider: 'gemini', conversationId: 'gem-conv-title-1', titleSource: 'fallback' });
    await recordChatObservations(
      'gem-conv-title-1',
      [{ kind: 'user_message', messageId: 'm-gem-1', text: 'Authored Gemini preview', time: 3_000 }],
      null,
      'gemini'
    );
    expect((await getSession(gem.id))?.title).toBe('Authored Gemini preview');

    const localesDir = path.resolve(process.cwd(), 'src', 'renderer', 'locales');
    const files = fs.readdirSync(localesDir).filter(f => f.endsWith('.json')).sort();
    expect(files.length).toBe(12);
    for (const file of files) {
      const data = JSON.parse(fs.readFileSync(path.join(localesDir, file), 'utf8')) as Record<string, string>;
      const val = data['Stopped. Gemini no longer shows this turn running.'] ?? '';
      expect(val.length, `missing or empty key in ${file}`).toBeGreaterThan(0);
      expect(val, `expected Gemini brand in ${file}`).toContain('Gemini');
    }
    const viData = JSON.parse(fs.readFileSync(path.join(localesDir, 'vi.json'), 'utf8')) as Record<string, string>;
    expect(viData['Stopped. Gemini no longer shows this turn running.']).toBe(
      'Đã dừng. Gemini không còn hiển thị lượt này đang chạy.'
    );
  });

  it('B2: resumeBootstrapText brands GemForge and resumeBootstrapMatches accepts both GemForge and legacy Chat On Steroids', () => {
    const summary = 'TASK: verify handoff provenance across branding update.\nNEXT: keep building.';
    const gemBootstrap = resumeBootstrapText(summary, 'O8THi8gMTC6LvH9GLclDIQ');
    expect(gemBootstrap).toContain('Continuing a GemForge session that was compacted.');
    expect(gemBootstrap).not.toContain('Chat On Steroids');
    expect(resumeBootstrapMatches(gemBootstrap, summary)).toBe(true);

    const legacyBootstrap = gemBootstrap.replace(
      'Continuing a GemForge session that was compacted.',
      'Continuing a Chat On Steroids session that was compacted.'
    );
    expect(resumeBootstrapMatches(legacyBootstrap, summary)).toBe(true);
    expect(resumeBootstrapMatches(gemBootstrap + ' tampered', summary)).toBe(false);
  });

  it('B3: read preserves path:N onward, supports path:N- and path:N-N single line, and clarifies tool description', async () => {
    let readDesc = '';
    let readHandler: ((args: { paths: string[]; start_line?: number; end_line?: number }) => Promise<ToolResult>) | null = null;
    const caps = { ...defaultConfig().capabilities, read: true, browse: true, metadata: true };
    const registeredNames: string[] = [];
    const fakeReg = {
      ctx: {
        roots: [{ name: 'ws', path: workspaceDir }],
        readOnly: true
      } as SurfaceRegistrar['ctx'],
      caps,
      exposedCaps: caps,
      sessionToolsLive: false,
      sessionToolsExposed: false,
      agentToolsLive: false,
      agentToolsExposed: false,
      findExposed: false,
      register(name: string, config: { description: string }, handler: unknown) {
        registeredNames.push(name);
        if (name === 'read') {
          readDesc = config.description;
          readHandler = handler as typeof readHandler;
        }
      },
      guarded: (_cap: string, _name: string, fn: () => Promise<ToolResult>) => fn(),
      featureDisabled: (feature: string) => ({ content: [{ type: 'text' as const, text: feature }], isError: true }),
      registered: () => registeredNames
    } as unknown as SurfaceRegistrar;
    registerCoreTools(fakeReg);
    expect(readDesc).toContain('path:12-12 for a single line');
    expect(readDesc).toContain('path:12 reads from line 12 onward');
    expect(readHandler).not.toBeNull();

    const callRead = async (paths: string[]) => {
      const res = await readHandler!({ paths });
      expect(res.isError).not.toBe(true);
      return res.content.map(c => (c.type === 'text' ? c.text : '')).join('\n');
    };

    const single = await callRead(['/ws/sample.txt:12-12']);
    expect(single).toContain('12\tline 12');
    expect(single).not.toContain('13\tline 13');
    expect(single).not.toContain('11\tline 11');

    const onward = await callRead(['/ws/sample.txt:18']);
    expect(onward).toContain('18\tline 18');
    expect(onward).toContain('20\tline 20');
    expect(onward).not.toContain('17\tline 17');

    const trailingDash = await callRead(['/ws/sample.txt:19-']);
    expect(trailingDash).toContain('19\tline 19');
    expect(trailingDash).toContain('20\tline 20');
    expect(trailingDash).not.toContain('18\tline 18');
  });

  it('B4: spawnAgentWorkers stamps Gemini prime.info.provider and reconcileSwarmPrimeProviders repairs legacy snapshots', async () => {
    onSwarmPersistNow(async () => undefined);
    try {
      const gemSession = await createSession({
        title: 'Gemini Prime',
        provider: 'gemini',
        conversationId: 'gem-prime-conv-v11'
      });

      const spawned = await spawnAgentWorkers(
        {
          caller: { sessionId: gemSession.id, conversationId: 'gem-prime-conv-v11' },
          workers: [{ label: 'w1', task: 'read package.json', provider: 'chatgpt', model: 'gpt-6-2', reasoning_effort: 'xhigh' }]
        },
        async () => null,
        () => false
      );
      expect(spawned.runId).toBeTruthy();

      const primeProviderOf = () => snapshotSwarm()?.activeRuns?.[0]?.agents.find(a => a.info.id === PRIME_ID)?.info.provider;
      expect(primeProviderOf()).toBe('gemini');

      // Simulate a legacy v10 snapshot where prime.info.provider was omitted (deserializes as 'chatgpt')
      const legacySnap = structuredClone(snapshotSwarm()!);
      const legacyPrime = legacySnap.activeRuns![0]!.agents.find(a => a.info.id === PRIME_ID)!;
      delete legacyPrime.info.provider;
      resetAgentsForTests();
      restoreSwarm(legacySnap);
      expect(primeProviderOf()).toBe('chatgpt');

      const repaired = await reconcileSwarmPrimeProviders();
      expect(repaired).toBe(1);
      expect(primeProviderOf()).toBe('gemini');

      // Direct spawn with explicit caller.provider also preserves Gemini
      resetAgentsForTests();
      const direct = spawn({
        caller: { conversationId: 'gem-prime-conv-v11', provider: 'gemini' },
        workers: [{ label: 'w2', task: 'inspect', provider: 'chatgpt' }]
      });
      expect(direct.runId).toBeTruthy();
      expect(primeProviderOf()).toBe('gemini');
    } finally {
      onSwarmPersistNow(null);
    }
  });

  it('B5: WarmQuickJsPool reuses warm worker with zero globalThis bleed (sync + async module), handles exit(), terminates on error/timeout, and disposes cleanly', async () => {
    await disposeCodeModePool();
    const s0 = getCodeModePoolStats();
    const noop = async () => ({ content: [{ type: 'text' as const, text: 'ok' }] });

    const r1 = await runCodeMode('globalThis.__secret = "leak-1"; text("first");', [], noop);
    expect(r1.isError).not.toBe(true);
    expect(r1.content[0]?.type === 'text' ? r1.content[0].text : '').toBe('first');
    const s1 = getCodeModePoolStats();
    expect(s1.hasIdleWorker).toBe(true);
    expect(s1.workerSpawnCount).toBe(s0.workerSpawnCount + 1);

    // Second clean call (async top-level await with tool call!) MUST reuse the single warm worker & see a brand-new QuickJSContext
    const r2 = await runCodeMode(
      'const res = await tools.echo({ v: 42 }); text(typeof globalThis.__secret + ":" + res.content[0].text);',
      [{ name: 'echo', description: 'echo' }],
      async (_name, args) => ({ content: [{ type: 'text', text: JSON.stringify(args) }] })
    );
    expect(r2.isError).not.toBe(true);
    expect(r2.content[0]?.type === 'text' ? r2.content[0].text : '').toBe('undefined:{"v":42}');
    const s2 = getCodeModePoolStats();
    expect(s2.workerSpawnCount).toBe(s1.workerSpawnCount);
    expect(s2.warmReuses).toBe(s1.warmReuses + 1);
    expect(s2.hasIdleWorker).toBe(true);

    // Clean exit() must NOT crash QuickJS disposal and still reuses safely
    const rExit = await runCodeMode('text("before-exit"); exit(); text("after-exit");', [], noop);
    expect(rExit.isError).not.toBe(true);
    expect(rExit.content.map(c => (c.type === 'text' ? c.text : '')).join('|')).toBe('before-exit');
    const sExit = getCodeModePoolStats();
    expect(sExit.workerSpawnCount).toBe(s1.workerSpawnCount);
    expect(sExit.hasIdleWorker).toBe(true);

    // SCRIPT_ERROR must terminate the worker (fail-closed: never return to idle pool!)
    const rErr = await runCodeMode('throw new Error("boom");', [], noop);
    expect(rErr.isError).toBe(true);
    expect(getCodeModePoolStats().hasIdleWorker).toBe(false);

    // Subsequent call respawns cleanly
    const r3 = await runCodeMode('text("after-err");', [], noop);
    expect(r3.isError).not.toBe(true);
    expect(r3.content[0]?.type === 'text' ? r3.content[0].text : '').toBe('after-err');
    const s3 = getCodeModePoolStats();
    expect(s3.workerSpawnCount).toBe(s1.workerSpawnCount + 1);
    expect(s3.hasIdleWorker).toBe(true);

    // TIME_LIMIT must terminate immediately and never park the hung worker
    const rTimeout = await runCodeMode(
      'await tools.slow({});',
      [{ name: 'slow', description: 'hangs' }],
      () => new Promise(() => {}),
      { ...CODE_MODE_LIMITS, wallMs: 80 }
    );
    expect(rTimeout.isError).toBe(true);
    expect(rTimeout.content[0]?.type === 'text' ? rTimeout.content[0].text : '').toContain('CODE_MODE_TIME_LIMIT');
    expect(getCodeModePoolStats().hasIdleWorker).toBe(false);

    await disposeCodeModePool();
    expect(getCodeModePoolStats().hasIdleWorker).toBe(false);
  });
});
