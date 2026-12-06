import { describe, expect, it, vi } from 'vitest';
import {
  createTrackPCommitAuthority, assertTrackPCommitAuthority,
  type TrackPAuthorityObservation, type TrackPCommitAuthority
} from '../src/main/track-p-connected-commit-authority.js';

const runId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const bootId = '11111111-2222-4333-8444-555555555555';
const indexUrl = 'file:///C:/fixture/renderer/index.html';
const opaque = () => Object.freeze({});
const values = () => ({ theme: 'light' as const, appearance: { fontSize: 18 },
  dualBrainVerify: true, geminiWorkerFirst: true, geminiContextMode: true });
const save = (revision = 0) => ({ kind: 'save' as const, expectedRevision: revision, preferences: values() });
const newBinding = () => ({ run: opaque(), store: opaque(), owner: opaque(), contents: opaque(), indexUrl, runId, bootId });
function fixture() {
  const binding = newBinding();
  const frame = opaque();
  const obs: TrackPAuthorityObservation = {
    owner: binding.owner, contents: binding.contents, frame, indexUrl, epoch: 1,
    ownerDestroyed: false, contentsDestroyed: false
  };
  const sender = { sender: binding.contents, senderFrame: frame };
  const authority = createTrackPCommitAuthority(binding);
  return { authority, binding, obs, sender };
}
function opened() {
  const f = fixture();
  expect(f.authority.bindDocument(f.obs)).toBe(true);
  return f;
}
function lease(f: ReturnType<typeof opened>, request: unknown = save()) {
  const result = f.authority.reserve(f.obs, request, f.sender);
  if (!result) throw new Error('lease expected');
  return result;
}
function expectRevoked(a: TrackPCommitAuthority, epoch: 0 | 1 = 1, abandonedLease = false) {
  expect(a.snapshot()).toEqual({ phase: 'revoked', epoch, busy: false, abandonedLease });
}
describe('RI-1 main commit authority (pure observations)', () => {
  it('owns one initial document epoch, preserves exact opaque identity, and never reopens', () => {
    const f = fixture(), a = f.authority;
    assertTrackPCommitAuthority(a);
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(a.binding)).toBe(true);
    for (const name of ['run', 'store', 'owner', 'contents'] as const) expect(a.binding[name]).toBe(f.binding[name]);
    expect(a.binding).toEqual(f.binding);
    expect(a.snapshot()).toEqual({ phase: 'prepared', epoch: 0, busy: false, abandonedLease: false });
    expect(Object.isFrozen(a.snapshot())).toBe(true);
    expect(a.reserve(f.obs, save(), f.sender)).toBeNull();
    expect(a.observe(f.obs)).toBe(false);
    expect(a.bindDocument(f.obs)).toBe(true);
    expect(a.snapshot()).toEqual({ phase: 'open', epoch: 1, busy: false, abandonedLease: false });
    expect(a.observe(f.obs)).toBe(true);
    expect(a.bindDocument(f.obs)).toBe(false);
    expectRevoked(a);
    expect(a.bindDocument(f.obs)).toBe(false);
    a.revoke();
    expectRevoked(a);
  });

  it.each([
    'https://example.test/index.html', 'file://remote/C:/index.html', 'file:///C:/x/index.html#x',
    'file:///C:/x/index.html?x', 'file:///C:/x/../index.html', 'file:///C:/x/%69ndex.html',
    'file:///C:/x%2Fy/index.html', 'file:///C:/x/other.html', 'file:///C:/x//index.html'
  ])('rejects noncanonical or non-index URL %s at factory', indexUrl => {
    const binding = newBinding();
    expect(() => createTrackPCommitAuthority({ ...binding, indexUrl })).toThrow('TRACK_P_COMMIT_AUTHORITY_REFUSED');
  });

  it('accepts canonical encoded spaces in a local index URL', () => {
    const binding = newBinding();
    expect(createTrackPCommitAuthority({ ...binding, indexUrl: 'file:///C:/fixture%20space/index.html' }).binding.indexUrl)
      .toBe('file:///C:/fixture%20space/index.html');
  });

  it('rejects forged, copied or proxied controllers without inspecting their fields', () => {
    const { authority } = fixture();
    const trap = vi.fn(() => { throw new Error('raw trap'); });
    const revoked = Proxy.revocable(authority, {}); revoked.revoke();
    for (const bad of [null, {}, Object.create(authority), { ...authority }, new Proxy(authority, { get: trap }), revoked.proxy]) {
      expect(() => assertTrackPCommitAuthority(bad)).toThrow('TRACK_P_COMMIT_AUTHORITY_REFUSED');
    }
    expect(trap).not.toHaveBeenCalled();
    assertTrackPCommitAuthority(authority);
  });

  it('requires exact data descriptors and IDs, refusing extra keys, inherited fields, accessors and function identities', () => {
    const binding = newBinding();
    const getter = vi.fn(() => binding.owner);
    const accessor = Object.defineProperty({ ...binding }, 'owner', { enumerable: true, get: getter });
    const proxy = new Proxy(binding, { ownKeys() { throw new Error('private trap'); } });
    for (const value of [null, [], { ...binding, path: '/foreign' }, { ...binding, callback: () => true },
      Object.create(binding), accessor, proxy, { ...binding, owner: () => true }, { ...binding, store: 'foreign' },
      { ...binding, runId: 'fake' }, { ...binding, bootId: bootId.toUpperCase().replace('1', 'F') },
      { ...binding, runId: bootId + '\n' }]) {
      expect(() => createTrackPCommitAuthority(value)).toThrow('TRACK_P_COMMIT_AUTHORITY_REFUSED');
    }
    expect(getter).not.toHaveBeenCalled();
  });

  it('refuses a second controller for any claimed identity, even after revocation', () => {
    const first = opened();
    for (const name of ['run', 'store', 'owner', 'contents'] as const) {
      expect(() => createTrackPCommitAuthority({ ...newBinding(), [name]: first.binding[name] })).toThrow('TRACK_P_COMMIT_AUTHORITY_REFUSED');
    }
    first.authority.revoke();
    expect(() => createTrackPCommitAuthority(first.binding)).toThrow('TRACK_P_COMMIT_AUTHORITY_REFUSED');
    const second = fixture();
    expect(second.authority.bindDocument({ ...second.obs, frame: first.obs.frame })).toBe(false);
    expectRevoked(second.authority, 0);
    const next = opened();
    expect(next.authority.snapshot().phase).toBe('open');
  });

  it.each(['epoch', 'owner', 'contents', 'frame', 'url', 'destroyed', 'extra', 'accessor', 'trap'] as const)(
    'does not authorize an invalid initial main observation (%s)', kind => {
      const f = fixture();
      let bad: unknown = f.obs;
      switch (kind) {
        case 'epoch': bad = { ...f.obs, epoch: 2 }; break;
        case 'owner': bad = { ...f.obs, owner: opaque() }; break;
        case 'contents': bad = { ...f.obs, contents: opaque() }; break;
        case 'frame': bad = { ...f.obs, frame: null }; break;
        case 'url': bad = { ...f.obs, indexUrl: indexUrl + '#wrong' }; break;
        case 'destroyed': bad = { ...f.obs, ownerDestroyed: true }; break;
        case 'extra': bad = { ...f.obs, path: '/foreign' }; break;
        case 'accessor': bad = Object.defineProperty({ ...f.obs }, 'frame', { enumerable: true, get: () => { throw new Error('raw'); } }); break;
        case 'trap': bad = new Proxy(f.obs, { ownKeys() { throw new Error('raw'); } }); break;
      }
      expect(f.authority.bindDocument(bad)).toBe(false);
      expectRevoked(f.authority, 0);
      expect(f.authority.bindDocument(f.obs)).toBe(false);
    }
  );

  it('captures complete immutable preferences and reserves only one opaque operation', () => {
    const f = opened(), a = f.authority;
    const request = save(3);
    const t = lease(f, request);
    expect(Object.isFrozen(t)).toBe(true);
    expect(Reflect.ownKeys(t)).toEqual([]);
    expect(a.snapshot()).toEqual({ phase: 'open', epoch: 1, busy: true, abandonedLease: false });
    request.expectedRevision = 9;
    request.preferences.appearance.fontSize = 12;
    request.preferences.geminiWorkerFirst = false;
    expect(a.reserve(f.obs, save(), f.sender)).toBeNull();
    const captured = a.begin(t, f.obs);
    expect(captured).toEqual(save(3));
    expect(Object.isFrozen(captured)).toBe(true);
    if (!captured || captured.kind !== 'save') throw new Error('save expected');
    expect(Object.isFrozen(captured.preferences)).toBe(true);
    expect(Object.isFrozen(captured.preferences.appearance)).toBe(true);
    expect(a.begin(t, f.obs)).toBeNull();
    expect(a.checkEffect(t, f.obs)).toBe(true);
    expect(a.checkEffect(t, f.obs)).toBe(true);
    expect(a.commit(t, f.obs)).toBe(true);
    expect(a.commit(t, f.obs)).toBe(false);
    expect(a.checkEffect(t, f.obs)).toBe(false);
    expect(a.acknowledge(t, f.obs)).toBe(true);
    expect(a.acknowledge(t, f.obs)).toBe(false);
    expect(a.release(t)).toBe(true);
    expect(a.release(t)).toBe(false);
    expect(a.begin(t, f.obs)).toBeNull();
    expect(a.snapshot()).toEqual({ phase: 'open', epoch: 1, busy: false, abandonedLease: false });
  });

  it('uses the same phases for read without accepting any payload or early commit/ack', () => {
    const f = opened(), a = f.authority, t = lease(f, { kind: 'read' });
    expect(a.commit(t, f.obs)).toBe(false);
    expect(a.acknowledge(t, f.obs)).toBe(false);
    expect(a.begin(t, f.obs)).toEqual({ kind: 'read' });
    expect(a.acknowledge(t, f.obs)).toBe(false);
    expect(a.commit(t, f.obs)).toBe(true);
    expect(a.acknowledge(t, f.obs)).toBe(true);
    expect(a.release(t)).toBe(true);
    expect(a.reserve(f.obs, { kind: 'read' }, f.sender)).not.toBeNull();
  });

  it('denies forged/copied/proxied/foreign/released lease before touching observation, without disturbing the exact lease', () => {
    const f = opened(), other = opened(), a = f.authority, t = lease(f), foreign = lease(other);
    const trap = vi.fn(() => { throw new Error('raw'); });
    const obs = new Proxy(f.obs, { ownKeys: trap });
    for (const bad of [null, {}, { ...t }, Object.create(t), new Proxy(t, { get: trap }), foreign]) {
      expect(a.begin(bad, obs)).toBeNull();
      expect(a.checkEffect(bad, obs)).toBe(false);
      expect(a.commit(bad, obs)).toBe(false);
      expect(a.acknowledge(bad, obs)).toBe(false);
      expect(a.release(bad)).toBe(false);
    }
    expect(trap).not.toHaveBeenCalled();
    expect(a.release(t)).toBe(true);
    const next = lease(f);
    expect(a.begin(t, f.obs)).toBeNull();
    expect(a.begin(next, f.obs)).toEqual(save());
  });

  it.each(['foreign sender', 'foreign frame', 'proxy identity', 'extra sender field', 'accessor sender', 'malformed sender'] as const)(
    'denies %s without revoking intact owner or consuming a lease', kind => {
      const f = opened(), getter = vi.fn(() => f.sender.sender);
      let sender: unknown;
      switch (kind) {
        case 'foreign sender': sender = { ...f.sender, sender: opaque() }; break;
        case 'foreign frame': sender = { ...f.sender, senderFrame: opaque() }; break;
        case 'proxy identity': sender = { ...f.sender, sender: new Proxy(f.sender.sender, {}) }; break;
        case 'extra sender field': sender = { ...f.sender, epoch: 1 }; break;
        case 'accessor sender': sender = Object.defineProperty({ ...f.sender }, 'sender', { enumerable: true, get: getter }); break;
        case 'malformed sender': sender = null; break;
      }
      const observationTrap = vi.fn(() => { throw new Error('raw'); });
      expect(f.authority.reserve(new Proxy(f.obs, { ownKeys: observationTrap }), save(), sender)).toBeNull();
      expect(observationTrap).not.toHaveBeenCalled();
      expect(getter).not.toHaveBeenCalled();
      expect(f.authority.snapshot()).toEqual({ phase: 'open', epoch: 1, busy: false, abandonedLease: false });
      expect(lease(f)).toBeDefined();
    }
  );

  it('rejects malformed, noncanonical, extra/accessor/proxy save data before acquiring any lease', () => {
    const f = opened(), getter = vi.fn(() => values());
    const accessor = Object.defineProperty(save(), 'preferences', { enumerable: true, get: getter });
    const trap = new Proxy(save(), { ownKeys() { throw new Error('raw'); } });
    const bad = [null, {}, { kind: 'read', expectedRevision: 0 }, { ...save(), path: '/foreign' },
      { ...save(), callback: () => true }, accessor, trap, save(-0), save(-1), save(0.5), save(Infinity),
      save(Number.MAX_SAFE_INTEGER), { ...save(), expectedRevision: '0' },
      { ...save(), preferences: { ...values(), projectLock: false } },
      { ...save(), preferences: { ...values(), appearance: { fontSize: 19 } } },
      { ...save(), preferences: { ...values(), appearance: { fontSize: 18, path: '/foreign' } } },
      { ...save(), preferences: { ...values(), theme: 'foreign' } },
      { ...save(), preferences: { ...values(), geminiContextMode: 1 } }];
    for (const request of bad) expect(f.authority.reserve(f.obs, request, f.sender)).toBeNull();
    expect(getter).not.toHaveBeenCalled();
    expect(f.authority.snapshot()).toEqual({ phase: 'open', epoch: 1, busy: false, abandonedLease: false });
    expect(lease(f)).toBeDefined();
  });

  it.each(['owner', 'contents', 'frame', 'epoch', 'url', 'ownerDestroyed', 'contentsDestroyed'] as const)(
    'revokes on trusted main observation drift in %s rather than adopting it', field => {
      const f = opened(), a = f.authority, t = lease(f);
      const changed: Record<string, unknown> = { ...f.obs };
      changed[field] = field === 'epoch' ? 2 : field === 'url' ? indexUrl + '#changed' :
        field === 'ownerDestroyed' || field === 'contentsDestroyed' ? true : opaque();
      expect(a.observe(changed)).toBe(false);
      expectRevoked(a, 1, true);
      expect(a.begin(t, f.obs)).toBeNull();
      expect(a.reserve(f.obs, save(), f.sender)).toBeNull();
      expect(a.bindDocument(f.obs)).toBe(false);
    }
  );

  it.each(['reserved', 'effect', 'committed', 'acknowledged'] as const)('revocation in %s permanently denies subsequent phases and retains abandoned lease evidence', phase => {
    const f = opened(), a = f.authority, t = lease(f);
    if (phase !== 'reserved') expect(a.begin(t, f.obs)).not.toBeNull();
    if (phase === 'committed' || phase === 'acknowledged') expect(a.commit(t, f.obs)).toBe(true);
    if (phase === 'acknowledged') expect(a.acknowledge(t, f.obs)).toBe(true);
    a.revoke();
    expectRevoked(a, 1, true);
    a.revoke();
    expectRevoked(a, 1, true);
    expect(a.begin(t, f.obs)).toBeNull();
    expect(a.checkEffect(t, f.obs)).toBe(false);
    expect(a.commit(t, f.obs)).toBe(false);
    expect(a.acknowledge(t, f.obs)).toBe(false);
    expect(a.release(t)).toBe(false);
    expect(a.bindDocument(f.obs)).toBe(false);
  });

  it('denies observed silent frame drift at effect check and after commit before acknowledgement', () => {
    const before = opened(), first = lease(before);
    expect(before.authority.begin(first, before.obs)).not.toBeNull();
    expect(before.authority.checkEffect(first, { ...before.obs, frame: opaque() })).toBe(false);
    expect(before.authority.commit(first, before.obs)).toBe(false);
    expectRevoked(before.authority, 1, true);
    const after = opened(), second = lease(after);
    expect(after.authority.begin(second, after.obs)).not.toBeNull();
    expect(after.authority.commit(second, after.obs)).toBe(true);
    expect(after.authority.acknowledge(second, { ...after.obs, frame: opaque() })).toBe(false);
    expectRevoked(after.authority, 1, true);
  });

  it('aborts a reserved lease safely but treats abandoned effect/committed phases as terminal uncertainty', () => {
    const f = opened(), t = lease(f);
    expect(f.authority.release(t)).toBe(true);
    expect(f.authority.snapshot().phase).toBe('open');
    const effect = lease(f);
    expect(f.authority.begin(effect, f.obs)).not.toBeNull();
    expect(f.authority.release(effect)).toBe(true);
    expectRevoked(f.authority, 1, true);
    const g = opened(), committed = lease(g);
    expect(g.authority.begin(committed, g.obs)).not.toBeNull();
    expect(g.authority.commit(committed, g.obs)).toBe(true);
    expect(g.authority.release(committed)).toBe(true);
    expectRevoked(g.authority, 1, true);
  });

  it('does not invent abandoned-lease evidence after explicit safe release', () => {
    const f = opened(), a = f.authority, reserved = lease(f);
    expect(a.release(reserved)).toBe(true);
    const acknowledged = lease(f);
    expect(a.begin(acknowledged, f.obs)).not.toBeNull();
    expect(a.commit(acknowledged, f.obs)).toBe(true);
    expect(a.acknowledge(acknowledged, f.obs)).toBe(true);
    expect(a.release(acknowledged)).toBe(true);
    a.revoke();
    expectRevoked(a);
  });

  it('blocks descriptor-trap reentry before lease creation and makes synchronous revoke terminal', () => {
    const f = opened(), a = f.authority;
    let nested: unknown = 'not called';
    const request = new Proxy(save(), { ownKeys(target) {
      nested = a.reserve(f.obs, save(), f.sender);
      return Reflect.ownKeys(target);
    } });
    const t = lease(f, request);
    expect(nested).toBeNull();
    expect(a.release(t)).toBe(true);
    const cancelled = new Proxy(save(), { ownKeys(target) {
      a.revoke();
      return Reflect.ownKeys(target);
    } });
    expect(a.reserve(f.obs, cancelled, f.sender)).toBeNull();
    expectRevoked(a);
  });

  it('does not allow reentrant begin/commit/release or late success during observation capture', () => {
    const f = opened(), a = f.authority, t = lease(f);
    const nested: unknown[] = [];
    const observation = new Proxy(f.obs, { ownKeys(target) {
      nested.push(a.begin(t, f.obs), a.commit(t, f.obs), a.release(t));
      a.revoke();
      return Reflect.ownKeys(target);
    } });
    expect(a.begin(t, observation)).toBeNull();
    expect(nested).toEqual([null, false, false]);
    expectRevoked(a, 1, true);
  });
});

