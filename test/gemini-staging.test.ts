import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { mkdtempSync, existsSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { configureGeminiStaging, stagingChromeProfileForBrowserFallback, refuseStagingOsBrowserFallback, stagingRemoteCoreAutoConnect } from '../src/main/gemini-staging.js';

function fakeApp() {
  const called: string[] = [];
  return { called, setName(value: string) { called.push('name:' + value); },
    setPath(name: 'userData', value: string) { called.push(name + ':' + value); } };
}

describe('Gemini staging isolation opt-in', () => {
  const stagingDir = path.resolve('outputs', 'gemini-staging-runtime');
  it('leaves a production launch completely unchanged by default', () => {
    const app = fakeApp();
    expect(configureGeminiStaging(app, {})).toBeNull();
    expect(app.called).toEqual([]);
  });
  it('requires an exact dedicated port and absolute userData folder before any mutation', () => {
    for (const env of [
      { COS_GEMINI_STAGING: '1', CLF_BRIDGE_PORTS: '48765' },
      { COS_GEMINI_STAGING: '1', COS_GEMINI_STAGING_DATA: stagingDir, CLF_BRIDGE_PORTS: '8765' },
      { COS_GEMINI_STAGING: '1', COS_GEMINI_STAGING_DATA: path.resolve('outputs', 'production'), CLF_BRIDGE_PORTS: '48765' },
      { COS_GEMINI_STAGING: '1', COS_GEMINI_STAGING_DATA: './gemini-staging-runtime', CLF_BRIDGE_PORTS: '48765' }
    ]) {
      const app = fakeApp();
      expect(() => configureGeminiStaging(app, env)).toThrow();
      expect(app.called).toEqual([]);
    }
  });
  it('isolates process data before the single-instance lock is acquired', () => {
    const app = fakeApp();
    expect(configureGeminiStaging(app, { COS_GEMINI_STAGING: '1', COS_GEMINI_STAGING_DATA: stagingDir, CLF_BRIDGE_PORTS: '48765' })).toBe(stagingDir);
    expect(app.called).toEqual(['name:Chat On Steroids Gemini Staging', 'userData:' + stagingDir]);
  });
  it('keeps an installed staging package isolated even when double-clicked without environment flags', () => {
    const appData = mkdtempSync(path.join(os.tmpdir(), 'cos-gemini-stage-'));
    try {
      const app = { ...fakeApp(), isPackaged: true, getName: () => 'Chat On Steroids Gemini Staging', getPath: () => appData };
      const env: NodeJS.ProcessEnv = {};
      const result = configureGeminiStaging(app, env);
      expect(result).toBe(path.join(appData, 'gemini-staging-runtime'));
      expect(existsSync(result!)).toBe(true);
      expect(env.CLF_BRIDGE_PORTS).toBe('48765');
      expect(app.called).toContain('userData:' + result);
    } finally { rmSync(appData, { recursive: true, force: true }); }
  });
});

describe('Gemini staging remote Core restart boundary', () => {
  const enrolled = { kind: 'openai', profileId: 'gemini-staging', tunnelId: 'tunnel_' + 'a'.repeat(32) };
  it('auto-reconnects only an explicitly enrolled dedicated staging Core tunnel', () => {
    expect(stagingRemoteCoreAutoConnect(path.resolve('outputs/gemini-staging-runtime'), enrolled)).toBe(true);
    expect(stagingRemoteCoreAutoConnect(null, enrolled)).toBe(false);
    expect(stagingRemoteCoreAutoConnect(path.resolve('outputs/gemini-staging-runtime'), {
      ...enrolled, profileId: 'default'
    })).toBe(false);
    expect(stagingRemoteCoreAutoConnect(path.resolve('outputs/gemini-staging-runtime'), {
      ...enrolled, kind: 'cloudflared'
    })).toBe(false);
    expect(stagingRemoteCoreAutoConnect(path.resolve('outputs/gemini-staging-runtime'), {
      ...enrolled, tunnelId: 'tunnel_incomplete'
    })).toBe(false);
    expect(stagingRemoteCoreAutoConnect(path.resolve('outputs/gemini-staging-runtime'), {
      ...enrolled, tunnelId: ''
    })).toBe(false);
  });
});

describe('Gemini staging OS opener profile custody', () => {
  it('fails closed before launching any browser when staging is enabled', () => {
    expect(() => refuseStagingOsBrowserFallback(path.resolve('outputs', 'gemini-staging-runtime')))
      .toThrow('Gemini staging forbids OS browser fallback');
    expect(() => refuseStagingOsBrowserFallback(null)).not.toThrow();
  });
  it('requires a packaged staging location and the exact already-owned Chrome profile', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cos-gemini-profile-check-'));
    const exe = path.join(root, 'release-gemini-staging', 'win-unpacked', 'Chat On Steroids Gemini Staging.exe');
    const profile = path.join(root, 'outputs', 'gemini-staging-chrome-profile');
    const marker = path.join(profile, '.cos-staging-profile.json');
    const staging = { COS_GEMINI_STAGING: '1' };
    try {
      mkdirSync(path.dirname(exe), { recursive: true });
      mkdirSync(profile, { recursive: true });
      expect(stagingChromeProfileForBrowserFallback(exe, {})).toBeNull();
      expect(() => stagingChromeProfileForBrowserFallback(exe, staging)).toThrow(/marker is unavailable/);
      writeFileSync(marker, JSON.stringify({ owner: 'wrong', profile }));
      expect(() => stagingChromeProfileForBrowserFallback(exe, staging)).toThrow(/owner does not match/);
      writeFileSync(marker, JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile: path.join(root, 'production') }));
      expect(() => stagingChromeProfileForBrowserFallback(exe, staging)).toThrow(/owner does not match/);
      writeFileSync(marker, JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile }));
      expect(stagingChromeProfileForBrowserFallback(exe, staging)).toBe(profile);
      expect(() => stagingChromeProfileForBrowserFallback(path.join(root, 'production', 'app.exe'), staging))
        .toThrow(/packaged test location/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
