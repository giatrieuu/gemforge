import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { GeminiMainBrowserOwner } from '../src/main/gemini-main-browser-owner.js';
import { recordChatObservations, resetRecorderForTests } from '../src/main/session/recorder.js';
import {
  createSession,
  findSessionByConversation,
  getSession,
  initSessionStore,
  listUsageSessions,
  reserveDurableGeminiConversationSlot,
  resetSessionStoreForTests,
  sessionsRoot
} from '../src/main/session/store.js';
import { defaultGeminiCatalogModels, type GeminiModelCatalog } from '../src/shared/gemini-models.js';

const extensionOrigin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const browserId = 'dedicatedgeminibrowser0001';
const bridgePort = 8765;
let temp: string | null = null;
const owner = new GeminiMainBrowserOwner();

function profileChallengeLog(challenge: string): Buffer {
  const key = Buffer.from('cosGeminiProfileChallenge');
  const value = Buffer.from(JSON.stringify(challenge));
  const batch = Buffer.concat([Buffer.alloc(8), Buffer.from([1, 0, 0, 0, 1, key.length]), key,
    Buffer.from([value.length]), value]);
  const header = Buffer.alloc(7);
  header.writeUInt16LE(batch.length, 4);
  header[6] = 1;
  let crc = 0xffffffff;
  for (const byte of Buffer.concat([header.subarray(6), batch])) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0x82f63b78 : 0);
  }
  crc = ~crc;
  header.writeUInt32LE((((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0);
  return Buffer.concat([header, batch]);
}

function profile(): string {
  temp = mkdtempSync(path.join(os.tmpdir(), 'cos-gemini-enrollment-'));
  const directory = path.join(temp, 'gemini-staging-chrome-profile');
  mkdirSync(directory);
  writeFileSync(path.join(directory, '.cos-staging-profile.json'),
    JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile: directory }));
  return directory;
}
function ultraProfile(): string {
  if (!temp) temp = mkdtempSync(path.join(os.tmpdir(), 'cos-gemini-enrollment-'));
  const directory = path.join(temp, 'gemini-ultra-chrome-profile');
  mkdirSync(directory);
  writeFileSync(path.join(directory, '.cos-gemini-ultra-profile.json'),
    JSON.stringify({ owner: 'cos-gemini-ultra-v1', profile: directory }));
  return directory;
}
afterEach(() => {
  owner.revoke();
  if (temp) { rmSync(temp, { recursive: true, force: true }); temp = null; }
});

