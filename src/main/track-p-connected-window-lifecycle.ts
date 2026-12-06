/** RI-1 pure main-side lifecycle contract. No native window/session or store
 * activation. Observations and adapter callbacks belong to the trusted main
 * fixture; this cannot attest native event delivery, pixels or OS custody. */
import { randomUUID } from 'node:crypto';
import { assertTrackPCommitAuthority, type TrackPCommitAuthority } from './track-p-connected-commit-authority.js';
import { assertTrackPConnectedWindowPolicy, type TrackPConnectedWindowPolicy } from './track-p-connected-window-policy.js';

export const TRACK_P_WINDOW_STARTUP_MS = 15_000;
export const TRACK_P_WINDOW_DRAIN_MS = 5_000;
const REFUSED = 'TRACK_P_CONNECTED_WINDOW_LIFECYCLE_REFUSED';

export type TrackPWindowPhase = 'prepared' | 'loading' | 'document' | 'showing' | 'ready' | 'closing' | 'closed' | 'held';
export type TrackPBootChallenge = Readonly<{ runId: string; bootId: string; epoch: number; nonce: string }>;
/** Candidate observations passed to a mock sink, not terminal receipts.
 * Acceptance also requires the sink result and final lifecycle checks. */
export type TrackPWindowLifecycleReceipt = Readonly<{
  runId: string; bootId: string; epoch: number; synthetic: true;
  disposition: 'candidate';
}> & (Readonly<{ phase: 'startup'; startupPredicatesObserved: true }> |
  Readonly<{ phase: 'shutdown'; startupCompleted: boolean; cleanupPredicatesObserved: true }>);
export interface TrackPWindowLifecycleAdapters {
  currentObservation(): unknown;
  show(owner: object): boolean;
  writeReceipt(receipt: TrackPWindowLifecycleReceipt): boolean;
  closeStore(store: object): void;
  closeAdmission(run: object): void;
  drain(run: object): boolean | Promise<boolean>;
  destroy(owner: object): void | Promise<void>;
}
export interface TrackPWindowLifecycle {
  readonly ready: Promise<boolean>;
  readonly snapshot: () => Readonly<{ phase: TrackPWindowPhase; startupCompleted: boolean }>;
  readonly beginInitialLoad: (url: unknown) => boolean;
  readonly navigationStarted: (event: unknown) => boolean;
  readonly documentCommitted: (observation: unknown) => boolean;
  readonly loadCompleted: (observation: unknown) => boolean;
  readonly paintObserved: (observation: unknown) => boolean;
  readonly stateDelivered: (observation: unknown, sender: unknown) => boolean;
  readonly getChallenge: (observation: unknown, sender: unknown) => TrackPBootChallenge | null;
  readonly acknowledgePaintReady: (observation: unknown, sender: unknown, challenge: unknown) => boolean;
  /** Main-owned notification of redirect, navigation, frame loss, crash or quit. */
  readonly invalidate: (owner: unknown, contents: unknown) => boolean;
  readonly windowClosed: (owner: unknown, contents: unknown) => boolean;
  readonly close: () => Promise<'closed' | 'hold'>;
}

const consumed = new WeakSet<TrackPCommitAuthority>();
const usedPolicies = new WeakSet<TrackPConnectedWindowPolicy>();
function ownFields(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) return null;
    const actual = Reflect.ownKeys(value);
    if (actual.length !== keys.length || actual.some(key => typeof key !== 'string' || !keys.includes(key))) return null;
    const result: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return null;
      result[key] = descriptor.value;
    }
    return result;
  } catch { return null; }
}
const observationKeys = ['owner', 'contents', 'frame', 'indexUrl', 'epoch', 'ownerDestroyed', 'contentsDestroyed'] as const;
const adapterKeys = ['currentObservation', 'show', 'writeReceipt', 'closeStore', 'closeAdmission', 'drain', 'destroy'] as const;

