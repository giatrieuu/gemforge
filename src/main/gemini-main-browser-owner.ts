/**
 * Main-CoS Gemini browser ownership, separate from ordinary shared browser
 * pairing. This authority is deliberately EMPTY on startup: production may not
 * infer enrollment from an installed extension, bridge port or browserId.
 *
 * Native approval selects the profile. The Profile 7 companion also proves
 * a fresh write in its own local Chrome store before it gets a session proof.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { geminiWorkerModel, requiredGeminiAccount, type GeminiAccountTier } from '../shared/gemini-account-routing.js';
import { sawGeminiProfileChallenge } from './gemini-profile-challenge.js';

const PROFILE_IDENTITIES: Readonly<Record<GeminiAccountTier, { directory: string; marker: string; owner: string }>> = {
  pro: { directory: 'gemini-staging-chrome-profile', marker: '.cos-staging-profile.json', owner: 'cos-gemini-smoke-v1' },
  ultra: { directory: 'gemini-ultra-chrome-profile', marker: '.cos-gemini-ultra-profile.json', owner: 'cos-gemini-ultra-v1' }
};
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;
const BROWSER_ID = /^[a-z0-9]{16,64}$/;
const PROOF = /^[a-f0-9]{64}$/;
const PAIRING_WINDOW_MS = 2 * 60 * 1000;
const PROFILE_CHALLENGE_MS = 30_000;

interface VerifiedProfile {
  path: string;
  markerDigest: Buffer;
  chromeProfile7?: true;
}

function verifiedDedicatedProfile(candidate: string, tier: GeminiAccountTier): VerifiedProfile | null {
  // An explicitly approved existing Chrome Profile 7 is an additional Pro
  // enrollment option on this Windows MAIN. It is NOT an extension-declared
  // ownership claim: native selection + native confirmation + a one-time code
  // claimed by the chosen browser are still mandatory. In particular Profile 2
  // and Profile 3 remain forbidden. Do not write markers or Google credentials
  // into Chrome's user-data directory to impersonate the old staging profile.
  if (tier === 'pro') {
    const existing = verifiedApprovedChromeProfile7(candidate);
    if (existing) return existing;
  }
  try {
    const identity = PROFILE_IDENTITIES[tier];
    if (!path.isAbsolute(candidate)) return null;
    const resolved = path.resolve(candidate);
    if (path.basename(resolved).toLowerCase() !== identity.directory ||
        lstatSync(resolved).isSymbolicLink() || !statSync(resolved).isDirectory() ||
        realpathSync(resolved) !== resolved) return null;
    const markerPath = path.join(resolved, identity.marker);
    if (lstatSync(markerPath).isSymbolicLink() || !statSync(markerPath).isFile()) return null;
    const raw = readFileSync(markerPath);
    if (raw.byteLength > 4096) return null;
    const marker: unknown = JSON.parse(raw.toString('utf8'));
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return null;
    const metadata = marker as Record<string, unknown>;
    if (metadata.owner !== identity.owner || typeof metadata.profile !== 'string' ||
        path.resolve(metadata.profile) !== resolved) return null;
    return { path: resolved, markerDigest: createHash('sha256').update(raw).digest() };
  } catch { return null; }
}

/** Read-only identity check for the user's native-approved existing Gemini Pro Chrome Profile 7. */
function verifiedApprovedChromeProfile7(candidate: string): VerifiedProfile | null {
  try {
    if (process.platform !== 'win32' || !process.env.LOCALAPPDATA ||
        !path.isAbsolute(candidate) || !path.isAbsolute(process.env.LOCALAPPDATA)) return null;
    const userData = path.resolve(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'User Data');
    const expected = path.join(userData, 'Profile 7');
    const resolved = path.resolve(candidate);
    if (resolved.toLowerCase() !== expected.toLowerCase() ||
        lstatSync(userData).isSymbolicLink() || lstatSync(resolved).isSymbolicLink() ||
        !statSync(resolved).isDirectory() || realpathSync(resolved).toLowerCase() !== resolved.toLowerCase())
      return null;
    // Chrome's profile registry identifies the selected user profile. Read
    // metadata only: no cookies, tokens, browser session state or Google data.
    const localState = path.join(userData, 'Local State');
    if (lstatSync(localState).isSymbolicLink() || statSync(localState).size > 8 * 1024 * 1024)
      return null;
    const state = JSON.parse(readFileSync(localState, 'utf8')) as {
      profile?: { info_cache?: Record<string, { user_name?: unknown }> }
    };
    const email = state.profile?.info_cache?.['Profile 7']?.user_name;
    if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return null;
    // Digest changes if this Chrome profile is signed into a different account;
    // the original approval cannot silently migrate to a new account/profile.
    const markerDigest = createHash('sha256')
      .update(JSON.stringify(['native-approved-windows-gemini-pro-profile7-v1', resolved.toLowerCase(), email.trim().toLowerCase()]))
      .digest();
    return { path: resolved, markerDigest, chromeProfile7: true };
  } catch { return null; }
}

