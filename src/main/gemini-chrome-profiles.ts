/** Read-only validation of an explicitly selected Chrome profile. Never open a browser. */
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, type BigIntStats, type Stats } from 'node:fs';
import path from 'node:path';
import type { GeminiAccountTier } from '../shared/gemini-account-routing.js';

const CHROME_PROFILE_DIR_PATTERN = /^(?:Default|Profile [1-9][0-9]*)$/;
const PROTECTED_COS_PROFILES = new Set(['Profile 3', 'Profile 7']);
const MAX_EXT_BROWSER_SCAN_FILES = 6;
const MAX_EXT_BROWSER_SCAN_BYTES = 2 * 1024 * 1024;
const EXT_PROFILE_CACHE_MAX = 32;
const EXT_PROFILE_NEGATIVE_TTL_MS = 30_000;
const extProfileCache = new Map<string, { value: string | null; expiresAt: number }>();

const CHECKED_DIR_CACHE_MAX = 64;
const CHECKED_DIR_TTL_MS = 2_000;
const checkedDirCache = new Map<string, { expiresAt: number }>();

function checkedDirCacheKey(location: string, platform: NodeJS.Platform): string {
  return `${platform}\0${platform === 'win32' ? location.toLowerCase() : location}`;
}

function invalidateCheckedDirectory(location: string, platform: NodeJS.Platform): void {
  checkedDirCache.delete(checkedDirCacheKey(location, platform));
}

/** Direct Chrome profile folder name allowed for GemForge; protects CoS Profile 3/7 identities. */
export function isAllowedChromeProfileDirectory(dir: unknown): dir is string {
  return typeof dir === 'string' && CHROME_PROFILE_DIR_PATTERN.test(dir) && !PROTECTED_COS_PROFILES.has(dir);
}

/** Test-only reset for the bounded extension-origin -> Chrome profile directory cache. */
export function resetChromeProfileLookupCacheForTest(): void {
  extProfileCache.clear();
  checkedDirCache.clear();
}

/**
 * Pure read-only lookup identifying which single allowed Chrome profile stores `browserId`
 * inside `Local Extension Settings/<extId>`. Never opens/locks LevelDB, never touches CoS
 * Profile 3/7 or any excluded (e.g. Gemini-enrolled) profile, and fails closed (`null`) if
 * zero or multiple profiles match.
 */
export function findChromeProfileForExtensionBrowserId(
  extensionOrigin: string | null | undefined,
  browserId: string | null | undefined,
  excludedProfileDirs: readonly string[] = [],
  env: ChromeProfileEnvironment = {}
): string | null {
  try {
    if (typeof extensionOrigin !== 'string' || typeof browserId !== 'string') return null;
    const extId = /^chrome-extension:\/\/([a-p]{32})$/.exec(extensionOrigin)?.[1];
    if (!extId || !/^[a-z0-9]{16,64}$/.test(browserId)) return null;
    const excluded = [...new Set(excludedProfileDirs.map(d => d.trim().toLowerCase()).filter(Boolean))].sort();
    const useCache = Object.keys(env).length === 0;
    const cacheKey = `${extId}\0${browserId}\0${excluded.join(',')}`;
    const now = Date.now();
    if (useCache) {
      const cached = extProfileCache.get(cacheKey);
      if (cached && cached.expiresAt > now) return cached.value;
      if (cached) extProfileCache.delete(cacheKey);
    }

    const platform = env.platform ?? process.platform;
    const root = chromeDataRoot(env);
    if (!root || !checkedDirectory(root, platform)) return null;
    const registryPath = path.join(root, 'Local State');
    let regStat: Stats;
    try {
      regStat = lstatSync(registryPath);
    } catch {
      invalidateCheckedDirectory(root, platform);
      return null;
    }
    if (regStat.isSymbolicLink() || !regStat.isFile() || regStat.size > 8 * 1024 * 1024) {
      invalidateCheckedDirectory(root, platform);
      return null;
    }
    const state: unknown = JSON.parse(readFileSync(registryPath, 'utf8'));
    if (!state || typeof state !== 'object') return null;
    const infoCache = (state as { profile?: { info_cache?: Record<string, unknown> } }).profile?.info_cache;
    if (!infoCache || typeof infoCache !== 'object') return null;

    const excludedSet = new Set(excluded);
    const needle = Buffer.from(JSON.stringify(browserId), 'utf8');
    const matches: string[] = [];

    for (const dir of Object.keys(infoCache)) {
      if (!isAllowedChromeProfileDirectory(dir) || excludedSet.has(dir.toLowerCase())) continue;
      const profileDir = path.join(root, dir);
      const settingsDir = path.join(profileDir, 'Local Extension Settings');
      const storeDir = path.join(settingsDir, extId);
      try {
        if (!checkedDirectory(profileDir, platform) || !checkedDirectory(settingsDir, platform) ||
            !checkedDirectory(storeDir, platform)) continue;
        const files = readdirSync(storeDir, { withFileTypes: true })
          .filter(entry => entry.isFile() && /^\d{1,12}\.(?:log|ldb)$/i.test(entry.name))
          .map(entry => {
            const full = path.join(storeDir, entry.name);
            try {
              const st = lstatSync(full);
              return !st.isSymbolicLink() && st.isFile() && st.nlink === 1 && st.size > 0
                ? { full, mtimeMs: st.mtimeMs, size: st.size }
                : null;
            } catch { return null; }
          })
          .filter((item): item is { full: string; mtimeMs: number; size: number } => item !== null)
          .sort((a, b) => b.mtimeMs - a.mtimeMs || b.full.localeCompare(a.full))
          .slice(0, MAX_EXT_BROWSER_SCAN_FILES);

        let found = false;
        for (const file of files) {
          const readLen = Math.min(file.size, MAX_EXT_BROWSER_SCAN_BYTES);
          const fd = openSync(file.full, 'r');
          try {
            const st = fstatSync(fd);
            if (!st.isFile() || st.size <= 0) continue;
            const len = Math.min(st.size, readLen);
            const buf = Buffer.allocUnsafe(len);
            const start = st.size > len ? st.size - len : 0;
            const bytesRead = readSync(fd, buf, 0, len, start);
            if (buf.subarray(0, bytesRead).includes(needle)) {
              found = true;
              break;
            }
          } finally { closeSync(fd); }
        }
        if (found) {
          matches.push(dir);
          if (matches.length > 1) break;
        }
      } catch {
        // Unreadable/missing extension storage in this profile simply skips.
      }
    }
    const resolved = matches.length === 1 ? matches[0]! : null;
    if (useCache) {
      if (extProfileCache.size >= EXT_PROFILE_CACHE_MAX) {
        const oldest = extProfileCache.keys().next().value;
        if (oldest !== undefined) extProfileCache.delete(oldest);
      }
      extProfileCache.set(cacheKey, {
        value: resolved,
        expiresAt: resolved === null ? now + EXT_PROFILE_NEGATIVE_TTL_MS : Number.POSITIVE_INFINITY
      });
    }
    return resolved;
  } catch {
    return null;
  }
}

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
  const key = checkedDirCacheKey(location, platform);
  const now = Date.now();
  const cached = checkedDirCache.get(key);
  if (cached && cached.expiresAt > now) return true;
  if (cached) checkedDirCache.delete(key);
  let ok = false;
  try {
    ok = !lstatSync(location).isSymbolicLink() && statSync(location).isDirectory() &&
      samePath(realpathSync.native(location), location, platform);
  } catch {
    ok = false;
  }
  if (ok) {
    if (checkedDirCache.size >= CHECKED_DIR_CACHE_MAX) {
      const oldest = checkedDirCache.keys().next().value;
      if (oldest !== undefined) checkedDirCache.delete(oldest);
    }
    checkedDirCache.set(key, { expiresAt: now + CHECKED_DIR_TTL_MS });
  }
  return ok;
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

