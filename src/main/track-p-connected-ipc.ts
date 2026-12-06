/** Local headless projection and explicitly admitted synthetic preferences only. */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { types } from 'node:util';
import { assertTrackPPreferenceStore, assertTrackPPreferenceAuthority, readTrackPPreferenceObservation,
  readTrackPAuthorizedPreferences, saveTrackPAuthorizedPreferences, holdTrackPPreferenceAuthorityClose,
  captureTrackPPreferenceAuthorityAttachment, assertTrackPPreferenceBootMode, assertTrackPNonBootProjection,
  type TrackPPreferenceAuthorityAttachment,
  type TrackPConnectedRun, type TrackPPreferenceStore } from './track-p-connected-admission.js';
import { assertTrackPCommitAuthority, type TrackPCommitAuthority, type TrackPOperationLease,
  type TrackPAuthorityObservation } from './track-p-connected-commit-authority.js';
import { assertTrackPConnectedWindowPolicy, type TrackPConnectedWindowPolicy } from './track-p-connected-window-policy.js';
import { createTrackPConnectedWindowLifecycle, type TrackPWindowLifecycle,
  type TrackPWindowLifecycleAdapters } from './track-p-connected-window-lifecycle.js';
import { assertTrackPConnectedState, type TrackPConnectedState } from './track-p-connected-state.js';
import { parseTrackPPreferenceSave, parseTrackPPreferenceSnapshot, parseTrackPBootChallenge } from '../shared/track-p-connected-ui.js';

const REFUSED = 'TRACK_P_CONNECTED_IPC_REFUSED';
type Reply = { ok: true; data: unknown } | { ok: false; error: typeof REFUSED };
export interface TrackPConnectedIpcOwner {
  isDestroyed(): boolean;
  webContents: {
    isDestroyed(): boolean;
    mainFrame: { url: string } | null;
  };
}
export type TrackPConnectedIpcHandler = (event: { sender: unknown; senderFrame: unknown }, ...args: unknown[]) => Promise<Reply>;
function dataFields(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || types.isProxy(value) || Array.isArray(value)) throw new Error(REFUSED);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new Error(REFUSED);
  const keys = Reflect.ownKeys(value);
  if (keys.some(k => typeof k !== 'string' || (!required.includes(k) && !optional.includes(k)))) throw new Error(REFUSED);
  const result: Record<string, unknown> = Object.create(null);
  for (const key of [...required, ...optional]) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor && optional.includes(key)) continue;
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw new Error(REFUSED);
    result[key] = descriptor.value;
  }
  return result;
}
// The shared parser accepts cross-realm plain data. Reject synthetic proxy
// traps at its fixed preference record levels before any descriptor reads;
// a trap could otherwise revoke authority in the middle of parsing.
function descriptorSafe(value: unknown): boolean {
  return typeof value !== 'object' || value === null ||
    (!types.isProxy(value) && !types.isProxy(Object.getPrototypeOf(value)));
}
function preferenceDescriptorSafe(value: unknown): boolean {
  if (!descriptorSafe(value)) return false;
  const prefs = typeof value === 'object' && value !== null ?
    Object.getOwnPropertyDescriptor(value, 'preferences')?.value : undefined;
  if (!descriptorSafe(prefs)) return false;
  const appearance = typeof prefs === 'object' && prefs !== null ?
    Object.getOwnPropertyDescriptor(prefs, 'appearance')?.value : undefined;
  return descriptorSafe(appearance);
}
export interface TrackPConnectedIpcOptions {
  /** Atomic registration: handle throws without taking ownership on failure. */
  ipc: { handle(channel: string, listener: TrackPConnectedIpcHandler): void; removeHandler(channel: string): void };
  getOwner: () => TrackPConnectedIpcOwner | null;
  rendererIndex: string;
  state: TrackPConnectedState;
  isAdmitting: () => boolean;
  /** Main-owned lifecycle notification, never renderer-provided or a store callback. */
  preference?: { readonly run: TrackPConnectedRun; readonly store: TrackPPreferenceStore; readonly onRevoked: () => void;
    readonly attachment?: TrackPPreferenceAuthorityAttachment };
}

const registeredStores = new WeakSet<TrackPPreferenceStore>();

