import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import { initProjectMemoryPath, formatProjectMemoryPrompt, writeProjectMemory } from '../src/main/project-memory.js';
import { addProject, assignSessionProject } from '../src/main/projects.js';
import { geminiPrimeCoreInstructions, geminiPrimeCoreTools } from '../src/main/session/gemini-prime-instructions.js';
import { fitSessionPrompt, PROJECT_LOCK_PROMPT_NOTE, prepareSessionPrompt, prepareSkillFollowup } from '../src/main/session/prompt.js';
import { buildSessionShiftBriefing, formatShiftBriefingMarkdown } from '../src/main/session/shift-briefing.js';
import {
  appendEvent,
  completeProcessCall,
  createSession,
  initSessionStore,
  rebindSession,
  recordProcessCall,
  resetSessionStoreForTests,
  saveHandoff,
  writeAsset
} from '../src/main/session/store.js';
import type { StoredText, ToolCallRecord } from '../src/shared/session.js';
import { CAPABILITIES, type Capabilities } from '../src/shared/types.js';
import { userPromptText } from '../src/shared/user-prompt.js';
import { makeTempDir, removeTempDir } from './helpers.js';

const stored = (text: string): StoredText => ({ text, truncated: false, chars: text.length });

function makeToolCall(overrides: Partial<ToolCallRecord> & Pick<ToolCallRecord, 'tool'>): ToolCallRecord {
  return {
    callId: overrides.callId ?? randomUUID(),
    tool: overrides.tool,
    attribution: overrides.attribution ?? 'request_id',
    requestId: overrides.requestId ?? 'req-1',
    conversationId: overrides.conversationId ?? 'conv-1',
    attributionMethod: overrides.attributionMethod ?? 'request_id',
    args: overrides.args ?? stored('{}'),
    result: overrides.result ?? stored('ok'),
    outcome: overrides.outcome ?? 'ok',
    durationMs: overrides.durationMs ?? 120,
    summary: overrides.summary ?? {
      kind: 'other',
      tone: 'neutral',
      title: `Ran ${overrides.tool}`
    },
    ...(overrides.changes ? { changes: overrides.changes } : {}),
    ...(overrides.process ? { process: overrides.process } : {})
  };
}

