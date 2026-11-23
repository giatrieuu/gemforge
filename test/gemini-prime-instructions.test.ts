import { describe, expect, it } from 'vitest';
import { CAPABILITIES, type Capabilities } from '../src/shared/types.js';
import { geminiPrimeCoreInstructions, geminiPrimeCoreTools } from '../src/main/session/gemini-prime-instructions.js';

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
});