function assertPreferenceProjection(run: TrackPConnectedRun, state: TrackPConnectedState): void {
  if (!('preferenceMode' in run) || run.preferenceMode !== 'synthetic-preferences-v1' ||
      state.runId !== run.id || state.build !== run.build || state.lane !== run.lane ||
      state.projects.length !== 1 || state.projects[0]?.id !== run.id || state.projects[0]?.createdAt !== run.createdAt ||
      state.projects[0]?.path !== run.project ||
      (['root', 'userData', 'sessionData', 'logs', 'crashDumps', 'temp', 'project', 'evidence'] as const)
        .some(name => state.paths[name] !== run[name])) throw new Error(REFUSED);
}
export interface TrackPConnectedIpcRegistration {
  closeAdmission(): void;
  drain(): Promise<void>;
}
export interface TrackPConnectedBootIpcRegistration extends TrackPConnectedIpcRegistration {
  /** Internal ACK proof retired; the outward reply still waits for the
   * main-only confirmation, or is denied synchronously on close. */
  readonly bootReady: Promise<boolean>;
  /** Main-only final commit after the runtime's fresh owned proof. */
  confirmReady(): boolean;
  /** One-shot publication after the runtime has resolved windowReady. */
  publishReady(): boolean;
  isIdleReady(): boolean;
}

declare const bootIpcBrand: unique symbol;
export type TrackPConnectedBootIpcToken = Readonly<{ [bootIpcBrand]: true }>;
type BootRecord = {
  readonly authority: TrackPCommitAuthority;
  readonly policy: TrackPConnectedWindowPolicy;
  readonly lifecycle: TrackPWindowLifecycle;
  used: boolean;
};
const bootRecords = new WeakMap<object, BootRecord>();
const lifecycleAdapterNames = ['currentObservation', 'show', 'writeReceipt', 'closeStore', 'closeAdmission', 'drain', 'destroy'] as const;

/** A main-owned fixture constructs the genuine RI-1 lifecycle here. The
 * opaque one-use registration token is not a renderer value or native grant. */
export function createTrackPConnectedBootIpcFixture(input: {
  readonly authority: TrackPCommitAuthority;
  readonly policy: TrackPConnectedWindowPolicy;
  readonly adapters: TrackPWindowLifecycleAdapters;
}): Readonly<{ token: TrackPConnectedBootIpcToken; lifecycle: TrackPWindowLifecycle }> {
  if (process.versions.electron !== undefined) throw new Error(REFUSED);
  try {
    const raw = dataFields(input, ['authority', 'policy', 'adapters']);
    const authority = raw.authority, policy = raw.policy;
    assertTrackPCommitAuthority(authority);
    assertTrackPConnectedWindowPolicy(policy);
    const snap = authority.snapshot(), binding = authority.binding;
    if (snap.phase !== 'prepared' || snap.epoch !== 0 || snap.busy || snap.abandonedLease ||
        binding.indexUrl !== policy.indexUrl) throw new Error(REFUSED);
    assertTrackPPreferenceStore(binding.run, binding.store);
    assertTrackPPreferenceBootMode(binding.run, binding.store, true);
    const adapters = dataFields(raw.adapters, lifecycleAdapterNames);
    if (lifecycleAdapterNames.some(k => typeof adapters[k] !== 'function' || types.isProxy(adapters[k])))
      throw new Error(REFUSED);
    const lifecycle = createTrackPConnectedWindowLifecycle({ authority, policy, adapters });
    const token = Object.freeze({}) as TrackPConnectedBootIpcToken;
    bootRecords.set(token, { authority, policy, lifecycle, used: false });
    return Object.freeze({ token, lifecycle });
  } catch { throw new Error(REFUSED); }
}

export function registerTrackPConnectedReadOnlyIpc(options: TrackPConnectedIpcOptions): TrackPConnectedIpcRegistration {
  return registerLocalIpc(options);
}

export function registerTrackPConnectedBootIpc(token: unknown, input: TrackPConnectedIpcOptions): TrackPConnectedBootIpcRegistration {
  if (process.versions.electron !== undefined) throw new Error(REFUSED);
  const boot = typeof token === 'object' && token !== null ? bootRecords.get(token) : undefined;
  if (!boot || boot.used) throw new Error(REFUSED);
  try {
    const options = dataFields(input, ['ipc', 'getOwner', 'rendererIndex', 'state', 'isAdmitting', 'preference']);
    const ipc = dataFields(options.ipc, ['handle', 'removeHandler']);
    if ([ipc.handle, ipc.removeHandler, options.getOwner, options.isAdmitting].some(f => typeof f !== 'function' || types.isProxy(f)))
      throw new Error(REFUSED);
    return registerLocalIpc(Object.freeze({ ...options, ipc: Object.freeze(ipc) }) as unknown as TrackPConnectedIpcOptions, boot);
  } catch { throw new Error(REFUSED); }
}