interface Grant {
  profile: VerifiedProfile;
  browserId: string;
  extensionOrigin: string;
  bridgePort: number;
  secretDigest: Buffer;
  createdAt: number;
}

export interface MainGeminiBrowserEvidence {
  browserId: string | null;
  extensionOrigin: string | null;
  host: string | null;
  proof: string | null;
  bridgePort: number | null;
}

type BrowserIdentity = Omit<MainGeminiBrowserEvidence, 'proof'>;

function matchesBrowser(grant: Omit<Grant, 'secretDigest'>, evidence: BrowserIdentity): boolean {
  return evidence.host === 'browser' && evidence.browserId === grant.browserId &&
    evidence.extensionOrigin === grant.extensionOrigin && evidence.bridgePort === grant.bridgePort;
}

export class GeminiMainBrowserOwner {
  private grants = new Map<GeminiAccountTier, Grant>();
  private pending: {
    tier: GeminiAccountTier;
    profile: VerifiedProfile;
    codeDigest: Buffer;
    expiresAt: number;
    attempts: number;
  } | null = null;
  private profileChallenge: {
    value: string;
    grant: Omit<Grant, 'secretDigest'>;
    previous: Grant | undefined;
    renewal: boolean;
    expiresAt: number;
  } | null = null;

  /** Broker-side serialization may be armed only for a still-valid permanent grant. */
  isEnrolled(now = Date.now(), tier: GeminiAccountTier = 'pro'): boolean {
    const grant = this.grants.get(tier);
    if (!grant || now < grant.createdAt || process.env.COS_GEMINI_STAGING === '1') return false;
    const profile = verifiedDedicatedProfile(grant.profile.path, tier);
    return Boolean(profile && timingSafeEqual(profile.markerDigest, grant.profile.markerDigest));
  }

  /** Never redirect Carbon to Pro or Neon/Hydrogen/legacy Argon to another Google login. */
  canServeModel(model: unknown, now = Date.now()): boolean {
    return geminiWorkerModel(model) && this.isEnrolled(now, requiredGeminiAccount(model));
  }

  /**
   * Called only after a trusted Electron-native approval dialog. The short
   * code is displayed to the person there, who must enter it in the *specific*
   * dedicated browser's extension popup. Shared pairing alone is insufficient.
   */
  beginNativePairing(tier: GeminiAccountTier, profilePath: string, now = Date.now()):
    { tier: GeminiAccountTier; code: string } | null {
    if (process.env.COS_GEMINI_STAGING === '1' || (tier !== 'pro' && tier !== 'ultra')) return null;
    const profile = verifiedDedicatedProfile(profilePath, tier);
    if (!profile) return null;
    const code = randomBytes(8).toString('hex');
    if (tier === 'pro') this.profileChallenge = null;
    this.pending = { tier, profile, codeDigest: createHash('sha256').update(code).digest(),
      expiresAt: now + PAIRING_WINDOW_MS, attempts: 0 };
    return { tier, code };
  }

  /**
   * The browser may claim only a pending, human-confirmed pair. Never return
   * the code or any existing profile's proof; each successful pairing rotates
   * the account's grant and invalidates the code.
   */
  claimNativePairing(input: {
    code: string;
    browserId: string;
    extensionOrigin: string;
    host: string;
    bridgePort: number;
  }, now = Date.now()): { tier: GeminiAccountTier; proof?: string; challenge?: string } | null {
    const pending = this.pending;
    if (!pending || now > pending.expiresAt || pending.attempts >= 3) {
      this.pending = null;
      return null;
    }
    pending.attempts++;
    if (input.host !== 'browser' || !/^[a-f0-9]{16}$/.test(input.code) ||
        !timingSafeEqual(createHash('sha256').update(input.code).digest(), pending.codeDigest)) {
      if (pending.attempts >= 3) this.pending = null;
      return null;
    }
    // Burn the one-time code before any I/O or profile verification.
    this.pending = null;
    const profile = verifiedDedicatedProfile(pending.profile.path, pending.tier);
    if (!profile || !timingSafeEqual(profile.markerDigest, pending.profile.markerDigest)) return null;
    if (profile.chromeProfile7) {
      if (!EXTENSION_ORIGIN.test(input.extensionOrigin) || !BROWSER_ID.test(input.browserId) ||
          !Number.isInteger(input.bridgePort) || input.bridgePort < 1024 || input.bridgePort > 65535 ||
          process.env.COS_GEMINI_STAGING === '1') return null;
      const grant = { profile, browserId: input.browserId, extensionOrigin: input.extensionOrigin,
        bridgePort: input.bridgePort, createdAt: now };
      return { tier: 'pro', challenge: this.newProfileChallenge(grant, false, now) };
    }
    const proof = this.enrollAfterNativeApproval({
      approved: true, profilePath: profile.path, tier: pending.tier,
      extensionOrigin: input.extensionOrigin, browserId: input.browserId,
      bridgePort: input.bridgePort
    }, now);
    return proof ? { tier: pending.tier, proof } : null;
  }

