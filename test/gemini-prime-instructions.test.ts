import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import { addProject, assignSessionProject } from '../src/main/projects.js';
import {
  geminiDualBrainVerifyDirective,
  geminiPrimeExecutionDirective,
  geminiPrimeCoreInstructions,
  geminiPrimeCoreTools
} from '../src/main/session/gemini-prime-instructions.js';
import { archiveToolOverflowDocument, recordedLongTextChunk } from '../src/main/session/input-history.js';
import { GEMINI_INLINE_AGENTS_MAX_CHARS, prepareSessionPrompt, prepareSkillFollowup } from '../src/main/session/prompt.js';
import { createSession, initSessionStore, resetSessionStoreForTests } from '../src/main/session/store.js';
import { CAPABILITIES, type Capabilities } from '../src/shared/types.js';
import { userPromptText } from '../src/shared/user-prompt.js';
import { makeTempDir, removeTempDir } from './helpers.js';

const caps = (enabled: readonly (keyof Capabilities)[]): Capabilities =>
  Object.fromEntries(CAPABILITIES.map(capability => [capability, enabled.includes(capability)])) as Capabilities;
const READ_ONLY = caps(['browse', 'search', 'read', 'metadata', 'screen']);
const FULL = caps([...CAPABILITIES]);
const coreLine = (text: string) => text.split('\n').find(line => line.startsWith('- core: '))!;

