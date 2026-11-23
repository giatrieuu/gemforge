import { describe, expect, it } from 'vitest';
import { gemforgeReleaseRepository } from '../src/shared/gemforge-release-repo.js';

describe('GemForge release isolation', () => {
  it('does not infer a release repository or accept stock CoS releases', () => {
    expect(gemforgeReleaseRepository('')).toBeNull();
    expect(gemforgeReleaseRepository('totec448-spec/chat-on-steroids')).toBeNull();
    expect(gemforgeReleaseRepository('../other')).toBeNull();
    expect(gemforgeReleaseRepository('https://github.com/example/gemforge')).toBeNull();
  });
  it('accepts an explicitly configured GemForge repository', () => {
    expect(gemforgeReleaseRepository('team/gemforge')).toBe('team/gemforge');
  });
});
