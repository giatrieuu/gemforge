import { describe, expect, it } from 'vitest';
import { geminiForegroundPermitted, type GeminiForegroundRuntime } from '../src/shared/gemini-foreground-policy';

const main: GeminiForegroundRuntime = {
  staging: false, backgroundChats: false, provider: 'gemini',
  worker: true, placementBackground: false,
  productionEnrollmentVerified: false, browserAndWindowOwned: false
};

describe('Gemini foreground runtime ownership policy', () => {
  it('preserves the explicitly selected isolated staging path', () => {
    expect(geminiForegroundPermitted({ ...main, staging: true })).toBe(true);
    expect(geminiForegroundPermitted({ ...main, staging: true, backgroundChats: true })).toBe(false);
    expect(geminiForegroundPermitted({ ...main, staging: true, placementBackground: true })).toBe(false);
  });

  it('refuses ordinary main CoS, even with the UI preference set to foreground', () => {
    expect(geminiForegroundPermitted(main)).toBe(false);
    expect(geminiForegroundPermitted({ ...main, productionEnrollmentVerified: true })).toBe(false);
    expect(geminiForegroundPermitted({ ...main, browserAndWindowOwned: true })).toBe(false);
  });

  it('requires both authenticated enrollment and exact app-owned window without changing ordinary background chats', () => {
    expect(geminiForegroundPermitted({ ...main, productionEnrollmentVerified: true,
      browserAndWindowOwned: true })).toBe(true);
    expect(geminiForegroundPermitted({ ...main, productionEnrollmentVerified: true,
      browserAndWindowOwned: true, backgroundChats: true })).toBe(true);
    expect(geminiForegroundPermitted({ ...main, backgroundChats: true,
      productionEnrollmentVerified: false, browserAndWindowOwned: true })).toBe(false);
  });

  it('does not widen non-worker, non-Gemini or background placement', () => {
    for (const wrong of [
      { provider: 'chatgpt' }, { worker: false }, { placementBackground: true }
    ]) {
      expect(geminiForegroundPermitted({ ...main, staging: true, ...wrong })).toBe(false);
      expect(geminiForegroundPermitted({ ...main, productionEnrollmentVerified: true,
        browserAndWindowOwned: true, ...wrong })).toBe(false);
    }
  });
});