describe('geminiPrimeCoreInstructions', () => {
  it('lists only read-side tools in read-only mode and states the limits', () => {
    const text = geminiPrimeCoreInstructions({ capabilities: READ_ONLY, multiAgentEnabled: true });
    expect(coreLine(text)).toBe('- core: read, view_image, read_session_document, find, update_plan');
    for (const tool of ['apply_patch', 'exec_command', 'write_stdin', 'ask_user_to_run', 'agents', '- plugins:'])
      expect(text).not.toContain(tool);
    expect(text).toContain('This session cannot change files. It cannot run commands.');
    expect(text).toContain('- desktop:');
  });

  it('exposes write, command, spawn, desktop and plugins surfaces when all are enabled', () => {
    const text = geminiPrimeCoreInstructions({ capabilities: FULL, multiAgentEnabled: true, activePluginToolsCount: 3 });
    expect(coreLine(text)).toContain('- core: read, view_image, read_session_document, apply_patch, exec_command, write_stdin, ask_user_to_run, update_plan, agents');
    expect(coreLine(text)).toContain('agents action=spawn');
    // find exists only while command execution is off.
    expect(geminiPrimeCoreTools(FULL, true)).not.toContain('find');
    expect(text).toContain('- desktop:');
    expect(text).toContain('- plugins: 3 enabled plugin tools');
    expect(text).toContain('Prefer focused reads (2-4 files or explicit start_line/end_line)');
    expect(text).not.toContain('cannot change files');
    expect(text).not.toContain('cannot run commands');
    expect(text.length).toBeLessThan(1_800);

    const locked = geminiPrimeCoreInstructions({ capabilities: FULL, multiAgentEnabled: true, activePluginToolsCount: 3, projectLock: true });
    expect(locked).not.toContain('- desktop:');
    expect(locked).toContain('- core:');
    expect(locked).toContain('- plugins: 3 enabled plugin tools');
  });

  it('gates agents on multi-agent mode plus command, create and edit', () => {
    expect(geminiPrimeCoreTools(FULL, false)).not.toContain('agents');
    expect(geminiPrimeCoreTools(caps(['read', 'command', 'create']), true)).not.toContain('agents');
    expect(geminiPrimeCoreTools(caps(['read', 'command', 'create', 'edit']), true)).toContain('agents');
    expect(geminiPrimeCoreTools(caps(['edit']), false)).toEqual(['apply_patch', 'update_plan']);
    const single = geminiPrimeCoreInstructions({ capabilities: caps(['read']), multiAgentEnabled: false, activePluginToolsCount: 1 });
    expect(single).toContain('- plugins: 1 enabled plugin tool,');
    expect(single).not.toContain('- desktop:');
  });

  it('keeps the strict cos-mcp fence protocol', () => {
    const text = geminiPrimeCoreInstructions({ capabilities: READ_ONLY, multiAgentEnabled: false });
    expect(text).toContain('"cos_mcp":true');
    expect(text).toContain('```json\n{"cos_mcp":true,"surface":"core","name":"read"');
    expect(text).toContain('CLOSE the fence and END THIS TURN immediately');
    expect(text).toContain('cos-mcp-result arrives as a new user turn');
  });

  it('appends trimmed standing instructions and omits empty ones', () => {
    const plain = geminiPrimeCoreInstructions({ capabilities: FULL, multiAgentEnabled: true, standingInstructions: '   ' });
    expect(plain).not.toContain('# User standing instructions');
    const withStanding = geminiPrimeCoreInstructions({ capabilities: FULL, multiAgentEnabled: true, standingInstructions: '  Reply in Vietnamese.\n' });
    expect(withStanding.startsWith(plain)).toBe(true);
    expect(withStanding.endsWith('\n\n# User standing instructions for Core\nReply in Vietnamese.')).toBe(true);
    expect(geminiPrimeCoreInstructions({ capabilities: FULL, multiAgentEnabled: true, standingInstructions: null })).toBe(plain);
  });

  it('keeps R10 instructions byte-identical with Worker-first off', () => {
    const options = { capabilities: FULL, multiAgentEnabled: true, dualBrainVerify: true,
      defaultReviewerModel: 'gpt-6-2-thinking', defaultReviewerEffort: 'xhigh' };
    expect(geminiPrimeCoreInstructions({ ...options, workerFirst: false })).toBe(geminiPrimeCoreInstructions(options));
    expect(geminiPrimeExecutionDirective({ ...options, workerFirst: false }, true)).toBe(geminiDualBrainVerifyDirective(options));
  });

  it('reports Dual-only review pending when agents is not exposed, without suggesting a forbidden spawn', () => {
    const combinations = [
      ['edit'], ['move'], ['deleteFile'], ['create'], ['command'],
      ['read', 'edit'], ['read', 'command', 'create'], ['read', 'command', 'edit']
    ] as const;
    for (const enabled of combinations) {
      const options = { capabilities: caps(enabled), multiAgentEnabled: true, dualBrainVerify: true,
        workerFirst: false, defaultReviewerModel: 'gpt-6-thinking', defaultReviewerEffort: 'high' };
      expect(geminiPrimeCoreTools(options.capabilities, options.multiAgentEnabled), enabled.join(','))
        .not.toContain('agents');
      for (const directive of [geminiPrimeExecutionDirective(options), geminiPrimeExecutionDirective(options, true)]) {
        expect(directive, enabled.join(',')).toContain('# Dual-Brain Adversarial Verification');
        expect(directive).toContain('report it pending');
        expect(directive).toContain('cannot delegate');
        expect(directive).not.toContain('agents`');
        expect(directive).not.toContain('"action":"spawn"');
        expect(directive).not.toContain('model:');
      }
      const text = geminiPrimeCoreInstructions(options);
      expect(coreLine(text)).not.toContain('agents');
      expect(text).toContain('report it pending');
      expect(text).not.toContain('"action":"spawn"');
    }
    // Fully authorized Dual-only keeps its already reviewed directive and model defaults.
    const allowed = { capabilities: caps(['command', 'create', 'edit']), multiAgentEnabled: true,
      dualBrainVerify: true, workerFirst: false, defaultReviewerModel: 'gpt-6-thinking', defaultReviewerEffort: 'high' };
    expect(geminiPrimeExecutionDirective(allowed)).toBe(geminiDualBrainVerifyDirective(allowed));
    expect(geminiPrimeExecutionDirective(allowed, true)).toBe(geminiDualBrainVerifyDirective(allowed));
    expect(geminiPrimeExecutionDirective({ ...allowed, dualBrainVerify: false })).toBe('');
  });

  it('opts into bounded Worker-first with independent final-scope review and no additional tool authority', () => {
    const options = { capabilities: FULL, multiAgentEnabled: true, workerFirst: true, dualBrainVerify: true,
      defaultReviewerModel: 'gpt-6-2-thinking', defaultReviewerEffort: 'xhigh' };
    const text = geminiPrimeCoreInstructions(options);
    expect(coreLine(text)).toBe(coreLine(geminiPrimeCoreInstructions({ ...options, workerFirst: false })));
    expect(text).toContain('BEFORE reading the same bulk files');
    expect(text).toContain('Reuse an appropriate sleeping worker');
    expect(text).toContain('Use configured model/effort');
    expect(text).toContain('not a downgrade');
    expect(text).toContain('Do not poll with model messages');
    expect(text).toContain('A worker cannot self-certify');
    expect(text).toContain('exact final changes');
    expect(text).toContain('explicit stop, approval and scope boundaries');
    expect(text).toContain('never claim a build, test, runtime result or completion without evidence');
    expect(text).not.toContain('abuse|gpt');
    const short = geminiPrimeExecutionDirective(options, true);
    expect(short).toContain('Worker-first:');
    expect(short).toContain('never self-certify');
    expect(short.length).toBeLessThan(550);
    expect(geminiPrimeExecutionDirective({ ...options, dualBrainVerify: false })).not.toContain('Dual-Brain');
  });

  it('does not direct spawning when the effective agents tool is unavailable', () => {
    const readOnly = geminiPrimeCoreInstructions({ capabilities: READ_ONLY, multiAgentEnabled: true, workerFirst: true, dualBrainVerify: true });
    expect(readOnly).not.toContain('# Worker-first');
    expect(readOnly).not.toContain('agents');
    const partial = geminiPrimeCoreInstructions({ capabilities: caps(['read', 'edit']), multiAgentEnabled: true, workerFirst: true, dualBrainVerify: true });
    expect(partial).not.toContain('# Worker-first');
    expect(partial).toContain('report it pending');
    expect(geminiPrimeCoreInstructions({ capabilities: FULL, multiAgentEnabled: false, workerFirst: true })).not.toContain('# Worker-first');
  });

  it('builds a compact Dual-Brain Adversarial Verification directive matching strict agents schema', () => {
    const fallback = geminiDualBrainVerifyDirective();
    expect(fallback.length).toBeGreaterThanOrEqual(450);
    expect(fallback.length).toBeLessThanOrEqual(650);
    expect(fallback).toContain('# Dual-Brain Adversarial Verification');
    expect(fallback).toContain('{"action":"spawn","workers":[{"label":"Dual-Brain Reviewer","provider":"chatgpt","task":"..."}]}');
    expect(fallback).toContain('{"action":"message","messages":[{"to":"<id>","text":"..."}]}');
    expect(fallback).toContain('omit model/reasoning_effort so app defaults apply unless user overrides');
    expect(fallback).not.toContain('reviewer:true');
    expect(fallback).not.toContain('model:"gpt-6"');
    expect(fallback).toContain('git diff');
    expect(fallback).toContain('uncommitted diff summary');
    expect(fallback).toContain('pure Q&A may answer directly');
    expect(fallback).toContain("summarize both brains' verdict");

    // Verify inline JSON examples satisfy tools-core.ts .strict() key sets.
    const jsonSnippets = [...fallback.matchAll(/`(\{[^`]+\})`/g)].map(match => JSON.parse(match[1]!) as Record<string, unknown>);
    expect(jsonSnippets).toEqual([
      { action: 'spawn', workers: [{ label: 'Dual-Brain Reviewer', provider: 'chatgpt', task: '...' }] },
      { action: 'message', messages: [{ to: '<id>', text: '...' }] }
    ]);

    const blankDefaults = geminiDualBrainVerifyDirective({ defaultReviewerModel: '   ', defaultReviewerEffort: '' });
    expect(blankDefaults).toBe(fallback);

    const custom = geminiDualBrainVerifyDirective({ defaultReviewerModel: 'gpt-6-thinking', defaultReviewerEffort: 'high' });
    expect(custom.length).toBeGreaterThanOrEqual(450);
    expect(custom.length).toBeLessThanOrEqual(650);
    expect(custom).toContain('configured gpt-6-thinking/high applies unless user overrides');
    expect(custom).not.toContain('reviewer:true');
  });

  it('gates Dual-Brain directive on dualBrainVerify, multiAgentEnabled and write/create/exec capabilities', () => {
    for (const activeCap of ['edit', 'move', 'deleteFile', 'create', 'command'] as const) {
      const enabled = geminiPrimeCoreInstructions({
        capabilities: caps([activeCap]),
        multiAgentEnabled: true,
        dualBrainVerify: true
      });
      expect(enabled).toContain('# Dual-Brain Adversarial Verification');
    }

    const withStanding = geminiPrimeCoreInstructions({
      capabilities: FULL,
      multiAgentEnabled: true,
      dualBrainVerify: true,
      defaultReviewerModel: 'gpt-6-thinking',
      defaultReviewerEffort: 'high',
      standingInstructions: 'Keep commits atomic.'
    });
    expect(withStanding).toContain('configured gpt-6-thinking/high applies unless user overrides');
    expect(withStanding.indexOf('# Dual-Brain Adversarial Verification'))
      .toBeLessThan(withStanding.indexOf('# User standing instructions for Core'));
    expect(withStanding.endsWith('\n\n# User standing instructions for Core\nKeep commits atomic.')).toBe(true);

    // Omitted when dualBrainVerify is false/absent, multiAgentEnabled is false, or capabilities are read-only.
    expect(geminiPrimeCoreInstructions({ capabilities: FULL, multiAgentEnabled: true, dualBrainVerify: false }))
      .not.toContain('# Dual-Brain Adversarial Verification');
    expect(geminiPrimeCoreInstructions({ capabilities: FULL, multiAgentEnabled: true }))
      .not.toContain('# Dual-Brain Adversarial Verification');
    expect(geminiPrimeCoreInstructions({ capabilities: FULL, multiAgentEnabled: false, dualBrainVerify: true }))
      .not.toContain('# Dual-Brain Adversarial Verification');
    expect(geminiPrimeCoreInstructions({ capabilities: READ_ONLY, multiAgentEnabled: true, dualBrainVerify: true }))
      .not.toContain('# Dual-Brain Adversarial Verification');
  });

  it('includes a compact QuickJS tools.<name> snippet and forbids top-level return only when codeMode is enabled (LIVE-F4)', () => {
    const enabled = geminiPrimeCoreInstructions({ capabilities: READ_ONLY, multiAgentEnabled: false, codeMode: true });
    expect(enabled).toContain('"name":"exec"');
    expect(enabled).toContain('tools.read(');
    expect(enabled).toContain('tools.<name>(args)');
    expect(enabled).toContain('text(str)');
    expect(enabled).toContain('no `import` or top-level `return`');
    const disabled = geminiPrimeCoreInstructions({ capabilities: READ_ONLY, multiAgentEnabled: false, codeMode: false });
    expect(disabled).not.toContain('Code Mode (exec):');
  });

  it('embeds compact verified engineering discipline without jailbreak/cheat markers and preserves cos-mcp JSON-only turns', () => {
    const text = geminiPrimeCoreInstructions({ capabilities: FULL, multiAgentEnabled: true, activePluginToolsCount: 3 });
    expect(text).toContain('# Engineering discipline');
    expect(text).toContain('Ground truth:');
    expect(text).toContain('build != runtime');
    expect(text).toContain('edit surgically');
    expect(text).toContain('ONLY `cos_mcp` JSON');
    expect(text).toContain('files, build+exit, tests, runtime');
    expect(text.length).toBeLessThan(1_800);
    for (const forbidden of ['[abuse|gpt]', 'abuse|gpt', 'бро', 'aimbot', 'triggerbot']) {
      expect(text.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });
});

describe('Dual-Brain Verify prompt injection across openings and mid-session follow-ups', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await makeTempDir('gf-dual-brain-prompt-');
    initConfigPath(directory);
    initDurableStore(directory);
    initSessionStore(directory);
    const base = defaultConfig();
    const allCaps = Object.fromEntries(CAPABILITIES.map(key => [key, true])) as Capabilities;
    await saveConfig({
      ...base,
      readOnly: false,
      roots: [{ name: 'work', path: directory }],
      capabilities: allCaps,
      ui: { ...base.ui, dualBrainVerify: true },
      multiAgent: { ...base.multiAgent, enabled: true, defaultModel: 'gpt-6-thinking', defaultReasoning: 'high' }
    });
  });

  it('injects opt-in Prime playbook only into top-level Gemini Chat and human follow-ups', async () => {
    const base = defaultConfig();
    await saveConfig({ ...base, readOnly: false, capabilities: FULL,
      roots: [{ name: 'work', path: directory }],
      ui: { ...base.ui, geminiWorkerFirst: true, dualBrainVerify: true },
      multiAgent: { ...base.multiAgent, enabled: true, defaultModel: 'gpt-6-2-thinking', defaultReasoning: 'xhigh' } });
    const project = await addProject(directory);
    const prime = await createSession({ title: 'Prime', provider: 'gemini', conversationId: 'g2-prime' });
    await assignSessionProject(prime.id, project.id);
    const authored = 'Đọc file 🐢\nGiữ nguyên [[COS_CONTEXT:3]] literal.';
    const scope = { provider: 'gemini' as const, sessionId: prime.id };
    const opening = await prepareSessionPrompt(authored, scope);
    expect(opening).toContain('# GemForge Prime playbook');
    expect(userPromptText(opening)).toBe(authored);
    const followup = await prepareSkillFollowup(authored, authored, undefined, scope);
    expect(followup).toContain('Worker-first:');
    expect(userPromptText(followup)).toBe(authored);
    expect(await prepareSkillFollowup(authored, authored, undefined, { ...scope, authoredSource: 'none' })).toBe(authored);
    expect(await prepareSessionPrompt(authored, { ...scope, geminiChatMode: 'task' })).toBe(authored);
    expect(await prepareSessionPrompt(authored, { provider: 'chatgpt', projectId: project.id })).not.toContain('# GemForge Prime playbook');
    expect(await prepareSessionPrompt(authored, { provider: 'gemini', projectId: project.id, subAgent: true, geminiWorker: true })).not.toContain('# GemForge Prime playbook');
  });

  it('reports incomplete Dual-only permissions as pending in real Gemini Prime openings and follow-ups', async () => {
    const base = defaultConfig();
    await saveConfig({ ...base, readOnly: false, capabilities: caps(['read', 'edit']),
      roots: [{ name: 'work', path: directory }],
      ui: { ...base.ui, dualBrainVerify: true, geminiWorkerFirst: false },
      multiAgent: { ...base.multiAgent, enabled: true, defaultModel: 'gpt-6-thinking', defaultReasoning: 'high' } });
    const project = await addProject(directory);
    const authored = 'Review the app security checks without changing my model.';
    const scope = { provider: 'gemini' as const, projectId: project.id };
    const opening = await prepareSessionPrompt(authored, scope);
    const followup = await prepareSkillFollowup(authored, authored, undefined, scope);
    for (const prompt of [opening, followup]) {
      expect(prompt).toContain('# Dual-Brain Adversarial Verification');
      expect(prompt).toContain('report it pending');
      expect(prompt).not.toContain('"action":"spawn"');
      expect(userPromptText(prompt)).toBe(authored);
    }
    expect(coreLine(opening)).not.toContain('agents');
  });

  afterEach(async () => {
    resetSessionStoreForTests();
    resetDurableForTests();
    await removeTempDir(directory);
  });

  it('caps inlined AGENTS.md on Gemini Prime openings while keeping full AGENTS.md on ChatGPT openings', async () => {
    const longAgents = Array.from({ length: 160 }, (_, idx) => `Rule ${idx + 1}: Keep every scene consistent across EP01 shots.`).join('\n');
    expect(longAgents.length).toBeGreaterThan(8_000);
    await fs.writeFile(path.join(directory, 'AGENTS.md'), longAgents, 'utf8');
    const project = await addProject(directory);

    const geminiPrompt = await prepareSessionPrompt('Make EP01 score 85+', { projectId: project.id, provider: 'gemini' });
    expect(geminiPrompt).toContain('Rule 1: Keep every scene consistent');
    expect(geminiPrompt).toContain('Read AGENTS.md yourself for the remaining instructions.');
    expect(geminiPrompt).not.toContain('Rule 160:');
    const instructionsSection = geminiPrompt.split('<INSTRUCTIONS>\n')[1]?.split('\n</INSTRUCTIONS>')[0] ?? '';
    expect(instructionsSection.length).toBeLessThanOrEqual(GEMINI_INLINE_AGENTS_MAX_CHARS + 120);

    const chatgptPrompt = await prepareSessionPrompt('Make EP01 score 85+', { projectId: project.id, provider: 'chatgpt' });
    expect(chatgptPrompt).toContain('Rule 160: Keep every scene consistent');
  });

  it('archives large Prime tool outputs per session and reads exact lossless chunks via recordedLongTextChunk', async () => {
    const primeA = await createSession({ title: 'Prime A', provider: 'gemini', conversationId: 'gem-prime-a' });
    const primeB = await createSession({ title: 'Prime B', provider: 'gemini', conversationId: 'gem-prime-b' });
    const payload = 'Line-A\n'.repeat(1800) + '🚀'.repeat(40) + 'Tail-END';
    const archived = await archiveToolOverflowDocument(primeA.id, payload);
    expect(archived).not.toBeNull();
    expect(archived!.totalChars).toBe(payload.length);

    // Cross-session read must be refused.
    expect(await recordedLongTextChunk(primeB.id, archived!.attachmentId, 0)).toBeNull();

    // Sequential paged reading reconstructs the exact original string without splitting surrogate pairs.
    let reconstructed = '';
    let offset: number | null = 0;
    let chunks = 0;
    while (offset !== null) {
      const chunk = await recordedLongTextChunk(primeA.id, archived!.attachmentId, offset);
      expect(chunk).not.toBeNull();
      reconstructed += chunk!.text;
      offset = chunk!.nextOffset;
      chunks++;
    }
    expect(chunks).toBeGreaterThan(2);
    expect(reconstructed).toBe(payload);
  });

  it('injects Dual-Brain directive in prepareSessionPrompt for top-level Gemini chat openings only and strips cleanly via userPromptText', async () => {
    const project = await addProject(directory);
    const authored = 'Refactor src/main/bridge.ts and verify no race conditions';

    const geminiChat = await prepareSessionPrompt(authored, { projectId: project.id, provider: 'gemini' });
    expect(geminiChat).toMatch(/^\[\[GF_CONTEXT:\d+\]\]\n/);
    expect(geminiChat).toContain('# Gemini Prime in GemForge');
    expect(geminiChat).toContain('# Dual-Brain Adversarial Verification');
    expect(geminiChat).toContain('configured gpt-6-thinking/high applies unless user overrides');
    expect(userPromptText(geminiChat)).toBe(authored);
    expect(userPromptText(geminiChat.replace(/\n+/g, ' '))).toBeNull();
    expect(userPromptText(geminiChat.replace(/\n+/g, ' '), geminiChat)).toBe(authored);

    // Explicit 'chat' mode behaves identically.
    const explicitChat = await prepareSessionPrompt(authored, {
      projectId: project.id,
      provider: 'gemini',
      geminiChatMode: 'chat'
    });
    expect(explicitChat).toContain('# Dual-Brain Adversarial Verification');
    expect(userPromptText(explicitChat)).toBe(authored);

    // Excluded for Gemini 'task' mode, ChatGPT openings, and Gemini workers.
    const taskTurn = await prepareSessionPrompt(authored, {
      projectId: project.id,
      provider: 'gemini',
      geminiChatMode: 'task'
    });
    expect(taskTurn).toBe(authored);
    expect(taskTurn).not.toContain('# Dual-Brain Adversarial Verification');

    // Top-level ChatGPT Prime receives symmetric Dual-Brain directive targeting a Gemini reviewer worker.
    const chatgptTurn = await prepareSessionPrompt(authored, { projectId: project.id, provider: 'chatgpt' });
    expect(chatgptTurn).toContain('# Dual-Brain Adversarial Verification');
    expect(chatgptTurn).toContain('"provider":"gemini"');
    expect(userPromptText(chatgptTurn)).toBe(authored);

    // ChatGPT and Gemini sub-agent workers remain strictly excluded.
    const chatgptWorker = await prepareSessionPrompt(authored, {
      projectId: project.id,
      provider: 'chatgpt',
      subAgent: true
    });
    expect(chatgptWorker).not.toContain('# Dual-Brain Adversarial Verification');

    const geminiWorker = await prepareSessionPrompt(authored, {
      projectId: project.id,
      provider: 'gemini',
      subAgent: true,
      geminiWorker: true
    });
    expect(geminiWorker).not.toContain('# Dual-Brain Adversarial Verification');
  });

  it('injects Dual-Brain directive mid-session in prepareSkillFollowup when toggled ON and excludes task, ChatGPT, workers, and read-only', async () => {
    const project = await addProject(directory);
    const primeSession = await createSession({ title: 'Prime', provider: 'gemini', conversationId: 'gem-prime-1' });
    await assignSessionProject(primeSession.id, project.id);
    const workerSession = await createSession({
      title: 'Worker',
      provider: 'gemini',
      origin: { kind: 'worker', fromSessionId: primeSession.id, agentId: 'worker-1', task: 'Audit diff' }
    });
    const authored = 'Now update config validation\nand add regression tests.';

    // Mid-session follow-up on top-level Gemini Prime in chat mode injects invisibly inside [[COS_CONTEXT:...]].
    const followup = await prepareSkillFollowup(authored, authored, undefined, {
      sessionId: primeSession.id,
      provider: 'gemini',
      geminiChatMode: 'chat'
    });
    expect(followup).toMatch(/^\[\[GF_CONTEXT:\d+\]\]\n/);
    expect(followup).toContain('# Dual-Brain Adversarial Verification');
    expect(followup).toContain('configured gpt-6-thinking/high applies unless user overrides');
    expect(followup).not.toContain('# Gemini Prime in GemForge');
    expect(userPromptText(followup)).toBe(authored);
    // Also strips cleanly after Gemini Web's <user-query> newline-collapse readback.
    expect(userPromptText(followup.replace(/\n+/g, ' '))).toBeNull();
    expect(userPromptText(followup.replace(/\n+/g, ' '), followup)).toBe(authored);

    // Automated follow-ups (recovery, afterStop, scheduled, finishOwner, rotation/decision purpose, continuedFrom, authoredSource='none') skip injection.
    for (const automatedScope of [
      { sessionId: primeSession.id, provider: 'gemini' as const, recovery: { questionId: 'q1' } },
      { sessionId: primeSession.id, provider: 'gemini' as const, afterStop: true },
      { sessionId: primeSession.id, provider: 'gemini' as const, scheduled: { scheduleId: 's1', dueAt: 1, late: false } },
      { sessionId: primeSession.id, provider: 'gemini' as const, finishOwner: { turnId: 't1', periodic: false } },
      { sessionId: primeSession.id, provider: 'gemini' as const, purpose: 'rotation' as const },
      { sessionId: primeSession.id, provider: 'gemini' as const, purpose: 'decision' as const },
      { sessionId: primeSession.id, provider: 'gemini' as const, continuedFrom: 'recovery' as const },
      { sessionId: primeSession.id, provider: 'gemini' as const, authoredSource: 'none' as const }
    ]) {
      expect(await prepareSkillFollowup(authored, authored, undefined, automatedScope)).toBe(authored);
    }

    // Combines cleanly with projectNote when a chat was moved into a project.
    const withProjectNote = await prepareSkillFollowup(authored, authored, undefined, {
      sessionId: primeSession.id,
      provider: 'gemini'
    }, true);
    expect(withProjectNote).toContain('# Dual-Brain Adversarial Verification');
    expect(withProjectNote).toContain('Selected project directory: /work');
    expect(userPromptText(withProjectNote)).toBe(authored);

    // Excluded for Gemini 'task' mode.
    const taskFollowup = await prepareSkillFollowup('Cloud task\r\nline two', 'Cloud task\r\nline two', undefined, {
      sessionId: primeSession.id,
      provider: 'gemini',
      geminiChatMode: 'task'
    });
    expect(taskFollowup).toBe('Cloud task\nline two');
    expect(taskFollowup).not.toMatch(/(?:COS|GF)_CONTEXT/);

    // Included symmetrically for top-level ChatGPT human follow-ups (targets Gemini reviewer), excluded for ChatGPT workers and AGY.
    const chatgptFollowup = await prepareSkillFollowup(authored, authored, undefined, { provider: 'chatgpt' });
    expect(chatgptFollowup).toContain('# Dual-Brain Adversarial Verification');
    expect(chatgptFollowup).toContain('"provider":"gemini"');
    expect(userPromptText(chatgptFollowup)).toBe(authored);
    expect(await prepareSkillFollowup(authored, authored, undefined, { provider: 'chatgpt', subAgent: true })).toBe(authored);
    expect(await prepareSkillFollowup(authored, authored, undefined, { provider: 'agy' })).toBe(authored);

    // Excluded for Gemini workers (both explicit flags and worker-origin session entries) and helpers.
    expect(await prepareSkillFollowup(authored, authored, undefined, {
      provider: 'gemini',
      subAgent: true,
      geminiWorker: true
    })).toBe(authored);
    expect(await prepareSkillFollowup(authored, authored, undefined, {
      sessionId: workerSession.id,
      provider: 'gemini'
    })).toBe(authored);
    expect(await prepareSkillFollowup(authored, authored, undefined, {
      provider: 'gemini',
      decisionSourceSessionId: primeSession.id
    })).toBe(authored);

    // Toggling Dual-Brain OFF mid-session stops injecting the directive immediately.
    const current = defaultConfig();
    const allCaps = Object.fromEntries(CAPABILITIES.map(key => [key, true])) as Capabilities;
    await saveConfig({
      ...current,
      readOnly: false,
      roots: [{ name: 'work', path: directory }],
      capabilities: allCaps,
      ui: { ...current.ui, dualBrainVerify: false },
      multiAgent: { ...current.multiAgent, enabled: true }
    });
    expect(await prepareSkillFollowup(authored, authored, undefined, {
      sessionId: primeSession.id,
      provider: 'gemini'
    })).toBe(authored);

    // Read-only mode or multiAgent disabled also suppresses mid-session injection even when dualBrainVerify is true.
    await saveConfig({
      ...current,
      readOnly: true,
      roots: [{ name: 'work', path: directory }],
      capabilities: allCaps,
      ui: { ...current.ui, dualBrainVerify: true },
      multiAgent: { ...current.multiAgent, enabled: true }
    });
    expect(await prepareSkillFollowup(authored, authored, undefined, {
      sessionId: primeSession.id,
      provider: 'gemini'
    })).toBe(authored);

    await saveConfig({
      ...current,
      readOnly: false,
      roots: [{ name: 'work', path: directory }],
      capabilities: allCaps,
      ui: { ...current.ui, dualBrainVerify: true },
      multiAgent: { ...current.multiAgent, enabled: false }
    });
    expect(await prepareSkillFollowup(authored, authored, undefined, {
      sessionId: primeSession.id,
      provider: 'gemini'
    })).toBe(authored);
  });
});
