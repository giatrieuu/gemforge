/** Native-approved, profile-bound Gemini accounts. A shared bridge token never enrolls a profile. */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { GEMINI_ACCOUNT_TIERS, geminiAccountTierLabel, isGeminiAccountTier, geminiWorkerModel, requiredGeminiAccount, type GeminiAccountTier } from '../shared/gemini-account-routing.js';
import { resolveGeminiModel, type GeminiModelCatalog } from '../shared/gemini-models.js';
import { sawGeminiProfileChallenge } from './gemini-profile-challenge.js';
import { isAllowedChromeProfileDirectory, verifiedGeminiProfile, type VerifiedGeminiProfile } from './gemini-chrome-profiles.js';

const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;
const BROWSER_ID = /^[a-z0-9]{16,64}$/;
const PROOF = /^[a-f0-9]{64}$/;
const PAIRING_WINDOW_MS = 2 * 60 * 1000;
const PROFILE_CHALLENGE_MS = 30_000;
export const GEMINI_SLOT_PATTERN = /^(?:pro|ultra|education|slot-[a-z0-9]{12,32})$/;
export type GeminiSlotId = string;
export interface GeminiSlotInfo {
  id: string; label: string; tier: GeminiAccountTier; profile: string;
  active: boolean; valid: boolean; slotGeneration: number;
}

interface Grant {
  profile: VerifiedGeminiProfile;
  slotId: GeminiSlotId;
  tier: GeminiAccountTier;
  label: string;
  browserId: string;
  extensionOrigin: string;
  bridgePort: number;
  secretDigest: Buffer;
  createdAt: number;
  slotGeneration: number;
}

type PendingGrant = Omit<Grant, 'secretDigest' | 'slotGeneration'>;

export interface MainGeminiBrowserEvidence {
  browserId: string | null;
  extensionOrigin: string | null;
  host: string | null;
  proof: string | null;
  bridgePort: number | null;
}

type BrowserIdentity = Omit<MainGeminiBrowserEvidence, 'proof'>;

function matchesBrowser(grant: Pick<Grant, 'browserId' | 'extensionOrigin' | 'bridgePort'>, evidence: BrowserIdentity): boolean {
  return evidence.host === 'browser' && evidence.browserId === grant.browserId &&
    evidence.extensionOrigin === grant.extensionOrigin && evidence.bridgePort === grant.bridgePort;
}

export class GeminiMainBrowserOwner {
  private grants = new Map<GeminiSlotId, Grant>();
  /** Monotonic per-slot generation high-water mark retained across revoke/unpair and restarts. */
  private slotGenerations = new Map<GeminiSlotId, number>();
  private activeSlots: Partial<Record<GeminiAccountTier, GeminiSlotId>> = {};
  private displayedSlot: GeminiSlotId | null = null;
  private pending: {
    tier: GeminiAccountTier;
    slotId: GeminiSlotId;
    label: string;
    profile: VerifiedGeminiProfile;
    codeDigest: Buffer;
    expiresAt: number;
    attempts: number;
    // A native replacement pins the existing grant until the exact profile
    // proves the new extension. Never turn a stale approval into a new slot.
    repairPrevious?: Grant;
  } | null = null;
  private profileChallenges = new Map<GeminiSlotId, {
    value: string;
    grant: PendingGrant;
    previous: Grant | undefined;
    renewal: boolean;
    repair: boolean;
    expiresAt: number;
  }>();

  private nextSlotGeneration(slotId: GeminiSlotId): number {
    const currentGrantGen = this.grants.get(slotId)?.slotGeneration ?? 0;
    const highWater = Math.max(this.slotGenerations.get(slotId) ?? 0, currentGrantGen);
    const next = highWater + 1;
    this.slotGenerations.set(slotId, next);
    return next;
  }

  /** A tier resolves only to its explicitly selected account; never choose another slot silently. */
  private activeGrant(tier: GeminiAccountTier): Grant | undefined {
    const id = this.activeSlots[tier];
    const grant = id ? this.grants.get(id) : undefined;
    return grant?.tier === tier ? grant : undefined;
  }