export function createTrackPConnectedWindowLifecycle(input: unknown): TrackPWindowLifecycle {
  const options = ownFields(input, ['authority', 'policy', 'adapters']);
  if (!options) throw new Error(REFUSED);
  const authorityInput = options.authority;
  const policyInput = options.policy;
  const captured = ownFields(options.adapters, adapterKeys);
  if (!captured || adapterKeys.some(key => typeof captured[key] !== 'function')) throw new Error(REFUSED);
  try { assertTrackPCommitAuthority(authorityInput); assertTrackPConnectedWindowPolicy(policyInput); }
  catch { throw new Error(REFUSED); }
  const authority: TrackPCommitAuthority = authorityInput;
  const policy: TrackPConnectedWindowPolicy = policyInput;
  if (consumed.has(authority) || usedPolicies.has(policy) || authority.snapshot().phase !== 'prepared' ||
      authority.binding.indexUrl !== policy.indexUrl) throw new Error(REFUSED);
  // Copy only these fixed trusted fixture callbacks. Neither renderer input
  // nor a lease can supply a callback, path, window or session.
  const adapters = Object.freeze(captured) as unknown as Readonly<TrackPWindowLifecycleAdapters>;
  consumed.add(authority);
  usedPolicies.add(policy);
  const binding = authority.binding;
  const startupDeadline = performance.now() + TRACK_P_WINDOW_STARTUP_MS;
  let phase: TrackPWindowPhase = 'prepared';
  let startupCompleted = false, navigationSeen = false, stateSeen = false;
  let loaded = false, painted = false, acknowledged = false;
  let frame: object | undefined, challenge: TrackPBootChallenge | undefined;
  let readyResolve!: (value: boolean) => void;
  const ready = new Promise<boolean>(resolve => { readyResolve = resolve; });
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let closePromise: Promise<'closed' | 'hold'> | undefined;
  let closeResolve: ((value: 'closed' | 'hold') => void) | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let closeDeadline = 0;
  let closedObserved = false;
  let windowClosedResolve!: () => void;
  const closedEvent = new Promise<void>(resolve => { windowClosedResolve = resolve; });
  let cleanupCertain = true;
  let startupReceiptUncertain = false;
  let checkingRequest = false;

  function active(): boolean {
    return phase !== 'closing' && phase !== 'closed' && phase !== 'held';
  }
  function clearStartup(): void {
    if (startupTimer !== undefined) clearTimeout(startupTimer);
    startupTimer = undefined;
  }
  function receipt(kind: 'startup' | 'shutdown'): TrackPWindowLifecycleReceipt {
    const common = { runId: binding.runId, bootId: binding.bootId, epoch: authority.snapshot().epoch,
      synthetic: true, disposition: 'candidate' } as const;
    return kind === 'startup'
      ? Object.freeze({ ...common, phase: kind, startupPredicatesObserved: true })
      : Object.freeze({ ...common, phase: kind, startupCompleted, cleanupPredicatesObserved: true });
  }
  function settleClose(result: 'closed' | 'hold'): void {
    if (phase !== 'closing') return;
    if (closeTimer !== undefined) clearTimeout(closeTimer);
    closeTimer = undefined;
    phase = result === 'closed' ? 'closed' : 'held';
    closeResolve?.(result);
  }
  function closingInTime(): boolean {
    if (phase !== 'closing') return false;
    if (performance.now() >= closeDeadline) { settleClose('hold'); return false; }
    return true;
  }
  function close(): Promise<'closed' | 'hold'> {
    if (closePromise) return closePromise;
    closePromise = new Promise(resolve => { closeResolve = resolve; });
    phase = 'closing';
    // Publish the shared promise and revoke before any reentrant callback.
    // An in-flight lease or attempted unverified startup receipt cannot
    // establish a clean handoff, even if subsequent mock cleanup succeeds.
    const disposition = authority.snapshot();
    if (startupReceiptUncertain || disposition.busy || disposition.abandonedLease) cleanupCertain = false;
    authority.revoke();
    clearStartup();
    readyResolve(false);
    closeDeadline = performance.now() + TRACK_P_WINDOW_DRAIN_MS;
    closeTimer = setTimeout(() => settleClose('hold'), TRACK_P_WINDOW_DRAIN_MS);
    try { adapters.closeStore(binding.store); } catch { cleanupCertain = false; }
    try { adapters.closeAdmission(binding.run); } catch { cleanupCertain = false; }
    void (async () => {
      try {
        if (!closingInTime()) return;
        if (await adapters.drain(binding.run) !== true) cleanupCertain = false;
        if (!closingInTime()) return;
        if (!closedObserved) await adapters.destroy(binding.owner);
        if (!closingInTime()) return;
        // A resolved destroy adapter is not a closed-window observation.
        await closedEvent;
        if (!closingInTime()) return;
        if (!cleanupCertain || !closedObserved) { settleClose('hold'); return; }
        const written = adapters.writeReceipt(receipt('shutdown'));
        if (closingInTime()) settleClose(written === true ? 'closed' : 'hold');
      } catch { settleClose('hold'); }
    })();
    return closePromise;
  }
  function refuseOwned(): false { void close(); return false; }
  function activeInTime(): boolean {
    if (!active()) return false;
    if (authority.snapshot().phase === 'revoked' ||
        (phase !== 'ready' && performance.now() >= startupDeadline)) return refuseOwned();
    return true;
  }
  function current(value: unknown): boolean {
    if (!activeInTime()) return false;
    if (!authority.observe(value)) return refuseOwned();
    return activeInTime();
  }
  function currentFromAdapter(): boolean {
    if (!activeInTime()) return false;
    try { return current(adapters.currentObservation()); }
    catch { return refuseOwned(); }
  }
  function ownedEvent(observation: unknown): Record<string, unknown> | null {
    const data = ownFields(observation, observationKeys);
    if (!data) { refuseOwned(); return null; }
    if (data.owner !== binding.owner && data.contents !== binding.contents) return null;
    return Object.freeze(data);
  }
  function requestCurrent(observation: unknown, sender: unknown): boolean {
    if (!activeInTime() || authority.snapshot().busy || frame === undefined) return false;
    const from = ownFields(sender, ['sender', 'senderFrame']);
    if (!from || from.sender !== binding.contents || from.senderFrame !== frame) return false;
    // A foreign sender cannot establish authority. A fresh main observation
    // of captured-owner drift does revoke, rather than rebind.
    if (!activeInTime() || authority.snapshot().busy) return false;
    return current(observation) && !authority.snapshot().busy;
  }
  function guardedRequest<T>(fallback: T, work: () => T): T {
    if (checkingRequest) return fallback;
    checkingRequest = true;
    try { return work(); }
    catch { return fallback; }
    finally { checkingRequest = false; }
  }
  function maybeReady(): void {
    if (phase !== 'document' || !loaded || !painted || !acknowledged) return;
    if (!activeInTime() || authority.snapshot().busy) return;
    phase = 'showing'; // Reserve before calling an adapter which can reenter.
    if (!currentFromAdapter()) return;
    if (authority.snapshot().busy) { refuseOwned(); return; }
    try {
      if (adapters.show(binding.owner) !== true || !currentFromAdapter()) { refuseOwned(); return; }
      if (authority.snapshot().busy) { refuseOwned(); return; }
      // A mock sink may have an after-effect failure. In that case we never
      // resolve ready true or emit a clean shutdown candidate. Set the
      // uncertainty before calling the sink, including reentrant close.
      startupReceiptUncertain = true;
      if (adapters.writeReceipt(receipt('startup')) !== true || !currentFromAdapter() ||
          authority.snapshot().busy) { refuseOwned(); return; }
    } catch { refuseOwned(); return; }
    if (phase !== 'showing' || !activeInTime()) return;
    startupReceiptUncertain = false;
    startupCompleted = true;
    phase = 'ready';
    clearStartup();
    readyResolve(true);
  }

  const lifecycle: TrackPWindowLifecycle = {
    ready,
    snapshot: () => Object.freeze({ phase, startupCompleted }),
    beginInitialLoad: url => {
      if (!activeInTime()) return false;
      if (phase !== 'prepared' || !policy.matchesInitialUrl(url)) return refuseOwned();
      phase = 'loading';
      return true;
    },
    navigationStarted: event => {
      if (!activeInTime()) return false;
      const data = ownFields(event, ['owner', 'contents', 'url', 'isMainFrame']);
      if (!data) return refuseOwned(); // main event, not a renderer request
      if (data.owner !== binding.owner && data.contents !== binding.contents) return false;
      if (data.owner !== binding.owner || data.contents !== binding.contents || phase !== 'loading' ||
          navigationSeen || data.isMainFrame !== true || !policy.matchesInitialUrl(data.url)) return refuseOwned();
      if (!activeInTime()) return false;
      navigationSeen = true;
      return true;
    },
    documentCommitted: observation => {
      if (!activeInTime()) return false;
      const data = ownedEvent(observation);
      if (!data) return false;
      if (!activeInTime() || phase !== 'loading' || !navigationSeen || !authority.bindDocument(data)) return refuseOwned();
      if (!activeInTime()) return false;
      frame = data.frame as object;
      phase = 'document';
      return true;
    },
    loadCompleted: observation => {
      if (!activeInTime()) return false;
      const data = ownedEvent(observation);
      if (!data) return false;
      if (phase !== 'document' || loaded || !current(data)) return refuseOwned();
      if (phase !== 'document' || loaded || !activeInTime()) return refuseOwned();
      loaded = true; maybeReady(); return active();
    },
    paintObserved: observation => {
      if (!activeInTime()) return false;
      const data = ownedEvent(observation);
      if (!data) return false;
      if (phase !== 'document' || painted || !current(data)) return refuseOwned();
      if (phase !== 'document' || painted || !activeInTime()) return refuseOwned();
      painted = true; maybeReady(); return active();
    },
    stateDelivered: (observation, sender) => guardedRequest(false, () => {
      if (phase !== 'document' || stateSeen || !requestCurrent(observation, sender)) return false;
      if (phase !== 'document' || stateSeen || !activeInTime()) return false;
      stateSeen = true; return true;
    }),
    getChallenge: (observation, sender) => guardedRequest<TrackPBootChallenge | null>(null, () => {
      if (phase !== 'document' || !stateSeen || challenge || !requestCurrent(observation, sender)) return null;
      if (phase !== 'document' || challenge || !activeInTime()) return null;
      challenge = Object.freeze({ runId: binding.runId, bootId: binding.bootId,
        epoch: authority.snapshot().epoch, nonce: randomUUID() });
      return challenge;
    }),
    acknowledgePaintReady: (observation, sender, answer) => guardedRequest(false, () => {
      if (phase !== 'document' || !challenge || acknowledged || !requestCurrent(observation, sender)) return false;
      const data = ownFields(answer, ['runId', 'bootId', 'epoch', 'nonce']);
      if (!data || data.runId !== challenge.runId || data.bootId !== challenge.bootId ||
          data.epoch !== challenge.epoch || data.nonce !== challenge.nonce) return false;
      // Parsing even a synthetic proxy may have reentered or revoked.
      if (phase !== 'document' || acknowledged || !requestCurrent(observation, sender)) return false;
      if (phase !== 'document' || acknowledged || !activeInTime()) return false;
      acknowledged = true; maybeReady(); return active();
    }),
    invalidate: (owner, contents) => {
      if (owner !== binding.owner && contents !== binding.contents) return false;
      void close(); return true;
    },
    windowClosed: (owner, contents) => {
      if (owner !== binding.owner || contents !== binding.contents) {
        if (owner === binding.owner || contents === binding.contents) void close();
        return false;
      }
      if (!closedObserved) { closedObserved = true; windowClosedResolve(); }
      void close(); return true;
    },
    close
  };
  startupTimer = setTimeout(() => { void close(); }, TRACK_P_WINDOW_STARTUP_MS);
  return Object.freeze(lifecycle);
}

