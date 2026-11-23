import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { verifiedApprovedChromeProfile, verifiedGeminiProfile } from '../src/main/gemini-chrome-profiles.js';

let scratch: string | null = null;

function registeredProfile(platform: NodeJS.Platform, name = 'Profile 8') {
  scratch ??= mkdtempSync(path.join(process.cwd(), '.gemforge-profile-test-'));
  const base = path.join(scratch, platform);
  const root = platform === 'win32' ? path.join(base, 'Google', 'Chrome', 'User Data') :
    platform === 'darwin' ? path.join(base, 'Library', 'Application Support', 'Google', 'Chrome') :
      path.join(base, '.config', 'google-chrome');
  const profile = path.join(root, name);
  mkdirSync(profile, { recursive: true });
  const cache: Record<string, { user_name: string }> = {
    [name]: { user_name: ' pro.account@example.test ' },
    'Profile 3': { user_name: 'protected@example.test' },
    'Profile 7': { user_name: 'protected2@example.test' }
  };
  const statePath = path.join(root, 'Local State');
  const writeState = (email: string) => {
    cache[name] = { user_name: email };
    writeFileSync(statePath, JSON.stringify({ profile: { info_cache: cache } }));
  };
  writeState('Pro.Account@example.test');
  return { root, profile, writeState, env: { platform,
    localAppData: base, home: base, xdgConfigHome: path.join(base, '.config') } };
}

afterEach(() => { if (scratch) { rmSync(scratch, { recursive: true, force: true }); scratch = null; } });

describe('native-approved Chrome profile validation', () => {
  it.each(['win32', 'darwin', 'linux'] as NodeJS.Platform[])(
    'accepts registered Default/Profile 8 Chrome profiles with stable account hash on %s', platform => {
      const { profile, writeState, env } = registeredProfile(platform);
      const first = verifiedApprovedChromeProfile(profile, 'pro', env);
      expect(first?.chromeProfile).toBe(true);
      expect(first?.markerDigest).toHaveLength(32);
      expect(verifiedGeminiProfile(profile, 'ultra', env)?.markerDigest).toEqual(first?.markerDigest);
      writeState('changed@example.test');
      const changed = verifiedApprovedChromeProfile(profile, 'pro', env);
      expect(changed?.markerDigest).not.toEqual(first?.markerDigest);
    }
  );

  it('rejects the CoS-reserved profiles, indirect paths and unregistered accounts', () => {
    const { root, profile, writeState, env } = registeredProfile('win32');
    for (const name of ['Profile 3', 'Profile 7']) {
      const selected = path.join(root, name);
      mkdirSync(selected);
      expect(verifiedApprovedChromeProfile(selected, 'pro', env)).toBeNull();
    }
    const nested = path.join(profile, 'nested');
    mkdirSync(nested);
    expect(verifiedApprovedChromeProfile(nested, 'pro', env)).toBeNull();
    expect(verifiedApprovedChromeProfile(root, 'pro', env)).toBeNull();
    writeState('not-an-email');
    expect(verifiedApprovedChromeProfile(profile, 'pro', env)).toBeNull();
  });

  it('never follows symlinked Chrome profile directories', () => {
    const { root, profile, env } = registeredProfile('win32');
    const alias = path.join(root, 'Profile 9');
    try {
      symlinkSync(profile, alias, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      return;
    }
    expect(verifiedApprovedChromeProfile(alias, 'pro', env)).toBeNull();
  });
});