  private grantForBrowser(evidence: BrowserIdentity): Grant | undefined {
    return [...this.grants.values()].find(grant => matchesBrowser(grant, evidence));
  }

  private validSlot(id: string, now = Date.now()): boolean {
    const grant = this.grants.get(id);
    if (!grant || now < grant.createdAt || process.env.COS_GEMINI_STAGING === '1') return false;
    const profile = verifiedGeminiProfile(grant.profile.path, grant.tier);
    return Boolean(profile && timingSafeEqual(profile.markerDigest, grant.profile.markerDigest));
  }

  slotTier(id: GeminiSlotId): GeminiAccountTier | null { return this.grants.get(id)?.tier ?? null; }

  tierForBrowser(evidence: BrowserIdentity): GeminiAccountTier | null {
    return this.grantForBrowser(evidence)?.tier ?? null;
  }

  slotIdForBrowserId(browserId: string | null): GeminiSlotId | null {
    if (!browserId) return null;
    for (const grant of this.grants.values())
      if (grant.browserId === browserId) return grant.slotId;
    return null;
  }

  listSlots(now = Date.now()): GeminiSlotInfo[] {
    return [...this.grants.values()].map(grant => ({
      id: grant.slotId, label: grant.label, tier: grant.tier,
      profile: grant.profile.path, active: this.activeSlots[grant.tier] === grant.slotId,
      valid: this.validSlot(grant.slotId, now),
      slotGeneration: grant.slotGeneration
    }));
  }