  private newProfileChallenge(grant: Omit<Grant, 'secretDigest'>, renewal: boolean, now: number): string {
    const value = randomBytes(32).toString('hex');
    this.profileChallenge = { value, grant, previous: this.grants.get('pro'), renewal,
      expiresAt: now + PROFILE_CHALLENGE_MS };
    return value;
  }

  /** A discovery hint only. The challenge route still independently verifies the exact origin and profile. */
  mayOfferProfileRenewal(browserId: string | null, bridgePort: number | null, now = Date.now()): boolean {
    const grant = this.grants.get('pro');
    return !!grant?.profile.chromeProfile7 && grant.browserId === browserId && grant.bridgePort === bridgePort &&
      now >= grant.createdAt && process.env.COS_GEMINI_STAGING !== '1' && this.isEnrolled(now, 'pro');
  }

  beginProfileRenewal(evidence: BrowserIdentity, now = Date.now()): string | null {
    const grant = this.grants.get('pro');
    if (!grant?.profile.chromeProfile7 || !matchesBrowser(grant, evidence) || !this.isEnrolled(now) ||
        (this.pending?.tier === 'pro' && now <= this.pending.expiresAt) ||
        (this.profileChallenge && !this.profileChallenge.renewal && now <= this.profileChallenge.expiresAt)) return null;
    // Every caller gets a distinct challenge. A copied browser ID cannot
    // obtain the original caller's challenge and then redeem its disk write.
    return this.newProfileChallenge(grant, true, now);
  }

  completeProfileChallenge(evidence: BrowserIdentity, value: string, now = Date.now()):
    { tier: 'pro'; proof: string } | null {
    const request = this.profileChallenge;
    if (!request || !PROOF.test(value) || value !== request.value || now > request.expiresAt ||
        this.grants.get('pro') !== request.previous || !matchesBrowser(request.grant, evidence) ||
        process.env.COS_GEMINI_STAGING === '1' ||
        (request.renewal && !this.isEnrolled(now))) return null;
    const profile = verifiedApprovedChromeProfile7(request.grant.profile.path);
    if (!profile || !timingSafeEqual(profile.markerDigest, request.grant.profile.markerDigest) ||
        !sawGeminiProfileChallenge(profile.path, request.grant.extensionOrigin, value)) return null;
    this.profileChallenge = null;
    const proof = randomBytes(32).toString('hex');
    this.grants.set('pro', { ...request.grant, profile,
      secretDigest: createHash('sha256').update(proof, 'utf8').digest() });
    return { tier: 'pro', proof };
  }

  cancelPairing(): void {
    this.pending = null;
    if (!this.profileChallenge?.renewal) this.profileChallenge = null;
  }

  /**
   * Trusted native setup only: this method is NOT wired to an HTTP endpoint.
   * The user must independently confirm this exact previously enrolled
   * profile/extension pair before the UI may call it. Return the per-profile
   * secret once for an explicit native-to-extension handshake, never log it.
   */
  enrollAfterNativeApproval(input: {
    approved: boolean;
    profilePath: string;
    extensionOrigin: string;
    browserId: string;
    bridgePort: number;
    tier?: GeminiAccountTier;
  }, now = Date.now()): string | null {
    if (!input.approved || process.env.COS_GEMINI_STAGING === '1' ||
        !EXTENSION_ORIGIN.test(input.extensionOrigin) || !BROWSER_ID.test(input.browserId) ||
        !Number.isInteger(input.bridgePort) || input.bridgePort < 1024 || input.bridgePort > 65535) return null;
    const tier = input.tier ?? 'pro';
    if (tier !== 'pro' && tier !== 'ultra') return null;
    const profile = verifiedDedicatedProfile(input.profilePath, tier);
    if (!profile) return null;
    const proof = randomBytes(32).toString('hex');
    this.grants.set(tier, {
      profile,
      browserId: input.browserId,
      extensionOrigin: input.extensionOrigin,
      bridgePort: input.bridgePort,
      secretDigest: createHash('sha256').update(proof, 'utf8').digest(),
      createdAt: now
    });
    return proof;
  }

