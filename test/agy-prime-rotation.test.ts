import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

const electronMocks = vi.hoisted(() => ({
  getPath: vi.fn((_name: string) => ''),
  getAppPath: vi.fn(() => process.cwd())
}));

vi.mock('electron', () => ({
  app: {
    getPath: electronMocks.getPath,
    getAppPath: electronMocks.getAppPath,
    isPackaged: false,
    getVersion: () => '2.1.54'
  }
}));

const { BROWSER_PROVIDERS, CHAT_PROVIDERS, normalizePrimeRotationOrder } = await import('../src/shared/chat-provider.js');
const { agyModelQuotaPool, isAgyModelEligible, toAgyConversationId, fromAgyConversationId } = await import('../src/shared/agy.js');
const { defaultConfig, getConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const { initDurableStore, resetDurableForTests, flushDurable } = await import('../src/main/durable.js');
const { addProject } = await import('../src/main/projects.js');
const { initSessionStore, resetSessionStoreForTests, flushSessions, createSession, appendEvent, getSession, readEvents, bindSessionProject, rebindSession } = await import('../src/main/session/store.js');
const { claimLocalAgyInput, enqueueInput, failLocalAgyInput, pendingBrowserInputs, listInputs, requestBrowserDecision, resetInputForTests } = await import('../src/main/session/input.js');
const { restoreSwarm, resetAgentsForTests, statusForCaller, snapshotSwarm } = await import('../src/main/agents.js');
const { admitAgyTurn, buildAgyArgs, parseAgyUsageOutput, probeAgyStatus, resetAgyForTests, setAgySpawnerForTests, terminateAllAgyRuns } = await import('../src/main/agy.js');
const { clampAgyWirePrompt, executeAgySessionInput, queuePendingAgyHandoff, resetAgySessionRunnerForTests, setAgySessionHooks, stopAgySessionTurn } = await import('../src/main/agy-session-runner.js');
const { disposeAgyWorkerBroker, openAgyWorkerLease, resolveAgyWorkerHelperPath } = await import('../src/main/agy-worker-broker.js');
const {
  agyPoolExhaustionKey,
  CHATGPT_EXHAUSTION_KEY,
  chooseAgyModelForPool,
  geminiSlotExhaustionKey,
  resetPrimeRotationForTests,
  selectNextPrimeTarget
} = await import('../src/main/prime-rotation.js');
const {
  chatUrl,
  commandUrl,
  resetGeminiQuotaAutopilotForTests,
  rotateSessionPrime,
  sessionControlsFor,
  setAgyResumeDispatcher,
  setBrowserOpener,
  stopSessionTurn
} = await import('../src/main/bridge.js');
const { resetContinuationsForTests } = await import('../src/main/session/continuation.js');

const FAKE_AGY_SCRIPT = `
const args = process.argv.slice(2);
const mode = process.env.FAKE_AGY_MODE || 'ok';
if (args[0] === '--version') {
  process.stdout.write('1.5.25\\n');
  process.exit(0);
}
if (args[0] === 'models') {
  process.stdout.write([
    'gemini-4-neon-high\\tGemini 4 Neon (High)',
    'gemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)',
    'gemini-4-neon-low\\tGemini 4 Neon (Low)',
    'gemini-4-carbon-high\\tGemini 4 Carbon (High)',
    'gemini-pro-orchestrator\\tOrchestrator (Carbon)',
    'custom-fixed-model\\tCustom Fixed Model',
    'claude-opus-5-5-high\\tClaude Opus 5.5 (High)',
    'claude-sonnet-5-5-high\\tClaude Sonnet 5.5 (High)',
    'gemini-pro-orchestrator-neon\\tOrchestrator (Neon)'
  ].join('\\n') + '\\n');
  process.exit(0);
}
if (args[0] === 'usage') {
  process.stdout.write([
    'Gemini Models\\tWeekly Limit Remaining\\t74%\\t2026-12-12T21:52:05Z',
    'Gemini Models\\tFive Hour Limit Remaining\\t32%\\t2026-12-06T16:03:02Z',
    'Claude and GPT models\\tWeekly Limit Remaining\\t90%\\t2026-12-13T12:53:27Z',
    'Claude and GPT models\\tFive Hour Limit Remaining\\t79%\\t2026-12-06T17:53:27Z'
  ].join('\\n') + '\\n');
  process.exit(0);
}
const modeFlagIdx = args.indexOf('--mode');
const cliMode = modeFlagIdx >= 0 ? args[modeFlagIdx + 1] : 'plan';
const permMode = process.env.FAKE_AGY_PERM_MODE || (cliMode === 'plan' ? 'request-review' : 'auto');
if (mode === 'sleep') {
  process.stdout.write(JSON.stringify({ event: 'init', conversation_id: '11111111-2222-4333-8444-555555555555', init: { permission_mode: permMode, model: 'claude-opus-5-5-high' } }) + '\\n');
  setTimeout(() => process.exit(0), 60_000);
  return;
}
if (mode === 'quota') {
  process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'aaaa1111-2222-4333-8444-555555555555', init: { permission_mode: permMode, model: 'gemini-4-neon-high' } }) + '\\n');
  process.stderr.write('Error: You have reached your usage limit.\\n');
  process.exit(1);
}
const modelIdx = args.indexOf('--model');
const model = modelIdx >= 0 ? args[modelIdx + 1] : 'gemini-4-neon-high';
if ((model === 'gemini-pro-orchestrator' || model === 'custom-fixed-model') && args.includes('--effort')) {
  process.stderr.write('invalid model selection (--model "' + model + '" --effort "high"): --effort is not supported for model "' + model + '"\\n');
  process.exit(1);
}
const convIdx = args.indexOf('--conversation');
const convId = convIdx >= 0 ? args[convIdx + 1] : 'deadbeef-1111-4222-8333-abcdef123456';
const hasTicket = Boolean(process.env.GF_WORKER_TICKET);
process.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId, init: { permission_mode: permMode, model } }) + '\\n');
const toolParams = process.env.FAKE_AGY_TOOL_PATH ? { Path: process.env.FAKE_AGY_TOOL_PATH } : undefined;
process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { conversation_id: convId, step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'read_file', duration_seconds: 0.05, tool_info: { name: 'read_file', ...(toolParams ? { parameters: toolParams } : {}) } } }) + '\\n');
process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { conversation_id: convId, step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Working...' } }) + '\\n');
process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'AGY_REPLY model=' + model + ' ticket=' + hasTicket + ' args=' + args.join('|'), usage: { input_tokens: 120, output_tokens: 45, thinking_tokens: 30, cache_read_tokens: 0, total_tokens: 195 } } }) + '\\n');
process.exit(0);
`;

function rawHttp(port: number, route: string, headers: Record<string, string> = {}, method = 'GET', body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method, headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

describe('Tri-Provider Rotating Prime (AGY ↔ Gemini Web ↔ ChatGPT Web)', () => {
  let dir: string;
  let workspaceDir: string;
  let fakeBinPath: string;
  const savedAgyBin = process.env.GF_AGY_BIN;
  const savedFakeMode = process.env.FAKE_AGY_MODE;

  beforeEach(async () => {
    dir = await makeTempDir('gf-agy-prime-');
    workspaceDir = path.join(dir, 'repo');
    await fs.mkdir(workspaceDir, { recursive: true });
    fakeBinPath = path.join(dir, 'fake-agy.cjs');
    await fs.writeFile(fakeBinPath, FAKE_AGY_SCRIPT, 'utf8');
    process.env.GF_AGY_BIN = fakeBinPath;
    process.env.FAKE_AGY_MODE = 'ok';

    electronMocks.getPath.mockImplementation(() => dir);
    electronMocks.getAppPath.mockImplementation(() => process.cwd());
    initConfigPath(dir);
    initDurableStore(dir);
    initSessionStore(dir);
    resetAgyForTests();
    resetAgySessionRunnerForTests();
    resetPrimeRotationForTests();
    resetGeminiQuotaAutopilotForTests();
    resetInputForTests();

    setAgySpawnerForTests((command, args, options) =>
      spawn(process.execPath, [command, ...args], { ...options, shell: false })
    );

    const cfg = defaultConfig();
    await saveConfig({
      ...cfg,
      roots: [{ name: 'project', path: workspaceDir }],
      multiAgent: { ...cfg.multiAgent, enabled: true },
      ui: {
        ...cfg.ui,
        agyEnabled: true,
        agyMode: 'auto',
        agyEffort: 'high',
        agyModel: 'gemini-4-neon-high',
        primeRotationAutopilot: true,
        primeRotationOrder: ['gemini', 'agy', 'chatgpt']
      }
    });
  });

  afterEach(async () => {
    setAgySessionHooks({ onQuotaExhausted: null, onChanged: null });
    setAgyResumeDispatcher(null);
    setBrowserOpener(null);
    delete process.env.FAKE_AGY_PERM_MODE;
    await terminateAllAgyRuns();
    await disposeAgyWorkerBroker();
    resetAgentsForTests();
    resetContinuationsForTests();
    resetAgySessionRunnerForTests();
    resetAgyForTests();
    resetPrimeRotationForTests();
    resetGeminiQuotaAutopilotForTests();
    resetInputForTests();
    await flushSessions();
    resetSessionStoreForTests();
    await flushDurable();
    resetDurableForTests();
    if (savedAgyBin === undefined) delete process.env.GF_AGY_BIN;
    else process.env.GF_AGY_BIN = savedAgyBin;
    if (savedFakeMode === undefined) delete process.env.FAKE_AGY_MODE;
    else process.env.FAKE_AGY_MODE = savedFakeMode;
    await removeTempDir(dir);
  });

  it('enforces browser isolation boundaries and never builds browser URLs or skip-permissions for agy', () => {
    expect(BROWSER_PROVIDERS).toEqual(['chatgpt', 'gemini']);
    expect(CHAT_PROVIDERS).toEqual(['chatgpt', 'gemini', 'agy']);
    expect(() => chatUrl('agy-12345678', 'agy')).toThrow(/not a browser surface/);
    expect(() => commandUrl('cmd-1', null, null, null, null, 'agy')).toThrow(/not a browser surface/);
    expect(normalizePrimeRotationOrder(['agy', 'agy', 'invalid'])).toEqual(['agy', 'gemini', 'chatgpt']);

    const autoArgs = buildAgyArgs({
      prompt: 'Fix bug',
      mode: 'auto',
      effort: 'high',
      model: 'claude-opus-5-5-high',
      conversationId: null,
      timeoutMs: 60_000
    });
    expect(autoArgs).toContain('--mode');
    expect(autoArgs[autoArgs.indexOf('--mode') + 1]).toBe('auto');
    expect(autoArgs).toContain('--sandbox');
    expect(autoArgs).not.toContain('--dangerously-skip-permissions');

    const prefixed = toAgyConversationId('deadbeef-1111-4222-8333-abcdef123456');
    expect(prefixed).toBe('agy-deadbeef-1111-4222-8333-abcdef123456');
    expect(prefixed).toMatch(/^[0-9a-z-]{8,64}$/);
    expect(fromAgyConversationId(prefixed)).toBe('deadbeef-1111-4222-8333-abcdef123456');
    expect(fromAgyConversationId('agy-pending-12345678')).toBeNull();
  });

  it('parses agy usage windows, classifies quota pools, and filters low/medium models', async () => {
    const parsed = parseAgyUsageOutput([
      'Gemini Models\tWeekly Limit Remaining\t74%\t2026-12-12T21:52:05Z',
      'Gemini Models\tFive Hour Limit Remaining\t32%\t2026-12-06T16:03:02Z',
      'Claude and GPT models\tWeekly Limit Remaining\t90%\t2026-12-13T12:53:27Z',
      'not a valid line'
    ].join('\n'));
    expect(parsed).toEqual([
      { group: 'Gemini Models', pool: 'gemini', window: 'Weekly Limit Remaining', remainingPct: 74, resetsAt: '2026-12-12T21:52:05Z' },
      { group: 'Gemini Models', pool: 'gemini', window: 'Five Hour Limit Remaining', remainingPct: 32, resetsAt: '2026-12-06T16:03:02Z' },
      { group: 'Claude and GPT models', pool: 'claude', window: 'Weekly Limit Remaining', remainingPct: 90, resetsAt: '2026-12-13T12:53:27Z' }
    ]);

    const status = await probeAgyStatus({ refresh: true });
    expect(status.usage).toHaveLength(4);
    expect(status.configuredMode).toBe('auto');
    expect(status.models.filter(isAgyModelEligible).map(m => m.id)).not.toContain('gemini-4-neon-low');
    expect(agyModelQuotaPool('claude-opus-5-5-high')).toBe('claude');
    expect(agyModelQuotaPool('gemini-4-neon-xhigh')).toBe('gemini');
    expect(chooseAgyModelForPool(status.models, 'claude', null, 'xhigh')).toEqual({
      model: 'claude-opus-5-5-high',
      effort: 'high'
    });
  });

  it('selects quota-aware Prime rotation targets respecting same-tier Gemini fence and dual AGY pools', async () => {
    const agyStatus = await probeAgyStatus({ refresh: true });

    // 1. Gemini Pro #1 exhausted -> picks same-tier Gemini Pro #2 first (NOT Ultra #1, NOT AGY).
    const sameTier = selectNextPrimeTarget({
      sourceProvider: 'gemini',
      sourceGeminiSlotId: 'slot-pro-1',
      sourceGeminiTier: 'pro',
      order: ['gemini', 'agy', 'chatgpt'],
      exhaustedKeys: [],
      geminiSlots: [
        { id: 'slot-pro-1', tier: 'pro', valid: true, active: true },
        { id: 'slot-ultra-1', tier: 'ultra', valid: true },
        { id: 'slot-pro-2', tier: 'pro', valid: true }
      ],
      agyStatus,
      chatgptReady: true,
      allowCrossProvider: true,
      allowGeminiSameTier: true
    });
    expect(sameTier).toMatchObject({ provider: 'gemini', geminiSlotId: 'slot-pro-2' });

    // 2. Both Gemini Pro slots exhausted -> NEVER silently jumps to Ultra; jumps to AGY Claude pool (79% > 32% Gemini).
    const toAgyClaude = selectNextPrimeTarget({
      sourceProvider: 'gemini',
      sourceGeminiSlotId: 'slot-pro-1',
      sourceGeminiTier: 'pro',
      order: ['gemini', 'agy', 'chatgpt'],
      exhaustedKeys: [geminiSlotExhaustionKey('slot-pro-2')],
      geminiSlots: [
        { id: 'slot-pro-1', tier: 'pro', valid: true, active: true },
        { id: 'slot-pro-2', tier: 'pro', valid: true },
        { id: 'slot-ultra-1', tier: 'ultra', valid: true }
      ],
      agyStatus,
      chatgptReady: true,
      allowCrossProvider: true,
      allowGeminiSameTier: true
    });
    expect(toAgyClaude).toMatchObject({
      provider: 'agy',
      agyPool: 'claude',
      model: 'claude-opus-5-5-high',
      reasoningEffort: 'high'
    });

    // 3. AGY Gemini pool exhausted -> rotates to sibling AGY Claude pool BEFORE leaving AGY.
    const siblingPool = selectNextPrimeTarget({
      sourceProvider: 'agy',
      sourceAgyModel: 'gemini-4-neon-high',
      order: ['chatgpt', 'gemini', 'agy'],
      exhaustedKeys: [],
      geminiSlots: [{ id: 'slot-pro-1', tier: 'pro', valid: true, active: true }],
      agyStatus,
      chatgptReady: true,
      allowCrossProvider: true,
      allowGeminiSameTier: true
    });
    expect(siblingPool).toMatchObject({ provider: 'agy', agyPool: 'claude', model: 'claude-opus-5-5-high' });

    // 4. Both AGY pools exhausted -> falls through to ChatGPT per order.
    const toChatGpt = selectNextPrimeTarget({
      sourceProvider: 'agy',
      sourceAgyModel: 'claude-opus-5-5-high',
      order: ['chatgpt', 'gemini', 'agy'],
      exhaustedKeys: [agyPoolExhaustionKey('gemini')],
      geminiSlots: [{ id: 'slot-pro-1', tier: 'pro', valid: true, active: true }],
      agyStatus,
      chatgptReady: true,
      allowCrossProvider: true,
      allowGeminiSameTier: true
    });
    expect(toChatGpt).toMatchObject({ provider: 'chatgpt' });

    // 5. ChatGPT exhausted -> returns null when all alternatives exhausted.
    const noneLeft = selectNextPrimeTarget({
      sourceProvider: 'chatgpt',
      order: ['chatgpt', 'agy', 'gemini'],
      exhaustedKeys: [CHATGPT_EXHAUSTION_KEY, agyPoolExhaustionKey('gemini'), agyPoolExhaustionKey('claude'), geminiSlotExhaustionKey('slot-pro-1')],
      geminiSlots: [{ id: 'slot-pro-1', tier: 'pro', valid: true }],
      agyStatus,
      chatgptReady: true,
      allowCrossProvider: true,
      allowGeminiSameTier: true
    });
    expect(noneLeft).toBeNull();
  });

  it('executes multi-turn AGY Prime sessions directly in store without entering browser polling, supports stop & quota hook', async () => {
    const id1 = '11111111-1111-4111-8111-111111111111';
    const row1 = await enqueueInput({
      id: id1,
      sessionId: null,
      provider: 'agy',
      text: 'Inspect repo architecture',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'claude-opus-5-5-high',
      reasoningEffort: 'high'
    });
    // Must NEVER be offered to Chrome browser extension.
    expect((await pendingBrowserInputs()).some(item => item.id === id1)).toBe(false);

    await executeAgySessionInput(row1);
    const s1 = await getSession(id1);
    expect(s1?.provider).toBe('agy');
    expect(s1?.conversationId).toBe('agy-deadbeef-1111-4222-8333-abcdef123456');
    expect(s1?.lastTurnOutcome).toBe('completed');
    const evs1 = await readEvents(id1);
    expect(evs1.some(e => e.kind === 'tool_call' && e.call.tool === 'agy:read_file')).toBe(true);
    const fin1 = evs1.filter(e => e.kind === 'assistant_message' && e.final).at(-1);
    expect(fin1?.kind === 'assistant_message' && fin1.message.text).toContain('ticket=true');
    expect(fin1?.kind === 'assistant_message' && fin1.message.text).toContain('--mode|auto|--sandbox');
    expect((await listInputs()).find(r => r.id === id1)?.state).toBe('sent');

    // Follow-up turn continues the exact `--conversation` id.
    const id2 = '22222222-2222-4222-8222-222222222222';
    const row2 = await enqueueInput({
      id: id2,
      sessionId: id1,
      provider: 'agy',
      text: 'Summarize findings',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'claude-opus-5-5-high',
      reasoningEffort: 'high'
    });
    await executeAgySessionInput(row2);
    const evs2 = await readEvents(id1);
    const fin2 = evs2.filter(e => e.kind === 'assistant_message' && e.final).at(-1);
    expect(fin2?.kind === 'assistant_message' && fin2.message.text).toContain('--conversation|deadbeef-1111-4222-8333-abcdef123456');

    // Plan mode does NOT mint a worker broker lease.
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, agyMode: 'plan' } });
    const id3 = '33333333-3333-4333-8333-333333333333';
    const row3 = await enqueueInput({ id: id3, sessionId: id1, provider: 'agy', text: 'Plan only', mode: 'auto', dueAt: Date.now(), model: null, reasoningEffort: null });
    await executeAgySessionInput(row3);
    const evs3 = await readEvents(id1);
    const fin3 = evs3.filter(e => e.kind === 'assistant_message' && e.final).at(-1);
    expect(fin3?.kind === 'assistant_message' && fin3.message.text).toContain('ticket=false');
    expect(fin3?.kind === 'assistant_message' && fin3.message.text).toContain('--mode|plan|--sandbox');

    // Stop terminates active sleeping AGY child cleanly.
    process.env.FAKE_AGY_MODE = 'sleep';
    const id4 = '44444444-4444-4444-8444-444444444444';
    const row4 = await enqueueInput({ id: id4, sessionId: id1, provider: 'agy', text: 'Long task', mode: 'auto', dueAt: Date.now(), model: null, reasoningEffort: null });
    const pendingStopRun = executeAgySessionInput(row4);
    await new Promise(r => setTimeout(r, 250));
    expect(await stopAgySessionTurn(id1)).toBe(true);
    await pendingStopRun;
    expect((await getSession(id1))?.lastTurnOutcome).toBe('stopped');

    // Quota exhaustion emits `agy_quota_exhausted` and invokes hook.
    const quotaSpy = vi.fn();
    setAgySessionHooks({ onQuotaExhausted: quotaSpy });
    process.env.FAKE_AGY_MODE = 'quota';
    const id5 = '55555555-5555-4555-8555-555555555555';
    const row5 = await enqueueInput({ id: id5, sessionId: id1, provider: 'agy', text: 'Hit limit', mode: 'auto', dueAt: Date.now(), model: null, reasoningEffort: null });
    await executeAgySessionInput(row5);
    await new Promise(r => setTimeout(r, 20));
    const evs5 = await readEvents(id1);
    expect(evs5.some(e => e.kind === 'chat_error' && e.reason === 'agy_quota_exhausted')).toBe(true);
    expect(quotaSpy).toHaveBeenCalledTimes(1);
  });

  it('scopes ephemeral AGY worker broker leases, blocks cross-origin/bad-token/foreign-project, and cleans ticket on close', async () => {
    const helper = resolveAgyWorkerHelperPath();
    expect(helper).toBeTruthy();
    const project = await addProject(workspaceDir, { chatgpt: 'later' });
    const lease = await openAgyWorkerLease({
      runId: '66666666-6666-4666-8666-666666666666',
      sessionId: '77777777-7777-4777-8777-777777777777',
      conversationId: 'agy-deadbeef-1111-4222-8333-abcdef123456',
      projectId: project.id
    });
    expect(lease).not.toBeNull();

    // Missing / wrong token / cross-origin rejected.
    expect((await rawHttp(lease!.port, '/workers')).status).toBe(401);
    expect((await rawHttp(lease!.port, '/workers', { authorization: 'Bearer wrong-token-value-123456' })).status).toBe(401);
    const ticket = JSON.parse(await fs.readFile(lease!.ticketPath, 'utf8'));
    expect((await rawHttp(lease!.port, '/workers', { authorization: `Bearer ${ticket.token}`, origin: 'https://evil.example' })).status).toBe(401);

    // Mismatched projectId in spawn blocked with 403.
    const mismatch = await rawHttp(
      lease!.port,
      '/workers/spawn',
      { authorization: `Bearer ${ticket.token}`, 'content-type': 'application/json' },
      'POST',
      JSON.stringify({ projectId: '99999999-9999-4999-8999-999999999999', workers: [{ provider: 'chatgpt', task: 'hi' }] })
    );
    expect(mismatch.status).toBe(403);

    // Standalone gf-workers.mjs helper works cleanly asynchronously (without blocking in-process broker loop) and never prints bearer token.
    const cli = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [lease!.helperPath, 'status'], {
        env: { ...process.env, GF_WORKER_TICKET: lease!.ticketPath },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (c: string) => { stdout += c; });
      child.stderr.on('data', (c: string) => { stderr += c; });
      child.on('error', reject);
      child.on('close', status => resolve({ status, stdout, stderr }));
    });
    expect(cli.status, cli.stderr).toBe(0);
    expect(cli.stdout).not.toContain(ticket.token);
    expect(cli.stderr).not.toContain(ticket.token);
    expect(JSON.parse(cli.stdout)).toMatchObject({ ok: true, workers: [] });

    // Close removes ephemeral ticket from disk.
    await lease!.close();
    await expect(fs.stat(lease!.ticketPath)).rejects.toThrow();
  });

  it('rotates a Gemini session to AGY via local-history handoff preserving session id, project, and lineage', async () => {
    const project = await addProject(workspaceDir, { chatgpt: 'later' });
    const session = await createSession({
      reservedId: '88888888-8888-4888-8888-888888888888',
      conversationId: '0123456789abcdef',
      provider: 'gemini',
      title: 'Feature work',
      origin: { kind: 'desktop', fromSessionId: null, agentId: null, task: '' }
    });
    await bindSessionProject(session.id, project.id);
    await appendEvent(session.id, {
      time: Date.now() - 5000,
      source: 'extension',
      kind: 'user_message',
      messageId: 'u1',
      message: { text: 'Implement tri-provider rotation', truncated: false, chars: 31 }
    });
    await appendEvent(session.id, {
      time: Date.now() - 2000,
      source: 'extension',
      kind: 'assistant_message',
      messageId: 'a1',
      final: true,
      state: 'final',
      message: { text: 'Completed schema changes; next step is UI wiring.', truncated: false, chars: 49 }
    });

    const dispatched: Array<{ sessionId: string; text: string; model?: string | null; reasoningEffort?: string | null }> = [];
    setAgyResumeDispatcher(async (args) => { dispatched.push(args); });

    const rotated = await rotateSessionPrime(session.id, {
      provider: 'agy',
      model: 'claude-opus-5-5-high',
      agyMode: 'auto',
      autoResume: true,
      reason: 'quota_failover'
    });
    expect(rotated.fromProvider).toBe('gemini');
    expect(rotated.toProvider).toBe('agy');
    expect(rotated.targetModel).toBe('claude-opus-5-5-high');
    expect(rotated.targetEffort).toBe('high');
    expect(rotated.dispatched).toBe(true);
    expect(rotated.handoffId).toMatch(/^[0-9a-z-]{8,64}$/i);

    const updated = await getSession(session.id);
    expect(updated?.provider).toBe('agy');
    expect(updated?.projectId).toBe(project.id);
    expect(updated?.chatIds).toContain('0123456789abcdef');
    expect(updated?.conversationId).toMatch(/^agy-pending-/);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.text).toContain('Implement tri-provider rotation');
    expect(dispatched[0]?.text).toContain('Completed schema changes');
  });

  it('hardens P0/P1 audit invariants: cross-provider routing, outbox reload, swarm restore, Stop, readOnly/caps, preflight abort, tier fence, slash bypass, and Host check', async () => {
    // 1. P0-1: Cross-provider resume (`agy -> chatgpt` and `gemini -> chatgpt`) opens ChatGPT URL without foreign convId or throw.
    const openedUrls: string[] = [];
    setBrowserOpener(async (url) => { openedUrls.push(url); });
    const agySess = await createSession({
      reservedId: 'aaaa0001-1111-4111-8111-111111111111',
      conversationId: 'agy-11112222-3333-4444-8555-666677778888',
      provider: 'agy',
      title: 'AGY to GPT',
      origin: { kind: 'desktop', fromSessionId: null, agentId: null, task: '' }
    });
    await appendEvent(agySess.id, {
      time: Date.now() - 1000,
      source: 'app',
      kind: 'user_message',
      messageId: 'au1',
      message: { text: 'Continue in ChatGPT', truncated: false, chars: 19 }
    });
    await rotateSessionPrime(agySess.id, { provider: 'chatgpt' });
    await new Promise(r => setTimeout(r, 30));
    expect(openedUrls.some(u => u.startsWith('https://chatgpt.com/?clf='))).toBe(true);
    expect(openedUrls.some(u => u.includes('agy-11112222'))).toBe(false);

    // 2. P0-2 + P2: failLocalAgyInput truncates >200-char errors & load() recovers interrupted owner='agy' state='browser' rows.
    const longId = 'bbbb0001-1111-4111-8111-111111111111';
    await enqueueInput({ id: longId, sessionId: null, provider: 'agy', text: 'long err', mode: 'auto', dueAt: Date.now(), model: null, reasoningEffort: null });
    expect(await failLocalAgyInput(longId, 'E'.repeat(500))).toBe(true);
    const stuckId = 'bbbb0002-1111-4111-8111-111111111111';
    await enqueueInput({ id: stuckId, sessionId: null, provider: 'agy', text: 'stuck', mode: 'auto', dueAt: Date.now(), model: null, reasoningEffort: null });
    expect(await claimLocalAgyInput(stuckId, 'agy-pending-stuck001')).not.toBeNull();
    await flushDurable();
    resetInputForTests();
    const reloaded = await listInputs();
    const longRow = reloaded.find(r => r.id === longId);
    expect(longRow?.state).toBe('failed');
    expect((longRow?.error ?? '').length).toBeLessThanOrEqual(200);
    expect(reloaded.find(r => r.id === stuckId)?.state).toBe('failed');

    // 3. P0-3 + FA-02: restoreSwarm preserves prime with provider='agy' on valid snapshots,
    // and fails closed ('malformed') without publishing a worker carrying illegal provider='agy'.
    resetAgentsForTests();
    const now = Date.now();
    const runId = 'cccc0001-1111-4111-8111-111111111111';
    const primeConv = 'agy-aaaa1111-2222-4333-8444-555566667777';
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
          { info: { id: 'worker-1', role: 'worker', label: 'Good', provider: 'chatgpt', conversationId: '12345678-1111-4222-8333-1234567890ab', state: 'active', revivable: true, pending: 0, awaitingAck: 0, contextTokens: 0, model: 'gpt-6-thinking', reasoningEffort: 'xhigh', lastSeenAt: now, runId, primeConversationId: primeConv }, queue: [] }
        ]
      }],
      dormantRuns: []
    } as unknown as Parameters<typeof restoreSwarm>[0]);
    const st = statusForCaller({ conversationId: primeConv, provider: 'agy', runId });
    expect(st.state.agents.find(a => a.id === 'prime')?.provider).toBe('agy');
    expect(st.state.agents.map(a => a.id)).toEqual(['prime', 'worker-1']);
    expect(snapshotSwarm()).not.toBeNull();
    // FA-02: Snapshot containing an illegal provider='agy' worker fails closed without clearing live runs.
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
          { info: { id: 'worker-2', role: 'worker', label: 'BadAgy', provider: 'agy', conversationId: 'agy-bad-worker-001', state: 'active', revivable: false, pending: 0, awaitingAck: 0, contextTokens: 0, model: null, reasoningEffort: null, lastSeenAt: now, runId, primeConversationId: primeConv }, queue: [] }
        ]
      }],
      dormantRuns: []
    } as unknown as Parameters<typeof restoreSwarm>[0]);
    const stAfterBad = statusForCaller({ conversationId: primeConv, provider: 'agy', runId });
    expect(stAfterBad.state.agents.map(a => a.id)).toEqual(['prime', 'worker-1']);

    // 4. P0-4 + P2 collision: sessionControlsFor/stopSessionTurn stop active AGY turn; rebind preserves activeTurnId and blocks duplicate agy-* id.
    const dupSess = await createSession({
      reservedId: 'dddd0001-1111-4111-8111-111111111111',
      conversationId: 'agy-dddd0001-1111-4111-8111-111111111111',
      provider: 'agy',
      title: 'Dup check',
      origin: { kind: 'desktop', fromSessionId: null, agentId: null, task: '' }
    });
    expect(await rebindSession(dupSess.id, dupSess.conversationId!, agySess.conversationId!)).toBe(false);
    process.env.FAKE_AGY_MODE = 'sleep';
    const stopId = 'dddd0002-1111-4111-8111-111111111111';
    const stopRow = await enqueueInput({ id: stopId, sessionId: null, provider: 'agy', text: 'sleepy', mode: 'auto', dueAt: Date.now(), model: null, reasoningEffort: null });
    const runningPromise = executeAgySessionInput(stopRow);
    await vi.waitFor(async () => {
      const evs = await readEvents(stopId);
      expect(evs.some(e => e.kind === 'turn_start')).toBe(true);
    }, { timeout: 5_000 });
    const controls = await sessionControlsFor(stopId);
    expect(controls.activeTurnId).toBe(`agy-${stopId}`);
    await stopSessionTurn(stopId, controls.activeTurnId!, { from: 'test' });
    await runningPromise;
    expect((await getSession(stopId))?.lastTurnOutcome).toBe('stopped');
    process.env.FAKE_AGY_MODE = 'ok';

    // 5. P1-5: auto mode refused when readOnly or write/command cap disabled; plan mode still allowed.
    const baseCfg = getConfig();
    await saveConfig({ ...baseCfg, readOnly: true });
    const roAuto = await admitAgyTurn({ prompt: 'edit file', mode: 'auto', effort: 'high', model: 'gemini-4-neon-high' });
    expect(roAuto.state).toBe('failed');
    expect(roAuto.result?.reason).toBe('permission_denied');
    const roPlan = await admitAgyTurn({ prompt: 'read only plan', mode: 'plan', effort: 'high', model: 'gemini-4-neon-high' });
    expect((await roPlan.promise).ok).toBe(true);
    await saveConfig(baseCfg);

    // 6. P1-6: AbortSignal aborts admitAgyTurn during preflight without spawning child.
    let spawnedCount = 0;
    const prevSpawner = (command: string, args: readonly string[], options: Parameters<typeof spawn>[2]) => {
      spawnedCount += 1;
      return spawn(process.execPath, [command, ...args], { ...options, shell: false });
    };
    setAgySpawnerForTests(prevSpawner);
    const ac = new AbortController();
    ac.abort(new Error('cancel early'));
    const aborted = await admitAgyTurn({ prompt: 'never spawn', mode: 'plan', effort: 'high', model: 'gemini-4-neon-high' }, { signal: ac.signal });
    expect(aborted.state).toBe('stopped');
    expect(spawnedCount).toBe(0);

    // 7. P1-9: sourceGeminiTier === null never crosses Pro <-> Ultra.
    const agyStatus = await probeAgyStatus({ refresh: true });
    const tierUnknown = selectNextPrimeTarget({
      sourceProvider: 'gemini',
      sourceGeminiSlotId: 'slot-1',
      sourceGeminiTier: null,
      order: ['gemini', 'chatgpt', 'agy'],
      exhaustedKeys: [],
      geminiSlots: [
        { id: 'slot-1', tier: 'pro', valid: true },
        { id: 'slot-2', tier: 'ultra', valid: true }
      ],
      agyStatus,
      chatgptReady: true,
      allowCrossProvider: true,
      allowGeminiSameTier: true
    });
    expect(tierUnknown?.provider).toBe('chatgpt');

    // 8. P1-14: Leading slash rejected on raw entry.text even when pending handoff brief is prepended.
    queuePendingAgyHandoff(dupSess.id, 'handoff-12345678', '[Handoff brief]');
    const slashId = 'eeee0001-1111-4111-8111-111111111111';
    const slashRow = await enqueueInput({ id: slashId, sessionId: dupSess.id, provider: 'agy', text: '  /swarm launch', mode: 'auto', dueAt: Date.now(), model: null, reasoningEffort: null });
    await executeAgySessionInput(slashRow);
    expect((await listInputs()).find(r => r.id === slashId)?.state).toBe('failed');

    // 9. P1-11: requestBrowserDecision refuses AGY sessions before enqueuing.
    await expect(requestBrowserDecision('Decide?', new AbortController().signal, { sourceSessionId: dupSess.id })).rejects.toThrow(/AGY/i);

    // 10. P2 broker: rejects bad Host header, empty Origin, and body.projectId when projectLock=true & lease.projectId=null; scrub masks token.
    await saveConfig({ ...baseCfg, ui: { ...baseCfg.ui, projectLock: true } });
    const unlockedLease = await openAgyWorkerLease({
      runId: 'ffff0001-1111-4111-8111-111111111111',
      sessionId: dupSess.id,
      conversationId: dupSess.conversationId!,
      projectId: null
    });
    const t = JSON.parse(await fs.readFile(unlockedLease!.ticketPath, 'utf8'));
    expect((await rawHttp(unlockedLease!.port, '/workers', { host: 'evil.example', authorization: `Bearer ${t.token}` })).status).toBe(401);
    expect((await rawHttp(unlockedLease!.port, '/workers', { origin: '', authorization: `Bearer ${t.token}` })).status).toBe(401);
    const lockRes = await rawHttp(
      unlockedLease!.port,
      '/workers/spawn',
      { authorization: `Bearer ${t.token}`, 'content-type': 'application/json' },
      'POST',
      JSON.stringify({ projectId: '99999999-9999-4999-8999-999999999999', workers: [{ provider: 'chatgpt', task: 'hi' }] })
    );
    expect(lockRes.status).toBe(409);
    expect(unlockedLease!.scrub(`leaked=${t.token}!`)).toBe('leaked=[REDACTED]!');
    await unlockedLease!.close();

    // 11. P2 dispatcher failure falls back to pendingHandoff instead of losing handoff brief.
    await saveConfig(baseCfg);
    setAgyResumeDispatcher(async () => { throw new Error('dispatch_boom'); });
    const fb = await rotateSessionPrime(dupSess.id, { provider: 'agy', model: 'claude-opus-5-5-high', autoResume: true });
    expect(fb.dispatched).toBe(false);
  });

  it('injects and deduplicates Dual-Brain and Project Lock directives in AGY auto and plan turns', async () => {
    const project = await addProject(workspaceDir, { chatgpt: 'later' });
    const baseCfg = getConfig();
    await saveConfig({
      ...baseCfg,
      multiAgent: { ...baseCfg.multiAgent, enabled: true },
      ui: { ...baseCfg.ui, agyEnabled: true, agyMode: 'auto', dualBrainVerify: true, projectLock: true }
    });

    const t1 = '91111111-1111-4111-8111-111111111111';
    const r1 = await enqueueInput({ id: t1, sessionId: null, projectId: project.id, provider: 'agy', text: 'Fix bug', mode: 'auto', dueAt: Date.now(), model: 'gemini-4-neon-high', reasoningEffort: 'high' });
    await executeAgySessionInput(r1);
    const fin1 = (await readEvents(t1)).filter(e => e.kind === 'assistant_message' && e.final).at(-1);
    const txt1 = fin1?.kind === 'assistant_message' ? fin1.message.text : '';
    expect(txt1).toContain('# Dual-Brain Adversarial Verification');
    expect(txt1).toContain('Dual-Brain Reviewer');
    expect(txt1).toContain('# Project Lock ON');

    // Follow-up turn with unchanged directives deduplicates (does not repeat Dual-Brain / Project Lock).
    const t2 = '92222222-2222-4222-8222-222222222222';
    const r2 = await enqueueInput({ id: t2, sessionId: t1, projectId: project.id, provider: 'agy', text: 'Next check', mode: 'auto', dueAt: Date.now(), model: 'gemini-4-neon-high', reasoningEffort: 'high' });
    await executeAgySessionInput(r2);
    const fin2 = (await readEvents(t1)).filter(e => e.kind === 'assistant_message' && e.final).at(-1);
    const txt2 = fin2?.kind === 'assistant_message' ? fin2.message.text : '';
    expect(txt2).not.toContain('# Dual-Brain Adversarial Verification');
    expect(txt2).not.toContain('# Project Lock ON');

    // Switching to AGY Plan mode with Dual-Brain ON reports honest read-only pending notice.
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, agyMode: 'plan', dualBrainVerify: true, projectLock: false } });
    const t3 = '93333333-3333-4333-8333-333333333333';
    const r3 = await enqueueInput({ id: t3, sessionId: t1, projectId: project.id, provider: 'agy', text: 'Draft plan', mode: 'auto', dueAt: Date.now(), model: 'gemini-4-neon-high', reasoningEffort: 'high' });
    await executeAgySessionInput(r3);
    const fin3 = (await readEvents(t1)).filter(e => e.kind === 'assistant_message' && e.final).at(-1);
    const txt3 = fin3?.kind === 'assistant_message' ? fin3.message.text : '';
    expect(txt3).toContain('Plan mode is read-only');
  });

  it('coalesces concurrent AGY probes, caches models for 5m across usage refreshes, captures scrubbed tool targets, and clamps win32 wirePrompt <= 28,000 chars', async () => {
    resetAgyForTests();
    const spawnedArgs: string[][] = [];
    setAgySpawnerForTests((command, args, options) => {
      spawnedArgs.push([...args]);
      return spawn(process.execPath, [command, ...args], { ...options, shell: false });
    });

    // 1. Two concurrent probes share a single --version/models/usage burst.
    const [a, b] = await Promise.all([probeAgyStatus(), probeAgyStatus()]);
    expect(a.state).toBe('ready');
    expect(b.state).toBe('ready');
    expect(spawnedArgs.filter(x => x[0] === '--version')).toHaveLength(1);
    expect(spawnedArgs.filter(x => x[0] === 'models')).toHaveLength(1);
    expect(spawnedArgs.filter(x => x[0] === 'usage')).toHaveLength(1);

    // 2. Advancing past 60s PROBE_TTL_MS (but under 300s MODELS_TTL_MS) refreshes only `usage`.
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + 65_000);
    try {
      const refreshed = await probeAgyStatus();
      expect(refreshed.models.length).toBe(a.models.length);
      expect(spawnedArgs.filter(x => x[0] === '--version')).toHaveLength(1);
      expect(spawnedArgs.filter(x => x[0] === 'models')).toHaveLength(1);
      expect(spawnedArgs.filter(x => x[0] === 'usage')).toHaveLength(2);
    } finally {
      nowSpy.mockRestore();
    }

    // 3. Tool target from tool_info.parameters.Path is scrubbed and persisted in summary.detail & args.
    process.env.FAKE_AGY_TOOL_PATH = 'C:\\Users\\Alice\\repo\\src\\main\\agy.ts';
    try {
      const tid = '94444444-1111-4111-8111-111111111111';
      const row = await enqueueInput({ id: tid, sessionId: null, provider: 'agy', text: 'Inspect agy', mode: 'auto', dueAt: Date.now(), model: 'gemini-4-neon-high', reasoningEffort: 'high' });
      await executeAgySessionInput(row);
      const tc = (await readEvents(tid)).find(e => e.kind === 'tool_call');
      expect(tc?.kind).toBe('tool_call');
      if (tc?.kind === 'tool_call') {
        expect(tc.call.summary.kind).toBe('read');
        expect(tc.call.summary.detail).toBe('<user>\\repo\\src\\main\\agy.ts');
        expect(tc.call.args.text).toContain('<user>\\\\repo\\\\src\\\\main\\\\agy.ts');
      }
    } finally {
      delete process.env.FAKE_AGY_TOOL_PATH;
    }

    // 4. Windows wirePrompt guard stays strictly <= 28,000 UTF-16 chars while keeping user request + freshest tail.
    const hugeHandoff = 'OLD_SECTION_' + 'x'.repeat(40_000) + 'FRESH_DIRECTIVE_TAIL';
    const userReq = 'Fix the failing build right now.';
    const winWire = clampAgyWirePrompt([hugeHandoff, 'BROKER_NOTE_KEEP'], userReq, 'win32');
    expect(winWire.length).toBeLessThanOrEqual(28_000);
    expect(winWire.endsWith(userReq)).toBe(true);
    expect(winWire).toContain('BROKER_NOTE_KEEP');
    expect(winWire).toContain('FRESH_DIRECTIVE_TAIL');
    expect(winWire).not.toContain('OLD_SECTION_');
    const posixWire = clampAgyWirePrompt([hugeHandoff], userReq, 'linux');
    expect(posixWire.length).toBeLessThanOrEqual(63_500);
    expect(posixWire).toContain('OLD_SECTION_');
  });

  it('omits --effort for orchestrator models, auto-retries future fixed-effort models without --effort, and keeps canonical user_message strictly before turn_start/assistant_message', async () => {
    const orchArgs = buildAgyArgs({
      prompt: 'hi',
      mode: 'auto',
      effort: 'xhigh',
      model: 'gemini-pro-orchestrator',
      conversationId: null,
      timeoutMs: 30_000
    });
    expect(orchArgs).not.toContain('--effort');
    expect(orchArgs).toContain('gemini-pro-orchestrator');

    // Orchestrator succeeds on attempt #1 without --effort.
    const tOrch = '95555555-1111-4111-8111-111111111111';
    const rOrch = await enqueueInput({ id: tOrch, sessionId: null, provider: 'agy', text: 'hello orch', mode: 'auto', dueAt: Date.now(), model: 'gemini-pro-orchestrator', reasoningEffort: 'xhigh' });
    await executeAgySessionInput(rOrch);
    const evOrch = await readEvents(tOrch);
    const uIdx = evOrch.findIndex(e => e.kind === 'user_message');
    const sIdx = evOrch.findIndex(e => e.kind === 'turn_start');
    const aIdx = evOrch.findIndex(e => e.kind === 'assistant_message' && e.final);
    expect(uIdx).toBeGreaterThanOrEqual(0);
    expect(sIdx).toBeGreaterThan(uIdx);
    expect(aIdx).toBeGreaterThan(sIdx);
    const uRow = evOrch[uIdx];
    expect(uRow?.kind === 'user_message' ? uRow.turnId : 'bad').toBeUndefined();
    expect(uRow?.kind === 'user_message' ? (uRow.origin ?? uRow.seq) : 999).toBeLessThan(evOrch[sIdx]!.seq);

    // Simulating async recordDeliveredInput upsert with same messageId keeps origin < turn_start.seq (no inversion!).
    const { upsertMessageEvent } = await import('../src/main/session/store.js');
    if (uRow?.kind === 'user_message') {
      await upsertMessageEvent(tOrch, {
        time: uRow.time,
        source: 'app',
        kind: 'user_message',
        messageId: uRow.messageId,
        inputId: tOrch,
        inputDelivery: 'confirmed',
        authoredText: 'hello orch',
        message: { text: 'hello orch', chars: 10, truncated: false }
      });
    }
    const afterUpsert = await readEvents(tOrch);
    const userRows = afterUpsert.filter(e => e.kind === 'user_message');
    expect(userRows).toHaveLength(1);
    const afterU = userRows[0]!;
    const afterS = afterUpsert.find(e => e.kind === 'turn_start')!;
    expect(afterU.origin ?? afterU.seq).toBeLessThan(afterS.seq);

    // Future unknown fixed-effort model auto-retries once without --effort and caches skip for next turn.
    const tFix = '96666666-1111-4111-8111-111111111111';
    const rFix = await enqueueInput({ id: tFix, sessionId: null, provider: 'agy', text: 'hello fixed', mode: 'auto', dueAt: Date.now(), model: 'custom-fixed-model', reasoningEffort: 'high' });
    await executeAgySessionInput(rFix);
    const evFix = await readEvents(tFix);
    expect(evFix.some(e => e.kind === 'chat_error')).toBe(false);
    const finFix = evFix.find(e => e.kind === 'assistant_message' && e.final);
    expect(finFix?.kind === 'assistant_message' ? finFix.message.text : '').toContain('AGY_REPLY model=custom-fixed-model');
  });
});
