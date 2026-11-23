import { describe, expect, it } from 'vitest';
import { canApplyUnreviewedUpstreamUpdate, GEMINI_UPDATE_REVIEW_REASON } from '../src/main/gemini-updater-policy.js';

describe('Gemini MAIN build update compatibility policy', () => {
  it('rejects silent stock Windows installer handoff from an installed custom Gemini MAIN build', () => {
    expect(canApplyUnreviewedUpstreamUpdate('win32', true)).toBe(false);
    expect(GEMINI_UPDATE_REVIEW_REASON).toMatch(/Gemini.*reviewed migration/i);
  });

  it('does not change development or non-Windows upstream updater behavior', () => {
    expect(canApplyUnreviewedUpstreamUpdate('win32', false)).toBe(true);
    expect(canApplyUnreviewedUpstreamUpdate('linux', true)).toBe(true);
    expect(canApplyUnreviewedUpstreamUpdate('darwin', true)).toBe(true);
  });
});
