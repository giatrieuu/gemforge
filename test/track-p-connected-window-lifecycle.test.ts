import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTrackPCommitAuthority } from '../src/main/track-p-connected-commit-authority.js';
import { createTrackPConnectedWindowPolicy } from '../src/main/track-p-connected-window-policy.js';
import { createTrackPConnectedWindowLifecycle, TRACK_P_WINDOW_STARTUP_MS, TRACK_P_WINDOW_DRAIN_MS,
  type TrackPWindowLifecycle, type TrackPWindowLifecycleAdapters, type TrackPWindowLifecycleReceipt }
  from '../src/main/track-p-connected-window-lifecycle.js';

const runId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const bootId = '11111111-2222-4333-8444-555555555555';
const live: TrackPWindowLifecycle[] = [];
function defer<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
function fixture(overrides: Partial<TrackPWindowLifecycleAdapters> = {}) {
  const run = Object.freeze({}), store = Object.freeze({}), owner = Object.freeze({});
  const contents = Object.freeze({}), frame = Object.freeze({}), session = Object.freeze({});
  const policy = createTrackPConnectedWindowPolicy({
    rendererRoot: '/fixture/out/renderer', rendererIndex: '/fixture/out/renderer/index.html',
    preload: '/fixture/out/preload/index.js', session,
    assets: [{ relativePath: 'assets/index.js', resourceType: 'script' }]
  });
  const authority = createTrackPCommitAuthority({ run, store, owner, contents, indexUrl: policy.indexUrl, runId, bootId });
  const observation = { owner, contents, frame, indexUrl: policy.indexUrl, epoch: 1,
    ownerDestroyed: false, contentsDestroyed: false };
  const sender = { sender: contents, senderFrame: frame };
  let current: unknown = observation;
  const order: string[] = [];
  const receipts: TrackPWindowLifecycleReceipt[] = [];
  let lifecycle!: TrackPWindowLifecycle;
  const adapters = {
    currentObservation: vi.fn(() => current),
    show: vi.fn((_owner: object) => { order.push('show'); return true; }),
    writeReceipt: vi.fn((receipt: TrackPWindowLifecycleReceipt) => {
      receipts.push(receipt); order.push(receipt.phase); return true;
    }),
    closeStore: vi.fn((_store: object) => { order.push('store'); expect(authority.snapshot().phase).toBe('revoked'); }),
    closeAdmission: vi.fn((_run: object) => { order.push('admission'); expect(authority.snapshot().phase).toBe('revoked'); }),
    drain: vi.fn((_run: object): boolean | Promise<boolean> => { order.push('drain'); return true; }),
    destroy: vi.fn((_owner: object): void | Promise<void> => { order.push('destroy'); lifecycle.windowClosed(owner, contents); })
  };
  const options = { authority, policy, adapters: { ...adapters, ...overrides } };
  lifecycle = createTrackPConnectedWindowLifecycle(options);
  live.push(lifecycle);
  const nav = { owner, contents, url: policy.indexUrl, isMainFrame: true };
  const load = () => {
    expect(lifecycle.beginInitialLoad(policy.indexUrl)).toBe(true);
    expect(lifecycle.navigationStarted(nav)).toBe(true);
    expect(lifecycle.documentCommitted(observation)).toBe(true);
  };
  const issue = () => {
    expect(lifecycle.stateDelivered(observation, sender)).toBe(true);
    const challenge = lifecycle.getChallenge(observation, sender);
    expect(challenge).not.toBeNull();
    return challenge!;
  };
  const complete = () => {
    load();
    const challenge = issue();
    expect(lifecycle.loadCompleted(observation)).toBe(true);
    expect(lifecycle.paintObserved(observation)).toBe(true);
    expect(lifecycle.acknowledgePaintReady(observation, sender, challenge)).toBe(true);
  };
  return { run, store, owner, contents, frame, policy, authority, observation, sender, nav, lifecycle,
    adapters, options, order, receipts, load, issue, complete, setCurrent: (value: unknown) => { current = value; } };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }); });