describe('Morning Shift Briefing & Project Memory / Lock prompt integration', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await makeTempDir('gf-shift-briefing-');
    initConfigPath(directory);
    initDurableStore(directory);
    initSessionStore(directory);
    initProjectMemoryPath(directory);
    await saveConfig({ ...defaultConfig(), roots: [{ name: 'work', path: directory }] });
  });

  afterEach(async () => {
    initProjectMemoryPath(null);
    resetSessionStoreForTests();
    resetDurableForTests();
    await removeTempDir(directory);
  });

  it('returns null for missing or malformed session ids', async () => {
    expect(await buildSessionShiftBriefing('')).toBeNull();
    expect(await buildSessionShiftBriefing('../escape')).toBeNull();
    expect(await buildSessionShiftBriefing('2026-11-24-missing01')).toBeNull();
  });

  it('aggregates multi-turn durations, handoffs across rebind, deduped files, memoriesUpdated, benign vs failed commands, workers, and errors', async () => {
    const session = await createSession({
      title: 'Overnight Refactor',
      provider: 'gemini',
      conversationId: 'gem-chat-a'
    });
    const t0 = session.startedAt + 1_000;

    // Turn 1: 30s active duration (t0 -> t0 + 30_000), completed.
    await appendEvent(session.id, {
      time: t0,
      source: 'extension',
      kind: 'turn_start',
      turnId: 'turn-1'
    });

    // Spawn 2 workers.
    await appendEvent(session.id, {
      time: t0 + 2_000,
      source: 'mcp',
      kind: 'tool_call',
      turnId: 'turn-1',
      call: makeToolCall({
        tool: 'agents',
        conversationId: 'gem-chat-a',
        args: stored(JSON.stringify({
          action: 'spawn',
          workers: [
            { label: 'Backend', provider: 'chatgpt', task: 'Fix store' },
            { label: 'Verifier', provider: 'gemini', task: 'Audit' }
          ]
        })),
        summary: { kind: 'agent', tone: 'good', title: 'Created 2 worker agents' }
      })
    });

    // Passing command (older ok).
    await appendEvent(session.id, {
      time: t0 + 5_000,
      source: 'mcp',
      kind: 'tool_call',
      turnId: 'turn-1',
      call: makeToolCall({
        tool: 'exec_command',
        conversationId: 'gem-chat-a',
        args: stored(JSON.stringify({ cmd: 'git status --short' })),
        result: stored('Process exited with code 0\n'),
        outcome: 'ok',
        durationMs: 180,
        summary: { kind: 'run', tone: 'good', title: 'Ran git status --short', metric: '✓ 180ms' }
      })
    });

    // Benign non-zero exit (rg exit 1 with no matches): must NOT count as failedToolCalls or failed command!
    await appendEvent(session.id, {
      time: t0 + 7_000,
      source: 'mcp',
      kind: 'tool_call',
      turnId: 'turn-1',
      call: makeToolCall({
        tool: 'exec_command',
        conversationId: 'gem-chat-a',
        args: stored(JSON.stringify({ cmd: 'rg -n "TODO_NONEXISTENT" src' })),
        result: stored('Process exited with code 1\n'),
        outcome: 'process_exit_nonzero',
        durationMs: 95,
        process: { sessionId: '1001', exitCode: 1, durationMs: 95, benignExit: true },
        summary: { kind: 'run', tone: 'good', title: 'Ran rg -n "TODO_NONEXISTENT" src', metric: '✓ 95ms' }
      })
    });

    // File creations & edits + /memory/MEMORY.md update in one patch.
    await appendEvent(session.id, {
      time: t0 + 10_000,
      source: 'mcp',
      kind: 'tool_call',
      turnId: 'turn-1',
      call: makeToolCall({
        tool: 'apply_patch',
        conversationId: 'gem-chat-a',
        args: stored(JSON.stringify({
          patch: [
            '*** Begin Patch',
            '*** Add File: /work/src/new-feature.ts',
            '+export const x = 1;',
            '*** Update File: /work/src/legacy.ts',
            '-old',
            '+new',
            '*** Add File: /memory/MEMORY.md',
            '+- Always use PowerShell 5.1 syntax.',
            '*** End Patch'
          ].join('\n')
        })),
        outcome: 'ok',
        changes: [
          { path: '/work/src/new-feature.ts', added: 12, removed: 0, approximate: false },
          { path: '/work/src/legacy.ts', added: 4, removed: 2, approximate: false },
          { path: '/memory/MEMORY.md', added: 1, removed: 0, approximate: false }
        ],
        summary: { kind: 'edit', tone: 'good', title: 'Edited 3 files', metric: '+17 −2' }
      })
    });

    // Rejected patch must be ignored in files & memoriesUpdated, but counted in failedToolCalls.
    await appendEvent(session.id, {
      time: t0 + 15_000,
      source: 'mcp',
      kind: 'tool_call',
      turnId: 'turn-1',
      call: makeToolCall({
        tool: 'apply_patch',
        conversationId: 'gem-chat-a',
        args: stored(JSON.stringify({ patch: '*** Begin Patch\n*** Update File: /work/src/nope.ts\n*** End Patch' })),
        outcome: 'tool_rejected',
        summary: { kind: 'edit', tone: 'warn', title: 'Patch didn’t match', metric: 'not applied' }
      })
    });

    await appendEvent(session.id, {
      time: t0 + 30_000,
      source: 'extension',
      kind: 'turn_end',
      turnId: 'turn-1',
      outcome: 'completed'
    });

    // Quota failover handoff + rebind to gem-chat-b (10s idle gap between t0+30s and t0+40s is NOT active time).
    await saveHandoff({
      version: 1,
      id: 'handoff-quota-01',
      sessionId: session.id,
      createdAt: t0 + 35_000,
      text: 'Continuation brief',
      sourceEvents: 7,
      sourceTokens: 1_450,
      notes: ['Gemini quota failover from Pro 1 to Pro 2'],
      provenance: {
        sourceConversationId: 'gem-chat-a',
        sourceGeneration: 1,
        sourceTurnId: 'turn-1',
        continuationId: 'A'.repeat(43)
      }
    });
    await appendEvent(session.id, {
      time: t0 + 35_000,
      source: 'app',
      kind: 'handoff',
      handoffId: 'handoff-quota-01',
      chars: 5_800,
      reason: 'gemini_quota_failover'
    });
    expect(await rebindSession(session.id, 'gem-chat-a', 'gem-chat-b', 'handoff-quota-01')).toBe(true);

    // Turn 2 on replacement account: 45s active duration (t0 + 40_000 -> t0 + 85_000), failed.
    // Also includes an overlapping reload duplicate start at t0 + 50_000 that must NOT double-count!
    await appendEvent(session.id, {
      time: t0 + 40_000,
      source: 'extension',
      kind: 'turn_start',
      turnId: 'turn-2'
    });
    await appendEvent(session.id, {
      time: t0 + 50_000,
      source: 'extension',
      kind: 'turn_start',
      turnId: 'turn-2-reload'
    });

    // Failed command (exit 2) + secret redaction check.
    await appendEvent(session.id, {
      time: t0 + 55_000,
      source: 'mcp',
      kind: 'tool_call',
      turnId: 'turn-2',
      call: makeToolCall({
        tool: 'exec_command',
        conversationId: 'gem-chat-b',
        args: stored(JSON.stringify({ cmd: 'npm test -- --token sk-proj-abcdefghijklmnopqrstuvwxyz123456' })),
        result: stored('Process exited with code 2\nFAIL'),
        outcome: 'process_exit_nonzero',
        durationMs: 4_200,
        summary: { kind: 'run', tone: 'bad', title: 'Command failed npm test', metric: '✕ exit 2' }
      })
    });

    // Timed-out command.
    await appendEvent(session.id, {
      time: t0 + 65_000,
      source: 'mcp',
      kind: 'tool_call',
      turnId: 'turn-2',
      call: makeToolCall({
        tool: 'exec_command',
        conversationId: 'gem-chat-b',
        args: stored(JSON.stringify({ cmd: 'node scripts/hang.mjs' })),
        result: stored('Command timed out after 30s'),
        outcome: 'tool_internal_error',
        durationMs: 30_000,
        summary: { kind: 'run', tone: 'bad', title: 'Command failed node scripts/hang.mjs', metric: '✕ timed out' }
      })
    });

    await appendEvent(session.id, {
      time: t0 + 70_000,
      source: 'extension',
      kind: 'chat_error',
      message: stored('Gemini account hit usage limit')
    });
    // Duplicate error text should deduplicate.
    await appendEvent(session.id, {
      time: t0 + 72_000,
      source: 'extension',
      kind: 'chat_error',
      message: stored('Gemini account hit usage limit')
    });
    await appendEvent(session.id, {
      time: t0 + 75_000,
      source: 'extension',
      kind: 'chat_error',
      message: stored('Network stream interrupted')
    });

    await appendEvent(session.id, {
      time: t0 + 80_000,
      source: 'extension',
      kind: 'turn_end',
      turnId: 'turn-2-reload',
      outcome: 'stalled'
    });
    await appendEvent(session.id, {
      time: t0 + 85_000,
      source: 'extension',
      kind: 'turn_end',
      turnId: 'turn-2',
      outcome: 'failed'
    });

    // Turn 3: 20s active duration (t0 + 100_000 -> t0 + 120_000), completed.
    await appendEvent(session.id, {
      time: t0 + 100_000,
      source: 'extension',
      kind: 'turn_start',
      turnId: 'turn-3'
    });

    // Worker-3 reports back via agent_message -> distinct workers seen becomes 3 (worker-1..3 or spawn+message).
    await appendEvent(session.id, {
      time: t0 + 102_000,
      source: 'mcp',
      kind: 'agent_message',
      messageId: 'msg-w1',
      from: 'worker-1',
      to: 'prime',
      delivery: 'delivered',
      message: stored('Store verified')
    });
    await appendEvent(session.id, {
      time: t0 + 103_000,
      source: 'mcp',
      kind: 'agent_message',
      messageId: 'msg-w2',
      from: 'worker-2',
      to: 'prime',
      delivery: 'delivered',
      message: stored('Audit verified')
    });
    await appendEvent(session.id, {
      time: t0 + 104_000,
      source: 'mcp',
      kind: 'agent_message',
      messageId: 'msg-w3',
      from: 'worker-3',
      to: 'prime',
      delivery: 'delivered',
      message: stored('Extra check complete')
    });

    // Second edit to /work/src/new-feature.ts (stays 'created'), delete /work/src/legacy.ts (becomes 'deleted'),
    // edit /work/src/existing.ts ('edited'), and second update to /memory/MEMORY.md.
    await appendEvent(session.id, {
      time: t0 + 108_000,
      source: 'mcp',
      kind: 'tool_call',
      turnId: 'turn-3',
      call: makeToolCall({
        tool: 'apply_patch',
        conversationId: 'gem-chat-b',
        args: stored(JSON.stringify({
          patch: [
            '*** Begin Patch',
            '*** Update File: /work/src/new-feature.ts',
            '+export const y = 2;',
            '*** Delete File: /work/src/legacy.ts',
            '-new',
            '*** Update File: /work/src/existing.ts',
            '+patched',
            '*** Update File: /memory/MEMORY.md',
            '+- Run vitest before commit.',
            '*** End Patch'
          ].join('\n')
        })),
        outcome: 'ok',
        changes: [
          { path: '/work/src/new-feature.ts', added: 5, removed: 1, approximate: false },
          { path: '/work/src/legacy.ts', added: 0, removed: 10, approximate: false },
          { path: '/work/src/existing.ts', added: 3, removed: 1, approximate: false },
          { path: '/memory/MEMORY.md', added: 1, removed: 0, approximate: false }
        ],
        summary: { kind: 'edit', tone: 'good', title: 'Edited 4 files' }
      })
    });

    // Background process that started ok and later exited with code 3 via completeProcessCall.
    const bgCallId = randomUUID();
    await recordProcessCall(session.id, {
      time: t0 + 110_000,
      source: 'mcp',
      kind: 'tool_call',
      turnId: 'turn-3',
      call: makeToolCall({
        callId: bgCallId,
        tool: 'exec_command',
        conversationId: 'gem-chat-b',
        args: stored(JSON.stringify({ cmd: 'node scripts/bg-check.mjs' })),
        outcome: 'ok',
        durationMs: 250,
        process: { sessionId: '2002' },
        summary: { kind: 'run', tone: 'neutral', title: 'Started node scripts/bg-check.mjs', metric: 'started' }
      })
    });
    await completeProcessCall(session.id, bgCallId, {
      completedAt: t0 + 114_000,
      durationMs: 4_000,
      exitCode: 3,
      benignExit: false
    });

    // Final passing test command (newest ok).
    await appendEvent(session.id, {
      time: t0 + 116_000,
      source: 'mcp',
      kind: 'tool_call',
      turnId: 'turn-3',
      call: makeToolCall({
        tool: 'exec_command',
        conversationId: 'gem-chat-b',
        args: stored(JSON.stringify({ cmds: ['npm run typecheck', 'npx vitest run'] })),
        result: stored('Process exited with code 0\nAll passed'),
        outcome: 'ok',
        durationMs: 2_500,
        summary: { kind: 'run', tone: 'good', title: 'Ran 2 commands', metric: '✓ 2.5s' }
      })
    });

    await appendEvent(session.id, {
      time: t0 + 120_000,
      source: 'extension',
      kind: 'turn_end',
      turnId: 'turn-3',
      outcome: 'completed'
    });

    const briefing = await buildSessionShiftBriefing(session.id);
    expect(briefing).not.toBeNull();
    expect(briefing!.sessionId).toBe(session.id);
    expect(briefing!.startedAt).toBe(session.startedAt);
    expect(briefing!.updatedAt).toBe(t0 + 120_000);
    // 30_000 + 45_000 (merged turn-2 & turn-2-reload) + 20_000 = 95_000ms
    expect(briefing!.activeDurationMs).toBe(95_000);

    // turn-1 (completed), turn-2 (failed), turn-2-reload (stalled), turn-3 (completed)
    expect(briefing!.turnCount).toBe(4);
    expect(briefing!.completedTurns).toBe(2);
    expect(briefing!.failedTurns).toBe(2);

    // 10 tool_call records total (1 agents + 3 apply_patch + 6 exec_command);
    // failed = rejected patch + exit 2 + timeout + bg exit 3 = 4 (rg benign exit is NOT failed!).
    expect(briefing!.toolCallCount).toBe(10);
    expect(briefing!.failedToolCalls).toBe(4);
    expect(briefing!.workerCount).toBe(3);

    expect(briefing!.handoffCount).toBe(1);
    expect(briefing!.handoffs).toEqual([
      {
        createdAt: t0 + 35_000,
        sourceEvents: 7,
        sourceTokens: 1_450,
        notes: ['Gemini quota failover from Pro 1 to Pro 2']
      }
    ]);

    // /memory/MEMORY.md excluded from files and counted in memoriesUpdated (2 updates).
    expect(briefing!.memoriesUpdated).toBe(2);
    expect(briefing!.files.some(file => file.path.includes('MEMORY.md'))).toBe(false);
    expect(briefing!.files).toEqual([
      { path: '/work/src/new-feature.ts', state: 'created', added: 17, removed: 1, edits: 2 },
      { path: '/work/src/legacy.ts', state: 'deleted', added: 4, removed: 12, edits: 2 },
      { path: '/work/src/existing.ts', state: 'edited', added: 3, removed: 1, edits: 1 }
    ]);

    // Failed/timedOut commands ordered first (newest failed first), followed by recent passing commands; secrets redacted!
    expect(briefing!.commands).toHaveLength(6);
    expect(briefing!.commands.slice(0, 3).every(cmd => cmd.failed)).toBe(true);
    expect(briefing!.commands.slice(3).every(cmd => !cmd.failed)).toBe(true);
    expect(briefing!.commands[0]).toMatchObject({
      command: 'node scripts/bg-check.mjs',
      exitCode: 3,
      timedOut: false,
      durationMs: 4_000,
      failed: true
    });
    expect(briefing!.commands[1]).toMatchObject({
      command: 'node scripts/hang.mjs',
      timedOut: true,
      durationMs: 30_000,
      failed: true
    });
    expect(briefing!.commands[2]!.command).toContain('[redacted]');
    expect(briefing!.commands[2]!.command).not.toContain('sk-proj-');
    expect(briefing!.commands[2]).toMatchObject({ exitCode: 2, failed: true });
    expect(briefing!.commands[3]).toMatchObject({
      command: 'npm run typecheck ; npx vitest run',
      exitCode: 0,
      failed: false
    });
    // Benign rg exit 1 is in the passing tail with failed: false.
    expect(briefing!.commands[4]).toMatchObject({
      command: 'rg -n "TODO_NONEXISTENT" src',
      exitCode: 1,
      failed: false
    });

    // Distinct recent errors (newest first, deduplicated).
    expect(briefing!.errors).toEqual([
      'Network stream interrupted',
      'Gemini account hit usage limit'
    ]);

    const markdown = formatShiftBriefingMarkdown(briefing!, 'Overnight Refactor');
    expect(markdown).toContain('# Shift Briefing — Overnight Refactor');
    expect(markdown).toContain('**Active time:** 1m 35s');
    expect(markdown).toContain('**Project memory (/memory/MEMORY.md):** 2 updates');
    expect(markdown).toContain('`/work/src/new-feature.ts` (created, +17 -1, 2 edits)');
    expect(markdown).toContain('[TIMED OUT] `node scripts/hang.mjs`');
    expect(markdown).toContain('[FAILED (exit 2)]');
    expect(markdown).not.toContain('sk-proj-');
    expect(markdown).toContain('Gemini quota failover from Pro 1 to Pro 2');
    expect(markdown).toContain('- Network stream interrupted');
  });

  it('computes exact net line delta across multi-edit files when review assets exist and caps commands at 40', async () => {
    const session = await createSession({ title: 'Review Asset Net Delta', conversationId: 'chat-net' });
    const firstAsset = await writeAsset(
      session.id,
      Buffer.from(JSON.stringify({ before: 'line1\nline2\n', after: 'line1\nline2\ntemp1\ntemp2\ntemp3\n' }), 'utf8'),
      'text/plain'
    );
    const secondAsset = await writeAsset(
      session.id,
      Buffer.from(JSON.stringify({ before: 'line1\nline2\ntemp1\ntemp2\ntemp3\n', after: 'line1\nfinal2\n' }), 'utf8'),
      'text/plain'
    );

    await appendEvent(session.id, {
      time: session.startedAt + 100,
      source: 'mcp',
      kind: 'tool_call',
      call: makeToolCall({
        tool: 'apply_patch',
        changes: [{ path: '/work/a.ts', added: 3, removed: 0, approximate: false, reviewAssetId: firstAsset.id }],
        summary: { kind: 'edit', tone: 'good', title: 'Edited a.ts' }
      })
    });
    await appendEvent(session.id, {
      time: session.startedAt + 200,
      source: 'mcp',
      kind: 'tool_call',
      call: makeToolCall({
        tool: 'apply_patch',
        changes: [{ path: '/work/a.ts', added: 1, removed: 4, approximate: false, reviewAssetId: secondAsset.id }],
        summary: { kind: 'edit', tone: 'good', title: 'Edited a.ts' }
      })
    });

    for (let index = 0; index < 45; index++) {
      await appendEvent(session.id, {
        time: session.startedAt + 300 + index,
        source: 'mcp',
        kind: 'tool_call',
        call: makeToolCall({
          tool: 'exec_command',
          args: stored(JSON.stringify({ cmd: `echo step-${index}` })),
          outcome: 'ok',
          durationMs: 10
        })
      });
    }

    const briefing = await buildSessionShiftBriefing(session.id);
    expect(briefing!.files).toEqual([
      // Net diff from 'line1\nline2\n' -> 'line1\nfinal2\n' is +1 -1 across 2 edits (not summed +4 -4).
      { path: '/work/a.ts', state: 'edited', added: 1, removed: 1, edits: 2 }
    ]);
    expect(briefing!.commands).toHaveLength(40);
    expect(briefing!.commands[0]!.command).toBe('echo step-44');
  });

  it('injects Project Memory and Project Lock directives cleanly in Gemini Prime, Worker, and follow-up prompts', async () => {
    const project = await addProject(directory);
    await writeProjectMemory(project.id, '- Run `vitest` in PS 5.1 without &&.\n- Keep schemas strict.');

    const base = defaultConfig();
    const allCaps = Object.fromEntries(CAPABILITIES.map(key => [key, true])) as Capabilities;
    await saveConfig({
      ...base,
      readOnly: false,
      roots: [{ name: 'work', path: directory }],
      capabilities: allCaps,
      ui: { ...base.ui, projectLock: true },
      multiAgent: { ...base.multiAgent, enabled: true }
    });

    // Gemini Prime instructions keep tools array unchanged and mention /memory/MEMORY.md only when writes are enabled.
    expect(geminiPrimeCoreTools(allCaps, true)).toEqual([
      'read', 'view_image', 'read_session_document', 'apply_patch', 'exec_command', 'write_stdin', 'ask_user_to_run', 'update_plan', 'agents'
    ]);
    expect(geminiPrimeCoreInstructions({ capabilities: allCaps, multiAgentEnabled: true }))
      .toContain('/memory/MEMORY.md');

    const authored = 'Update shift briefing parser';
    const primePrompt = await prepareSessionPrompt(authored, { projectId: project.id, provider: 'gemini' });
    expect(primePrompt).toContain(PROJECT_LOCK_PROMPT_NOTE);
    expect(primePrompt).toContain('## Project memory (/memory/MEMORY.md)');
    expect(primePrompt).toContain('Run `vitest` in PS 5.1 without &&.');
    expect(userPromptText(primePrompt)).toBe(authored);

    const workerPrompt = await prepareSessionPrompt(authored, {
      projectId: project.id,
      provider: 'gemini',
      subAgent: true,
      geminiWorker: true
    });
    expect(workerPrompt).toContain(PROJECT_LOCK_PROMPT_NOTE);
    expect(workerPrompt).toContain('<project-memory>');
    expect(userPromptText(workerPrompt)).toBe(authored);

    const session = await createSession({ title: 'Locked Prime', provider: 'gemini', conversationId: 'gem-locked-1' });
    await assignSessionProject(session.id, project.id);

    const followup = await prepareSkillFollowup('Check edge cases', 'Check edge cases', undefined, {
      sessionId: session.id,
      provider: 'gemini'
    });
    expect(followup).toContain(PROJECT_LOCK_PROMPT_NOTE);
    expect(userPromptText(followup)).toBe('Check edge cases');

    // Automated recovery follow-ups skip Project Lock re-injection.
    expect(await prepareSkillFollowup('Continue', 'Continue', undefined, {
      sessionId: session.id,
      provider: 'gemini',
      continuedFrom: 'recovery'
    })).toBe('Continue');

    // Tight budget truncates the body inside <project-memory> while keeping </project-memory> & rules intact.
    const longMemory = formatProjectMemoryPrompt('RULE_HEAD\n' + 'm'.repeat(2_500) + '\nRULE_TAIL', true);
    const tight = fitSessionPrompt('Ask', 'Core', { directory: '/work', text: '', truncated: false }, { maxChars: 900, maxBytes: Infinity }, [], undefined, longMemory);
    expect(tight.length).toBeLessThanOrEqual(900);
    expect(tight).toContain('<project-memory>\nRULE_HEAD');
    expect(tight).not.toContain('RULE_TAIL');
    expect(tight).toContain('… (truncated; read /memory/MEMORY.md for the rest)\n</project-memory>');
    expect(tight).toContain('never store secrets or repeat AGENTS.md.');
    expect(userPromptText(tight)).toBe('Ask');
  });
});
