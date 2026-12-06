/** Read-only validation of an explicitly selected Chrome profile. Never open a browser. */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { GeminiAccountTier } from '../shared/gemini-account-routing.js';

export interface VerifiedGeminiProfile {
  path: string;
  markerDigest: Buffer;
  /** A Chrome profile needs a fresh extension-owned disk write to prove its identity. */
  chromeProfile?: true;
}

export interface ChromeProfileEnvironment {
  platform?: NodeJS.Platform;
  localAppData?: string;
  home?: string;
  xdgConfigHome?: string;
}

const STAGING_PROFILES: Partial<Record<GeminiAccountTier, { directory: string; marker: string; owner: string }>> = {
  pro: { directory: 'gemini-staging-chrome-profile', marker: '.cos-staging-profile.json', owner: 'cos-gemini-smoke-v1' },
  ultra: { directory: 'gemini-ultra-chrome-profile', marker: '.cos-gemini-ultra-profile.json', owner: 'cos-gemini-ultra-v1' }
};

function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function checkedDirectory(location: string, platform: NodeJS.Platform): boolean {
  return !lstatSync(location).isSymbolicLink() && statSync(location).isDirectory() &&
    samePath(realpathSync.native(location), location, platform);
}

function chromeDataRoot(env: ChromeProfileEnvironment): string | null {
  const platform = env.platform ?? process.platform;
  if (platform === 'win32') {
    const base = env.localAppData ?? process.env.LOCALAPPDATA;
    return base && path.isAbsolute(base) ? path.resolve(base, 'Google', 'Chrome', 'User Data') : null;
  }
  const home = env.home ?? process.env.HOME;
  if (platform === 'darwin')
    return home && path.isAbsolute(home) ? path.resolve(home, 'Library', 'Application Support', 'Google', 'Chrome') : null;
  if (platform === 'linux') {
    const base = env.xdgConfigHome ?? process.env.XDG_CONFIG_HOME;
    const configRoot = base && path.isAbsolute(base) ? base : home && path.isAbsolute(home) ? path.join(home, '.config') : null;
    return configRoot ? path.resolve(configRoot, 'google-chrome') : null;
  }
  return null;
}

/** Only direct, registered Chrome profiles; protects the existing CoS Profile 3/7 identities. */
export function verifiedApprovedChromeProfile(
  candidate: string,
  _tier: GeminiAccountTier,
  env: ChromeProfileEnvironment = {}
): VerifiedGeminiProfile | null {
  try {
    if (!path.isAbsolute(candidate)) return null;
    const platform = env.platform ?? process.platform;
    const directory = path.basename(path.resolve(candidate));
    if (directory !== 'Default' && !/^Profile [1-9][0-9]*$/.test(directory)) return null;
    if (directory === 'Profile 3' || directory === 'Profile 7') return null;
    const root = chromeDataRoot(env);
    if (!root) return null;
    const resolved = path.resolve(candidate);
    if (!samePath(path.dirname(resolved), root, platform) ||
        !checkedDirectory(root, platform) || !checkedDirectory(resolved, platform)) return null;
    const registryPath = path.join(root, 'Local State');
    const stat = lstatSync(registryPath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 8 * 1024 * 1024) return null;
    const state: unknown = JSON.parse(readFileSync(registryPath, 'utf8'));
    if (!state || typeof state !== 'object') return null;
    const profiles = (state as { profile?: { info_cache?: Record<string, { user_name?: unknown }> } }).profile?.info_cache;
    const email = profiles?.[directory]?.user_name;
    if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return null;
    const markerDigest = createHash('sha256').update(JSON.stringify([
      'gemforge-chrome-google-account-v1', platform === 'win32' ? resolved.toLowerCase() : resolved,
      email.trim().toLowerCase()
    ])).digest();
    return { path: resolved, markerDigest, chromeProfile: true };
  } catch { return null; }
}

/** Retains the isolated synthetic profile fixtures used by the inherited unit tests. */
export function verifiedGeminiProfile(
  candidate: string, tier: GeminiAccountTier, env: ChromeProfileEnvironment = {}
): VerifiedGeminiProfile | null {
  const chrome = verifiedApprovedChromeProfile(candidate, tier, env);
  if (chrome) return chrome;
  try {
    if (!path.isAbsolute(candidate)) return null;
    const resolved = path.resolve(candidate);
    const identity = STAGING_PROFILES[tier];
    if (!identity) return null;
    const platform = env.platform ?? process.platform;
    if (path.basename(resolved) !== identity.directory || !checkedDirectory(resolved, platform)) return null;
    const markerPath = path.join(resolved, identity.marker);
    const info = lstatSync(markerPath);
    if (info.isSymbolicLink() || !info.isFile() || info.size > 4096) return null;
    const raw = readFileSync(markerPath);
    const marker: unknown = JSON.parse(raw.toString('utf8'));
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return null;
    const metadata = marker as Record<string, unknown>;
    if (metadata.owner !== identity.owner || typeof metadata.profile !== 'string' ||
        !samePath(path.resolve(metadata.profile), resolved, platform)) return null;
    return { path: resolved, markerDigest: createHash('sha256').update(raw).digest() };
  } catch { return null; }
}