function registerLocalIpc(options: TrackPConnectedIpcOptions, boot: BootRecord): TrackPConnectedBootIpcRegistration;
function registerLocalIpc(options: TrackPConnectedIpcOptions): TrackPConnectedIpcRegistration;
function registerLocalIpc(options: TrackPConnectedIpcOptions, boot?: BootRecord): TrackPConnectedIpcRegistration {
  const { ipc, getOwner, rendererIndex, state, isAdmitting } = options;
  const descriptor = Object.getOwnPropertyDescriptor(options, 'preference');
  if (descriptor ? !Object.hasOwn(descriptor, 'value') : 'preference' in options) throw new Error(REFUSED);
  const rawPreference = descriptor?.value;
  let preference: TrackPConnectedIpcOptions['preference'];
  if (rawPreference !== undefined) {
    const fields = dataFields(rawPreference, ['run', 'store', 'onRevoked'], ['attachment']);
    let attachment: TrackPPreferenceAuthorityAttachment | undefined;
    try { attachment = captureTrackPPreferenceAuthorityAttachment(fields.attachment); }
    catch { throw new Error(REFUSED); }
    preference = Object.freeze({ run: fields.run as TrackPConnectedRun, store: fields.store as TrackPPreferenceStore,
      onRevoked: fields.onRevoked as () => void, attachment });
  }
  assertTrackPConnectedState(state);
  if (boot && !preference) throw new Error(REFUSED);
  if (!boot && !preference) {
    try { assertTrackPNonBootProjection(state.paths.root, state.runId); }
    catch { throw new Error(REFUSED); }
  }
  if (!path.isAbsolute(rendererIndex) || path.resolve(rendererIndex) !== rendererIndex) throw new Error(REFUSED);
  const rendererUrl = pathToFileURL(rendererIndex).href;
  const attachment = preference?.attachment;
  let initialObservation: TrackPAuthorityObservation | undefined;
  // A direct or duplicate registration cannot take over another live store.
  if (preference) {
    try {
      assertTrackPPreferenceStore(preference.run, preference.store);
      assertPreferenceProjection(preference.run, state);
      if (registeredStores.has(preference.store) || typeof preference.onRevoked !== 'function') throw new Error(REFUSED);
      assertTrackPPreferenceBootMode(preference.run, preference.store, boot !== undefined);
      assertTrackPPreferenceAuthority(preference.run, preference.store, attachment?.authority, attachment?.slot);
      if (boot && (boot.used || !attachment || attachment.authority !== boot.authority ||
          boot.authority.binding.run !== preference.run || boot.authority.binding.store !== preference.store ||
          boot.authority.binding.runId !== state.runId || boot.policy.indexUrl !== rendererUrl ||
          boot.lifecycle.snapshot().phase !== 'document' || types.isProxy(preference.onRevoked))) throw new Error(REFUSED);
      if (attachment) {
        const snap = attachment.authority.snapshot();
        if (process.versions.electron !== undefined || attachment.authority.binding.indexUrl !== rendererUrl ||
            snap.phase !== 'open' || snap.busy || snap.abandonedLease) throw new Error(REFUSED);
        initialObservation = readTrackPPreferenceObservation(preference.run, preference.store, attachment.authority, attachment.slot);
        if (!attachment.authority.observe(initialObservation)) throw new Error(REFUSED);
      }
      registeredStores.add(preference.store);
      if (boot) boot.used = true;
    } catch { throw new Error(REFUSED); }
  }
  let registered = false;
  let closing = false;
  let cleanupFailed = false;
  let preferenceBusy = false;
  let checking = false;
  let bootBusy = false;
  let bootStep: 'state' | 'preferences' | 'challenge' | 'ack' | 'ack-wait' | 'ready' = 'state';
  let bootRevoked = false;
  let retiredReady = false, confirmedReady = false, publishedReady = false;
  let projectionInvalidated = false;
  let resolveBootReady: ((value: boolean) => void) | undefined;
  const bootReady = boot ? new Promise<boolean>(resolve => { resolveBootReady = resolve; }) : undefined;
  let resolveClosed: ((value: false) => void) | undefined;
  const closedWait = boot ? new Promise<false>(resolve => { resolveClosed = resolve; }) : undefined;
  let pendingAckReply: { readonly promise: Promise<Reply>; readonly resolve: (reply: Reply) => void } | undefined;
  const owned = new Set<string>();
  const pending = new Set<Promise<Reply>>();
  const deny = (): Reply => ({ ok: false, error: REFUSED });
  function settleAck(reply: Reply): void {
    const pendingReply = pendingAckReply;
    pendingAckReply = undefined;
    pendingReply?.resolve(reply);
  }
  const locallyOpen = () => registered && !closing;
  // Injected owner/lifecycle callbacks can synchronously reenter close.
  // A positive external check is never sufficient after local closure.
  function projectionOpen(): boolean {
    if (preference) return true;
    if (projectionInvalidated) return false;
    try { assertTrackPNonBootProjection(state.paths.root, state.runId); return true; }
    catch { projectionInvalidated = true; return false; }
  }
  // No external owner/event callback may run once the local gate, exact
  // attached authority, or live store is terminal. These checks are pure.
  function requestLive(): boolean {
    if (!locallyOpen() || !projectionOpen() ||
        (attachment && attachment.authority.snapshot().phase !== 'open')) return false;
    if (preference) {
      try { assertTrackPPreferenceStore(preference.run, preference.store); }
      catch { return false; }
    }
    return true;
  }
  const open = () => requestLive() && isAdmitting() === true && requestLive();

  type Owner = TrackPConnectedIpcOwner;
  type Contents = Owner['webContents'];
  type Frame = NonNullable<Contents['mainFrame']>;
  type Binding = { owner: Owner; contents: Contents; frame: Frame };
  let bound: Binding | undefined = initialObservation ? {
    owner: initialObservation.owner as Owner, contents: initialObservation.contents as Contents, frame: initialObservation.frame as Frame
  } : undefined;
  function exactBootSession(contents: Contents): boolean {
    return !boot || (contents as Contents & { session?: unknown }).session === boot.policy.windowOptions.webPreferences.session;
  }
  function bootChannelAllowed(channel: string): boolean {
    if (!boot) return true;
    switch (bootStep) {
      case 'state': return channel === 'state:get';
      case 'preferences': return channel === 'trackP:preferencesGet';
      case 'challenge': return channel === 'trackP:bootChallenge';
      case 'ack': return channel === 'trackP:paintReady';
      case 'ready': return publishedReady && boot.lifecycle.snapshot().phase === 'ready' &&
        boot.lifecycle.snapshot().startupCompleted && channel !== 'trackP:bootChallenge' && channel !== 'trackP:paintReady';
      default: return false;
    }
  }
  function notifyBootRevoked(): void {
    if (!boot || bootRevoked) return;
    bootRevoked = true;
    boot.authority.revoke();
    try { preference!.onRevoked(); }
    catch { cleanupFailed = true; }
  }
  // Boot callbacks can synchronously notify terminal loss while returning
  // the expected value. Never reach another owner callback after that loss.
  function exactBootOwner(b: Binding, installed: boolean): boolean {
    if (!boot) return false;
    const live = () => !closing && !bootRevoked && (!installed || registered) &&
      boot.authority.snapshot().phase === 'open';
    if (!live() || getOwner() !== b.owner || !live()) return false;
    const ownerDestroyed = b.owner.isDestroyed;
    if (!live() || typeof ownerDestroyed !== 'function' || types.isProxy(ownerDestroyed) ||
        ownerDestroyed.call(b.owner) !== false || !live()) return false;
    if (b.owner.webContents !== b.contents || !live()) return false;
    const contentsDestroyed = b.contents.isDestroyed;
    if (!live() || typeof contentsDestroyed !== 'function' || types.isProxy(contentsDestroyed) ||
        contentsDestroyed.call(b.contents) !== false || !live()) return false;
    if (b.owner.webContents !== b.contents || !live() ||
        b.contents.mainFrame !== b.frame || !live() ||
        b.frame.url !== rendererUrl || !live() ||
        !exactBootSession(b.contents) || !live()) return false;
    return true;
  }
  function proveBootRegistration(): void {
    if (!boot) return;
    const b = bound!;
    // Retain the final external runtime reproof after the last owner reads.
    if (!exactBootOwner(b, false) || !boot.authority.observe(attachedObservation()) ||
        !exactBootOwner(b, false) || closing || bootRevoked ||
        boot.authority.snapshot().phase !== 'open' || getOwner() !== b.owner || closing || bootRevoked ||
        boot.authority.snapshot().phase !== 'open' || boot.authority.snapshot().busy ||
        boot.lifecycle.snapshot().phase !== 'document') throw new Error(REFUSED);
  }
  function idleReady(): boolean {
    const snap = boot?.authority.snapshot();
    return !!boot && locallyOpen() && bootStep === 'ready' && !bootBusy && !checking &&
      !preferenceBusy && pending.size === 0 && !cleanupFailed &&
      snap?.phase === 'open' && !snap.busy && !snap.abandonedLease &&
      boot.lifecycle.snapshot().phase === 'ready' && boot.lifecycle.snapshot().startupCompleted;
  }
  function confirmReady(): boolean {
    if (!retiredReady || confirmedReady || !pendingAckReply || !idleReady()) return false;
    confirmedReady = true;
    return true;
  }
  function publishReady(...args: unknown[]): boolean {
    if (args.length !== 0 || !confirmedReady || publishedReady || !pendingAckReply || !idleReady()) return false;
    publishedReady = true;
    // The runtime resolves windowReady before this callback-free step.
    settleAck({ ok: true, data: true });
    return true;
  }
  function isIdleReady(): boolean { return publishedReady && !pendingAckReply && idleReady(); }
  function notDestroyed(subject: Owner | Contents): boolean {
    if (!requestLive()) return false;
    const method = subject.isDestroyed;
    return requestLive() && typeof method === 'function' && Reflect.apply(method, subject, []) === false && requestLive();
  }
  const current = (event: Parameters<TrackPConnectedIpcHandler>[0], owner: Owner, contents: Contents, frame: Frame) =>
    open() && getOwner() === owner && requestLive() && notDestroyed(owner) &&
    owner.webContents === contents && requestLive() && notDestroyed(contents) &&
    contents.mainFrame === frame && requestLive() &&
    eventMatches(event, { owner, contents, frame }) && frame.url === rendererUrl && requestLive() &&
    open();

  // Unattached fixtures retain first-event binding. RI-2 uses only the
  // explicitly attached document identity; a foreign event cannot rebind it.
  // A detected loss of the bound owner closes the store synchronously.
  function revokePreference(): void {
    if (preference) {
      // Detected invalidity is not a clean idle close. Preserve RI-1's
      // sticky abandonment evidence before any cleanup callbacks.
      attachment?.authority.revoke();
      if (boot) notifyBootRevoked();
      try { closeAdmission(); }
      catch { cleanupFailed = true; } // retain failure for drain; replies stay sanitized
    }
  }
  function attachedObservation(): TrackPAuthorityObservation {
    if (!attachment || !preference) throw new Error(REFUSED);
    const observed = readTrackPPreferenceObservation(preference.run, preference.store, attachment.authority, attachment.slot);
    if (!attachment.authority.observe(observed)) throw new Error(REFUSED);
    return observed;
  }
  function eventMatches(event: Parameters<TrackPConnectedIpcHandler>[0], captured: Binding): boolean {
    if (!requestLive()) return false;
    if (!attachment) return event.sender === captured.contents && requestLive() &&
      event.senderFrame === captured.frame && requestLive();
    try {
      const sender = dataFields(event, ['sender', 'senderFrame']);
      return requestLive() && sender.sender === captured.contents && sender.senderFrame === captured.frame;
    } catch { return false; }
  }
  function preferenceOpen(): boolean {
    if (!locallyOpen()) return false;
    try {
      if (!requestLive()) { revokePreference(); return false; }
      assertTrackPPreferenceStore(preference!.run, preference!.store);
      assertTrackPPreferenceAuthority(preference!.run, preference!.store, attachment?.authority, attachment?.slot);
      if (attachment) attachedObservation();
      if (!open()) {
        if (bound && locallyOpen()) revokePreference();
        return false;
      }
      assertTrackPPreferenceStore(preference!.run, preference!.store);
      if (attachment) attachedObservation();
      return requestLive();
    } catch {
      revokePreference();
      return false;
    }
  }
  function boundCurrent(event: Parameters<TrackPConnectedIpcHandler>[0], captured: Binding): boolean {
    if (!preferenceOpen()) return false;
    const { owner, contents, frame } = captured;
    try {
      const sameOwner = () => boot ? exactBootOwner(captured, true) : requestLive() && getOwner() === owner && requestLive() &&
        notDestroyed(owner) && owner.webContents === contents && requestLive() &&
        notDestroyed(contents) && owner.webContents === contents && requestLive() &&
        contents.mainFrame === frame && requestLive() && frame.url === rendererUrl && requestLive();
      if (!sameOwner()) { revokePreference(); return false; }
      if (!eventMatches(event, captured)) return false;
      if (!preferenceOpen()) return false;
      // The external check can itself invoke adapter callbacks. Recheck the
      // complete captured identity afterwards; the notified close gate remains
      // authoritative throughout (not a proof against arbitrary silent races).
      if (!sameOwner()) { revokePreference(); return false; }
      if (!eventMatches(event, captured)) return false;
      // The final owner/event check can also invalidate the external gate
      // (for example, prepared CWD/TEMP). Revalidate after those callbacks
      // before dispatch or acknowledgement. This bounded check relies on
      // notified owner/lifecycle loss; it cannot prove stability against
      // arbitrarily alternating silent mutations in adapter callbacks.
      return preferenceOpen();
    } catch {
      revokePreference();
      return false;
    }
  }
  function capture(event: Parameters<TrackPConnectedIpcHandler>[0]): Binding | undefined {
    if (bound) return boundCurrent(event, bound) ? bound : undefined;
    if (!preferenceOpen()) return undefined;
    const owner = getOwner();
    if (!owner || !requestLive() || !notDestroyed(owner)) return undefined;
    const contents = owner.webContents;
    if (!requestLive()) return undefined;
    const frame = contents.mainFrame;
    if (!requestLive() || !frame || !notDestroyed(contents) || frame.url !== rendererUrl ||
        !requestLive() || !eventMatches(event, { owner, contents, frame })) return undefined;
    bound = { owner, contents, frame };
    return boundCurrent(event, bound) ? bound : undefined;
  }

  function addPreferenceHandler(channel: string, read?: () => unknown): void {
    const challengeChannel = channel === 'trackP:bootChallenge', paintChannel = channel === 'trackP:paintReady';
    const isBootWire = challengeChannel || paintChannel;
    const isPreference = read === undefined && !isBootWire;
    assertTrackPPreferenceStore(preference!.run, preference!.store);
    proveBootRegistration();
    ipc.handle(channel, (event, ...args) => {
      // Reserve before parsing (which can touch descriptors), owner or gate
      // callbacks. No other channel may reenter the busy U2A store through
      // public context validation, including the original four reads.
      if (!requestLive()) {
        if (locallyOpen()) revokePreference();
        return Promise.resolve(deny());
      }
      if (checking || preferenceBusy || attachment?.authority.snapshot().busy ||
          (boot && (bootBusy || !bootChannelAllowed(channel)))) return Promise.resolve(deny());
      checking = true;
      if (isPreference) preferenceBusy = true;
      if (boot) bootBusy = true;
      let queued = false;
      let lease: TrackPOperationLease | null = null;
      function abandonLease(): void {
        if (!lease || !attachment) return;
        attachment.authority.release(lease);
        lease = null;
        if (attachment.authority.snapshot().phase === 'revoked') revokePreference();
      }
      try {
        const save = channel === 'trackP:preferencesSave';
        const payload = save && args.length === 1 && preferenceDescriptorSafe(args[0]) ? parseTrackPPreferenceSave(args[0]) : null;
        const paintAnswer = paintChannel && args.length === 1 && descriptorSafe(args[0]) ? parseTrackPBootChallenge(args[0]) : null;
        if (paintChannel ? !paintAnswer : challengeChannel ? args.length !== 0 :
            save ? !payload : isPreference ? args.length !== 0 :
            args.length > 1 || (args.length === 1 && args[0] !== undefined)) return Promise.resolve(deny());
        if (!requestLive()) return Promise.resolve(deny());
        // A foreign renderer cannot acquire the initial state or disturb the
        // exact boot. All boot registration is explicitly document-bound.
        if (boot && (!bound || !eventMatches(event, bound))) return Promise.resolve(deny());
        const captured = capture(event);
        if (!captured) return Promise.resolve(deny());
        if (attachment) {
          if (attachment.authority.snapshot().busy) return Promise.resolve(deny());
          if (isPreference) {
            // Local checking protects parsing/owner callbacks; once intent is
            // captured, reserve the exact RI-1 lease before deferred work.
            const observation = attachedObservation();
            if (!eventMatches(event, captured) || !requestLive()) return Promise.resolve(deny());
            lease = attachment.authority.reserve(observation, payload
              ? { kind: 'save', expectedRevision: payload.expectedRevision, preferences: payload.preferences }
              : { kind: 'read' }, { sender: captured.contents, senderFrame: captured.frame });
            if (!lease) return Promise.resolve(deny());
          }
        }
        const work: Promise<Reply> = Promise.resolve().then(async () => {
          let entered = false;
          try {
            // A previously queued read must not enter during a preference call.
            if (!requestLive() || checking || (!isPreference && preferenceBusy) ||
                (attachment?.authority.snapshot().busy && !lease)) return deny();
            checking = entered = true;
            if (!boundCurrent(event, captured)) return deny();
            if (attachment?.authority.snapshot().busy && !lease) return deny();
            if (boot && !bootChannelAllowed(channel)) return deny();
            if (boot && isBootWire) {
              const observation = attachedObservation();
              const sender = { sender: captured.contents, senderFrame: captured.frame };
              if (!eventMatches(event, captured) || !requestLive()) return deny();
              if (challengeChannel) {
                const challenge = parseTrackPBootChallenge(boot.lifecycle.getChallenge(observation, sender));
                if (!challenge || challenge.runId !== state.runId || challenge.bootId !== boot.authority.binding.bootId ||
                    !boundCurrent(event, captured)) { revokePreference(); return deny(); }
                bootStep = 'ack';
                return { ok: true, data: challenge };
              }
              if (!paintAnswer || !boot.lifecycle.acknowledgePaintReady(observation, sender, paintAnswer)) {
                revokePreference(); return deny();
              }
              // A valid acknowledgement is not readiness. The one pending
              // ACK blocks all other channels, without holding a lease or
              // checking across the bounded RI-1 load/paint/ack latch.
              bootStep = 'ack-wait';
              checking = entered = false;
              const ready = await Promise.race([boot.lifecycle.ready, closedWait!]);
              if (!ready || !requestLive() || checking || boot.authority.snapshot().busy) return deny();
              checking = entered = true;
              if (boot.lifecycle.snapshot().phase !== 'ready' || !boot.lifecycle.snapshot().startupCompleted ||
                  !boundCurrent(event, captured) || boot.authority.snapshot().busy) {
                revokePreference(); return deny();
              }
              bootStep = 'ready';
              return requestLive() ? { ok: true, data: true } : deny();
            }
            let data: unknown;
            if (read) data = read();
            else {
              let result: unknown;
              if (attachment) {
                if (!lease || !eventMatches(event, captured) || !requestLive()) return deny();
                // Only the exact lease enters the private store. No renderer
                // payload, owner callback or public validation within its CAS.
                result = payload ? saveTrackPAuthorizedPreferences(preference!.run, preference!.store, lease)
                  : readTrackPAuthorizedPreferences(preference!.run, preference!.store, lease);
              } else result = payload ? preference!.store.save(payload.expectedRevision, payload.preferences) : preference!.store.read();
              if (!requestLive() || !preferenceDescriptorSafe(result)) return deny();
              const snapshot = parseTrackPPreferenceSnapshot(result);
              data = snapshot && (!payload || (snapshot.revision === payload.expectedRevision + 1 &&
                JSON.stringify(snapshot.preferences) === JSON.stringify(payload.preferences))) ? snapshot : null;
            }
            // U2A store call is synchronous; only outside it may we ask the
            // foundation to revalidate. A notified loss calls closeAdmission
            // synchronously, preventing the private store from committing.
            if (!boundCurrent(event, captured) || data === null) return deny();
            if (attachment) {
              if (!eventMatches(event, captured)) return deny();
              if (!lease) {
                if (attachment.authority.snapshot().busy) return deny();
              } else {
                if (!attachment.authority.acknowledge(lease, attachedObservation()) || !requestLive() ||
                    !attachment.authority.release(lease)) return deny();
                lease = null;
              }
            }
            if (boot && bootStep === 'state' && channel === 'state:get') {
              if (!boot.lifecycle.stateDelivered(attachedObservation(), { sender: captured.contents, senderFrame: captured.frame }) ||
                  !boundCurrent(event, captured)) { revokePreference(); return deny(); }
              bootStep = 'preferences';
            } else if (boot && bootStep === 'preferences' && channel === 'trackP:preferencesGet') {
              // Initial snapshot is delivered only after the exact lease was
              // committed, acknowledged and released above.
              if (lease || boot.authority.snapshot().busy || !boundCurrent(event, captured)) {
                revokePreference(); return deny();
              }
              bootStep = 'challenge';
            }
            return requestLive() ? { ok: true, data } : deny();
          } catch {
            // A failed CAS may leave the store healthy; a revoked context must
            // close the foundation. No retry or claim about committed bytes.
            try {
              assertTrackPPreferenceStore(preference!.run, preference!.store);
              if (entered && !lease) boundCurrent(event, captured);
            }
            catch { revokePreference(); }
            return deny();
          } finally {
            // Reserved-only cancellation while open is safe; a failed effect
            // or unacknowledged commit is terminal under the unchanged RI-1 API.
            abandonLease();
            if (entered) checking = false;
            if (isPreference) preferenceBusy = false;
            if (boot) bootBusy = false;
          }
        });
        pending.add(work);
        let outward = work;
        if (boot && paintChannel) {
          // Separate owned outward reply from the internal proof task so
          // runtime confirmation can wait for proof retirement, not itself.
          let resolve!: (reply: Reply) => void;
          outward = new Promise<Reply>(done => { resolve = done; });
          pendingAckReply = { promise: outward, resolve };
        }
        void work.then(reply => {
          pending.delete(work);
          if (boot && paintChannel) {
            retiredReady = reply.ok && reply.data === true && idleReady();
            if (!retiredReady) settleAck(deny());
            resolveBootReady?.(retiredReady);
          }
        });
        queued = true;
        return outward;
      } catch { return Promise.resolve(deny()); }
      finally {
        if (!queued) abandonLease();
        checking = false;
        if (isPreference && !queued) preferenceBusy = false;
        if (boot && !queued) bootBusy = false;
      }
    });
    owned.add(channel);
    // Registration itself is an adapter callback. If it notified close,
    // roll back the just-installed owned handler and do not install another.
    assertTrackPPreferenceStore(preference!.run, preference!.store);
    proveBootRegistration();
  }

  const add = (channel: string, read: () => unknown) => {
    if (preference) { addPreferenceHandler(channel, read); return; }
    ipc.handle(channel, (event, ...args) => {
      // No arguments, or the single undefined used by the normal invoke wrapper.
      // Do not consult the owner or project when payload/arity is malformed.
      if (args.length > 1 || (args.length === 1 && args[0] !== undefined)) return Promise.resolve(deny());
      try {
        if (!open()) return Promise.resolve(deny());
        const owner = getOwner();
        if (!owner || !requestLive() || !notDestroyed(owner)) return Promise.resolve(deny());
        const contents = owner.webContents;
        if (!requestLive()) return Promise.resolve(deny());
        const frame = contents.mainFrame;
        if (!requestLive() || !frame || !current(event, owner, contents, frame)) return Promise.resolve(deny());
        // Track admitted work before the deferred projection. Recheck the same
        // owner/frame and lifecycle gate, rather than authorizing a new owner.
        const work: Promise<Reply> = Promise.resolve().then(() => {
          try {
            if (!current(event, owner, contents, frame)) return deny();
            const data = read();
            return current(event, owner, contents, frame) ? { ok: true, data } : deny();
          } catch { return deny(); }
        });
        pending.add(work);
        void work.then(() => pending.delete(work));
        return work;
      } catch { return Promise.resolve(deny()); }
    });
    owned.add(channel);
  };

  const closeAdmission = (): void => {
    if (closing) return;
    closing = true;
    resolveClosed?.(false);
    resolveBootReady?.(false);
    settleAck(deny());
    let failed = cleanupFailed;
    if (preference && !boot) {
      // Store closure must precede notification/cleanup callbacks. Foundation
      // close is idempotent and publishes its promise before calling us back.
      try { preference.store.close(); } catch { failed = true; }
      try { preference.onRevoked(); } catch { failed = true; }
    } else if (boot && !bootRevoked && (boot.authority.snapshot().phase !== 'revoked' ||
        !['closing', 'closed', 'held'].includes(boot.lifecycle.snapshot().phase))) {
      // Only the runtime's explicit coordinator can make an idle attached
      // store eligible for a clean handoff. An early direct close is loss.
      notifyBootRevoked();
      failed = failed || cleanupFailed;
    }
    for (const channel of owned) {
      try { ipc.removeHandler(channel); } catch { failed = true; }
    }
    owned.clear();
    cleanupFailed = failed;
    if (failed && attachment && preference) {
      try { holdTrackPPreferenceAuthorityClose(preference.run, preference.store, attachment.authority, attachment.slot); }
      catch { /* deny remains terminal */ }
    }
    if (failed) throw new Error(REFUSED);
  };

  try {
    proveBootRegistration();
    add('state:get', () => state);
    add('projects:list', () => state.projects);
    add('geminiModels:get', () => state.geminiModels);
    add('gemini:enrollmentStatus', () => state.enrollment);
    if (preference) {
      addPreferenceHandler('trackP:preferencesGet');
      addPreferenceHandler('trackP:preferencesSave');
    }
    if (boot) {
      addPreferenceHandler('trackP:bootChallenge');
      addPreferenceHandler('trackP:paintReady');
      if (boot.authority.snapshot().phase !== 'open' || boot.authority.snapshot().busy ||
          boot.lifecycle.snapshot().phase !== 'document') throw new Error(REFUSED);
    }
    registered = true;
  } catch {
    if (boot) notifyBootRevoked();
    try { closeAdmission(); } catch { /* closed gate still denies retained handlers */ }
    throw new Error(REFUSED);
  }

  const registration = { closeAdmission, drain: async () => {
    await Promise.all([...pending, ...(pendingAckReply ? [pendingAckReply.promise] : [])]);
    if (cleanupFailed) throw new Error(REFUSED);
  } };
  return Object.freeze(boot ? { ...registration, bootReady: bootReady!, confirmReady, publishReady, isIdleReady } : registration);
}