  verify(evidence: MainGeminiBrowserEvidence, now = Date.now()): boolean {
    return this.verifyForTier(evidence, 'pro', now) || this.verifyForTier(evidence, 'ultra', now);
  }

  authenticatedTier(evidence: MainGeminiBrowserEvidence, now = Date.now()): GeminiAccountTier | null {
    if (this.verifyForTier(evidence, 'pro', now)) return 'pro';
    return this.verifyForTier(evidence, 'ultra', now) ? 'ultra' : null;
  }

  /**
   * The main process stores this snapshot ONLY inside OS-encrypted secrets.bin.
   * It holds the proof's digest, never the plaintext proof; the browser keeps
   * its matching proof for this browser session only. Profile 7 can replace
   * that proof after a fresh path challenge during the original approval.
   */
  protectedSnapshot(tier: GeminiAccountTier): string | null {
    const grant = this.grants.get(tier);
    if (!grant || !this.isEnrolled(Date.now(), tier)) return null;
    return JSON.stringify({
      version: 1, tier, profilePath: grant.profile.path,
      profileDigest: grant.profile.markerDigest.toString('hex'),
      browserId: grant.browserId, extensionOrigin: grant.extensionOrigin,
      bridgePort: grant.bridgePort, proofDigest: grant.secretDigest.toString('hex'),
      createdAt: grant.createdAt
    });
  }

  restoreProtectedSnapshot(tier: GeminiAccountTier, raw: string | null, now = Date.now()): boolean {
    if (!raw || process.env.COS_GEMINI_STAGING === '1') return false;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      const row = parsed as Record<string, unknown>;
      if (row.version !== 1 || row.tier !== tier ||
          typeof row.profilePath !== 'string' || typeof row.profileDigest !== 'string' ||
          !PROOF.test(row.profileDigest) ||
          typeof row.browserId !== 'string' || !BROWSER_ID.test(row.browserId) ||
          typeof row.extensionOrigin !== 'string' || !EXTENSION_ORIGIN.test(row.extensionOrigin) ||
          typeof row.proofDigest !== 'string' || !PROOF.test(row.proofDigest) ||
          !Number.isInteger(row.bridgePort) || (row.bridgePort as number) < 1024 ||
          (row.bridgePort as number) > 65535 || !Number.isSafeInteger(row.createdAt) ||
          (row.createdAt as number) > now)
        return false;
      const profile = verifiedDedicatedProfile(row.profilePath, tier);
      if (!profile || !timingSafeEqual(profile.markerDigest, Buffer.from(row.profileDigest, 'hex')))
        return false;
      this.grants.set(tier, {
        profile, browserId: row.browserId, extensionOrigin: row.extensionOrigin,
        bridgePort: row.bridgePort as number,
        secretDigest: Buffer.from(row.proofDigest, 'hex'),
        createdAt: row.createdAt as number
      });
      return true;
    } catch { return false; }
  }

  verifyForTier(evidence: MainGeminiBrowserEvidence, tier: GeminiAccountTier, now = Date.now()): boolean {
    const grant = this.grants.get(tier);
    if (!grant || !evidence || !matchesBrowser(grant, evidence) ||
        typeof evidence.proof !== 'string' || !PROOF.test(evidence.proof) || !this.isEnrolled(now, tier)) return false;
    return timingSafeEqual(createHash('sha256').update(evidence.proof, 'utf8').digest(), grant.secretDigest);
  }

  verifyForModel(evidence: MainGeminiBrowserEvidence, model: unknown, now = Date.now()): boolean {
    return geminiWorkerModel(model) &&
      this.verifyForTier(evidence, requiredGeminiAccount(model), now);
  }

  revoke(tier?: GeminiAccountTier): void {
    this.pending = null;
    if (!tier || tier === 'pro') this.profileChallenge = null;
    if (tier) this.grants.delete(tier);
    else this.grants.clear();
  }
}

/** Process-local in source-only phase; no production enrollment is auto-loaded. */
export const mainGeminiBrowserOwner = new GeminiMainBrowserOwner();