afterEach(async () => {
  const closes = live.splice(0).map(lifecycle => lifecycle.close());
  await vi.advanceTimersByTimeAsync(TRACK_P_WINDOW_DRAIN_MS + 1);
  await Promise.all(closes);
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('RI-1 main-owned initial document and paint readiness', () => {
  it('does not consume a forged or duplicate authority or policy, or call fixture adapters on invalid creation', async () => {
    const f = fixture();
    expect(() => createTrackPConnectedWindowLifecycle({ ...f.options, authority: { ...f.authority } })).toThrow('TRACK_P_CONNECTED_WINDOW_LIFECYCLE_REFUSED');
    expect(() => createTrackPConnectedWindowLifecycle({ ...f.options, policy: { ...f.policy } })).toThrow('TRACK_P_CONNECTED_WINDOW_LIFECYCLE_REFUSED');
    expect(() => createTrackPConnectedWindowLifecycle(f.options)).toThrow('TRACK_P_CONNECTED_WINDOW_LIFECYCLE_REFUSED');
    expect(f.adapters.closeStore).not.toHaveBeenCalled();
    expect(f.adapters.currentObservation).not.toHaveBeenCalled();
    expect(f.authority.snapshot().phase).toBe('prepared');
    expect(f.lifecycle.snapshot().phase).toBe('prepared');
    expect(await f.lifecycle.close()).toBe('closed');
  });

  it.each([
    ['load', 'paint', 'ack'], ['load', 'ack', 'paint'], ['paint', 'load', 'ack'],
    ['paint', 'ack', 'load'], ['ack', 'load', 'paint'], ['ack', 'paint', 'load']
  ] as const)('requires all three independent facts: %s / %s / %s', async (...steps) => {
    const f = fixture(), l = f.lifecycle;
    f.load();
    expect(f.authority.snapshot()).toMatchObject({ phase: 'open', epoch: 1 });
    const challenge = f.issue();
    expect(Object.isFrozen(challenge)).toBe(true);
    expect(challenge).toEqual({ runId, bootId, epoch: 1, nonce: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    let ready: boolean | undefined;
    void l.ready.then(value => { ready = value; });
    const actions = {
      load: () => l.loadCompleted(f.observation),
      paint: () => l.paintObserved(f.observation),
      ack: () => l.acknowledgePaintReady(f.observation, f.sender, challenge)
    };
    for (const [i, step] of steps.entries()) {
      expect(actions[step]()).toBe(true);
      await Promise.resolve();
      if (i < 2) {
        expect(ready).toBeUndefined();
        expect(l.snapshot().phase).toBe('document');
        expect(f.adapters.show).not.toHaveBeenCalled();
        expect(f.receipts).toEqual([]);
      }
    }
    expect(await l.ready).toBe(true);
    expect(l.snapshot()).toEqual({ phase: 'ready', startupCompleted: true });
    expect(f.adapters.show).toHaveBeenCalledExactlyOnceWith(f.owner);
    expect(f.receipts).toEqual([{ runId, bootId, epoch: 1, phase: 'startup', startupPredicatesObserved: true,
      disposition: 'candidate', synthetic: true }]);
    expect(l.getChallenge(f.observation, f.sender)).toBeNull();
    expect(l.acknowledgePaintReady(f.observation, f.sender, challenge)).toBe(false);
    expect(await l.close()).toBe('closed');
    expect(f.order).toEqual(['show', 'startup', 'store', 'admission', 'drain', 'destroy', 'shutdown']);
    expect(f.adapters.closeStore).toHaveBeenCalledExactlyOnceWith(f.store);
    expect(f.adapters.closeAdmission).toHaveBeenCalledExactlyOnceWith(f.run);
    expect(f.adapters.drain).toHaveBeenCalledExactlyOnceWith(f.run);
    expect(f.adapters.destroy).toHaveBeenCalledExactlyOnceWith(f.owner);
    expect(f.receipts[1]).toEqual({ runId, bootId, epoch: 1, phase: 'shutdown', startupCompleted: true,
      cleanupPredicatesObserved: true, disposition: 'candidate', synthetic: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('issues a challenge only after a valid state delivery in the committed document', async () => {
    const f = fixture(), l = f.lifecycle;
    expect(l.getChallenge(f.observation, f.sender)).toBeNull();
    expect(l.stateDelivered(f.observation, f.sender)).toBe(false);
    expect(l.acknowledgePaintReady(f.observation, f.sender, {})).toBe(false);
    f.load();
    expect(l.getChallenge(f.observation, f.sender)).toBeNull();
    const foreign = { sender: {}, senderFrame: f.frame };
    expect(l.stateDelivered(f.observation, foreign)).toBe(false);
    expect(l.stateDelivered(f.observation, { ...f.sender, extra: true })).toBe(false);
    const challenge = f.issue();
    expect(l.stateDelivered(f.observation, f.sender)).toBe(false);
    expect(l.getChallenge(f.observation, f.sender)).toBeNull();
    expect(l.acknowledgePaintReady(f.observation, foreign, challenge)).toBe(false);
    expect(l.acknowledgePaintReady(f.observation, { ...f.sender, senderFrame: {} }, challenge)).toBe(false);
    for (const invalid of [
      { ...challenge, runId: bootId }, { ...challenge, bootId: runId }, { ...challenge, epoch: 2 },
      { ...challenge, nonce: 'wrong' }, { ...challenge, extra: true }, null,
      { ...challenge, get nonce() { throw new Error('private-fixture'); } },
      new Proxy(challenge, { ownKeys() { throw new Error('private-fixture'); } })
    ]) expect(l.acknowledgePaintReady(f.observation, f.sender, invalid)).toBe(false);
    expect(f.authority.snapshot().phase).toBe('open');
    expect(l.acknowledgePaintReady(f.observation, f.sender, { ...challenge })).toBe(true);
    expect(l.acknowledgePaintReady(f.observation, f.sender, challenge)).toBe(false);
    expect(l.loadCompleted(f.observation)).toBe(true);
    expect(l.paintObserved(f.observation)).toBe(true);
    expect(await l.ready).toBe(true);
  });

  it('does not admit a boot request while the shared authority has an active lease', async () => {
    const f = fixture(), l = f.lifecycle;
    f.load();
    const lease = f.authority.reserve(f.observation, { kind: 'read' }, f.sender);
    expect(lease).not.toBeNull();
    expect(l.stateDelivered(f.observation, f.sender)).toBe(false);
    expect(l.getChallenge(f.observation, f.sender)).toBeNull();
    expect(f.authority.release(lease)).toBe(true);
    const challenge = f.issue();
    const next = f.authority.reserve(f.observation, { kind: 'read' }, f.sender);
    expect(next).not.toBeNull();
    expect(l.acknowledgePaintReady(f.observation, f.sender, challenge)).toBe(false);
    expect(f.authority.release(next)).toBe(true);
    expect(l.acknowledgePaintReady(f.observation, f.sender, challenge)).toBe(true);
    expect(f.authority.snapshot().phase).toBe('open');
  });

  it('ignores foreign notifications and refuses first-sender document adoption', async () => {
    const f = fixture(), l = f.lifecycle;
    const foreign = { ...f.observation, owner: {}, contents: {}, frame: {} };
    expect(l.documentCommitted(foreign)).toBe(false);
    expect(l.beginInitialLoad(f.policy.indexUrl)).toBe(true);
    expect(l.navigationStarted({ ...f.nav, owner: {}, contents: {} })).toBe(false);
    expect(l.navigationStarted(f.nav)).toBe(true);
    expect(l.documentCommitted(foreign)).toBe(false);
    expect(l.documentCommitted(f.observation)).toBe(true);
    expect(l.loadCompleted(foreign)).toBe(false);
    expect(l.paintObserved(foreign)).toBe(false);
    expect(l.invalidate({}, {})).toBe(false);
    expect(l.windowClosed({}, {})).toBe(false);
    expect(f.authority.snapshot().phase).toBe('open');
    expect(l.snapshot().phase).toBe('document');
    const challenge = f.issue();
    l.loadCompleted(f.observation);
    l.paintObserved(f.observation);
    expect(l.acknowledgePaintReady(f.observation, f.sender, challenge)).toBe(true);
    expect(await l.ready).toBe(true);
  });

  it.each(['wrong-url', 'no-start', 'duplicate-start', 'subframe', 'wrong-navigation', 'reload',
    'second-commit', 'same-document', 'owner-replacement', 'frame-drift', 'crash'] as const)(
    'revokes instead of adopting unexpected owned event: %s', async kind => {
      const f = fixture(), l = f.lifecycle;
      if (kind === 'wrong-url') expect(l.beginInitialLoad('https://example.invalid')).toBe(false);
      else if (kind === 'no-start') expect(l.documentCommitted(f.observation)).toBe(false);
      else if (kind === 'duplicate-start') { l.beginInitialLoad(f.policy.indexUrl); expect(l.beginInitialLoad(f.policy.indexUrl)).toBe(false); }
      else if (kind === 'subframe' || kind === 'wrong-navigation') {
        l.beginInitialLoad(f.policy.indexUrl);
        expect(l.navigationStarted(kind === 'subframe' ? { ...f.nav, isMainFrame: false } : { ...f.nav, url: f.policy.indexUrl + '#alias' })).toBe(false);
      } else {
        f.load();
        if (kind === 'reload') expect(l.navigationStarted(f.nav)).toBe(false);
        else if (kind === 'second-commit') expect(l.documentCommitted(f.observation)).toBe(false);
        else if (kind === 'frame-drift') expect(l.stateDelivered({ ...f.observation, frame: {} }, f.sender)).toBe(false);
        else if (kind === 'owner-replacement') expect(l.windowClosed({}, f.contents)).toBe(false);
        else expect(l.invalidate(f.owner, f.contents)).toBe(true);
      }
      expect(f.authority.snapshot().phase).toBe('revoked');
      expect(await l.ready).toBe(false);
      expect(l.getChallenge(f.observation, f.sender)).toBeNull();
      expect(f.adapters.show).not.toHaveBeenCalled();
      expect(await l.close()).toBe('closed');
      expect(f.receipts.every(r => r.phase !== 'startup')).toBe(true);
      expect(l.beginInitialLoad(f.policy.indexUrl)).toBe(false);
    });

  it('rechecks after an acknowledgement descriptor reenters close', async () => {
    const f = fixture(), l = f.lifecycle;
    f.load();
    const challenge = f.issue();
    l.loadCompleted(f.observation);
    l.paintObserved(f.observation);
    const proxied = new Proxy(challenge, { ownKeys(target) { void l.close(); return Reflect.ownKeys(target); } });
    expect(l.acknowledgePaintReady(f.observation, f.sender, proxied)).toBe(false);
    expect(await l.ready).toBe(false);
    expect(f.adapters.show).not.toHaveBeenCalled();
    expect(await l.close()).toBe('closed');
  });

  it('reserves the request boundary before a sender descriptor reenters getChallenge', async () => {
    const f = fixture(), l = f.lifecycle;
    f.load();
    expect(l.stateDelivered(f.observation, f.sender)).toBe(true);
    let nested: unknown;
    const proxy = new Proxy(f.sender, { ownKeys(target) {
      nested = l.getChallenge(f.observation, f.sender);
      return Reflect.ownKeys(target);
    } });
    const outer = l.getChallenge(f.observation, proxy);
    expect(nested).toBeNull();
    expect(outer).not.toBeNull();
    expect(l.getChallenge(f.observation, f.sender)).toBeNull();
    expect(l.acknowledgePaintReady(f.observation, f.sender, outer)).toBe(true);
  });
});

describe('RI-1 bounded startup, synchronous revocation and owned cleanup', () => {
  it.each(['no-document', 'no-load', 'no-paint', 'no-ack'] as const)('times out without readiness when %s', async missing => {
    const f = fixture(), l = f.lifecycle;
    if (missing !== 'no-document') {
      f.load();
      const challenge = f.issue();
      if (missing !== 'no-load') l.loadCompleted(f.observation);
      if (missing !== 'no-paint') l.paintObserved(f.observation);
      if (missing !== 'no-ack') l.acknowledgePaintReady(f.observation, f.sender, challenge);
    }
    await vi.advanceTimersByTimeAsync(TRACK_P_WINDOW_STARTUP_MS - 1);
    expect(f.adapters.show).not.toHaveBeenCalled();
    expect(f.authority.snapshot().phase).not.toBe('revoked');
    await vi.advanceTimersByTimeAsync(1);
    expect(await l.ready).toBe(false);
    expect(await l.close()).toBe('closed');
    expect(l.snapshot()).toEqual({ phase: 'closed', startupCompleted: false });
    expect(f.receipts).toHaveLength(1);
    expect(f.receipts[0]).toMatchObject({ phase: 'shutdown', startupCompleted: false, synthetic: true });
    expect(l.loadCompleted(f.observation)).toBe(false);
    expect(l.paintObserved(f.observation)).toBe(false);
    expect(f.adapters.show).not.toHaveBeenCalled();
  });

  it('revokes synchronously and publishes one close promise before callbacks, including before document binding', async () => {
    let l!: TrackPWindowLifecycle;
    let nested: Promise<'closed' | 'hold'> | undefined;
    const closeStore = vi.fn(() => { nested = l.close(); });
    const f = fixture({ closeStore }); l = f.lifecycle;
    const result = l.close();
    expect(nested).toBe(result);
    expect(l.close()).toBe(result);
    expect(f.authority.snapshot().phase).toBe('revoked');
    expect(closeStore).toHaveBeenCalledExactlyOnceWith(f.store);
    expect(await l.ready).toBe(false);
    expect(await result).toBe('closed');
    expect(l.close()).toBe(result);
    expect(l.documentCommitted(f.observation)).toBe(false);
    expect(f.receipts).toHaveLength(1);
  });

  it('does not destroy an already confirmed closed owner or focus a replacement', async () => {
    const f = fixture(), l = f.lifecycle;
    f.complete();
    expect(await l.ready).toBe(true);
    expect(l.windowClosed(f.owner, f.contents)).toBe(true);
    expect(f.authority.snapshot().phase).toBe('revoked');
    expect(await l.close()).toBe('closed');
    expect(f.adapters.destroy).not.toHaveBeenCalled();
    expect(l.windowClosed({}, {})).toBe(false);
    expect(f.adapters.show).toHaveBeenCalledTimes(1);
  });

  it.each(['before-show', 'inside-show', 'receipt-close', 'receipt-false', 'receipt-throw', 'receipt-drift',
    'show-false', 'show-throw'] as const)(
    'never resolves ready on %s failure or revocation', async kind => {
      let l!: TrackPWindowLifecycle;
      let f!: ReturnType<typeof fixture>;
      const show = vi.fn(() => {
        if (kind === 'inside-show') void l.close();
        if (kind === 'show-throw') throw new Error('private-fixture');
        return kind !== 'show-false';
      });
      const writeReceipt = vi.fn((r: TrackPWindowLifecycleReceipt) => {
        // Model a sink that records a candidate before it fails or reenters.
        f.receipts.push(r);
        if (r.phase === 'startup' && kind === 'receipt-close') void l.close();
        if (r.phase === 'startup' && kind === 'receipt-throw') throw new Error('private-fixture after effect');
        if (r.phase === 'startup' && kind === 'receipt-drift') f.setCurrent({ ...f.observation, frame: {} });
        return r.phase !== 'startup' || kind !== 'receipt-false';
      });
      f = fixture({ show, writeReceipt }); l = f.lifecycle;
      f.load();
      const challenge = f.issue();
      l.loadCompleted(f.observation);
      l.paintObserved(f.observation);
      if (kind === 'before-show') f.setCurrent({ ...f.observation, ownerDestroyed: true });
      expect(l.acknowledgePaintReady(f.observation, f.sender, challenge)).toBe(false);
      expect(await l.ready).toBe(false);
      expect(f.authority.snapshot().phase).toBe('revoked');
      const uncertain = kind.startsWith('receipt-');
      expect(await l.close()).toBe(uncertain ? 'hold' : 'closed');
      expect(l.snapshot().startupCompleted).toBe(false);
      if (kind === 'before-show') expect(show).not.toHaveBeenCalled();
      expect(writeReceipt.mock.calls.filter(([r]) => r.phase === 'startup')).toHaveLength(
        uncertain ? 1 : 0);
      if (uncertain) {
        expect(l.snapshot().phase).toBe('held');
        expect(f.receipts).toEqual([{ runId, bootId, epoch: 1, phase: 'startup',
          startupPredicatesObserved: true, disposition: 'candidate', synthetic: true }]);
        expect(f.adapters.destroy).toHaveBeenCalledExactlyOnceWith(f.owner);
      }
    });

  it.each(['before-show', 'after-show', 'after-receipt'] as const)(
    'holds when a main observation reenters and reserves a lease %s', async boundary => {
      let f!: ReturnType<typeof fixture>;
      let observed = 0;
      const currentObservation = vi.fn(() => {
        observed++;
        if (observed === ({ 'before-show': 1, 'after-show': 2, 'after-receipt': 3 }[boundary])) {
          expect(f.authority.reserve(f.observation, { kind: 'read' }, f.sender)).not.toBeNull();
        }
        return f.observation;
      });
      f = fixture({ currentObservation });
      const l = f.lifecycle;
      f.load();
      const challenge = f.issue();
      l.loadCompleted(f.observation);
      l.paintObserved(f.observation);
      expect(l.acknowledgePaintReady(f.observation, f.sender, challenge)).toBe(false);
      expect(await l.ready).toBe(false);
      expect(await l.close()).toBe('hold');
      expect(f.authority.snapshot().phase).toBe('revoked');
      expect(f.adapters.show).toHaveBeenCalledTimes(boundary === 'before-show' ? 0 : 1);
      expect(f.receipts).toHaveLength(boundary === 'after-receipt' ? 1 : 0);
      expect(f.receipts.every(r => r.phase === 'startup' && r.disposition === 'candidate')).toBe(true);
    });

  it.each(['reserved', 'effect', 'committed', 'acknowledged'] as const)(
    'holds cleanup while an unreleased %s lease is outstanding', async operationPhase => {
      const f = fixture(), l = f.lifecycle;
      f.load();
      const lease = f.authority.reserve(f.observation, { kind: 'read' }, f.sender);
      expect(lease).not.toBeNull();
      if (operationPhase !== 'reserved') expect(f.authority.begin(lease, f.observation)).not.toBeNull();
      if (operationPhase === 'committed' || operationPhase === 'acknowledged')
        expect(f.authority.commit(lease, f.observation)).toBe(true);
      if (operationPhase === 'acknowledged') expect(f.authority.acknowledge(lease, f.observation)).toBe(true);
      expect(f.authority.snapshot().busy).toBe(true);
      const closing = l.close();
      expect(f.authority.snapshot().phase).toBe('revoked');
      expect(await closing).toBe('hold');
      expect(await l.ready).toBe(false);
      expect(f.adapters.drain).toHaveBeenCalledExactlyOnceWith(f.run);
      expect(f.adapters.destroy).toHaveBeenCalledExactlyOnceWith(f.owner);
      expect(f.receipts).toEqual([]);
    });

  it.each(['load-drift', 'paint-drift', 'external-revoke', 'external-release'] as const)(
    'retains uncertainty after authority itself discarded the lease: %s', async boundary => {
      const f = fixture(), l = f.lifecycle;
      f.load();
      const lease = f.authority.reserve(f.observation, { kind: 'read' }, f.sender);
      expect(lease).not.toBeNull();
      expect(f.authority.begin(lease, f.observation)).not.toBeNull();
      if (boundary === 'load-drift' || boundary === 'paint-drift') {
        const drift = { ...f.observation, frame: {} };
        const result = boundary === 'load-drift' ? l.loadCompleted(drift) : l.paintObserved(drift);
        expect(result).toBe(false);
      } else if (boundary === 'external-revoke') {
        expect(f.authority.commit(lease, f.observation)).toBe(true);
        f.authority.revoke();
      } else {
        expect(f.authority.release(lease)).toBe(true);
      }
      expect(f.authority.snapshot()).toMatchObject({ phase: 'revoked', busy: false, abandonedLease: true });
      expect(await l.close()).toBe('hold');
      expect(await l.ready).toBe(false);
      expect(f.adapters.show).not.toHaveBeenCalled();
      expect(f.adapters.drain).toHaveBeenCalledExactlyOnceWith(f.run);
      expect(f.adapters.destroy).toHaveBeenCalledExactlyOnceWith(f.owner);
      expect(f.receipts).toEqual([]);
    });

  it('holds if the final main observation reserves an effect then reports owner drift', async () => {
    let f!: ReturnType<typeof fixture>;
    const currentObservation = vi.fn(() => {
      const lease = f.authority.reserve(f.observation, { kind: 'read' }, f.sender);
      expect(lease).not.toBeNull();
      expect(f.authority.begin(lease, f.observation)).not.toBeNull();
      return { ...f.observation, frame: {} };
    });
    f = fixture({ currentObservation });
    const l = f.lifecycle;
    f.load();
    const challenge = f.issue();
    l.loadCompleted(f.observation);
    l.paintObserved(f.observation);
    expect(l.acknowledgePaintReady(f.observation, f.sender, challenge)).toBe(false);
    expect(f.authority.snapshot()).toMatchObject({ phase: 'revoked', busy: false, abandonedLease: true });
    expect(await l.ready).toBe(false);
    expect(await l.close()).toBe('hold');
    expect(f.adapters.show).not.toHaveBeenCalled();
    expect(f.receipts).toEqual([]);
  });

  it.each(['close-store', 'close-admission', 'drain-false', 'drain-throw', 'destroy-throw', 'receipt-false'] as const)(
    'holds instead of claiming cleanup on %s', async kind => {
      const fail = () => { throw new Error('private-fixture'); };
      const overrides: Partial<TrackPWindowLifecycleAdapters> = {};
      if (kind === 'close-store') overrides.closeStore = fail;
      if (kind === 'close-admission') overrides.closeAdmission = fail;
      if (kind === 'drain-false') overrides.drain = () => false;
      if (kind === 'drain-throw') overrides.drain = fail;
      if (kind === 'destroy-throw') overrides.destroy = fail;
      if (kind === 'receipt-false') overrides.writeReceipt = () => false;
      const f = fixture(overrides), l = f.lifecycle;
      const closed = l.close();
      expect(f.authority.snapshot().phase).toBe('revoked');
      expect(await closed).toBe('hold');
      expect(l.snapshot().phase).toBe('held');
      expect(l.close()).toBe(closed);
      expect(f.receipts).toEqual([]);
      expect(await l.ready).toBe(false);
      expect(l.windowClosed(f.owner, f.contents)).toBe(true);
      expect(l.snapshot().phase).toBe('held');
      expect(f.receipts).toEqual([]);
    });

  it('holds a hung drain and never destroys or writes a late receipt after timeout', async () => {
    const pending = defer<boolean>();
    const f = fixture({ drain: () => pending.promise }), l = f.lifecycle;
    const result = l.close();
    expect(f.authority.snapshot().phase).toBe('revoked');
    await vi.advanceTimersByTimeAsync(TRACK_P_WINDOW_DRAIN_MS);
    expect(await result).toBe('hold');
    pending.resolve(true);
    await Promise.resolve(); await Promise.resolve();
    expect(f.adapters.destroy).not.toHaveBeenCalled();
    expect(f.receipts).toEqual([]);
    expect(l.snapshot().phase).toBe('held');
  });

  it('requires exact closed-window observation rather than a resolved destroy callback', async () => {
    const destroy = vi.fn(() => {});
    const f = fixture({ destroy }), l = f.lifecycle;
    const result = l.close();
    await Promise.resolve(); await Promise.resolve();
    expect(destroy).toHaveBeenCalledExactlyOnceWith(f.owner);
    expect(l.windowClosed({}, {})).toBe(false);
    expect(l.snapshot().phase).toBe('closing');
    await vi.advanceTimersByTimeAsync(TRACK_P_WINDOW_DRAIN_MS);
    expect(await result).toBe('hold');
    expect(f.receipts).toEqual([]);
    l.windowClosed(f.owner, f.contents);
    await Promise.resolve();
    expect(l.snapshot().phase).toBe('held');
    expect(f.receipts).toEqual([]);
  });

  it('does not let a hung destroy complete late even when a matching close was observed', async () => {
    const pending = defer<void>();
    const f = fixture({ destroy: () => pending.promise }), l = f.lifecycle;
    const result = l.close();
    await Promise.resolve();
    expect(l.windowClosed(f.owner, f.contents)).toBe(true);
    await vi.advanceTimersByTimeAsync(TRACK_P_WINDOW_DRAIN_MS);
    expect(await result).toBe('hold');
    pending.resolve();
    await Promise.resolve(); await Promise.resolve();
    expect(f.receipts).toEqual([]);
    expect(l.snapshot().phase).toBe('held');
  });
});

