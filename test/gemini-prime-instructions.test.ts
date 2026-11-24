import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import { addProject, assignSessionProject } from '../src/main/projects.js';
import {
  geminiDualBrainVerifyDirective,
  geminiPrimeCoreInstructions,
  geminiPrimeCoreTools
} from '../src/main/session/gemini-prime-instructions.js';
import { prepareSessionPrompt, prepareSkillFollowup } from '../src/main/session/prompt.js';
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
    expect(coreLine(text)).toBe('- core: read, view_image, find, update_plan');
    for (const tool of ['apply_patch', 'exec_command', 'write_stdin', 'ask_user_to_run', 'agents', '- plugins:'])
      expect(text).not.toContain(tool);
    expect(text).toContain('This session cannot change files. It cannot run commands.');
    expect(text).toContain('- desktop:');
  });

  it('exposes write, command, spawn, desktop and plugins surfaces when all are enabled', () => {
    const text = geminiPrimeCoreInstructions({ capabilities: FULL, multiAgentEnabled: true, activePluginToolsCount: 3 });
    expect(coreLine(text)).toContain('- core: read, view_image, apply_patch, exec_command, write_stdin, ask_user_to_run, update_plan, agents');
    expect(coreLine(text)).toContain('agents action=spawn');
    // find exists only while command execution is off.
    expect(geminiPrimeCoreTools(FULL, true)).not.toContain('find');
    expect(text).toContain('- desktop:');
    expect(text).toContain('- plugins: 3 enabled plugin tools');
    expect(text).not.toContain('cannot change files');
    expect(text).not.toContain('cannot run commands');
    expect(text.length).toBeLessThan(1_800);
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

  afterEach(async () => {
    resetSessionStoreForTests();
    resetDurableForTests();
    await removeTempDir(directory);
  });

  it('injects Dual-Brain directive in prepareSessionPrompt for top-level Gemini chat openings only and strips cleanly via userPromptText', async () => {
    const project = await addProject(directory);
    const authored = 'Refactor src/main/bridge.ts and verify no race conditions';

    const geminiChat = await prepareSessionPrompt(authored, { projectId: project.id, provider: 'gemini' });
    expect(geminiChat).toMatch(/^\[\[COS_CONTEXT:\d+\]\]\n/);
    expect(geminiChat).toContain('# Gemini Prime in GemForge');
    expect(geminiChat).toContain('# Dual-Brain Adversarial Verification');
    expect(geminiChat).toContain('configured gpt-6-thinking/high applies unless user overrides');
    expect(userPromptText(geminiChat)).toBe(authored);
    expect(userPromptText(geminiChat.replace(/\n+/g, ' '))).toBe(authored);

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

    const chatgptTurn = await prepareSessionPrompt(authored, { projectId: project.id, provider: 'chatgpt' });
    expect(chatgptTurn).not.toContain('# Dual-Brain Adversarial Verification');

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
    expect(followup).toMatch(/^\[\[COS_CONTEXT:\d+\]\]\n/);
    expect(followup).toContain('# Dual-Brain Adversarial Verification');
    expect(followup).toContain('configured gpt-6-thinking/high applies unless user overrides');
    expect(followup).not.toContain('# Gemini Prime in GemForge');
    expect(userPromptText(followup)).toBe(authored);
    // Also strips cleanly after Gemini Web's <user-query> newline-collapse readback.
    expect(userPromptText(followup.replace(/\n+/g, ' '))).toBe(authored.replace(/\n+/g, ' '));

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
    expect(taskFollowup).not.toContain('COS_CONTEXT');

    // Excluded for ChatGPT and omitted-provider follow-ups.
    expect(await prepareSkillFollowup(authored, authored, undefined, { provider: 'chatgpt' })).toBe(authored);
    expect(await prepareSkillFollowup(authored, authored, undefined, {})).toBe(authored);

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