describe('main Gemini browser owner cannot be inferred from ordinary extension pairing', () => {
  it('retains independent Pro/Ultra/Education slots, switches the active Pro without mixing proofs, and restores after restart', () => {
    if (process.platform !== 'win32') return;
    temp = mkdtempSync(path.join(process.cwd(), '.gemforge-owner-slots-'));
    const localAppData = path.join(temp, 'local');
    const userData = path.join(localAppData, 'Google', 'Chrome', 'User Data');
    const folders = ['Profile 8', 'Profile 9', 'Profile 10', 'Profile 12'];
    for (const folder of folders) mkdirSync(path.join(userData, folder), { recursive: true });
    const statePath = path.join(userData, 'Local State');
    const emailMap: Record<string, { user_name: string }> = Object.fromEntries(folders.map((folder, i) =>
      [folder, { user_name: `account${i}@example.test` }]));
    const saveState = () => writeFileSync(statePath, JSON.stringify({ profile: { info_cache: emailMap } }));
    saveState();
    const oldAppData = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = localAppData;
    try {
      const isolated = new GeminiMainBrowserOwner();
      const slots = [
        { id: `slot-${'a'.repeat(16)}`, tier: 'pro' as const, label: 'Primary Pro', profile: folders[0]!, browser: 'profileeightbrowser001' },
        { id: `slot-${'b'.repeat(16)}`, tier: 'pro' as const, label: 'Backup Pro', profile: folders[1]!, browser: 'profileninebrowser0002' },
        { id: `slot-${'c'.repeat(16)}`, tier: 'ultra' as const, label: 'Ultra', profile: folders[2]!, browser: 'profiletenbrowser00003' },
        { id: `slot-${'d'.repeat(16)}`, tier: 'education' as const, label: 'Student', profile: folders[3]!, browser: 'profiletwelvebrowser004' }
      ];
      const proofs = new Map<string, string>();
      for (const slot of slots) {
        const profilePath = path.join(userData, slot.profile);
        const code = isolated.beginNativePairing(slot.tier, profilePath, Date.now(), slot.id, slot.label)?.code;
        expect(code).toMatch(/^[a-f0-9]{16}$/);
        const identity = { browserId: slot.browser, extensionOrigin, host: 'browser', bridgePort };
        const claim = isolated.claimNativePairing({ ...identity, code: code! });
        expect(claim).toMatchObject({ slotId: slot.id, tier: slot.tier });
        expect(claim?.proof).toBeUndefined();
        const store = path.join(profilePath, 'Local Extension Settings', extensionOrigin.slice('chrome-extension://'.length));
        mkdirSync(store, { recursive: true });
        writeFileSync(path.join(store, '000003.log'), profileChallengeLog(claim!.challenge!));
        const grant = isolated.completeProfileChallenge(identity, claim!.challenge!);
        expect(grant?.slotId).toBe(slot.id);
        expect(grant?.proof).toMatch(/^[a-f0-9]{64}$/);
        proofs.set(slot.id, grant!.proof);
      }
      expect(isolated.listSlots()).toHaveLength(4);
      expect(isolated.isEnrolled()).toBe(false); // named slots need explicit selection
      expect(isolated.selectSlot(slots[0]!.id)).toBe(true);
      expect(isolated.selectSlot(slots[2]!.id)).toBe(true);
      const evidence = (index: number) => ({
        browserId: slots[index]!.browser, extensionOrigin, host: 'browser', bridgePort,
        proof: proofs.get(slots[index]!.id)!
      });
      expect(isolated.authenticatedTier(evidence(0))).toBe('pro');
      expect(isolated.authenticatedTier(evidence(1))).toBeNull();
      expect(isolated.authenticatedTier(evidence(2))).toBe('ultra');
      expect(isolated.verifyForModel(evidence(0), 'carbon')).toBe(false);
      expect(isolated.verifyForModel(evidence(2), 'neon')).toBe(false);
      expect(isolated.selectSlot(slots[3]!.id)).toBe(true);
      expect(isolated.authenticatedTier(evidence(3))).toBe('education');
      expect(isolated.verifyForModel(evidence(3), 'neon')).toBe(false);
      expect(isolated.canServeModel('education-g4-neon')).toBe(false);
      const catalog: GeminiModelCatalog = { state: 'ready', requestedAt: null, observedAt: Date.now(), models: [
        ...defaultGeminiCatalogModels(),
        { id: 'education-g4-neon', candidateId: 'g4-neon', modeId: 'edu-neon', label: '4 Neon', generation: 4,
          nativeName: 'Neon', accountTier: 'education', supportsThinking: true, efforts: ['high'], status: 'available', observedAt: Date.now(),
          slots: { [slots[3]!.id]: { status: 'available', modeId: 'edu-neon', observedAt: Date.now(), efforts: ['high'] } } }
      ] };
      expect(isolated.verifyForModel(evidence(3), 'education-g4-neon', Date.now(), catalog)).toBe(true);
      expect(isolated.verifyForModel(evidence(0), 'education-g4-neon', Date.now(), catalog)).toBe(false);
      expect(isolated.selectSlot(slots[2]!.id)).toBe(true);

      const activeSnapshot = isolated.activeSlotsSnapshot();
      const restarted = new GeminiMainBrowserOwner();
      for (const slot of slots) {
        const saved = isolated.protectedSnapshot(slot.id);
        expect(saved).toContain('"version":2');
        expect(saved).not.toContain(proofs.get(slot.id)!);
        expect(restarted.restoreProtectedSnapshot(slot.id, saved)).toBe(true);
      }
      expect(restarted.restoreActiveSlots(activeSnapshot)).toBe(true);
      expect(restarted.selectedSlot()).toBe(slots[2]!.id);
      expect(restarted.authenticatedTier(evidence(0))).toBe('pro');
      expect(restarted.selectSlot(slots[1]!.id)).toBe(true);
      expect(restarted.authenticatedTier(evidence(0))).toBeNull();
      expect(restarted.authenticatedTier(evidence(1))).toBe('pro');
      expect(restarted.authenticatedTier(evidence(2))).toBe('ultra');
      expect(restarted.authenticatedTier(evidence(3))).toBe('education');
      expect(restarted.verifyForModel(evidence(3), 'education-g4-neon', Date.now(), catalog)).toBe(true);
      expect(restarted.revoke(slots[3]!.id)).toBeUndefined();
      expect(restarted.authenticatedTier(evidence(3))).toBeNull();
      expect(restarted.canServeModel('education-g4-neon', Date.now(), catalog)).toBe(false);
      expect(restarted.restoreActiveSlots(JSON.stringify({ version: 1, pro: slots[2]!.id, ultra: slots[1]!.id }))).toBe(false);

      emailMap['Profile 9'] = { user_name: 'different@example.test' };
      saveState();
      expect(restarted.listSlots().find(s => s.id === slots[1]!.id)?.valid).toBe(false);
      expect(restarted.canServeModel('neon')).toBe(false);
      restarted.revoke(slots[1]!.id);
      expect(restarted.isEnrolled()).toBe(false); // no silent fallback to Pro #1
      expect(restarted.verifyForModel(evidence(2), 'carbon')).toBe(true);
    } finally {
      if (oldAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = oldAppData;
    }
  });

  it('refuses reusing one Chrome profile or browser identity for a second named slot', () => {
    const primary = profile();
    const secondRoot = path.join(temp!, 'second');
    const backup = path.join(secondRoot, 'gemini-staging-chrome-profile');
    mkdirSync(backup, { recursive: true });
    writeFileSync(path.join(backup, '.cos-staging-profile.json'),
      JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile: backup }));
    const slotA = `slot-${'a'.repeat(16)}`;
    const slotB = `slot-${'b'.repeat(16)}`;
    const isolated = new GeminiMainBrowserOwner();
    const approved = { approved: true, tier: 'pro' as const, extensionOrigin, bridgePort, browserId, slotId: slotA, profilePath: primary };
    expect(isolated.enrollAfterNativeApproval(approved)).toMatch(/^[a-f0-9]{64}$/);
    expect(isolated.beginNativePairing('pro', primary, Date.now(), slotB, 'Duplicate')).toBeNull();
    expect(isolated.enrollAfterNativeApproval({ ...approved, slotId: slotB, profilePath: backup })).toBeNull();
    expect(isolated.enrollAfterNativeApproval({ ...approved, slotId: slotB, browserId: 'anotherdedicatedbrowserid', profilePath: backup })).toMatch(/^[a-f0-9]{64}$/);
    expect(isolated.listSlots()).toHaveLength(2);
  });
  it('pairs and renews the native-approved Profile 8 but refuses reserved CoS Profiles 3 and 7', () => {
    if (process.platform !== 'win32') return;
    temp = mkdtempSync(path.join(os.tmpdir(), 'cos-profile7-enrollment-'));
    const localAppData = path.join(temp, 'LocalAppData');
    const userData = path.join(localAppData, 'Google', 'Chrome', 'User Data');
    const profile8 = path.join(userData, 'Profile 8');
    const profile7 = path.join(userData, 'Profile 7');
    const profile3 = path.join(userData, 'Profile 3');
    mkdirSync(profile8, { recursive: true });
    mkdirSync(profile7);
    mkdirSync(profile3);
    const stateFile = path.join(userData, 'Local State');
    const registered = (email: string) => JSON.stringify({ profile: { info_cache: {
      'Profile 8': { user_name: email }, 'Profile 7': { user_name: 'reserved@example.test' },
      'Profile 3': { user_name: 'other@example.test' }
    } } });
    writeFileSync(stateFile, registered('approved@example.test'));
    const publish = (profilePath: string, challenge: string, contents = profileChallengeLog(challenge)) => {
      const extensionId = extensionOrigin.slice('chrome-extension://'.length);
      const store = path.join(profilePath, 'Local Extension Settings', extensionId);
      mkdirSync(store, { recursive: true });
      writeFileSync(path.join(store, '000003.log'), contents);
    };
    const previous = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = localAppData;
    try {
      const isolated = new GeminiMainBrowserOwner();
      expect(isolated.beginNativePairing('pro', profile3)).toBeNull();
      expect(isolated.beginNativePairing('pro', profile7)).toBeNull();
      const code = isolated.beginNativePairing('pro', profile8)?.code;
      expect(code).toMatch(/^[a-f0-9]{16}$/);
      expect(isolated.isEnrolled()).toBe(false);
      const identity = { browserId, extensionOrigin, host: 'browser', bridgePort };
      const claim = isolated.claimNativePairing({ ...identity, code: code! });
      expect(claim).toMatchObject({ tier: 'pro', challenge: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(claim?.proof).toBeUndefined();
      expect(isolated.isEnrolled()).toBe(false);
      publish(profile3, claim!.challenge!);
      expect(isolated.completeProfileChallenge(identity, claim!.challenge!)).toBeNull();
      publish(profile8, claim!.challenge!);
      const grant = isolated.completeProfileChallenge(identity, claim!.challenge!);
      expect(grant?.proof).toMatch(/^[a-f0-9]{64}$/);
      expect(isolated.isEnrolled()).toBe(true);
      expect(isolated.claimNativePairing({ code: code!, browserId, extensionOrigin,
        host: 'browser', bridgePort })).toBeNull();
      expect(isolated.verify({ browserId, extensionOrigin, host: 'browser', bridgePort,
        proof: grant!.proof })).toBe(true);
      const restarted = new GeminiMainBrowserOwner();
      expect(restarted.restoreProtectedSnapshot('pro', isolated.protectedSnapshot('pro'))).toBe(true);
      const saved = JSON.parse(isolated.protectedSnapshot('pro')!);
      const first = restarted.beginProfileRenewal(identity)!;
      const second = restarted.beginProfileRenewal(identity)!;
      expect(second).not.toBe(first);
      publish(profile8, first);
      // A clone gets its own challenge. It cannot redeem the first caller's
      // marker with the second challenge, even when both have the same browser ID.
      publish(profile3, second);
      expect(restarted.completeProfileChallenge(identity, second)).toBeNull();
      publish(profile8, second, Buffer.from(JSON.stringify({ cosGeminiProfileChallenge: second })));
      expect(restarted.completeProfileChallenge(identity, second)).toBeNull();
      publish(profile8, second);
      expect(restarted.completeProfileChallenge({ ...identity, bridgePort: 9999 }, second)).toBeNull();
      const renewed = restarted.completeProfileChallenge(identity, second);
      expect(renewed?.proof).not.toBe(grant?.proof);
      expect(restarted.verify({ ...identity, proof: renewed?.proof ?? null })).toBe(true);
      expect(restarted.verify({ ...identity, proof: grant?.proof ?? null })).toBe(false);
      expect(restarted.completeProfileChallenge(identity, second)).toBeNull();
      const startedAt = Date.now();
      const expires = restarted.beginProfileRenewal(identity, startedAt)!;
      publish(profile8, expires);
      expect(restarted.completeProfileChallenge(identity, expires, startedAt + 30_001)).toBeNull();
      const thirtyDaysLater = saved.createdAt + 30 * 24 * 60 * 60 * 1000;
      expect(restarted.isEnrolled(thirtyDaysLater)).toBe(true);
      expect(restarted.mayOfferProfileRenewal(identity.browserId, identity.bridgePort, thirtyDaysLater)).toBe(true);
      expect(restarted.beginProfileRenewal(identity, thirtyDaysLater)).toMatch(/^[a-f0-9]{64}$/);
      expect(new GeminiMainBrowserOwner().restoreProtectedSnapshot('pro', isolated.protectedSnapshot('pro'), thirtyDaysLater)).toBe(true);
      expect(restarted.isEnrolled(saved.createdAt - 1)).toBe(false);
      writeFileSync(stateFile, registered('different@example.test'));
      expect(isolated.isEnrolled()).toBe(false);
      expect(restarted.beginProfileRenewal(identity)).toBeNull();
      expect(isolated.verify({ browserId, extensionOrigin, host: 'browser', bridgePort,
        proof: grant!.proof })).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = previous;
    }
  });
  it('defaults to no grant, even with matching browser id and extension', () => {
    expect(owner.verify({ browserId, extensionOrigin, host: 'browser', proof: 'a'.repeat(64), bridgePort })).toBe(false);
  });

  it('requires explicit native approval and the exact dedicated Chrome profile marker', () => {
    const folder = profile();
    const args = { approved: true, profilePath: folder, extensionOrigin, browserId, bridgePort };
    expect(owner.enrollAfterNativeApproval({ ...args, approved: false })).toBeNull();
    expect(owner.enrollAfterNativeApproval({ ...args, profilePath: path.dirname(folder) })).toBeNull();
    const proof = owner.enrollAfterNativeApproval(args);
    expect(proof).toMatch(/^[a-f0-9]{64}$/);
    expect(owner.verify({ browserId, extensionOrigin, host: 'browser', proof, bridgePort })).toBe(true);
  });

  it('refuses different port, browser, extension origin, host or per-profile secret', () => {
    const proof = owner.enrollAfterNativeApproval({ approved: true, profilePath: profile(),
      extensionOrigin, browserId, bridgePort })!;
    const correct = { browserId, extensionOrigin, host: 'browser', proof, bridgePort };
    for (const wrong of [{ browserId: 'anotherprofile12345' }, { extensionOrigin: 'chrome-extension://' + 'b'.repeat(32) },
      { host: 'cos' }, { bridgePort: 18765 }, { proof: 'b'.repeat(64) }, { proof: null }]) {
      expect(owner.verify({ ...correct, ...wrong })).toBe(false);
    }
    owner.revoke();
    expect(owner.verify(correct)).toBe(false);
  });

  it('keeps permanent grants across days while rejecting future-dated timestamps or marker changes', () => {
    const folder = profile();
    const now = Date.now();
    const proof = owner.enrollAfterNativeApproval({ approved: true, profilePath: folder,
      extensionOrigin, browserId, bridgePort }, now)!;
    const evidence = { browserId, extensionOrigin, host: 'browser', proof, bridgePort };
    expect(owner.verify(evidence, now + 30 * 24 * 60 * 60 * 1000)).toBe(true);
    expect(owner.verify(evidence, now - 1)).toBe(false);
    writeFileSync(path.join(folder, '.cos-staging-profile.json'),
      JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile: folder, altered: true }));
    expect(owner.verify(evidence)).toBe(false);
  });

  it('refuses symlinked profiles and marker symlinks instead of following into user Chrome', () => {
    const folder = profile();
    const args = { approved: true, extensionOrigin, browserId, bridgePort };
    const marker = path.join(folder, '.cos-staging-profile.json');
    const original = path.join(temp!, 'marker.json');
    writeFileSync(original, JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile: folder }));
    rmSync(marker);
    try {
      symlinkSync(original, marker);
      expect(owner.enrollAfterNativeApproval({ ...args, profilePath: folder })).toBeNull();
    } catch (error) {
      if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      // On locked-down Windows, creating a file symlink requires Developer
      // Mode. A directory junction is allowed and still tests the refusal to
      // follow a profile path into another browser's data directory.
      const alternate = path.join(temp!, 'alternate');
      mkdirSync(alternate);
      const link = path.join(alternate, 'gemini-staging-chrome-profile');
      symlinkSync(folder, link, 'junction');
      expect(owner.enrollAfterNativeApproval({ ...args, profilePath: link })).toBeNull();
    }
  });

  it('independently binds Ultra Carbon and Pro Argon to their respective browser identities', () => {
    const proPath = profile();
    const ultraPath = ultraProfile();
    const ultraBrowserId = 'ultradedicatedbrowser0001';
    const proProof = owner.enrollAfterNativeApproval({
      approved: true, profilePath: proPath, extensionOrigin, browserId, bridgePort, tier: 'pro'
    });
    const ultraProof = owner.enrollAfterNativeApproval({
      approved: true, profilePath: ultraPath, extensionOrigin, browserId: ultraBrowserId, bridgePort, tier: 'ultra'
    });
    expect(proProof).toMatch(/^[a-f0-9]{64}$/);
    expect(ultraProof).toMatch(/^[a-f0-9]{64}$/);
    expect(ultraProof).not.toBe(proProof);
    const pro = { browserId, extensionOrigin, host: 'browser', proof: proProof, bridgePort };
    const ultra = { browserId: ultraBrowserId, extensionOrigin, host: 'browser', proof: ultraProof, bridgePort };
    expect(owner.authenticatedTier(pro)).toBe('pro');
    expect(owner.authenticatedTier(ultra)).toBe('ultra');
    expect(owner.verifyForModel(pro, 'argon')).toBe(true);
    expect(owner.verifyForModel(pro, 'hydrogen')).toBe(true);
    expect(owner.verifyForModel(pro, 'carbon')).toBe(false);
    expect(owner.verifyForModel(ultra, 'carbon')).toBe(true);
    expect(owner.verifyForModel(ultra, 'argon')).toBe(false);
    owner.revoke('ultra');
    expect(owner.verifyForModel(ultra, 'carbon')).toBe(false);
    expect(owner.verifyForModel(pro, 'argon')).toBe(true);
  });

  it('requires a native-approved short-lived one-time code before issuing a browser proof', () => {
    const folder = profile();
    const now = Date.now();
    const code = owner.beginNativePairing('pro', folder, now)?.code;
    expect(code).toMatch(/^[a-f0-9]{16}$/);
    const claim = { code: code!, browserId, extensionOrigin, host: 'browser', bridgePort };
    expect(owner.claimNativePairing({ ...claim, code: 'f'.repeat(16) }, now + 1)).toBeNull();
    expect(owner.claimNativePairing({ ...claim, host: 'cos' }, now + 2)).toBeNull();
    expect(owner.verify({ ...claim, proof: code ?? null })).toBe(false);
    const granted = owner.claimNativePairing(claim, now + 3);
    expect(granted?.tier).toBe('pro');
    expect(granted?.proof).toMatch(/^[a-f0-9]{64}$/);
    expect(granted?.proof).not.toBe(code);
    expect(owner.verify({ browserId, extensionOrigin, host: 'browser', bridgePort, proof: granted?.proof ?? null }, now + 4)).toBe(true);
    expect(owner.claimNativePairing(claim, now + 5)).toBeNull();
  });

  it('expires an unclaimed enrollment code and limits incorrect guesses', () => {
    const folder = profile();
    const now = Date.now();
    const code = owner.beginNativePairing('pro', folder, now)?.code;
    const claim = { code: code!, browserId, extensionOrigin, host: 'browser', bridgePort };
    expect(owner.claimNativePairing(claim, now + 120001)).toBeNull();
    const newCode = owner.beginNativePairing('pro', folder, now)?.code;
    const valid = { ...claim, code: newCode! };
    for (let i = 0; i < 3; i++)
      expect(owner.claimNativePairing({ ...valid, code: '0'.repeat(16) }, now + i + 1)).toBeNull();
    expect(owner.claimNativePairing(valid, now + 4)).toBeNull();
    expect(owner.isEnrolled()).toBe(false);
  });

  it('restores only a marker-valid, unexpired OS-protected proof digest after restart', () => {
    const folder = profile();
    const proof = owner.enrollAfterNativeApproval({
      approved: true, profilePath: folder, extensionOrigin, browserId, bridgePort
    })!;
    const stored = owner.protectedSnapshot('pro');
    expect(stored).toContain('"version":1');
    expect(stored).not.toContain(proof);
    const restarted = new GeminiMainBrowserOwner();
    expect(restarted.isEnrolled()).toBe(false);
    expect(restarted.restoreProtectedSnapshot('pro', stored)).toBe(true);
    expect(restarted.verify({ browserId, extensionOrigin, host: 'browser', bridgePort, proof })).toBe(true);
    expect(restarted.restoreProtectedSnapshot('ultra', stored)).toBe(false);
    const wrong = JSON.parse(stored!);
    wrong.proofDigest = 'f'.repeat(64);
    const invalid = new GeminiMainBrowserOwner();
    expect(invalid.restoreProtectedSnapshot('pro', JSON.stringify({ ...wrong, profileDigest: 'b'.repeat(64) }))).toBe(false);
    writeFileSync(path.join(folder, '.cos-staging-profile.json'), JSON.stringify({
      owner: 'cos-gemini-smoke-v1', profile: folder, changed: true
    }));
    expect(restarted.isEnrolled()).toBe(false);
    expect(new GeminiMainBrowserOwner().restoreProtectedSnapshot('pro', stored)).toBe(false);
  });

  it('tracks monotonic slotGeneration across enroll, re-enroll, revoke, and persistence, failing closed on stale generations', () => {
    const folder = profile();
    const isolated = new GeminiMainBrowserOwner();
    const slotId = `slot-${'1'.repeat(16)}`;
    const baseArgs = { approved: true, profilePath: folder, extensionOrigin, browserId, bridgePort, tier: 'pro' as const, slotId, label: 'Primary Pro' };

    expect(isolated.slotGeneration(slotId)).toBeNull();
    expect(isolated.isSlotGenerationCurrent(slotId, 1)).toBe(false);
    expect(isolated.isSlotGenerationCurrent(slotId, 0)).toBe(false);
    expect(isolated.isSlotGenerationCurrent(slotId, -1)).toBe(false);
    expect(isolated.isSlotGenerationCurrent(slotId, 1.5)).toBe(false);

    const proof1 = isolated.enrollAfterNativeApproval(baseArgs)!;
    const ev1 = { browserId, extensionOrigin, host: 'browser', bridgePort, proof: proof1 };
    const auth1 = isolated.authenticatedSlot(ev1);
    expect(auth1).toEqual({ slotId, tier: 'pro', slotGeneration: 1 });
    expect(isolated.listSlots()).toEqual([
      expect.objectContaining({ id: slotId, valid: true, slotGeneration: 1 })
    ]);
    expect(isolated.slotGeneration(slotId)).toBe(1);
    expect(isolated.isSlotGenerationCurrent(slotId, 1)).toBe(true);
    expect(isolated.isSlotGenerationCurrent(slotId, 2)).toBe(false);

    // Direct re-enrollment strictly bumps generation and invalidates the prior generation.
    const proof2 = isolated.enrollAfterNativeApproval(baseArgs)!;
    const ev2 = { browserId, extensionOrigin, host: 'browser', bridgePort, proof: proof2 };
    const auth2 = isolated.authenticatedSlot(ev2);
    expect(auth2).toEqual({ slotId, tier: 'pro', slotGeneration: 2 });
    expect(isolated.isSlotGenerationCurrent(slotId, 1)).toBe(false);
    expect(isolated.isSlotGenerationCurrent(slotId, 2)).toBe(true);

    // Protected snapshot preserves slotGeneration across restarts.
    const saved = isolated.protectedSnapshot(slotId)!;
    expect(JSON.parse(saved).slotGeneration).toBe(2);
    const restarted = new GeminiMainBrowserOwner();
    expect(restarted.restoreProtectedSnapshot(slotId, saved)).toBe(true);
    expect(restarted.authenticatedSlot(ev2)).toEqual({ slotId, tier: 'pro', slotGeneration: 2 });
    expect(restarted.isSlotGenerationCurrent(slotId, 2)).toBe(true);
    expect(restarted.isSlotGenerationCurrent(slotId, 1)).toBe(false);

    // Re-enrolling after restart bumps strictly above the restored generation.
    const proofAfterRestart = restarted.enrollAfterNativeApproval(baseArgs)!;
    expect(restarted.authenticatedSlot({ ...ev2, proof: proofAfterRestart })?.slotGeneration).toBe(3);
    expect(restarted.isSlotGenerationCurrent(slotId, 2)).toBe(false);
    expect(restarted.isSlotGenerationCurrent(slotId, 3)).toBe(true);

    // Legacy persisted snapshots without slotGeneration default gracefully to 1; invalid generations are rejected.
    const legacyPayload = JSON.parse(saved) as Record<string, unknown>;
    delete legacyPayload.slotGeneration;
    const legacyOwner = new GeminiMainBrowserOwner();
    expect(legacyOwner.restoreProtectedSnapshot(slotId, JSON.stringify(legacyPayload))).toBe(true);
    expect(legacyOwner.slotGeneration(slotId)).toBe(1);
    expect(legacyOwner.isSlotGenerationCurrent(slotId, 1)).toBe(true);
    expect(new GeminiMainBrowserOwner().restoreProtectedSnapshot(slotId, JSON.stringify({ ...legacyPayload, slotGeneration: 0 }))).toBe(false);
    expect(new GeminiMainBrowserOwner().restoreProtectedSnapshot(slotId, JSON.stringify({ ...legacyPayload, slotGeneration: 'bad' }))).toBe(false);

    // Single-slot revoke immediately invalidates the old generation and bumps high-water so re-enroll is strictly higher.
    isolated.revoke(slotId);
    expect(isolated.isSlotGenerationCurrent(slotId, 2)).toBe(false);
    expect(isolated.slotGeneration(slotId)).toBeNull();
    const proof3 = isolated.enrollAfterNativeApproval(baseArgs)!;
    const gen3 = isolated.authenticatedSlot({ ...ev2, proof: proof3 })!.slotGeneration;
    expect(gen3).toBeGreaterThan(2);
    expect(isolated.isSlotGenerationCurrent(slotId, 2)).toBe(false);
    expect(isolated.isSlotGenerationCurrent(slotId, gen3)).toBe(true);

    // Same-instance revoke + restore rollback cannot resurrect a pre-revoke generation.
    const preRevokeSnap = isolated.protectedSnapshot(slotId)!;
    isolated.revoke(slotId);
    expect(isolated.isSlotGenerationCurrent(slotId, gen3)).toBe(false);
    expect(isolated.restoreProtectedSnapshot(slotId, preRevokeSnap)).toBe(true);
    const rolledBackGen = isolated.slotGeneration(slotId)!;
    expect(rolledBackGen).toBeGreaterThan(gen3);
    expect(isolated.isSlotGenerationCurrent(slotId, gen3)).toBe(false);
    expect(isolated.isSlotGenerationCurrent(slotId, rolledBackGen)).toBe(true);

    // Full revoke() clears all grants and bumps generation so subsequent enroll never collides with earlier generations.
    isolated.revoke();
    expect(isolated.isSlotGenerationCurrent(slotId, rolledBackGen)).toBe(false);
    const proof4 = isolated.enrollAfterNativeApproval(baseArgs)!;
    const gen4 = isolated.authenticatedSlot({ ...ev2, proof: proof4 })!.slotGeneration;
    expect(gen4).toBeGreaterThan(rolledBackGen);
    expect(isolated.isSlotGenerationCurrent(slotId, rolledBackGen)).toBe(false);
    expect(isolated.isSlotGenerationCurrent(slotId, gen4)).toBe(true);

    // Profile marker tamper fails closed immediately even when slotGeneration matches.
    writeFileSync(path.join(folder, '.cos-staging-profile.json'), JSON.stringify({
      owner: 'cos-gemini-smoke-v1', profile: folder, tampered: true
    }));
    expect(isolated.isSlotGenerationCurrent(slotId, gen4)).toBe(false);
    expect(isolated.slotGeneration(slotId)).toBeNull();
  });

  it('M10 re-pair preserves the selected existing slot and requires fresh proof from the exact profile and new extension', () => {
    if (process.platform !== 'win32') return;
    temp = mkdtempSync(path.join(os.tmpdir(), 'gemforge-repair-fixture-'));
    const localAppData = path.join(temp, 'LocalAppData');
    const userData = path.join(localAppData, 'Google', 'Chrome', 'User Data');
    const profile8 = path.join(userData, 'Profile 8');
    const profile9 = path.join(userData, 'Profile 9');
    mkdirSync(profile8, { recursive: true });
    mkdirSync(profile9, { recursive: true });
    writeFileSync(path.join(userData, 'Local State'), JSON.stringify({
      profile: { info_cache: { 'Profile 8': { user_name: 'primary@example.test' }, 'Profile 9': { user_name: 'backup@example.test' } } }
    }));
    const prior = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = localAppData;
    const publish = (folder: string, origin: string, challenge: string) => {
      const store = path.join(folder, 'Local Extension Settings', origin.slice('chrome-extension://'.length));
      mkdirSync(store, { recursive: true });
      writeFileSync(path.join(store, '000003.log'), profileChallengeLog(challenge));
    };
    try {
      const isolated = new GeminiMainBrowserOwner();
      const slotA = `slot-${'a'.repeat(16)}`, slotB = `slot-${'b'.repeat(16)}`;
      const oldIdentity = { browserId, extensionOrigin, host: 'browser', bridgePort };
      const backup = { ...oldIdentity, browserId: 'backupfixturebrowser0001' };
      const enroll = (id: string, folder: string, label: string, identity: typeof oldIdentity) => {
        const code = isolated.beginNativePairing('pro', folder, Date.now(), id, label)!.code;
        const claim = isolated.claimNativePairing({ ...identity, code })!;
        publish(folder, identity.extensionOrigin, claim.challenge!);
        return isolated.completeProfileChallenge(identity, claim.challenge!)!;
      };
      const first = enroll(slotA, profile8, 'Pro 1', oldIdentity);
      const second = enroll(slotB, profile9, 'Pro 2', backup);
      expect(isolated.selectSlot(slotB)).toBe(true);
      const activeBefore = isolated.activeSlotsSnapshot();
      const before = isolated.protectedSnapshot(slotA);
      const generation = isolated.slotGeneration(slotA)!;
      expect(isolated.beginNativeRePairing(slotA, generation + 1)).toBeNull();
      expect(isolated.beginNativePairing('pro', profile8, Date.now(), `slot-${'c'.repeat(16)}`, 'Duplicate')).toBeNull();
      const newIdentity = { ...oldIdentity, browserId: 'managedfixturebrowser001', extensionOrigin: `chrome-extension://${'b'.repeat(32)}` };
      expect(isolated.beginProfileRenewal(newIdentity)).toBeNull();
      const repair = isolated.beginNativeRePairing(slotA, generation)!;
      expect(repair.slotId).toBe(slotA);
      expect(isolated.hasActiveRepair()).toBe(true);
      expect(isolated.pendingPairingIsRepair()).toBe(true);
      const claim = isolated.claimNativePairing({ ...newIdentity, code: repair.code })!;
      expect(claim).toMatchObject({ slotId: slotA, tier: 'pro', challenge: expect.any(String) });
      expect(claim.proof).toBeUndefined();
      expect(isolated.challengeIsRepair(claim.challenge!)).toBe(true);
      expect(isolated.protectedSnapshot(slotA)).toBe(before);
      expect(isolated.claimNativePairing({ ...newIdentity, code: repair.code })).toBeNull();
      publish(profile9, newIdentity.extensionOrigin, claim.challenge!);
      publish(profile8, oldIdentity.extensionOrigin, claim.challenge!);
      expect(isolated.completeProfileChallenge(newIdentity, claim.challenge!)).toBeNull();
      expect(isolated.completeProfileChallenge(oldIdentity, claim.challenge!)).toBeNull();
      expect(isolated.verify({ ...oldIdentity, proof: first.proof })).toBe(true);
      publish(profile8, newIdentity.extensionOrigin, claim.challenge!);
      const replaced = isolated.completeProfileChallenge(newIdentity, claim.challenge!)!;
      expect(replaced.slotId).toBe(slotA);
      expect(replaced.proof).not.toBe(first.proof);
      expect(isolated.isSlotGenerationCurrent(slotA, generation)).toBe(false);
      expect(isolated.isSlotGenerationCurrent(slotA, generation + 1)).toBe(true);
      expect(isolated.verify({ ...oldIdentity, proof: first.proof })).toBe(false);
      expect(isolated.verify({ ...newIdentity, proof: replaced.proof })).toBe(true);
      expect(isolated.verify({ ...backup, proof: second.proof })).toBe(true);
      expect(isolated.activeSlotsSnapshot()).toBe(activeBefore);
      expect(isolated.listSlots()).toHaveLength(2);
      expect(isolated.listSlots().find(slot => slot.id === slotA)?.label).toBe('Pro 1');
      expect(isolated.hasActiveRepair()).toBe(false);
      expect(isolated.completeProfileChallenge(newIdentity, claim.challenge!)).toBeNull();
      const restarted = new GeminiMainBrowserOwner();
      expect(restarted.restoreProtectedSnapshot(slotA, isolated.protectedSnapshot(slotA))).toBe(true);
      expect(restarted.restoreProtectedSnapshot(slotB, isolated.protectedSnapshot(slotB))).toBe(true);
      expect(restarted.restoreActiveSlots(activeBefore)).toBe(true);
      expect(restarted.selectedSlot()).toBe(slotB);
      expect(restarted.verify({ ...newIdentity, proof: replaced.proof })).toBe(true);
      expect(restarted.verify({ ...oldIdentity, proof: first.proof })).toBe(false);
    } finally {
      if (prior === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prior;
    }
  });

  it('bumps slotGeneration on Chrome profile challenge enrollment and renewal', () => {
    if (process.platform !== 'win32') return;
    temp = mkdtempSync(path.join(os.tmpdir(), 'gemforge-gen-renewal-'));
    const localAppData = path.join(temp, 'LocalAppData');
    const userData = path.join(localAppData, 'Google', 'Chrome', 'User Data');
    const profile8 = path.join(userData, 'Profile 8');
    mkdirSync(profile8, { recursive: true });
    writeFileSync(path.join(userData, 'Local State'), JSON.stringify({
      profile: { info_cache: { 'Profile 8': { user_name: 'gen@example.test' } } }
    }));
    const publish = (challenge: string) => {
      const store = path.join(profile8, 'Local Extension Settings', extensionOrigin.slice('chrome-extension://'.length));
      mkdirSync(store, { recursive: true });
      writeFileSync(path.join(store, '000003.log'), profileChallengeLog(challenge));
    };
    const previous = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = localAppData;
    try {
      const isolated = new GeminiMainBrowserOwner();
      const identity = { browserId, extensionOrigin, host: 'browser', bridgePort };
      const code = isolated.beginNativePairing('pro', profile8)!.code;
      const claim = isolated.claimNativePairing({ ...identity, code })!;
      publish(claim.challenge!);
      const initial = isolated.completeProfileChallenge(identity, claim.challenge!)!;
      expect(isolated.authenticatedSlot({ ...identity, proof: initial.proof })).toEqual({
        slotId: 'pro', tier: 'pro', slotGeneration: 1
      });
      expect(isolated.isSlotGenerationCurrent('pro', 1)).toBe(true);

      const renewChallenge = isolated.beginProfileRenewal(identity)!;
      publish(renewChallenge);
      const renewed = isolated.completeProfileChallenge(identity, renewChallenge)!;
      expect(isolated.authenticatedSlot({ ...identity, proof: renewed.proof })).toEqual({
        slotId: 'pro', tier: 'pro', slotGeneration: 2
      });
      expect(isolated.isSlotGenerationCurrent('pro', 1)).toBe(false);
      expect(isolated.isSlotGenerationCurrent('pro', 2)).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = previous;
    }
  });
});