  /** Monotonic per-slot generation high-water marks (retained across revoke/unpair for secrets.bin persistence). */
  slotGenerationsSnapshot(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [slotId, gen] of this.slotGenerations) {
      if (GEMINI_SLOT_PATTERN.test(slotId) && Number.isSafeInteger(gen) && gen >= 1) {
        out[slotId] = gen;
      }
    }
    for (const [slotId, grant] of this.grants) {
      if (GEMINI_SLOT_PATTERN.test(slotId) && Number.isSafeInteger(grant.slotGeneration) && grant.slotGeneration >= 1) {
        out[slotId] = Math.max(out[slotId] ?? 0, grant.slotGeneration);
      }
    }
    return out;
  }

  /** Restores persisted per-slot generation high-water marks monotonically (never lowers existing values). */
  restoreSlotGenerations(map: Record<string, number> | null | undefined): void {
    if (!map || typeof map !== 'object' || Array.isArray(map)) return;
    for (const [slotId, rawGen] of Object.entries(map)) {
      if (!GEMINI_SLOT_PATTERN.test(slotId)) continue;
      if (typeof rawGen !== 'number' || !Number.isSafeInteger(rawGen) || rawGen < 1) continue;
      const existing = Math.max(
        this.slotGenerations.get(slotId) ?? 0,
        this.grants.get(slotId)?.slotGeneration ?? 0
      );
      this.slotGenerations.set(slotId, Math.max(existing, rawGen));
    }
  }

  /** Current monotonic generation of a valid enrolled slot, or null if absent/invalid. */
  slotGeneration(slotId: GeminiSlotId, now = Date.now()): number | null {
    const grant = this.grants.get(slotId);
    if (!grant || !this.validSlot(slotId, now)) return null;
    return grant.slotGeneration;
  }

  /**
   * True ONLY when `slotId` currently holds a valid enrolled grant with exact `generation`.
   * Fails closed if unpaired, re-enrolled with a higher generation, or profile marker is invalid.
   */
  isSlotGenerationCurrent(slotId: string, generation: number, now = Date.now()): boolean {
    if (!slotId || !Number.isSafeInteger(generation) || generation < 1) return false;
    const grant = this.grants.get(slotId);
    if (!grant || grant.slotGeneration !== generation) return false;
    return this.validSlot(slotId, now);
  }

  selectedSlots(): { pro: string | null; ultra: string | null; education: string | null } {
    return { pro: this.activeSlots.pro ?? null, ultra: this.activeSlots.ultra ?? null, education: this.activeSlots.education ?? null };
  }

  selectedSlot(): string | null { return this.displayedSlot; }

  /** Persist this value in OS-encrypted storage before publishing the selected grant. */
  activeSlotsSnapshot(nextSlot?: GeminiSlotId): string {
    const active = { ...this.activeSlots };
    if (nextSlot) {
      const grant = this.grants.get(nextSlot);
      if (!grant || !this.validSlot(nextSlot)) throw new Error('Gemini account slot is not verified');
      active[grant.tier] = nextSlot;
    }
    return JSON.stringify({ version: 1, pro: active.pro ?? null, ultra: active.ultra ?? null, education: active.education ?? null,
      selected: nextSlot ?? this.displayedSlot });
  }

  activeSlotsWithout(slotId: GeminiSlotId): string {
    const active = { ...this.activeSlots };
    for (const tier of GEMINI_ACCOUNT_TIERS)
      if (active[tier] === slotId) delete active[tier];
    return JSON.stringify({ version: 1, pro: active.pro ?? null, ultra: active.ultra ?? null, education: active.education ?? null,
      selected: this.displayedSlot === slotId ? null : this.displayedSlot });
  }

  pendingPairingSlotId(): GeminiSlotId | null { return this.pending?.slotId ?? null; }

  pendingPairingIsRepair(): boolean { return this.pending?.repairPrevious !== undefined; }

  challengeIsRepair(value: string): boolean {
    return [...this.profileChallenges.values()].some(request => request.value === value && request.repair);
  }

  hasActiveRepair(now = Date.now()): boolean {
    return Boolean(this.pending?.repairPrevious && now <= this.pending.expiresAt && this.pending.attempts < 3) ||
      [...this.profileChallenges.values()].some(request => request.repair && now <= request.expiresAt);
  }

  challengeSlotId(value: string): GeminiSlotId | null {
    return [...this.profileChallenges.values()].find(request => request.value === value)?.grant.slotId ?? null;
  }

  restoreActiveSlots(raw: string | null): boolean {
    if (!raw) {
      // Legacy permanent enrollments had one grant per tier and no selection key.
      for (const tier of GEMINI_ACCOUNT_TIERS) if (this.grants.has(tier)) this.activeSlots[tier] = tier;
      this.displayedSlot = this.activeSlots.pro ?? this.activeSlots.ultra ?? this.activeSlots.education ?? null;
      return true;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      const row = parsed as Record<string, unknown>;
      if (row.version !== 1) return false;
      const next: Partial<Record<GeminiAccountTier, GeminiSlotId>> = {};
      for (const tier of GEMINI_ACCOUNT_TIERS) {
        const id = row[tier];
        if (id === null || (tier === 'education' && id === undefined)) continue;
        if (typeof id !== 'string' || this.grants.get(id)?.tier !== tier) return false;
        next[tier] = id;
      }
      const selected = row.selected;
      if (selected !== undefined && selected !== null &&
          (typeof selected !== 'string' || !Object.values(next).includes(selected))) return false;
      this.activeSlots = next;
      this.displayedSlot = typeof selected === 'string' ? selected : (next.pro ?? next.ultra ?? next.education ?? null);
      return true;
    } catch { return false; }
  }

  selectSlot(id: GeminiSlotId): boolean {
    const grant = this.grants.get(id);
    if (!grant || !this.validSlot(id)) return false;
    this.activeSlots[grant.tier] = id;
    this.displayedSlot = id;
    return true;
  }

  /** Broker-side serialization may be armed only for a still-valid permanent grant. */
  isEnrolled(now = Date.now(), tier: GeminiAccountTier = 'pro'): boolean {
    const grant = this.activeGrant(tier);
    return Boolean(grant && this.validSlot(grant.slotId, now));
  }

  /** Never redirect Carbon to Pro or Neon/Hydrogen/legacy Argon to another Google login. */
  canServeModel(model: unknown, now = Date.now(), catalog?: GeminiModelCatalog | null, effort?: string | null): boolean {
    if (!geminiWorkerModel(model, catalog)) return false;
    const tier = requiredGeminiAccount(model, catalog);
    const slot = this.activeGrant(tier);
    if (!slot || !this.validSlot(slot.slotId, now)) return false;
    const resolved = resolveGeminiModel(model, catalog, { activeTier: tier, slotId: slot.slotId });
    if (resolved) return !effort || resolved.efforts.some(choice => choice === effort);
    // A legacy native picker suggestion may survive cold start, but not a
    // contradictory observation or a discovery belonging to another slot.
    const row = catalog?.models.find(item => item.id === model);
    return tier !== 'education' && ['neon', 'hydrogen', 'argon', 'carbon'].includes(model) &&
      !Object.keys(row?.slots ?? {}).length && (!row || row.seeded || row.status === 'available') &&
      (!effort || ['low', 'medium', 'high'].includes(effort));
  }

  /**
   * Called only after a trusted Electron-native approval dialog. The short
   * code is displayed to the person there, who must enter it in the *specific*
   * dedicated browser's extension popup. Shared pairing alone is insufficient.
   */
  beginNativePairing(tier: GeminiAccountTier, profilePath: string, now = Date.now(),
    slotId: GeminiSlotId = tier, label = geminiAccountTierLabel(tier)):
    { tier: GeminiAccountTier; slotId: string; code: string } | null {
    if (process.env.COS_GEMINI_STAGING === '1' || !GEMINI_SLOT_PATTERN.test(slotId) ||
        !isGeminiAccountTier(tier) || (isGeminiAccountTier(slotId) && slotId !== tier) ||
        !label.trim() || label.trim().length > 80) return null;
    const profile = verifiedGeminiProfile(profilePath, tier);
    if (this.grants.get(slotId)?.tier && this.grants.get(slotId)!.tier !== tier) return null;
    if (!profile || [...this.grants.values()].some(grant =>
      grant.slotId !== slotId && grant.profile.path.toLowerCase() === profile.path.toLowerCase())) return null;
    const code = randomBytes(8).toString('hex');
    this.profileChallenges.delete(slotId);
    this.pending = { tier, slotId, label: label.trim(), profile, codeDigest: createHash('sha256').update(code).digest(),
      expiresAt: now + PAIRING_WINDOW_MS, attempts: 0 };
    return { tier, slotId, code };
  }

  /** Trusted native approval only. The original account/profile is not selectable by
   * the caller: retain its slot, tier, label and exact registered account identity. */
  beginNativeRePairing(slotId: GeminiSlotId, expectedGeneration: number, now = Date.now()):
    { tier: GeminiAccountTier; slotId: string; code: string } | null {
    const grant = this.grants.get(slotId);
    if (!grant?.profile.chromeProfile || !this.isSlotGenerationCurrent(slotId, expectedGeneration, now)) return null;
    const pairing = this.beginNativePairing(grant.tier, grant.profile.path, now, slotId, grant.label);
    if (!pairing || !this.pending) return null;
    if (!timingSafeEqual(this.pending.profile.markerDigest, grant.profile.markerDigest)) {
      this.pending = null;
      return null;
    }
    this.pending.repairPrevious = grant;
    return pairing;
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
  }, now = Date.now()): { tier: GeminiAccountTier; slotId: string; proof?: string; challenge?: string } | null {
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
    if (pending.repairPrevious && (this.grants.get(pending.slotId) !== pending.repairPrevious ||
        !this.validSlot(pending.slotId, now))) return null;
    const profile = verifiedGeminiProfile(pending.profile.path, pending.tier);
    if (!profile || !timingSafeEqual(profile.markerDigest, pending.profile.markerDigest)) return null;
    if (profile.chromeProfile) {
      if (!EXTENSION_ORIGIN.test(input.extensionOrigin) || !BROWSER_ID.test(input.browserId) ||
          !Number.isInteger(input.bridgePort) || input.bridgePort < 1024 || input.bridgePort > 65535 ||
          process.env.COS_GEMINI_STAGING === '1') return null;
      const grant = { profile, slotId: pending.slotId, tier: pending.tier, label: pending.label,
        browserId: input.browserId, extensionOrigin: input.extensionOrigin, bridgePort: input.bridgePort, createdAt: now };
      if ([...this.grants.values()].some(other => other.slotId !== pending.slotId &&
          (other.profile.path.toLowerCase() === profile.path.toLowerCase() ||
            (other.browserId === input.browserId && other.extensionOrigin === input.extensionOrigin)))) return null;
      return { tier: pending.tier, slotId: pending.slotId, challenge: this.newProfileChallenge(grant, false, now, !!pending.repairPrevious) };
    }
    const proof = this.enrollAfterNativeApproval({
      approved: true, profilePath: profile.path, tier: pending.tier,
      extensionOrigin: input.extensionOrigin, browserId: input.browserId,
      bridgePort: input.bridgePort, slotId: pending.slotId, label: pending.label
    }, now);
    return proof ? { tier: pending.tier, slotId: pending.slotId, proof } : null;
  }

  private newProfileChallenge(grant: PendingGrant, renewal: boolean, now: number, repair = false): string {
    const cleanGrant: PendingGrant = {
      profile: grant.profile,
      slotId: grant.slotId,
      tier: grant.tier,
      label: grant.label,
      browserId: grant.browserId,
      extensionOrigin: grant.extensionOrigin,
      bridgePort: grant.bridgePort,
      createdAt: grant.createdAt
    };
    const value = randomBytes(32).toString('hex');
    this.profileChallenges.set(grant.slotId, { value, grant: cleanGrant, previous: this.grants.get(grant.slotId), renewal, repair,
      expiresAt: now + PROFILE_CHALLENGE_MS });
    return value;
  }

  /** A discovery hint only. The challenge route still independently verifies the exact origin and profile. */
  mayOfferProfileRenewal(browserId: string | null, bridgePort: number | null, now = Date.now()): boolean {
    return [...this.grants.values()].some(grant => Boolean(grant.profile.chromeProfile &&
      grant.browserId === browserId && grant.bridgePort === bridgePort && this.validSlot(grant.slotId, now)));
  }

  /** Whether at least one valid, permanently enrolled Chrome profile directory owns Gemini. */
  hasEnrolledChromeProfile(now = Date.now()): boolean {
    return this.enrolledChromeProfileDirectories(now).length > 0;
  }

  /** Direct Chrome profile directory names (e.g. `Profile 8`) currently enrolled for Gemini. */
  enrolledChromeProfileDirectories(now = Date.now()): string[] {
    if (process.env.COS_GEMINI_STAGING === '1') return [];
    const dirs = new Set<string>();
    for (const grant of this.grants.values()) {
      if (!grant.profile.chromeProfile || !this.validSlot(grant.slotId, now)) continue;
      const dir = path.basename(grant.profile.path);
      if (isAllowedChromeProfileDirectory(dir)) dirs.add(dir);
    }
    return [...dirs];
  }

  /**
   * Direct Chrome profile directory for a specific Gemini slot, or for the selected/active slot
   * when `slotId` is omitted/null. An explicit `slotId` never silently falls back to another slot.
   */
  chromeProfileDirectoryForSlot(slotId?: string | null, now = Date.now()): string | null {
    if (process.env.COS_GEMINI_STAGING === '1') return null;
    const directoryOf = (id: string | null | undefined): string | null => {
      if (!id) return null;
      const grant = this.grants.get(id);
      if (!grant?.profile.chromeProfile || !this.validSlot(grant.slotId, now)) return null;
      const dir = path.basename(grant.profile.path);
      return isAllowedChromeProfileDirectory(dir) ? dir : null;
    };
    if (slotId !== undefined && slotId !== null) return directoryOf(slotId);
    const preferred = [
      this.displayedSlot,
      this.activeSlots.pro ?? null,
      this.activeSlots.ultra ?? null,
      this.activeSlots.education ?? null
    ];
    for (const id of preferred) {
      const dir = directoryOf(id);
      if (dir) return dir;
    }
    const valid = this.enrolledChromeProfileDirectories(now);
    return valid.length === 1 ? valid[0]! : null;
  }

  beginProfileRenewal(evidence: BrowserIdentity, now = Date.now()): string | null {
    const grant = this.grantForBrowser(evidence);
    if (!grant?.profile.chromeProfile || !this.validSlot(grant.slotId, now) ||
        (this.pending?.slotId === grant.slotId && now <= this.pending.expiresAt) ||
        (this.profileChallenges.get(grant.slotId) &&
          !this.profileChallenges.get(grant.slotId)!.renewal &&
          now <= this.profileChallenges.get(grant.slotId)!.expiresAt)) return null;
    // Every caller gets a distinct challenge. A copied browser ID cannot
    // obtain the original caller's challenge and then redeem its disk write.
    return this.newProfileChallenge(grant, true, now);
  }

  completeProfileChallenge(evidence: BrowserIdentity, value: string, now = Date.now()):
    { tier: GeminiAccountTier; slotId: string; proof: string } | null {
    const request = [...this.profileChallenges.values()].find(item => item.value === value);
    if (!request || !PROOF.test(value) || value !== request.value || now > request.expiresAt ||
        this.grants.get(request.grant.slotId) !== request.previous || !matchesBrowser(request.grant, evidence) ||
        process.env.COS_GEMINI_STAGING === '1' ||
        ((request.renewal || request.repair) && !this.validSlot(request.grant.slotId, now))) return null;
    const profile = verifiedGeminiProfile(request.grant.profile.path, request.grant.tier);
    if (!profile || !timingSafeEqual(profile.markerDigest, request.grant.profile.markerDigest) ||
        !sawGeminiProfileChallenge(profile.path, request.grant.extensionOrigin, value)) return null;
    if ([...this.grants.values()].some(other => other.slotId !== request.grant.slotId &&
      (other.profile.path.toLowerCase() === profile.path.toLowerCase() ||
        (other.browserId === request.grant.browserId && other.extensionOrigin === request.grant.extensionOrigin)))) return null;
    this.profileChallenges.delete(request.grant.slotId);
    const proof = randomBytes(32).toString('hex');
    const slotGeneration = this.nextSlotGeneration(request.grant.slotId);
    this.grants.set(request.grant.slotId, { ...request.grant, profile,
      secretDigest: createHash('sha256').update(proof, 'utf8').digest(), slotGeneration });
    if (!request.repair && request.grant.slotId === request.grant.tier && !this.activeSlots[request.grant.tier])
      this.activeSlots[request.grant.tier] = request.grant.tier;
    if (!request.repair && request.grant.slotId === request.grant.tier && !this.displayedSlot)
      this.displayedSlot = request.grant.slotId;
    return { tier: request.grant.tier, slotId: request.grant.slotId, proof };
  }

  cancelPairing(): void {
    this.pending = null;
    for (const [slotId, request] of this.profileChallenges)
      if (!request.renewal) this.profileChallenges.delete(slotId);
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
    slotId?: GeminiSlotId;
    label?: string;
  }, now = Date.now()): string | null {
    if (!input.approved || process.env.COS_GEMINI_STAGING === '1' ||
        !EXTENSION_ORIGIN.test(input.extensionOrigin) || !BROWSER_ID.test(input.browserId) ||
        !Number.isInteger(input.bridgePort) || input.bridgePort < 1024 || input.bridgePort > 65535) return null;
    const tier = input.tier ?? 'pro';
    const slotId = input.slotId ?? tier;
    const label = (input.label ?? geminiAccountTierLabel(tier)).trim();
    if (!isGeminiAccountTier(tier) || !GEMINI_SLOT_PATTERN.test(slotId) ||
        (isGeminiAccountTier(slotId) && slotId !== tier) || !label || label.length > 80) return null;
    const profile = verifiedGeminiProfile(input.profilePath, tier);
    if (this.grants.get(slotId)?.tier && this.grants.get(slotId)!.tier !== tier) return null;
    if (!profile || [...this.grants.values()].some(grant => grant.slotId !== slotId &&
      (grant.profile.path.toLowerCase() === profile.path.toLowerCase() ||
        (grant.browserId === input.browserId && grant.extensionOrigin === input.extensionOrigin)))) return null;
    const proof = randomBytes(32).toString('hex');
    const slotGeneration = this.nextSlotGeneration(slotId);
    this.grants.set(slotId, {
      profile, slotId, tier, label,
      browserId: input.browserId,
      extensionOrigin: input.extensionOrigin,
      bridgePort: input.bridgePort,
      secretDigest: createHash('sha256').update(proof, 'utf8').digest(),
      createdAt: now,
      slotGeneration
    });
    // Preserve the legacy single-account behavior; a new named slot must be selected explicitly.
    if (slotId === tier && !this.activeSlots[tier]) this.activeSlots[tier] = tier;
    if (slotId === tier && !this.displayedSlot) this.displayedSlot = tier;
    return proof;
  }

  verify(evidence: MainGeminiBrowserEvidence, now = Date.now()): boolean {
    return [...this.grants.values()].some(grant => this.verifySlot(evidence, grant.slotId, now));
  }

  authenticatedTier(evidence: MainGeminiBrowserEvidence, now = Date.now()): GeminiAccountTier | null {
    return GEMINI_ACCOUNT_TIERS.find(tier => this.verifyForTier(evidence, tier, now)) ?? null;
  }

  /**
   * The paired account slot this exact browser proves, whether or not it is the selected one
   * for its tier. Model discovery and a cross-account resume address a specific slot; work that
   * follows the selected account keeps using `authenticatedTier`.
   */
  authenticatedSlot(evidence: MainGeminiBrowserEvidence, now = Date.now()): { slotId: GeminiSlotId; tier: GeminiAccountTier; slotGeneration: number } | null {
    for (const grant of this.grants.values())
      if (this.verifySlot(evidence, grant.slotId, now)) {
        return { slotId: grant.slotId, tier: grant.tier, slotGeneration: grant.slotGeneration };
      }
    return null;
  }

  /** Used only for rollback after OS-encrypted persistence refuses a newly enrolled grant. */
  snapshotForBrowser(evidence: BrowserIdentity): string | null {
    const grant = this.grantForBrowser(evidence);
    return grant ? this.protectedSnapshot(grant.slotId) : null;
  }

  /**
   * The main process stores this snapshot ONLY inside OS-encrypted secrets.bin.
   * It holds the proof's digest, never the plaintext proof; the browser keeps
   * its matching proof for this browser session only. Profile 7 can replace
   * that proof after a fresh path challenge during the original approval.
   */
  protectedSnapshot(slotId: GeminiSlotId): string | null {
    const grant = this.grants.get(slotId);
    if (!grant || !this.validSlot(slotId)) return null;
    return JSON.stringify({
      version: slotId === grant.tier ? 1 : 2,
      tier: grant.tier,
      ...(slotId === grant.tier ? {} : { slotId, label: grant.label }),
      profilePath: grant.profile.path,
      profileDigest: grant.profile.markerDigest.toString('hex'),
      browserId: grant.browserId, extensionOrigin: grant.extensionOrigin,
      bridgePort: grant.bridgePort, proofDigest: grant.secretDigest.toString('hex'),
      createdAt: grant.createdAt,
      slotGeneration: grant.slotGeneration
    });
  }

  restoreProtectedSnapshot(slotId: GeminiSlotId, raw: string | null, now = Date.now()): boolean {
    if (!raw || process.env.COS_GEMINI_STAGING === '1') return false;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      const row = parsed as Record<string, unknown>;
      const tier = row.tier;
      const hasGeneration = row.slotGeneration !== undefined;
      if (!isGeminiAccountTier(tier) || !GEMINI_SLOT_PATTERN.test(slotId) ||
          (isGeminiAccountTier(slotId) && slotId !== tier) ||
          !(row.version === 1 && slotId === tier || row.version === 2 && row.slotId === slotId && slotId !== tier &&
            typeof row.label === 'string' && row.label.trim().length > 0 && row.label.length <= 80) ||
          typeof row.profilePath !== 'string' || typeof row.profileDigest !== 'string' ||
          !PROOF.test(row.profileDigest) ||
          typeof row.browserId !== 'string' || !BROWSER_ID.test(row.browserId) ||
          typeof row.extensionOrigin !== 'string' || !EXTENSION_ORIGIN.test(row.extensionOrigin) ||
          typeof row.proofDigest !== 'string' || !PROOF.test(row.proofDigest) ||
          !Number.isInteger(row.bridgePort) || (row.bridgePort as number) < 1024 ||
          (row.bridgePort as number) > 65535 || !Number.isSafeInteger(row.createdAt) ||
          (row.createdAt as number) > now ||
          (hasGeneration && (!Number.isSafeInteger(row.slotGeneration) || (row.slotGeneration as number) < 1)))
        return false;
      const profile = verifiedGeminiProfile(row.profilePath, tier);
      if (!profile || !timingSafeEqual(profile.markerDigest, Buffer.from(row.profileDigest, 'hex')))
        return false;
      if ([...this.grants.values()].some(grant => grant.slotId !== slotId &&
        (grant.profile.path.toLowerCase() === profile.path.toLowerCase() ||
          (grant.browserId === row.browserId && grant.extensionOrigin === row.extensionOrigin)))) return false;
      const parsedGeneration = hasGeneration ? (row.slotGeneration as number) : 1;
      const priorHighWater = this.slotGenerations.get(slotId);
      const slotGeneration = priorHighWater === undefined
        ? parsedGeneration
        : (!this.grants.has(slotId) && parsedGeneration >= priorHighWater)
          ? parsedGeneration
          : Math.max(parsedGeneration, priorHighWater + 1);
      this.slotGenerations.set(slotId, slotGeneration);
      this.grants.set(slotId, {
        profile, slotId, tier, label: row.version === 1 ? tier : (row.label as string).trim(),
        browserId: row.browserId, extensionOrigin: row.extensionOrigin,
        bridgePort: row.bridgePort as number,
        secretDigest: Buffer.from(row.proofDigest, 'hex'),
        createdAt: row.createdAt as number,
        slotGeneration
      });
      if (slotId === tier && !this.activeSlots[tier]) this.activeSlots[tier] = tier;
      if (slotId === tier && !this.displayedSlot) this.displayedSlot = tier;
      return true;
    } catch { return false; }
  }

  verifyForTier(evidence: MainGeminiBrowserEvidence, tier: GeminiAccountTier, now = Date.now()): boolean {
    const grant = this.activeGrant(tier);
    return grant ? this.verifySlot(evidence, grant.slotId, now) : false;
  }

  private verifySlot(evidence: MainGeminiBrowserEvidence, slotId: GeminiSlotId, now = Date.now()): boolean {
    const grant = this.grants.get(slotId);
    if (!grant || !evidence || !matchesBrowser(grant, evidence) ||
        typeof evidence.proof !== 'string' || !PROOF.test(evidence.proof) || !this.validSlot(slotId, now)) return false;
    return timingSafeEqual(createHash('sha256').update(evidence.proof, 'utf8').digest(), grant.secretDigest);
  }

  verifyForModel(evidence: MainGeminiBrowserEvidence, model: unknown, now = Date.now(), catalog?: GeminiModelCatalog | null): boolean {
    return geminiWorkerModel(model, catalog) && this.canServeModel(model, now, catalog) &&
      this.verifyForTier(evidence, requiredGeminiAccount(model, catalog), now);
  }

  revoke(slotId?: GeminiSlotId): void {
    if (!slotId) {
      for (const id of this.grants.keys()) this.nextSlotGeneration(id);
      this.pending = null;
      this.profileChallenges.clear();
      this.grants.clear();
      this.activeSlots = {};
      this.displayedSlot = null;
      return;
    }
    if (this.pending?.slotId === slotId) this.pending = null;
    this.profileChallenges.delete(slotId);
    const tier = this.grants.get(slotId)?.tier;
    if (this.grants.has(slotId) || this.slotGenerations.has(slotId)) this.nextSlotGeneration(slotId);
    this.grants.delete(slotId);
    if (tier && this.activeSlots[tier] === slotId) delete this.activeSlots[tier];
    if (this.displayedSlot === slotId) this.displayedSlot = null;
  }
}

/** Process-local in source-only phase; no production enrollment is auto-loaded. */
export const mainGeminiBrowserOwner = new GeminiMainBrowserOwner();
