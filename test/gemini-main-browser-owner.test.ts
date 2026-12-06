import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GeminiMainBrowserOwner } from '../src/main/gemini-main-browser-owner.js';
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
});