describe('reserveDurableGeminiConversationSlot durable pre-mutation ownership reservation', () => {
  let storeDir: string | null = null;

  async function initTempStore(): Promise<string> {
    storeDir = mkdtempSync(path.join(os.tmpdir(), 'gemforge-slot-reserve-'));
    initConfigPath(storeDir);
    initSessionStore(storeDir);
    await saveConfig({ ...defaultConfig(), sessions: { ...defaultConfig().sessions, record: true } });
    return storeDir;
  }

  afterEach(() => {
    resetRecorderForTests();
    resetSessionStoreForTests();
    if (storeDir) {
      rmSync(storeDir, { recursive: true, force: true });
      storeDir = null;
    }
  });

  it('serializes concurrent slot-A vs slot-B races for a brand-new conversation so only one wins with zero loser mutation', async () => {
    await initTempStore();
    const conv = 'c-race-new-conversation-0001';
    const slotA = `slot-${'a'.repeat(16)}`;
    const slotB = `slot-${'b'.repeat(16)}`;

    // Prime negative lookup cache to confirm reservation invalidates it cleanly.
    expect(await findSessionByConversation(conv, { requireUnique: true })).toBeNull();

    const [resA, resB] = await Promise.all([
      reserveDurableGeminiConversationSlot(conv, slotA, { isSlotCurrent: () => true }),
      reserveDurableGeminiConversationSlot(conv, slotB, { isSlotCurrent: () => true })
    ]);

    const winners = [resA, resB].filter((res): res is Extract<typeof res, { ok: true }> => res.ok);
    const losers = [resA, resB].filter((res): res is Extract<typeof res, { ok: false }> => !res.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);

    const winner = winners[0]!;
    const loser = losers[0]!;
    expect(winner.createdReservation).toBe(true);
    expect(loser).toEqual({ ok: false, reason: 'slot_mismatch', ownerSlotId: winner.ownerSlotId });

    const allSessions = await listUsageSessions();
    expect(allSessions).toHaveLength(1);
    const found = await findSessionByConversation(conv, { requireUnique: true });
    expect(found?.id).toBe(winner.sessionId);
    expect(found?.provider).toBe('gemini');
    expect(found?.geminiSlotId).toBe(winner.ownerSlotId);
    expect(found?.geminiConversationSlots).toEqual({ [conv]: winner.ownerSlotId });

    // Concurrent same-slot reservations are idempotent and never create a duplicate session.
    const convSame = 'c-race-same-slot-0002';
    const [same1, same2] = await Promise.all([
      reserveDurableGeminiConversationSlot(convSame, slotA, { isSlotCurrent: () => true }),
      reserveDurableGeminiConversationSlot(convSame, slotA, { isSlotCurrent: () => true })
    ]);
    expect(same1.ok).toBe(true);
    expect(same2.ok).toBe(true);
    if (same1.ok && same2.ok) {
      expect(same1.sessionId).toBe(same2.sessionId);
      expect([same1.createdReservation, same2.createdReservation].sort()).toEqual([false, true]);
    }
    expect(await listUsageSessions()).toHaveLength(2);
  });

  it('rejects revoked slots at the linearization point with zero disk or memory mutation', async () => {
    await initTempStore();
    const slotA = `slot-${'a'.repeat(16)}`;

    // 1. Revoked before creating a brand-new reservation -> zero sessions created.
    const newConv = 'c-revoked-new-0001';
    const revokedNew = await reserveDurableGeminiConversationSlot(newConv, slotA, {
      isSlotCurrent: () => false
    });
    expect(revokedNew).toEqual({ ok: false, reason: 'slot_revoked', ownerSlotId: null });
    expect(await findSessionByConversation(newConv, { requireUnique: true })).toBeNull();
    expect(await listUsageSessions()).toHaveLength(0);

    // 2. Revoked right before stamping an existing unslotted Gemini session -> zero mutation.
    const existingConv = 'c-revoked-existing-0002';
    const existing = await createSession({ conversationId: existingConv, provider: 'gemini' });
    const metaBefore = readFileSync(path.join(sessionsRoot(), existing.id, 'meta.json'), 'utf8');
    const revokedExisting = await reserveDurableGeminiConversationSlot(existingConv, slotA, {
      isSlotCurrent: () => false
    });
    expect(revokedExisting).toEqual({ ok: false, reason: 'slot_revoked', ownerSlotId: null });
    const afterExisting = await getSession(existing.id);
    expect(afterExisting?.geminiSlotId).toBeUndefined();
    expect(afterExisting?.geminiConversationSlots).toBeUndefined();
    expect(readFileSync(path.join(sessionsRoot(), existing.id, 'meta.json'), 'utf8')).toBe(metaBefore);

    // 3. Coupled with GeminiMainBrowserOwner.isSlotGenerationCurrent: revoking the slot invalidates stale in-flight reservation checks.
    const folder = profile();
    const isolated = new GeminiMainBrowserOwner();
    const proof = isolated.enrollAfterNativeApproval({
      approved: true, profilePath: folder, extensionOrigin, browserId, bridgePort, tier: 'pro', slotId: slotA
    })!;
    const auth = isolated.authenticatedSlot({ browserId, extensionOrigin, host: 'browser', bridgePort, proof })!;
    const okRes = await reserveDurableGeminiConversationSlot(existingConv, auth.slotId, {
      isSlotCurrent: () => isolated.isSlotGenerationCurrent(auth.slotId, auth.slotGeneration)
    });
    expect(okRes).toEqual({ ok: true, sessionId: existing.id, ownerSlotId: slotA, createdReservation: false });

    isolated.revoke(slotA);
    const staleRes = await reserveDurableGeminiConversationSlot(existingConv, auth.slotId, {
      isSlotCurrent: () => isolated.isSlotGenerationCurrent(auth.slotId, auth.slotGeneration)
    });
    expect(staleRes).toEqual({ ok: false, reason: 'slot_revoked', ownerSlotId: slotA });
  });

  it('persists reservation durably across store reload BEFORE any transcript observation and is reused cleanly by recordChatObservations', async () => {
    const dir = await initTempStore();
    const conv = 'c-durable-reload-0001';
    const slotA = `slot-${'a'.repeat(16)}`;
    const slotB = `slot-${'b'.repeat(16)}`;
    const now = 1_730_000_000_000;

    const reserved = await reserveDurableGeminiConversationSlot(conv, slotA, {
      isSlotCurrent: () => true,
      now
    });
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;
    expect(reserved.createdReservation).toBe(true);
    expect(reserved.ownerSlotId).toBe(slotA);

    // Verify raw durable meta.json on disk before any reload or observation.
    const metaPath = path.join(sessionsRoot(), reserved.sessionId, 'meta.json');
    const diskMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
    expect(diskMeta.provider).toBe('gemini');
    expect(diskMeta.conversationId).toBe(conv);
    expect(diskMeta.geminiSlotId).toBe(slotA);
    expect(diskMeta.geminiConversationSlots).toEqual({ [conv]: slotA });
    expect(diskMeta.userMessages).toBe(0);
    expect(diskMeta.estimatedTokens).toBe(0);

    // Simulate full process restart BEFORE any transcript observation is written.
    resetRecorderForTests();
    resetSessionStoreForTests();
    initSessionStore(dir);

    const reloaded = await findSessionByConversation(conv, { requireUnique: true });
    expect(reloaded).not.toBeNull();
    expect(reloaded?.id).toBe(reserved.sessionId);
    expect(reloaded?.provider).toBe('gemini');
    expect(reloaded?.geminiSlotId).toBe(slotA);
    expect(reloaded?.geminiConversationSlots).toEqual({ [conv]: slotA });

    // After restart, a different slot is still rejected with zero mutation.
    const metaBeforeConflict = readFileSync(metaPath, 'utf8');
    const conflict = await reserveDurableGeminiConversationSlot(conv, slotB, { isSlotCurrent: () => true });
    expect(conflict).toEqual({ ok: false, reason: 'slot_mismatch', ownerSlotId: slotA });
    expect(readFileSync(metaPath, 'utf8')).toBe(metaBeforeConflict);

    // Subsequent transcript observations seamlessly reuse the exact reserved session.
    const observed = await recordChatObservations(
      conv,
      [
        {
          kind: 'user_message',
          time: now + 1000,
          messageId: 'u-1',
          turnId: 't-1',
          text: 'Inspect repository architecture'
        },
        {
          kind: 'assistant_message',
          time: now + 2000,
          messageId: 'a-1',
          turnId: 't-1',
          text: 'Here is the architecture overview.',
          state: 'final',
          final: true
        }
      ],
      undefined,
      'gemini'
    );
    expect(observed.sessionId).toBe(reserved.sessionId);
    expect(observed.stored).toBe(2);

    const sessionsAfter = await listUsageSessions();
    expect(sessionsAfter).toHaveLength(1);
    const updated = await getSession(reserved.sessionId);
    expect(updated?.provider).toBe('gemini');
    expect(updated?.userMessages).toBe(1);
    expect(updated?.geminiSlotId).toBe(slotA);
    expect(updated?.geminiConversationSlots).toEqual({ [conv]: slotA });
    expect(updated?.title).toBe('Inspect repository architecture');
  });

  it('enforces invalid_args, provider_mismatch, allowCreateReservation=false, ambiguous_sessions, and explicit sessionId cross-account reservation', async () => {
    await initTempStore();
    const slotA = `slot-${'a'.repeat(16)}`;
    const slotB = `slot-${'b'.repeat(16)}`;

    // invalid_args
    expect(await reserveDurableGeminiConversationSlot('', slotA)).toEqual({
      ok: false, reason: 'invalid_args', ownerSlotId: null
    });
    expect(await reserveDurableGeminiConversationSlot('conv-valid', '   ')).toEqual({
      ok: false, reason: 'invalid_args', ownerSlotId: null
    });

    // allowCreateReservation: false refuses creation without mutating store.
    expect(await reserveDurableGeminiConversationSlot('c-no-create-0001', slotA, {
      allowCreateReservation: false
    })).toEqual({ ok: false, reason: 'slot_mismatch', ownerSlotId: null });
    expect(await listUsageSessions()).toHaveLength(0);

    // provider_mismatch on ChatGPT session with zero mutation.
    const gpt = await createSession({ conversationId: 'c-gpt-0001', provider: 'chatgpt' });
    const gptMetaBefore = readFileSync(path.join(sessionsRoot(), gpt.id, 'meta.json'), 'utf8');
    expect(await reserveDurableGeminiConversationSlot('c-gpt-0001', slotA)).toEqual({
      ok: false, reason: 'provider_mismatch', ownerSlotId: null
    });
    expect(readFileSync(path.join(sessionsRoot(), gpt.id, 'meta.json'), 'utf8')).toBe(gptMetaBefore);

    // ambiguous_sessions when two sessions own the same conversationId -> zero mutation.
    const dupConv = 'c-dup-0001';
    const dup1 = await createSession({ conversationId: dupConv, provider: 'gemini' });
    const dup2 = await createSession({ conversationId: dupConv, provider: 'gemini' });
    const dup1Before = readFileSync(path.join(sessionsRoot(), dup1.id, 'meta.json'), 'utf8');
    const dup2Before = readFileSync(path.join(sessionsRoot(), dup2.id, 'meta.json'), 'utf8');
    expect(await reserveDurableGeminiConversationSlot(dupConv, slotA)).toEqual({
      ok: false, reason: 'ambiguous_sessions', ownerSlotId: null
    });
    expect(readFileSync(path.join(sessionsRoot(), dup1.id, 'meta.json'), 'utf8')).toBe(dup1Before);
    expect(readFileSync(path.join(sessionsRoot(), dup2.id, 'meta.json'), 'utf8')).toBe(dup2Before);

    // Explicit sessionId pre-rebind reservation stamps geminiConversationSlots[convB] without clobbering active geminiSlotId for convA.
    const convA = 'c-cross-a-0001';
    const convB = 'c-cross-b-0002';
    const first = await reserveDurableGeminiConversationSlot(convA, slotA, { isSlotCurrent: () => true });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = await reserveDurableGeminiConversationSlot(convB, slotB, {
      sessionId: first.sessionId,
      isSlotCurrent: () => true
    });
    expect(second).toEqual({ ok: true, sessionId: first.sessionId, ownerSlotId: slotB, createdReservation: false });
    const moved = await getSession(first.sessionId);
    expect(moved?.geminiSlotId).toBe(slotA);
    expect(moved?.geminiConversationSlots).toEqual({ [convA]: slotA, [convB]: slotB });

    // A later reservation attempt for convB from slotA (without sessionId) sees slotB's durable claim and fails closed.
    expect(await reserveDurableGeminiConversationSlot(convB, slotA, { isSlotCurrent: () => true })).toEqual({
      ok: false, reason: 'slot_mismatch', ownerSlotId: slotB
    });
  });
});
