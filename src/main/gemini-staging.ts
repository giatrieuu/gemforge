import path from 'node:path';
import { mkdirSync, readFileSync } from 'node:fs';

/** Opt-in development runtime, isolated from the installed CoS. */
export interface StagingAppPaths {
  setName(name: string): void;
  setPath(name: 'userData', value: string): void;
  getName?(): string;
  getPath?(name: 'appData'): string;
  isPackaged?: boolean;
}

/**
 * Configure before requestSingleInstanceLock(): Electron uses the userData
 * location as part of the single-instance ownership boundary.
 * Normal launch without the opt-in flag remains unchanged.
 */
export function configureGeminiStaging(app: StagingAppPaths, env: NodeJS.ProcessEnv = process.env): string | null {
  const packagedStaging = app.isPackaged === true && app.getName?.() === 'Chat On Steroids Gemini Staging';
  if (env.COS_GEMINI_STAGING !== '1' && !packagedStaging) return null;
  // A separately packaged test build is always isolated even when launched by
  // double-click without an environment supplied by the staging script.
  if (packagedStaging) {
    if (!app.getPath) throw new Error('Packaged staging cannot locate appData');
    env.COS_GEMINI_STAGING = '1';
    env.COS_GEMINI_STAGING_DATA = path.join(app.getPath('appData'), 'gemini-staging-runtime');
    env.CLF_BRIDGE_PORTS = '48765';
  }
  const raw = env.COS_GEMINI_STAGING_DATA || '';
  if (!raw || !path.isAbsolute(raw)) {
    throw new Error('Gemini staging requires a dedicated absolute userData path');
  }
  const resolved = path.resolve(raw);
  if (!path.basename(resolved).toLowerCase().startsWith('gemini-staging-runtime')) {
    throw new Error('Gemini staging data directory must be named gemini-staging-runtime*');
  }
  if (env.CLF_BRIDGE_PORTS !== '48765') {
    throw new Error('Gemini staging must use only isolated loopback port 48765');
  }
  if (packagedStaging) mkdirSync(resolved, { recursive: true });
  app.setName('Chat On Steroids Gemini Staging');
  app.setPath('userData', resolved);
  return resolved;
}

/**
 * Only a fully enrolled, isolated staging Core tunnel may reconnect remotely
 * after a staging restart. An unconfigured smoke runtime stays local-only.
 * Never infer remote authority from the presence of a Gemini worker or from a
 * generic (possibly production) tunnel setting.
 */
export function stagingRemoteCoreAutoConnect(
  stagingData: string | null,
  tunnel: { kind: string; profileId?: string; tunnelId?: string }
): boolean {
  return stagingData !== null &&
    tunnel.kind === 'openai' &&
    tunnel.profileId === 'gemini-staging' &&
    typeof tunnel.tunnelId === 'string' &&
    /^tunnel_[a-f0-9]{32}$/.test(tunnel.tunnelId);
}

/** Do not delegate a staging chat URL to the OS: Chrome may route it to production. */
export function refuseStagingOsBrowserFallback(stagingData: string | null): void {
  if (stagingData !== null) {
    throw new Error('Gemini staging forbids OS browser fallback; an authenticated staging extension must open the worker tab');
  }
}

/**
 * The fallback OS opener must never launch a worker into Chrome's normal
 * profile. This packaged test runtime sits at
 * <repo>/release-gemini-staging/win-unpacked/<exe>, beside the ONE previously
 * enrolled isolated browser profile at <repo>/outputs/. Verify its durable
 * ownership marker instead of guessing a profile or creating one here.
 */
export function stagingChromeProfileForBrowserFallback(
  executable: string = process.execPath,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (env.COS_GEMINI_STAGING !== '1') return null;
  const binaryFolder = path.dirname(path.resolve(executable));
  if (path.basename(binaryFolder).toLowerCase() !== 'win-unpacked' ||
      path.basename(path.dirname(binaryFolder)).toLowerCase() !== 'release-gemini-staging') {
    throw new Error('Staging browser fallback requires the known packaged test location');
  }
  const repo = path.resolve(binaryFolder, '..', '..');
  const profile = path.join(repo, 'outputs', 'gemini-staging-chrome-profile');
  const marker = path.join(profile, '.cos-staging-profile.json');
  let evidence: { owner?: unknown; profile?: unknown };
  try { evidence = JSON.parse(readFileSync(marker, 'utf8')); }
  catch { throw new Error('Isolated staging Chrome profile marker is unavailable'); }
  if (evidence?.owner !== 'cos-gemini-smoke-v1' || typeof evidence.profile !== 'string' ||
      path.resolve(evidence.profile) !== profile) {
    throw new Error('Isolated staging Chrome profile owner does not match');
  }
  return profile;
}