const MAX_LOCAL_STATE_CACHE = 8;
const MAX_LOCAL_STATE_BYTES = 8n * 1024n * 1024n;
interface LocalStateStatKey {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}
interface LocalStateCacheEntry extends LocalStateStatKey {
  emails: Map<string, string>;
}
const localStateCache = new Map<string, LocalStateCacheEntry>();
let localStateParseCount = 0;

/** Test/diagnostic seam exposing how many times `Local State` was read and JSON-parsed. */
export function localStateParseCountForTests(): number {
  return localStateParseCount;
}

/** Test seam clearing the in-memory `Local State` stat-keyed cache. */
export function resetLocalStateCacheForTests(): void {
  localStateCache.clear();
  checkedDirCache.clear();
  localStateParseCount = 0;
}

function sameLocalStateStat(entry: LocalStateCacheEntry, key: LocalStateStatKey): boolean {
  return entry.dev === key.dev &&
    entry.ino === key.ino &&
    entry.size === key.size &&
    entry.mtimeNs === key.mtimeNs &&
    entry.ctimeNs === key.ctimeNs;
}

function readLocalStateEmails(registryPath: string, statKey: LocalStateStatKey): Map<string, string> | null {
  const cached = localStateCache.get(registryPath);
  if (cached && sameLocalStateStat(cached, statKey)) {
    localStateCache.delete(registryPath);
    localStateCache.set(registryPath, cached);
    return cached.emails;
  }
  let state: unknown;
  try {
    state = JSON.parse(readFileSync(registryPath, 'utf8'));
  } catch (err) {
    localStateCache.delete(registryPath);
    throw err;
  }
  localStateParseCount += 1;
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    localStateCache.delete(registryPath);
    return null;
  }
  const profiles = (state as { profile?: { info_cache?: Record<string, { user_name?: unknown }> } }).profile?.info_cache;
  const emails = new Map<string, string>();
  if (profiles && typeof profiles === 'object' && !Array.isArray(profiles)) {
    for (const [dir, info] of Object.entries(profiles)) {
      const email = info?.user_name;
      if (typeof email === 'string') {
        const trimmed = email.trim();
        if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
          emails.set(dir, trimmed.toLowerCase());
        }
      }
    }
  }
  localStateCache.delete(registryPath);
  localStateCache.set(registryPath, { ...statKey, emails });
  while (localStateCache.size > MAX_LOCAL_STATE_CACHE) {
    const oldest = localStateCache.keys().next().value;
    if (oldest === undefined) break;
    localStateCache.delete(oldest);
  }
  return emails;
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
    let stat: BigIntStats;
    try {
      stat = lstatSync(registryPath, { bigint: true });
    } catch {
      invalidateCheckedDirectory(root, platform);
      invalidateCheckedDirectory(resolved, platform);
      localStateCache.delete(registryPath);
      return null;
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size < 0n || stat.size > MAX_LOCAL_STATE_BYTES) {
      invalidateCheckedDirectory(root, platform);
      invalidateCheckedDirectory(resolved, platform);
      localStateCache.delete(registryPath);
      return null;
    }
    const emails = readLocalStateEmails(registryPath, {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs
    });
    const normalizedEmail = emails?.get(directory);
    if (!normalizedEmail) return null;
    const markerDigest = createHash('sha256').update(JSON.stringify([
      'gemforge-chrome-google-account-v1', platform === 'win32' ? resolved.toLowerCase() : resolved,
      normalizedEmail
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
