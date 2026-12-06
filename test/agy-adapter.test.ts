import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

const electronMocks = vi.hoisted(() => ({
  getPath: vi.fn((_name: string) => '')
}));

vi.mock('electron', () => ({
  app: {
    getPath: electronMocks.getPath,
    isPackaged: false,
    getVersion: () => '2.1.54'
  }
}));

const { BROWSER_PROVIDERS, CHAT_PROVIDERS } = await import('../src/shared/chat-provider.js');
const { defaultConfig, getConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const { initDurableStore, resetDurableForTests, flushDurable } = await import('../src/main/durable.js');
const { addProject } = await import('../src/main/projects.js');
const {
  admitAgyTurn,
  buildAgyPlanArgs,
  classifyAgyFailure,
  parseAgyModelsOutput,
  probeAgyStatus,
  resetAgyForTests,
  resolveAgyBinaryPath,
  runAgyTurn,
  scrubAgyText,
  setAgySpawnerForTests,
  stopAgyTurn,
  terminateAllAgyRuns,
  verifyAgyModelPreset
} = await import('../src/main/agy.js');

const FAKE_AGY_SCRIPT = `
const args = process.argv.slice(2);
const mode = process.env.FAKE_AGY_MODE || 'ok';
if (args[0] === '--version') {
  if (mode === 'bad-version') { process.stderr.write('boom version\\n'); process.exit(2); }
  process.stdout.write('1.5.25\\n');
  process.exit(0);
}
if (args[0] === 'models') {
  process.stderr.write('Fetching available models...\\n');
  if (mode === 'auth-required') {
    process.stderr.write('Error: authentication required. Run agy login.\\n');
    process.exit(1);
  }
  process.stdout.write([
    'gemini-4-neon-high\\tGemini 4 Neon (High)',
    'gemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)',
    'gemini-4-neon-low\\tGemini 4 Neon (Low)',
    'gemini-4-carbon-high\\tGemini 4 Carbon (High)',
    'claude-opus-5-5-high\\tClaude Opus 5.5 (High)'
  ].join('\\n') + '\\n');
  process.exit(0);
}
if (mode === 'sleep') {
  process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-sleep-1', init: { permission_mode: 'request-review' } }) + '\\n');
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-sleep-1', status: 'SUCCESS', response: 'late' } }) + '\\n');
    process.exit(0);
  }, 60_000);
  return;
}
if (mode === 'always-proceed') {
  process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-unsafe', init: { permission_mode: 'always-proceed' } }) + '\\n');
  setTimeout(() => process.exit(0), 10_000);
  return;
}
if (mode === 'bad-slash') {
  process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-slash', init: { permission_mode: 'request-review', expanded_commands: [{ name: 'plan', type: 'system' }, { name: 'swarm', type: 'system' }] } }) + '\\n');
  setTimeout(() => process.exit(0), 10_000);
  return;
}
if (mode === 'quota') {
  process.stderr.write('Error: You have reached your usage limit for today.\\n');
  process.exit(1);
}
if (mode === 'perm-denied') {
  process.stderr.write('Error: permission denied by sandbox policy.\\n');
  process.exit(1);
}
if (mode === 'effort-unsupported') {
  process.stderr.write('Error: gemini-4-carbon has no "xhigh" effort (available: low, medium, high)\\n');
  process.exit(1);
}
const modelIdx = args.indexOf('--model');
const model = modelIdx >= 0 ? args[modelIdx + 1] : 'gemini-4-neon-high';
process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-agy-001', init: { cwd: process.cwd(), permission_mode: 'request-review', model } }) + '\\n');
process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-agy-001', step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'read_file', duration_seconds: 0.04, tool_info: { name: 'read_file', parameters: { Path: 'README.md' }, output: 'ok' } } }) + '\\n');
process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-agy-001', step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'PLAN_OK ' + JSON.stringify(args) } }) + '\\n');
process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-agy-001', status: 'SUCCESS', response: 'PLAN_OK:' + args.join('|'), usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 50, cache_read_tokens: 40, total_tokens: 170 } } }) + '\\n');
process.exit(0);
`;

describe('AGY CLI adapter (G5 §11.2–11.6 containment & preset enforcement)', () => {
  let dir: string;
  let workspaceDir: string;
  let fakeBinPath: string;
  const savedAgyBin = process.env.GF_AGY_BIN;
  const savedFakeMode = process.env.FAKE_AGY_MODE;

  beforeEach(async () => {
    dir = await makeTempDir('gf-agy-');
    workspaceDir = path.join(dir, 'repo');
    await fs.mkdir(workspaceDir, { recursive: true });
    fakeBinPath = path.join(dir, 'fake-agy.cjs');
    await fs.writeFile(fakeBinPath, FAKE_AGY_SCRIPT, 'utf8');
    process.env.GF_AGY_BIN = fakeBinPath;
    process.env.FAKE_AGY_MODE = 'ok';

    electronMocks.getPath.mockImplementation(() => dir);
    initConfigPath(dir);
    initDurableStore(dir);
    resetAgyForTests();

    setAgySpawnerForTests((command, args, options) =>
      spawn(process.execPath, [command, ...args], { ...options, shell: false })
    );

    const cfg = defaultConfig();
    await saveConfig({
      ...cfg,
      roots: [{ name: 'project', path: workspaceDir }],
      ui: { ...cfg.ui, agyEnabled: true, agyEffort: 'high' }
    });
  });

  afterEach(async () => {
    await terminateAllAgyRuns();
    resetAgyForTests();
    await flushDurable();
    resetDurableForTests();
    if (savedAgyBin === undefined) delete process.env.GF_AGY_BIN;
    else process.env.GF_AGY_BIN = savedAgyBin;
    if (savedFakeMode === undefined) delete process.env.FAKE_AGY_MODE;
    else process.env.FAKE_AGY_MODE = savedFakeMode;
    await removeTempDir(dir);
  });

  it('keeps BROWSER_PROVIDERS restricted to browser surfaces while exposing agy as a rotating Prime', async () => {
    expect(BROWSER_PROVIDERS).toEqual(['chatgpt', 'gemini']);
    expect(CHAT_PROVIDERS).toEqual(['chatgpt', 'gemini', 'agy']);
    expect(resolveAgyBinaryPath('win32', { GF_AGY_BIN: fakeBinPath })).toBe(fakeBinPath);
    expect(resolveAgyBinaryPath('win32', { GF_AGY_BIN: path.join(dir, 'missing.exe') })).toBeNull();

    const localApp = path.join(dir, 'localapp');
    const winBin = path.join(localApp, 'agy', 'bin', 'agy.exe');
    await fs.mkdir(path.dirname(winBin), { recursive: true });
    await fs.writeFile(winBin, '', 'utf8');
    expect(resolveAgyBinaryPath('win32', { LOCALAPPDATA: localApp })).toBe(winBin);
  });

  it('parses tab-separated agy models output and scrubs user paths / secrets', () => {
    const models = parseAgyModelsOutput([
      'Fetching available models...',
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
      'gemini-pro-orchestrator-neon\tOrchestrator (Neon)'
    ].join('\n'));
    expect(models).toEqual([
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', efforts: ['high'] },
      { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)', efforts: ['xhigh'] },
      { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' }
    ]);
    expect(scrubAgyText('failed at C:\\Users\\Alice\\secret\\agy.exe')).toBe('failed at <user>\\secret\\agy.exe');
    expect(scrubAgyText('failed at /home/bob/work')).toBe('failed at <user>/work');
  });

  it('probes ready, disabled, missing_binary, and auth_required states cleanly', async () => {
    const ready = await probeAgyStatus({ refresh: true });
    expect(ready.state).toBe('ready');
    expect(ready.binaryFound).toBe(true);
    expect(ready.version).toBe('1.5.25');
    expect(ready.authenticated).toBe(true);
    expect(ready.models).toHaveLength(5);
    expect(ready.containment).toEqual({ mode: 'plan', sandbox: true, slashCommandsDisabled: true });

    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, agyEnabled: false } });
    const disabled = await probeAgyStatus();
    expect(disabled.enabled).toBe(false);
    expect(disabled.state).toBe('disabled');
    expect(disabled.version).toBe('1.5.25');

    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, agyEnabled: true } });
    process.env.FAKE_AGY_MODE = 'auth-required';
    const authReq = await probeAgyStatus({ refresh: true });
    expect(authReq.state).toBe('auth_required');
    expect(authReq.authenticated).toBe(false);

    process.env.GF_AGY_BIN = path.join(dir, 'does-not-exist.exe');
    const missing = await probeAgyStatus({ refresh: true });
    expect(missing.state).toBe('missing_binary');
    expect(missing.binaryFound).toBe(false);
  });

  it('enforces --mode plan --sandbox without --disable-slash-commands and parses NDJSON stream', async () => {
    const args = buildAgyPlanArgs({
      prompt: 'Audit this plan',
      effort: 'xhigh',
      model: 'gemini-4-neon-xhigh',
      conversationId: 'conv-prev-1',
      timeoutMs: 30_000
    });
    expect(args).toEqual([
      '--mode', 'plan',
      '--sandbox',
      '--output-format', 'stream-json',
      '--effort', 'xhigh',
      '--print-timeout', '30s',
      '--model', 'gemini-4-neon-xhigh',
      '--conversation', 'conv-prev-1',
      '-p', 'Audit this plan'
    ]);

    const res = await runAgyTurn({
      id: '11111111-1111-4111-8111-111111111111',
      prompt: 'Check architecture',
      model: 'gemini-4-neon-high',
      effort: 'high'
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe('completed');
    expect(res.conversationId).toBe('conv-agy-001');
    expect(res.confirmedPreset).toEqual({
      permissionMode: 'request-review',
      model: 'gemini-4-neon-high',
      effort: 'high'
    });
    expect(res.toolSteps).toEqual([
      { stepIndex: 1, name: 'read_file', state: 'DONE', durationSeconds: 0.04, hasError: false, detail: 'README.md' }
    ]);
    expect(res.usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      thinkingTokens: 50,
      cacheReadTokens: 40,
      totalTokens: 170
    });
    expect(res.response).toContain('--mode|plan|--sandbox|--output-format|stream-json');
    expect(res.response).not.toContain('--disable-slash-commands');

    // Leading slash commands are refused before spawn to block competing /goal or /swarm runs.
    const slashRefused = await runAgyTurn({ prompt: '  /swarm start something' });
    expect(slashRefused.ok).toBe(false);
    expect(slashRefused.reason).toBe('permission_denied');

    // Exact id replay returns cached result without respawning.
    const replay = await admitAgyTurn({
      id: '11111111-1111-4111-8111-111111111111',
      prompt: 'Check architecture'
    });
    expect(replay.replayed).toBe(true);
    expect(replay.state).toBe('completed');
    expect(replay.result?.conversationId).toBe('conv-agy-001');
  });

  it('refuses disabled config, unconfirmed presets, low/mismatched model efforts, and Project Lock without projectId', async () => {
    const catalog = [
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', efforts: ['high'] },
      { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)', efforts: ['low'] }
    ];
    expect(verifyAgyModelPreset('unknown-model', 'high', catalog).ok).toBe(false);
    expect(verifyAgyModelPreset('gemini-4-neon-low', 'high', catalog).ok).toBe(false);
    expect(verifyAgyModelPreset('gemini-4-neon-high', 'xhigh', catalog).ok).toBe(false);
    expect(verifyAgyModelPreset('Gemini 4 Neon (High)', 'high', catalog)).toEqual({ ok: true, canonicalModel: 'gemini-4-neon-high' });

    const lowEffort = await runAgyTurn({ prompt: 'hi', effort: 'low' as unknown as 'high' });
    expect(lowEffort.ok).toBe(false);
    expect(lowEffort.reason).toBe('preset_unconfirmed');

    const badModel = await runAgyTurn({ prompt: 'hi', model: 'gemini-4-neon-low', effort: 'high' });
    expect(badModel.ok).toBe(false);
    expect(badModel.reason).toBe('preset_unconfirmed');

    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, projectLock: true } });
    const locked = await runAgyTurn({ prompt: 'hi' });
    expect(locked.ok).toBe(false);
    expect(locked.reason).toBe('project_lock_active');

    const proj = await addProject(workspaceDir, { chatgpt: 'later' });
    const bound = await runAgyTurn({ prompt: 'hi', projectId: proj.id });
    expect(bound.ok).toBe(true);

    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, agyEnabled: false } });
    const off = await runAgyTurn({ prompt: 'hi', projectId: proj.id });
    expect(off.ok).toBe(false);
    expect(off.reason).toBe('disabled');
  });

  it('classifies auth, preset, permission, quota failures distinctly and aborts always-proceed containment breaches', async () => {
    expect(classifyAgyFailure('authentication required')).toBe('auth_required');
    expect(classifyAgyFailure('has no "xhigh" effort')).toBe('preset_unconfirmed');
    expect(classifyAgyFailure('permission denied')).toBe('permission_denied');
    expect(classifyAgyFailure('reached your usage limit')).toBe('quota_exhausted');
    expect(classifyAgyFailure('socket hang up')).toBe('transport_error');

    await probeAgyStatus({ refresh: true });

    process.env.FAKE_AGY_MODE = 'quota';
    const q = await runAgyTurn({ prompt: 'hi' });
    expect(q.reason).toBe('quota_exhausted');

    process.env.FAKE_AGY_MODE = 'perm-denied';
    const p = await runAgyTurn({ prompt: 'hi' });
    expect(p.reason).toBe('permission_denied');

    process.env.FAKE_AGY_MODE = 'effort-unsupported';
    const e = await runAgyTurn({ prompt: 'hi' });
    expect(e.reason).toBe('preset_unconfirmed');

    process.env.FAKE_AGY_MODE = 'always-proceed';
    const breach = await runAgyTurn({ prompt: 'hi' });
    expect(breach.ok).toBe(false);
    expect(breach.reason).toBe('permission_denied');
    expect(breach.error).toContain('always-proceed');

    process.env.FAKE_AGY_MODE = 'bad-slash';
    const slashBreach = await runAgyTurn({ prompt: 'hi' });
    expect(slashBreach.ok).toBe(false);
    expect(slashBreach.reason).toBe('permission_denied');
    expect(slashBreach.error).toContain('swarm');
  });

  it('stops a running AGY child process cleanly and confirms exit', async () => {
    await probeAgyStatus({ refresh: true });
    process.env.FAKE_AGY_MODE = 'sleep';
    const runId = '22222222-2222-4222-8222-222222222222';
    const admitted = await admitAgyTurn({ id: runId, prompt: 'long check' });
    expect(admitted.state).toBe('running');

    const stopRes = await stopAgyTurn(runId);
    expect(stopRes).toEqual({ runId, found: true, stopped: true, status: 'stopped' });

    const finalRes = await admitted.promise;
    expect(finalRes.ok).toBe(false);
    expect(finalRes.status).toBe('stopped');
    expect(finalRes.reason).toBe('stopped');

    const missingStop = await stopAgyTurn('33333333-3333-4333-8333-333333333333');
    expect(missingStop).toEqual({ runId: '33333333-3333-4333-8333-333333333333', found: false, stopped: false, status: 'not_found' });
  });
});
