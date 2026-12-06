import { execFileSync, spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

const electronMocks = vi.hoisted(() => ({
  getPath: vi.fn((_name: string) => ''),
  getAppPath: vi.fn(() => process.cwd()),
  createFromBuffer: vi.fn(() => ({
    isEmpty: () => false,
    getSize: () => ({ width: 1280, height: 1920 }),
    crop: () => ({ resize: () => ({ toDataURL: () => 'data:image/png;base64,AA==' }) }),
    resize: () => ({ toPNG: () => Buffer.from('ok') })
  }))
}));

vi.mock('electron', () => ({
  app: {
    getPath: electronMocks.getPath,
    getAppPath: electronMocks.getAppPath,
    isPackaged: false,
    getVersion: () => '2.1.54'
  },
  nativeImage: {
    createFromBuffer: electronMocks.createFromBuffer
  }
}));

const { defaultConfig, getConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const {
  flushDurable,
  initDurableStore,
  readDurable,
  resetDurableForTests,
  writeDurableNow
} = await import('../src/main/durable.js');
const {
  appendEvent,
  createSession,
  deleteSession,
  evictIdleOpenSessions,
  flushSessions,
  getSession,
  initSessionStore,
  openSessionCount,
  readEvents,
  rebindSession,
  resetSessionStoreForTests,
  rewriteUnattributedToolCalls,
  upsertMessageEvent
} = await import('../src/main/session/store.js');
const { UNATTRIBUTED_SESSION_TITLE } = await import('../src/shared/session.js');
const { resetAgentsForTests, restoreSwarm } = await import('../src/main/agents.js');
const { browserTabPolicyForTests } = await import('../src/main/bridge.js');
const {
  resetSessionSearchForTests,
  searchIndexingSettled,
  searchSessions,
  sessionSearchCacheStats
} = await import('../src/main/session/search.js');
const { enqueueInput, resetInputForTests } = await import('../src/main/session/input.js');
const { onLog } = await import('../src/main/logger.js');
const {
  admitAgyTurn,
  probeAgyStatus,
  resetAgyForTests,
  runAgyTurn,
  setAgySpawnerForTests,
  terminateAllAgyRuns
} = await import('../src/main/agy.js');
const {
  executeAgySessionInput,
  resetAgySessionRunnerForTests,
  setAgySessionHooks
} = await import('../src/main/agy-session-runner.js');
const { disposeAgyWorkerBroker } = await import('../src/main/agy-worker-broker.js');
const { serveAction } = await import('../src/main/control-actions.js');
const {
  localStateParseCountForTests,
  resetLocalStateCacheForTests,
  verifiedApprovedChromeProfile
} = await import('../src/main/gemini-chrome-profiles.js');
const { isPreferredBrowserRunning } = await import('../src/main/browser.js');
const { initPetLibrary, petLibraryState } = await import('../src/main/pet-library.js');
const {
  allocWorkerWorkspace,
  resetWorkerWorktreeRegistryForTests,
  restoreManagedWorktrees
} = await import('../src/main/worktrees/index.js');

const FAKE_AGY_SCRIPT = `
const args = process.argv.slice(2);
const mode = process.env.FAKE_AGY_MODE || 'ok';
const verDelay = Number(process.env.FAKE_AGY_VER_DELAY_MS || '0');
const modDelay = Number(process.env.FAKE_AGY_MOD_DELAY_MS || '0');
const usageDelay = Number(process.env.FAKE_AGY_USAGE_DELAY_MS || '0');

if (args[0] === '--version') {
  setTimeout(() => {
    process.stdout.write('1.5.25\\n');
    process.exit(0);
  }, verDelay);
  return;
}
if (args[0] === 'models') {
  setTimeout(() => {
    if (process.env.FAKE_AGY_EMPTY_MODELS === '1') {
      process.stdout.write('\\n');
      process.exit(0);
    }
    process.stdout.write([
      'gemini-4-neon-high\\tGemini 4 Neon (High)',
      'gemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)',
      'gemini-4-carbon-high\\tGemini 4 Carbon (High)',
      'claude-opus-5-5-high\\tClaude Opus 5.5 (High)',
      'gemini-pro-orchestrator\\tOrchestrator (Carbon)'
    ].join('\\n') + '\\n');
    process.exit(0);
  }, modDelay);
  return;
}
if (args[0] === 'usage') {
  const gemPct = process.env.FAKE_AGY_USAGE_PCT || '80';
  setTimeout(() => {
    process.stdout.write([
      'Gemini Models\\tFive Hour Limit Remaining\\t' + gemPct + '%\\t2026-12-12T00:00:00Z',
      'Claude and GPT models\\tFive Hour Limit Remaining\\t92%\\t2026-12-12T00:00:00Z'
    ].join('\\n') + '\\n');
    process.exit(0);
  }, usageDelay);
  return;
}

if (mode === 'default-reject-effort' && !args.includes('--model') && args.includes('--effort')) {
  process.stderr.write('invalid model selection: --effort is not supported for model "default-fixed"\\n');
  process.exit(1);
}

const modelIdx = args.indexOf('--model');
const requestedModel = modelIdx >= 0 ? args[modelIdx + 1] : 'default-fixed';
const reportedModel = process.env.FAKE_AGY_INIT_MODEL || requestedModel;
const convIdx = args.indexOf('--conversation');
const convId = convIdx >= 0 ? args[convIdx + 1] : 'deadbeef-1111-4222-8333-abcdef123456';
const modeIdx = args.indexOf('--mode');
const cliMode = modeIdx >= 0 ? args[modeIdx + 1] : 'plan';
const permMode = cliMode === 'plan' ? 'request-review' : 'auto';

process.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId, init: { permission_mode: permMode, model: reportedModel } }) + '\\n');

if (mode === '200-tools') {
  for (let i = 0; i < 200; i++) {
    process.stdout.write(JSON.stringify({
      event: 'step_update',
      step_update: { conversation_id: convId, step_index: i, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file' } }
    }) + '\\n');
  }
  // 200th step (index 199) transitions to DONE while size === 200; 201st (index 200) must be dropped.
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: { conversation_id: convId, step_index: 199, state: 'DONE', step_type: 'tool', tool_name: 'read_file', duration_seconds: 0.25, tool_info: { name: 'read_file' } }
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: { conversation_id: convId, step_index: 200, state: 'DONE', step_type: 'tool', tool_name: 'extra_tool', duration_seconds: 0.1, tool_info: { name: 'extra_tool' } }
  }) + '\\n');
} else {
  // Fast tool call emitted synchronously before host finishes turn_start write.
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: { conversation_id: convId, step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'read_file', duration_seconds: 0.01, tool_info: { name: 'read_file', parameters: { Path: 'package.json' } } }
  }) + '\\n');
}

process.stdout.write(JSON.stringify({
  event: 'result',
  result: { conversation_id: convId, status: 'SUCCESS', response: 'OK:' + args.join('|') }
}) + '\\n');
process.exit(0);
`;

describe('Wave 3 Track 2: Main boot speed, AGY latency/fixes, RAM eviction, disk I/O & cache bounds', () => {
  let dir: string;
  let workspaceDir: string;
  let fakeBinPath: string;
  const savedEnv = {
    GF_AGY_BIN: process.env.GF_AGY_BIN,
    FAKE_AGY_MODE: process.env.FAKE_AGY_MODE,
    FAKE_AGY_VER_DELAY_MS: process.env.FAKE_AGY_VER_DELAY_MS,
    FAKE_AGY_MOD_DELAY_MS: process.env.FAKE_AGY_MOD_DELAY_MS,
    FAKE_AGY_USAGE_DELAY_MS: process.env.FAKE_AGY_USAGE_DELAY_MS,
    FAKE_AGY_INIT_MODEL: process.env.FAKE_AGY_INIT_MODEL,
    FAKE_AGY_EMPTY_MODELS: process.env.FAKE_AGY_EMPTY_MODELS,
    FAKE_AGY_USAGE_PCT: process.env.FAKE_AGY_USAGE_PCT
  };

  beforeEach(async () => {
    dir = await makeTempDir('gf-wave3-main-');
    workspaceDir = path.join(dir, 'repo');
    await fs.mkdir(workspaceDir, { recursive: true });
    fakeBinPath = path.join(dir, 'fake-agy.cjs');
    await fs.writeFile(fakeBinPath, FAKE_AGY_SCRIPT, 'utf8');
    process.env.GF_AGY_BIN = fakeBinPath;
    process.env.FAKE_AGY_MODE = 'ok';
    delete process.env.FAKE_AGY_VER_DELAY_MS;
    delete process.env.FAKE_AGY_MOD_DELAY_MS;
    delete process.env.FAKE_AGY_USAGE_DELAY_MS;
    delete process.env.FAKE_AGY_INIT_MODEL;
    delete process.env.FAKE_AGY_EMPTY_MODELS;
    delete process.env.FAKE_AGY_USAGE_PCT;

    electronMocks.getPath.mockImplementation(() => dir);
    electronMocks.getAppPath.mockImplementation(() => process.cwd());
    electronMocks.createFromBuffer.mockClear();

    initConfigPath(dir);
    initDurableStore(dir);
    initSessionStore(dir);
    resetAgyForTests();
    resetAgySessionRunnerForTests();
    resetSessionSearchForTests();
    resetInputForTests();
    resetAgentsForTests();
    resetLocalStateCacheForTests();
    resetWorkerWorktreeRegistryForTests();

    setAgySpawnerForTests((command, args, options) =>
      spawn(process.execPath, [command, ...args], { ...options, shell: false })
    );

    const cfg = defaultConfig();
    await saveConfig({
      ...cfg,
      roots: [{ name: 'project', path: workspaceDir }],
      controlApi: { ...cfg.controlApi, enabled: true, allowActions: true },
      multiAgent: { ...cfg.multiAgent, enabled: false },
      ui: {
        ...cfg.ui,
        agyEnabled: true,
        agyMode: 'auto',
        agyEffort: 'high',
        agyModel: 'gemini-4-neon-high'
      }
    });
  });

  afterEach(async () => {
    setAgySessionHooks({ onQuotaExhausted: null, onChanged: null, onTranscriptChanged: null });
    await terminateAllAgyRuns();
    await disposeAgyWorkerBroker();
    resetAgySessionRunnerForTests();
    resetAgyForTests();
    resetSessionSearchForTests();
    resetInputForTests();
    resetAgentsForTests();
    resetLocalStateCacheForTests();
    resetWorkerWorktreeRegistryForTests();
    await flushSessions();
    resetSessionStoreForTests();
    await flushDurable();
    resetDurableForTests();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await removeTempDir(dir);
  });

  it('skips agy usage on admitAgyTurn warm catalog (< 100ms even with 1500ms usage) and runs cold --version + models in parallel', async () => {
    const spawns: Array<{ cmd: string; startedAt: number }> = [];
    setAgySpawnerForTests((command, args, options) => {
      spawns.push({ cmd: args[0] ?? '', startedAt: Date.now() });
      return spawn(process.execPath, [command, ...args], { ...options, shell: false });
    });

    // Cold probe with slow --version and slow models runs both in parallel; includeUsage: false skips usage completely.
    process.env.FAKE_AGY_VER_DELAY_MS = '220';
    process.env.FAKE_AGY_MOD_DELAY_MS = '220';
    process.env.FAKE_AGY_USAGE_DELAY_MS = '1500';
    const cold = await probeAgyStatus({ includeUsage: false });
    expect(cold.state).toBe('ready');
    expect(cold.usage).toEqual([]);
    const verSpawn = spawns.find(s => s.cmd === '--version');
    const modSpawn = spawns.find(s => s.cmd === 'models');
    expect(verSpawn).toBeDefined();
    expect(modSpawn).toBeDefined();
    expect(Math.abs(verSpawn!.startedAt - modSpawn!.startedAt)).toBeLessThan(120);
    expect(spawns.filter(s => s.cmd === 'usage')).toHaveLength(0);

    // Warm catalog even past PROBE_TTL_MS (65s > 60s, < 300s): admitAgyTurn skips usage and admits immediately (< 100ms).
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + 65_000);
    try {
      const t0 = performance.now();
      const admitted = await admitAgyTurn({
        prompt: 'fast warm turn',
        model: 'gemini-4-neon-high',
        effort: 'high',
        mode: 'plan'
      });
      const admitMs = performance.now() - t0;
      expect(admitMs).toBeLessThan(100);
      expect(spawns.filter(s => s.cmd === 'usage')).toHaveLength(0);
      const result = await admitted.promise;
      expect(result.ok).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }

    // Concurrent includeUsage: false + includeUsage: true: the usage caller NEVER gets empty usage and catalog is not duplicated.
    resetAgyForTests();
    spawns.length = 0;
    process.env.FAKE_AGY_VER_DELAY_MS = '40';
    process.env.FAKE_AGY_MOD_DELAY_MS = '60';
    process.env.FAKE_AGY_USAGE_DELAY_MS = '40';
    setAgySpawnerForTests((command, args, options) => {
      spawns.push({ cmd: args[0] ?? '', startedAt: Date.now() });
      return spawn(process.execPath, [command, ...args], { ...options, shell: false });
    });
    const [noUsage, withUsage] = await Promise.all([
      probeAgyStatus({ includeUsage: false }),
      probeAgyStatus({ includeUsage: true })
    ]);
    expect(noUsage.state).toBe('ready');
    expect(withUsage.state).toBe('ready');
    expect(withUsage.usage).toHaveLength(2);
    expect(spawns.filter(s => s.cmd === '--version')).toHaveLength(1);
    expect(spawns.filter(s => s.cmd === 'models')).toHaveLength(1);
    expect(spawns.filter(s => s.cmd === 'usage')).toHaveLength(1);
  });

  it('auto-aligns pinned-effort models when config is xhigh while still rejecting explicit mismatches in admitAgyTurn', async () => {
    await saveConfig({
      ...getConfig(),
      ui: { ...getConfig().ui, agyEffort: 'xhigh', agyModel: 'gemini-4-carbon-high' }
    });

    // Explicit mismatched effort in direct admitAgyTurn MUST remain rejected.
    const rejected = await admitAgyTurn({
      prompt: 'mismatch',
      model: 'gemini-4-carbon-high',
      effort: 'xhigh'
    });
    expect(rejected.state).toBe('failed');
    expect(rejected.result?.reason).toBe('preset_unconfirmed');

    // Session runner with omitted entry.reasoningEffort auto-aligns to pinned 'high'.
    const id = 'a1111111-1111-4111-8111-111111111111';
    const row = await enqueueInput({
      id,
      sessionId: null,
      provider: 'agy',
      text: 'Run pinned high model',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'gemini-4-carbon-high',
      reasoningEffort: null
    });
    await executeAgySessionInput(row);
    const session = await getSession(id);
    expect(session?.lastTurnOutcome).toBe('completed');
    const events = await readEvents(id);
    const fin = events.find(e => e.kind === 'assistant_message' && e.final);
    expect(fin?.kind === 'assistant_message' ? fin.message.text : '').toContain('--effort|high');
  });

  it('retries default model (canonicalKey === null) once without --effort and keeps 200th tool step DONE update', async () => {
    await saveConfig({
      ...getConfig(),
      ui: { ...getConfig().ui, agyModel: '' }
    });
    process.env.FAKE_AGY_MODE = 'default-reject-effort';
    const retried = await runAgyTurn({ prompt: 'default model fixed effort', effort: 'high' });
    expect(retried.ok).toBe(true);
    expect(retried.response).not.toContain('--effort');

    process.env.FAKE_AGY_MODE = '200-tools';
    const toolsRes = await runAgyTurn({
      prompt: 'many tools',
      model: 'gemini-4-neon-high',
      effort: 'high'
    });
    expect(toolsRes.ok).toBe(true);
    expect(toolsRes.toolSteps).toHaveLength(200);
    const lastStep = toolsRes.toolSteps.find(s => s.stepIndex === 199);
    expect(lastStep?.state).toBe('DONE');
    expect(lastStep?.durationSeconds).toBe(0.25);
    expect(toolsRes.toolSteps.find(s => s.stepIndex === 200)).toBeUndefined();
  });

  it('orders fast tool_call strictly after turn_start, omits reasoningEffort for orchestrator models, logs resumed init.model drift, and separates transcript hook', async () => {
    const warnings: string[] = [];
    const stopLog = onLog(entry => {
      if (entry.level === 'warn') warnings.push(entry.message);
    });
    const statusHooks = vi.fn();
    const transcriptHooks = vi.fn();
    setAgySessionHooks({ onChanged: statusHooks, onTranscriptChanged: transcriptHooks });
    try {
      const id = 'b2222222-2222-4222-8222-222222222222';
      const row = await enqueueInput({
        id,
        sessionId: null,
        provider: 'agy',
        text: 'Orchestrate check',
        mode: 'auto',
        dueAt: Date.now(),
        model: 'gemini-pro-orchestrator',
        reasoningEffort: null
      });
      await executeAgySessionInput(row);
      const events = await readEvents(id);
      const userIdx = events.findIndex(e => e.kind === 'user_message');
      const startIdx = events.findIndex(e => e.kind === 'turn_start');
      const toolIdx = events.findIndex(e => e.kind === 'tool_call');
      const endIdx = events.findIndex(e => e.kind === 'turn_end');
      expect(userIdx).toBeGreaterThanOrEqual(0);
      expect(startIdx).toBeGreaterThan(userIdx);
      expect(toolIdx).toBeGreaterThan(startIdx);
      expect(endIdx).toBeGreaterThan(toolIdx);

      const uMsg = events[userIdx];
      const aMsg = events.find(e => e.kind === 'assistant_message' && e.final);
      expect(uMsg?.kind === 'user_message' ? uMsg.reasoningEffort : 'bad').toBeUndefined();
      expect(aMsg?.kind === 'assistant_message' ? aMsg.reasoningEffort : 'bad').toBeUndefined();
      expect(transcriptHooks).toHaveBeenCalled();

      // Resumed conversation whose init.model drifts emits logWarn and records actual model without failing.
      process.env.FAKE_AGY_INIT_MODEL = 'claude-opus-5-5-high';
      const resumed = await runAgyTurn({
        prompt: 'follow up',
        conversationId: 'deadbeef-1111-4222-8333-abcdef123456',
        model: 'gemini-4-neon-high',
        effort: 'high'
      });
      expect(resumed.ok).toBe(true);
      expect(resumed.confirmedPreset.model).toBe('claude-opus-5-5-high');
      expect(warnings.some(msg => msg.includes('resumed conversation') && msg.includes('claude-opus-5-5-high'))).toBe(true);
    } finally {
      stopLog();
    }
  });

  it('keeps model when reasoningEffort is omitted in control-actions for AGY while keeping pair requirement for ChatGPT', async () => {
    const agyId = 'c3333333-3333-4333-8333-333333333333';
    const agyReply = await serveAction('POST', '/v1/inputs', {
      id: agyId,
      provider: 'agy',
      text: 'Run orchestrator without effort',
      model: 'gemini-pro-orchestrator'
    });
    expect(agyReply?.status).toBe(202);
    expect((agyReply?.body as { input: { model: string | null; reasoningEffort: string | null } }).input).toMatchObject({
      model: 'gemini-pro-orchestrator',
      reasoningEffort: null
    });

    const gptId = 'c4444444-4444-4444-8444-444444444444';
    await expect(serveAction('POST', '/v1/inputs', {
      id: gptId,
      provider: 'chatgpt',
      text: 'Missing effort',
      model: 'gpt-6-thinking'
    })).rejects.toMatchObject({ status: 400, code: 'invalid_body' });
  });

  it('logs both old and new provider labels on cross-provider rebind, evicts idle open sessions safely, and preserves meta.backup.json', async () => {
    const infos: string[] = [];
    const stopLog = onLog(entry => {
      if (entry.level === 'info') infos.push(entry.message);
    });
    try {
      const idleSess = await createSession({
        reservedId: 'd1111111-1111-4111-8111-111111111111',
        conversationId: '0123456789abcdef',
        provider: 'gemini',
        title: 'Cross-provider test'
      });
      await appendEvent(idleSess.id, {
        time: Date.now(),
        source: 'app',
        kind: 'user_message',
        messageId: 'u-idle-1',
        message: { text: 'Remember me across eviction', truncated: false, chars: 27 }
      });
      await flushSessions();

      // Second meta write populates meta.backup.json via cached lastWrittenMetaJson.
      const backupRaw = await fs.readFile(path.join(dir, 'sessions', idleSess.id, 'meta.backup.json'), 'utf8');
      expect(JSON.parse(backupRaw).id).toBe(idleSess.id);

      const moved = await rebindSession(idleSess.id, '0123456789abcdef', 'agy-pending-12345678', undefined, { toProvider: 'agy' });
      expect(moved).toBe(true);
      expect(infos.some(m => m.includes('moved from Gemini conversation 0123456789abcdef to AGY conversation agy-pending-12345678'))).toBe(true);

      // Active-turn session must NOT be evicted.
      const activeSess = await createSession({
        reservedId: 'd2222222-2222-4222-8222-222222222222',
        conversationId: 'fedcba9876543210',
        provider: 'gemini',
        title: 'Active session'
      });
      await appendEvent(activeSess.id, {
        time: Date.now(),
        source: 'app',
        turnId: 'live-turn-1',
        kind: 'turn_start'
      });
      await flushSessions();

      expect(openSessionCount()).toBe(2);
      const evicted = evictIdleOpenSessions(10 * 60_000, Date.now() + 15 * 60_000);
      expect(evicted).toBe(1);
      expect(openSessionCount()).toBe(1);

      // Re-hydrating the evicted session transparently recovers all events and metadata.
      const reopened = await getSession(idleSess.id);
      expect(reopened?.conversationId).toBe('agy-pending-12345678');
      const events = await readEvents(idleSess.id);
      expect(events.some(e => e.kind === 'user_message' && e.message.text === 'Remember me across eviction')).toBe(true);
      await appendEvent(idleSess.id, {
        time: Date.now(),
        source: 'app',
        kind: 'user_message',
        messageId: 'u-idle-2',
        message: { text: 'Appended after rehydrate', truncated: false, chars: 24 }
      });
      expect(openSessionCount()).toBe(2);

      await deleteSession(idleSess.id);
    } finally {
      stopLog();
    }
  });

  it('accounts for text.length + lower.length (2x) in session search cache', async () => {
    const sess = await createSession({
      reservedId: 'e1111111-1111-4111-8111-111111111111',
      title: 'Unrelated Title'
    });
    const body = 'AlphaBetaGammaDelta '.repeat(50).trim();
    await appendEvent(sess.id, {
      time: Date.now(),
      source: 'app',
      kind: 'assistant_message',
      messageId: 'a-search-1',
      final: true,
      state: 'final',
      message: { text: body, truncated: false, chars: body.length }
    });
    await flushSessions();

    await searchSessions('alphabetagammadelta');
    await searchIndexingSettled();
    const reply = await searchSessions('alphabetagammadelta');
    expect(reply.results.map(r => r.id)).toEqual([sess.id]);

    const stats = sessionSearchCacheStats();
    expect(stats.entries).toBe(1);
    // Stored search index holds `${body}\n`; cachedChars tracks both `text.length` and `lower.length`.
    expect(stats.chars).toBe((body.length + 1) * 2);
  });

  it('caches Local State by (mtimeMs, size) and invalidates immediately when the file changes', async () => {
    const localApp = path.join(dir, 'localapp');
    const chromeRoot = process.platform === 'win32'
      ? path.join(localApp, 'Google', 'Chrome', 'User Data')
      : process.platform === 'darwin'
        ? path.join(localApp, 'Library', 'Application Support', 'Google', 'Chrome')
        : path.join(localApp, 'google-chrome');
    const profileDir = path.join(chromeRoot, 'Profile 8');
    await fs.mkdir(profileDir, { recursive: true });
    const registryPath = path.join(chromeRoot, 'Local State');
    const writeState = async (email: string) => {
      await fs.writeFile(registryPath, JSON.stringify({
        profile: { info_cache: { 'Profile 8': { user_name: email } } }
      }), 'utf8');
    };
    const env = process.platform === 'win32'
      ? { platform: 'win32' as const, localAppData: localApp }
      : process.platform === 'darwin'
        ? { platform: 'darwin' as const, home: localApp }
        : { platform: 'linux' as const, xdgConfigHome: localApp };

    await writeState('alpha@example.com');
    const first = verifiedApprovedChromeProfile(profileDir, 'pro', env);
    const second = verifiedApprovedChromeProfile(profileDir, 'pro', env);
    expect(first).not.toBeNull();
    expect(second?.markerDigest.equals(first!.markerDigest)).toBe(true);
    expect(localStateParseCountForTests()).toBe(1);

    // Updating the file changes size/mtime -> immediate invalidation and new digest.
    await writeState('beta-updated@example.com');
    const third = verifiedApprovedChromeProfile(profileDir, 'pro', env);
    expect(third).not.toBeNull();
    expect(third!.markerDigest.equals(first!.markerDigest)).toBe(false);
    expect(localStateParseCountForTests()).toBe(2);
    // Non-plain-object JSON invalidates and drops any prior cached entry.
    await fs.writeFile(registryPath, '["not-an-object"]', 'utf8');
    expect(verifiedApprovedChromeProfile(profileDir, 'pro', env)).toBeNull();
    expect(localStateParseCountForTests()).toBe(3);
  });

  it('writes pre-serialized JSON verbatim in durable.ts, skips bundled pet PNG decoding when none enabled, and probes win32 browser via strict CSV tasklist', async () => {
    const raw = JSON.stringify({ version: 1, calls: [{ id: 'c1', ok: true }] });
    await writeDurableNow('mcp-bridge-calls', raw, { preSerialized: true });
    expect(await readDurable('mcp-bridge-calls')).toEqual({ version: 1, calls: [{ id: 'c1', ok: true }] });

    await initPetLibrary(dir, path.resolve('pets'));
    expect(petLibraryState({ onlyIfEnabled: true })).toEqual({ pets: [] });
    expect(electronMocks.createFromBuffer).not.toHaveBeenCalled();

    const cmd = vi.fn(async () => ({
      stdout: '"chrome.exe","12345","Console","1","150,000 K"\r\n',
      stderr: '',
      exitCode: 0,
      timedOut: false,
      truncated: false,
      durationMs: 25
    }));
    expect(await isPreferredBrowserRunning('win32', undefined, 'chrome', cmd)).toBe(true);
    expect(cmd).toHaveBeenCalledWith('tasklist', ['/FI', 'IMAGENAME eq chrome.exe', '/FO', 'CSV', '/NH'], os.tmpdir(), 5000);
    // Rejects localized INFO line containing chrome.exe substring and prefix-colliding names like mychrome.exe.
    cmd.mockResolvedValueOnce({
      stdout: 'INFO: No tasks are running matching IMAGENAME eq chrome.exe.\r\n',
      stderr: '',
      exitCode: 0,
      timedOut: false,
      truncated: false,
      durationMs: 20
    });
    expect(await isPreferredBrowserRunning('win32', undefined, 'chrome', cmd)).toBe(false);
    cmd.mockResolvedValueOnce({
      stdout: '"mychrome.exe","9999","Console","1","40,000 K"\r\n',
      stderr: '',
      exitCode: 0,
      timedOut: false,
      truncated: false,
      durationMs: 20
    });
    expect(await isPreferredBrowserRunning('win32', undefined, 'chrome', cmd)).toBe(false);
    cmd.mockResolvedValueOnce({
      stdout: '"chrome.exe","not-a-pid","Console","1","40,000 K"\r\n',
      stderr: '',
      exitCode: 0,
      timedOut: false,
      truncated: false,
      durationMs: 20
    });
    expect(await isPreferredBrowserRunning('win32', undefined, 'chrome', cmd)).toBe(false);
  });

  it('refuses evictIdleOpenSessions(0) while appendEvent, upsertMessageEvent, or rewriteUnattributedToolCalls is in flight (zero split-brain)', async () => {
    const sess = await createSession({
      reservedId: 'e2222222-2222-4222-8222-222222222222',
      title: 'In-flight guard'
    });
    await flushSessions();

    // 1. appendEvent: paused inside fs.appendFile + checked synchronously immediately on invocation.
    const realAppend = fs.appendFile.bind(fs);
    let releaseAppend!: () => void;
    const appendGate = new Promise<void>(resolve => { releaseAppend = resolve; });
    let hitAppend!: () => void;
    const appendReached = new Promise<void>(resolve => { hitAppend = resolve; });
    const appendSpy = vi.spyOn(fs, 'appendFile').mockImplementation((async (target, data, opts) => {
      if (String(target).endsWith('events.jsonl')) {
        hitAppend();
        await appendGate;
      }
      return realAppend(target, data, opts);
    }) as typeof fs.appendFile);
    try {
      const p1 = appendEvent(sess.id, {
        time: Date.now(),
        source: 'app',
        kind: 'user_message',
        messageId: 'u-flight-1',
        message: { text: 'first', truncated: false, chars: 5 }
      });
      // Even synchronously before microtask flush, pendingWrites blocks eviction.
      expect(evictIdleOpenSessions(0, Date.now() + 60_000)).toBe(0);
      await appendReached;
      expect(evictIdleOpenSessions(0, Date.now() + 60_000)).toBe(0);
      releaseAppend();
      const ev1 = await p1;
      expect(ev1.seq).toBe(1);
    } finally {
      appendSpy.mockRestore();
    }
    await flushSessions();

    // 2. upsertMessageEvent: paused inside fs.writeFile while eviction is attempted.
    const realWrite = fs.writeFile.bind(fs);
    let releaseUpsert!: () => void;
    const upsertGate = new Promise<void>(resolve => { releaseUpsert = resolve; });
    let hitUpsert!: () => void;
    const upsertReached = new Promise<void>(resolve => { hitUpsert = resolve; });
    const writeSpy = vi.spyOn(fs, 'writeFile').mockImplementation((async (target, data, opts) => {
      if (String(target).includes('messages') && String(target).endsWith('.tmp')) {
        hitUpsert();
        await upsertGate;
      }
      return realWrite(target, data, opts);
    }) as typeof fs.writeFile);
    try {
      const p2 = upsertMessageEvent(sess.id, {
        time: Date.now(),
        source: 'app',
        kind: 'assistant_message',
        messageId: 'a-flight-1',
        final: true,
        state: 'final',
        message: { text: 'reply', truncated: false, chars: 5 }
      });
      expect(evictIdleOpenSessions(0, Date.now() + 60_000)).toBe(0);
      await upsertReached;
      expect(evictIdleOpenSessions(0, Date.now() + 60_000)).toBe(0);
      releaseUpsert();
      const res2 = await p2;
      expect(res2.event.seq).toBe(2);
    } finally {
      writeSpy.mockRestore();
    }
    await flushSessions();

    // 3. rewriteUnattributedToolCalls: paused inside fs.readFile while eviction is attempted.
    const bucket = await createSession({
      reservedId: 'e3333333-3333-4333-8333-333333333333',
      conversationId: null,
      title: UNATTRIBUTED_SESSION_TITLE
    });
    await flushSessions();
    const realRead = fs.readFile.bind(fs);
    let releaseRewrite!: () => void;
    const rewriteGate = new Promise<void>(resolve => { releaseRewrite = resolve; });
    let hitRewrite!: () => void;
    const rewriteReached = new Promise<void>(resolve => { hitRewrite = resolve; });
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (
      target: Parameters<typeof fs.readFile>[0],
      ...rest: unknown[]
    ) => {
      if (String(target) === path.join(dir, 'sessions', bucket.id, 'events.jsonl')) {
        hitRewrite();
        await rewriteGate;
      }
      return (realRead as (...callArgs: unknown[]) => ReturnType<typeof fs.readFile>)(target, ...rest);
    }) as typeof fs.readFile);
    try {
      const p3 = rewriteUnattributedToolCalls(bucket.id, [], 0, false);
      expect(evictIdleOpenSessions(0, Date.now() + 60_000)).toBe(1); // only `sess` is idle; `bucket` stays pinned!
      await rewriteReached;
      expect(evictIdleOpenSessions(0, Date.now() + 60_000)).toBe(0);
      releaseRewrite();
      const res3 = await p3;
      expect(res3).toEqual({ retained: 0, deleted: false });
    } finally {
      readSpy.mockRestore();
    }
    // Once rewrite completes & meta is clean, eviction succeeds.
    expect(evictIdleOpenSessions(0, Date.now() + 60_000)).toBe(1);
    expect(openSessionCount()).toBe(0);
  });

  it('refreshes usage when probeAgyStatus({ refresh: true, includeUsage: true }) joins an in-flight includeUsage: false probe and never caches empty model catalogs', async () => {
    const spawns: string[] = [];
    setAgySpawnerForTests((command, args, options) => {
      spawns.push(args[0] ?? '');
      return spawn(process.execPath, [command, ...args], { ...options, shell: false });
    });

    // Empty models response must NOT be treated as a warm 5m catalog.
    process.env.FAKE_AGY_EMPTY_MODELS = '1';
    const empty = await probeAgyStatus({ includeUsage: false });
    expect(empty.state).toBe('ready');
    expect(empty.models).toEqual([]);
    process.env.FAKE_AGY_EMPTY_MODELS = '0';
    const populated = await probeAgyStatus({ includeUsage: false });
    expect(populated.models.length).toBeGreaterThan(0);
    expect(spawns.filter(c => c === 'models')).toHaveLength(2);

    // Seed fresh cached usage at 80%.
    process.env.FAKE_AGY_USAGE_PCT = '80';
    const seeded = await probeAgyStatus({ refresh: true, includeUsage: true });
    expect(seeded.usage.find(u => u.pool === 'gemini')?.remainingPct).toBe(80);

    // Update live usage to 42%; kick off refresh catalog-only flight and join with refresh+usage.
    spawns.length = 0;
    process.env.FAKE_AGY_USAGE_PCT = '42';
    process.env.FAKE_AGY_VER_DELAY_MS = '60';
    process.env.FAKE_AGY_MOD_DELAY_MS = '80';
    const [catalogOnly, fullRefresh] = await Promise.all([
      probeAgyStatus({ refresh: true, includeUsage: false }),
      probeAgyStatus({ refresh: true, includeUsage: true })
    ]);
    expect(catalogOnly.state).toBe('ready');
    // Must NOT return stale cached 80% usage; must fetch fresh 42% WITHOUT duplicating --version/models.
    expect(fullRefresh.usage.find(u => u.pool === 'gemini')?.remainingPct).toBe(42);
    expect(spawns.filter(c => c === '--version')).toHaveLength(1);
    expect(spawns.filter(c => c === 'models')).toHaveLength(1);
    expect(spawns.filter(c => c === 'usage')).toHaveLength(1);
  });

  it('emits primeConversationId, primeConversations, and workerConversations from browserTabPolicy', async () => {
    const geminiPrime = 'aaaa111122223333';
    const geminiWorker = 'bbbb444455556666';
    const geminiIdle = 'cccc777788889999';
    const runId = 'f2222222-2222-4222-8222-222222222222';
    const now = Date.now();

    await createSession({
      reservedId: 'f3333333-3333-4333-8333-333333333333',
      conversationId: geminiPrime,
      provider: 'gemini',
      title: 'Gemini Prime',
      origin: { kind: 'desktop', fromSessionId: null, agentId: null, task: '' }
    });
    await createSession({
      reservedId: 'f4444444-4444-4444-8444-444444444444',
      conversationId: geminiWorker,
      provider: 'gemini',
      title: 'Gemini Worker',
      origin: { kind: 'worker', fromSessionId: null, agentId: 'worker-1', task: 'audit' }
    });
    await createSession({
      reservedId: 'f5555555-5555-4555-8555-555555555555',
      conversationId: geminiIdle,
      provider: 'gemini',
      title: 'Older Gemini Chat',
      origin: { kind: 'desktop', fromSessionId: null, agentId: null, task: '' }
    });
    await flushSessions();

    restoreSwarm({
      version: 7,
      savedAt: now,
      runId: null,
      primeConversationId: null,
      startedAt: 0,
      agents: [],
      activeRuns: [{
        runId,
        primeConversationId: geminiPrime,
        startedAt: now,
        agents: [
          { info: { id: 'prime', role: 'prime', label: 'Prime', provider: 'gemini', conversationId: geminiPrime, state: 'working', revivable: false, pending: 0, awaitingAck: 0, contextTokens: 0, model: null, reasoningEffort: null, lastSeenAt: now, runId, primeConversationId: geminiPrime }, queue: [] },
          { info: { id: 'worker-1', role: 'worker', label: 'Worker 1', provider: 'gemini', conversationId: geminiWorker, state: 'sleeping', revivable: true, pending: 0, awaitingAck: 0, contextTokens: 0, model: 'neon', reasoningEffort: 'high', lastSeenAt: now, sleptAt: now, runId, primeConversationId: geminiPrime }, queue: [] }
        ]
      }],
      dormantRuns: []
    } as unknown as Parameters<typeof restoreSwarm>[0]);

    const policy = await browserTabPolicyForTests(new Set([geminiPrime, geminiWorker, geminiIdle]));
    expect(policy.primeConversationId).toBe(geminiPrime);
    expect(policy.primeConversations).toEqual([geminiPrime]);
    expect(policy.workerConversations).toEqual([geminiWorker]);
    expect(policy.primeConversations).not.toContain(geminiIdle);
    expect(policy.primeConversations).not.toContain(geminiWorker);

    // Pure non-Gemini tab set returns null primeConversationId while keeping known worker id.
    resetAgentsForTests();
    const emptyPolicy = await browserTabPolicyForTests(new Set(['12345678-1111-4222-8333-1234567890ab']));
    expect(emptyPolicy.primeConversationId).toBeNull();
    expect(emptyPolicy.primeConversations).toEqual([]);
  });

  it('restores multiple managed worktrees sharing one source repo concurrently with deterministic order', async () => {
    const run = (args: string[]) => execFileSync('git', args, { cwd: workspaceDir, stdio: 'pipe' });
    run(['init', '-b', 'main']);
    run(['config', 'user.email', 'test@example.com']);
    run(['config', 'user.name', 'Test']);
    await fs.writeFile(path.join(workspaceDir, 'README.md'), 'hello\n', 'utf8');
    run(['add', 'README.md']);
    run(['commit', '-m', 'init']);

    const roots = [{ name: 'ws', path: dir }];
    const runId = 'f1111111-1111-4111-8111-111111111111';
    const primeWs = { real: workspaceDir, virtual: '/ws/repo' };
    await allocWorkerWorkspace({ runId, agentId: 'worker-1', primeWorkspace: primeWs, approvedRoots: roots });
    await allocWorkerWorkspace({ runId, agentId: 'worker-2', primeWorkspace: primeWs, approvedRoots: roots });

    resetWorkerWorktreeRegistryForTests();
    const restored = await restoreManagedWorktrees(roots, [
      { runId, agentId: 'worker-1' },
      { runId, agentId: 'worker-2' }
    ]);
    expect(restored.rejected).toEqual([]);
    expect(restored.restored.map(r => r.agentId).sort()).toEqual(['worker-1', 'worker-2']);
  });

  it('falls back from --mode auto to --mode accept-edits --sandbox when host OS lacks auto sandbox, and fails closed on empty denied_actions responses', async () => {
    const customBin = path.join(dir, 'fake-agy-win-sandbox.cjs');
    await fs.writeFile(customBin, `
      const args = process.argv.slice(2);
      if (args[0] === '--version') { process.stdout.write('1.5.25\\n'); process.exit(0); }
      if (args[0] === 'models') { process.stdout.write('gemini-4-neon-high\\tGemini 4 Neon (High)\\n'); process.exit(0); }
      const mode = args[args.indexOf('--mode') + 1];
      if (process.env.FAKE_DENY_ALL === '1') {
        process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-deny', init: { permission_mode: 'request-review', model: 'gemini-4-neon-high' } }) + '\\n');
        process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'ERROR', step_type: 'tool', tool_name: 'run_command' } }) + '\\n');
        process.stderr.write('jetski: no output produced — a tool required the "run_command" permission that headless mode cannot prompt for\\n');
        process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-deny', status: 'SUCCESS', response: '', denied_actions: [{ tool: 'run_command' }] } }) + '\\n');
        process.exit(0);
      }
      if (mode === 'auto') {
        process.stderr.write('warning: --mode auto is not available: sandboxing on Windows requires Windows 11 24H2 or later: process security environments are not supported; continuing in the default mode.\\n');
        setTimeout(() => {
          process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-auto-downgraded', init: { permission_mode: 'request-review', model: 'gemini-4-neon-high' } }) + '\\n');
          process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'ERROR', step_type: 'tool', tool_name: 'write_file' } }) + '\\n');
          process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-auto-downgraded', status: 'SUCCESS', response: '', denied_actions: [{ action: 'write_file' }] } }) + '\\n');
          process.exit(0);
        }, 400);
        return;
      }
      process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-ae-ok', init: { permission_mode: 'request-review', model: 'gemini-4-neon-high' } }) + '\\n');
      process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'write_file' } }) + '\\n');
      process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-ae-ok', status: 'SUCCESS', response: 'WROTE_OK:' + mode + ':' + args.includes('--sandbox') } }) + '\\n');
      process.exit(0);
    `, 'utf8');
    process.env.GF_AGY_BIN = customBin;
    delete process.env.FAKE_DENY_ALL;
    const seenModes: string[] = [];
    setAgySpawnerForTests((command, args, options) => {
      const mIdx = args.indexOf('--mode');
      if (mIdx >= 0) seenModes.push(args[mIdx + 1] ?? '');
      return spawn(process.execPath, [command, ...args], { ...options, shell: false });
    });

    // Run #1 detects stderr warning early and retries with --mode accept-edits --sandbox (never --dangerously-skip-permissions).
    const first = await admitAgyTurn({ prompt: 'create game', mode: 'auto', model: 'gemini-4-neon-high', effort: 'high' });
    const firstRes = await first.promise;
    expect(firstRes.ok).toBe(true);
    expect(firstRes.response).toBe('WROTE_OK:accept-edits:true');
    expect(seenModes).toEqual(['auto', 'accept-edits']);

    // Run #2 remembers autoModeUnavailable and goes straight to accept-edits on attempt #1.
    seenModes.length = 0;
    const second = await admitAgyTurn({ prompt: 'edit game', mode: 'auto', model: 'gemini-4-neon-high', effort: 'high' });
    const secondRes = await second.promise;
    expect(secondRes.ok).toBe(true);
    expect(seenModes).toEqual(['accept-edits']);

    // Empty SUCCESS with denied_actions (e.g. run_command in headless accept-edits) fails closed with permission_denied and marks ERROR step as DONE + hasError.
    process.env.FAKE_DENY_ALL = '1';
    try {
      const denied = await admitAgyTurn({ prompt: 'run shell', mode: 'auto', model: 'gemini-4-neon-high', effort: 'high' });
      const deniedRes = await denied.promise;
      expect(deniedRes.ok).toBe(false);
      expect(deniedRes.status).toBe('failed');
      expect(deniedRes.reason).toBe('permission_denied');
      expect(deniedRes.error).toContain('run_command');
      expect(deniedRes.toolSteps).toEqual([
        expect.objectContaining({ stepIndex: 1, name: 'run_command', state: 'DONE', hasError: true })
      ]);
    } finally {
      delete process.env.FAKE_DENY_ALL;
    }
  });
});
