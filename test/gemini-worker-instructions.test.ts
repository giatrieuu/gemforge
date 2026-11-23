import { describe, expect, it } from 'vitest';
import { geminiWorkerCoreInstructions } from '../src/main/session/gemini-worker-instructions.js';

describe('Gemini-only compact worker instructions', () => {
  it('defines read-only Core evidence, exact tool-result proof and prime reporting without unrelated capabilities', () => {
    const result = geminiWorkerCoreInstructions();
    expect(result).toContain('read, view_image');
    expect(result).toContain('agents action=message');
    expect(result).toContain('agents action=finish');
    expect(result).toContain('cos-mcp-result');
    expect(result).toContain('END THIS ASSISTANT TURN immediately');
    expect(result).toContain('as a NEW user turn');
    expect(result).toContain('"cos_mcp":true');
    expect(result).toContain('Example:\n```json\n{"cos_mcp":true');
    expect(result).toContain('}\n```\nA complete cos-mcp');
    expect(result).toContain('Plain JSON or an unmarked code block is NOT executed');
    expect(result).toContain('cannot run shell commands');
    expect(result).toContain('cannot');
    expect(result.length).toBeLessThan(1700);
    expect(result).not.toContain('desktop_input');
    expect(result).not.toContain('exec_command');
    expect(result).not.toContain('apply_patch');
  });

  it('retains standing instructions exactly and does not silently modify user-authored text', () => {
    const standing = 'Use Vietnamese, preserve exact paths and do not modify files.';
    const result = geminiWorkerCoreInstructions(standing);
    expect(result.endsWith('# User standing instructions for Core\n' + standing)).toBe(true);
    expect(result).toContain('GPT prime');
    expect(result).toContain('limited agents actions');
    expect(result).not.toContain('Auto model');
  });
});
