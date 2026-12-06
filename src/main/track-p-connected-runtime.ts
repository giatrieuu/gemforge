/**
 * DEC-4b-1 headless foundation, exercised ONLY by injected synthetic adapters.
 * Not imported by the native entry. No Electron, process mutation, network,
 * provider, UI, or normal runtime activation here. U2B optionally owns the
 * exact already-admitted synthetic preference store.
 */
import { assertTrackPConnectedContext, assertTrackPPreferenceStore, assertTrackPPreferenceAuthority, readTrackPPreferenceObservation,
  captureTrackPPreferenceAuthorityAttachment, type TrackPPreferenceAuthorityAttachment,
  finishTrackPPreferenceAuthorityClose, holdTrackPPreferenceAuthorityClose, revalidateTrackPConnectedContext,
  prepareTrackPPreferenceBootAuthority, assertTrackPPreferenceBootMode, attachTrackPPreferenceAuthority,
  type TrackPPreferenceOwnerSlot,
  type TrackPConnectedRun, type TrackPPreferenceStore } from './track-p-connected-admission.js';
import { createTrackPConnectedState, type TrackPConnectedState } from './track-p-connected-state.js';
import { createTrackPConnectedBootIpcFixture, registerTrackPConnectedBootIpc, registerTrackPConnectedReadOnlyIpc,
  type TrackPConnectedIpcOwner, type TrackPConnectedIpcOptions, type TrackPConnectedIpcRegistration,
  type TrackPConnectedBootIpcRegistration } from './track-p-connected-ipc.js';
import { createTrackPCommitAuthority, type TrackPAuthorityObservation } from './track-p-connected-commit-authority.js';
import { createTrackPConnectedWindowPolicy, type TrackPConnectedWindowPolicy,
  type TrackPConnectedWindowPolicyInput } from './track-p-connected-window-policy.js';
import type { TrackPWindowLifecycle, TrackPWindowLifecycleReceipt } from './track-p-connected-window-lifecycle.js';
import { randomUUID } from 'node:crypto';
import { types } from 'node:util';
import { pathToFileURL } from 'node:url';

const TEMP_NAMES = ['TEMP', 'TMP', 'TMPDIR'] as const;
type TempName = typeof TEMP_NAMES[number];
export const TRACK_P_FOUNDATION_STARTUP_MS = 15000;
export const TRACK_P_FOUNDATION_DRAIN_MS = 5000;
const consumed = new WeakSet<TrackPConnectedRun>();

export interface TrackPFoundationEnvironment {
  readEnv(): NodeJS.ProcessEnv;
  readCwd(): string;
  setCwd(root: string): void;
  setTemp(name: TempName, value: string): void;
}

/** The loader is a trusted test dependency, not an IPC or user-supplied action.
 * Tests load the actual pure state/IPC modules after validating the adapters. */
export interface TrackPFoundationModules {
  createState: typeof import('./track-p-connected-state.js').createTrackPConnectedState;
  registerIpc: typeof import('./track-p-connected-ipc.js').registerTrackPConnectedReadOnlyIpc;
}
export interface TrackPFoundationOptions extends Omit<TrackPConnectedIpcOptions, 'state' | 'isAdmitting' | 'preference'> {
  environment: TrackPFoundationEnvironment;
  load(): Promise<TrackPFoundationModules>;
  preferenceStore?: TrackPPreferenceStore;
  /** Explicit, already-attached synthetic run/store/controller/slot. */
  preferenceAuthority?: TrackPPreferenceAuthorityAttachment;
}
export interface TrackPFoundation {
  readonly ready: Promise<TrackPConnectedState>;
  close(): Promise<void>;
}
type Failure = 'CONTEXT_REUSED' | 'STARTUP_REFUSED' | 'STARTUP_CANCELLED' | 'STARTUP_TIMEOUT' |
  'SHUTDOWN_FAILED' | 'SHUTDOWN_TIMEOUT';
const failure = (reason: Failure): Error => new Error('TRACK_P_CONNECTED_FOUNDATION:' + reason);

function checkTemp(env: NodeJS.ProcessEnv, expected?: string): void {
  const keys = Object.keys(env);
  for (const name of TEMP_NAMES) {
    if (keys.some(key => key !== name && key.toUpperCase() === name)) throw failure('STARTUP_REFUSED');
    if (expected !== undefined && (!Object.hasOwn(env, name) || env[name] !== expected)) throw failure('STARTUP_REFUSED');
  }
}

/** One startup per admitted context, no second app claim. All reads and writes
 * are through the synthetic adapters. The actual entry continues to refuse
 * runtime; this function supplies no switch or path to activate it.
 *
 * Cancellation closes admission synchronously. A loader that ignores
 * cancellation may settle later; no late registration or ready signal is
 * allowed. If owned startup/drain cannot settle by the deadline, close rejects
 * rather than asserting successful cleanup. No startup/shutdown receipts here.
 */
export function startTrackPConnectedFoundation(run: unknown, options: TrackPFoundationOptions): TrackPFoundation {
  // Reject fabricated/secondary context before consulting any adapter.
  assertTrackPConnectedContext(run);
  if (consumed.has(run)) throw failure('CONTEXT_REUSED');
  let preferenceStore: TrackPPreferenceStore | undefined;
  let attachment: TrackPPreferenceAuthorityAttachment | undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(options, 'preferenceStore');
    if (descriptor ? !Object.hasOwn(descriptor, 'value') : 'preferenceStore' in options) throw failure('STARTUP_REFUSED');
    preferenceStore = descriptor?.value;
    const authDescriptor = Object.getOwnPropertyDescriptor(options, 'preferenceAuthority');
    if (authDescriptor ? !Object.hasOwn(authDescriptor, 'value') : 'preferenceAuthority' in options) throw failure('STARTUP_REFUSED');
    attachment = captureTrackPPreferenceAuthorityAttachment(authDescriptor?.value);
  } catch { throw failure('STARTUP_REFUSED'); }
  // A descriptor/proxy trap must not let a second caller consume this run.
  if (consumed.has(run)) throw failure('CONTEXT_REUSED');
  if ('preferenceMode' in run || preferenceStore !== undefined || attachment !== undefined) {
    if (!('preferenceMode' in run) || run.preferenceMode !== 'synthetic-preferences-v1') throw failure('STARTUP_REFUSED');
    try {
      assertTrackPPreferenceStore(run, preferenceStore);
      assertTrackPPreferenceBootMode(run, preferenceStore, false);
      assertTrackPPreferenceAuthority(run, preferenceStore, attachment?.authority, attachment?.slot);
      if (attachment) {
        const snap = attachment.authority.snapshot();
        if (process.versions.electron !== undefined || snap.phase !== 'open' || snap.busy || snap.abandonedLease ||
            attachment.authority.binding.indexUrl !== pathToFileURL(options.rendererIndex).href) throw failure('STARTUP_REFUSED');
      }
    }
    catch { throw failure('STARTUP_REFUSED'); }
  }
  let environment: TrackPFoundationEnvironment;
  try { environment = options.environment; }
  catch { throw failure('STARTUP_REFUSED'); }
  if (consumed.has(run)) throw failure('CONTEXT_REUSED');
  assertTrackPConnectedContext(run);
  if (preferenceStore) {
    assertTrackPPreferenceStore(run, preferenceStore);
    assertTrackPPreferenceBootMode(run, preferenceStore, false);
    assertTrackPPreferenceAuthority(run, preferenceStore, attachment?.authority, attachment?.slot);
  }
  consumed.add(run);
  let stopping = false;
  let accepting = false;
  let readySettled = false;
  let startupCompleted = false;
  let registration: TrackPConnectedIpcRegistration | undefined;
  let registrationClosed = false;
  let storeClosed = false;
  let cleanupUncertain = false;
  let closeTask: Promise<void> | undefined;
  let startupTask: Promise<void>;
  let resolveReady!: (state: TrackPConnectedState) => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<TrackPConnectedState>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  // Observe internal rejection even if a caller only awaits close().
  void ready.catch(() => undefined);

  function ensureOpen(): void {
    if (stopping) throw failure('STARTUP_CANCELLED');
  }
  function verifyPrepared(): void {
    ensureOpen();
    const env = environment.readEnv();
    ensureOpen();
    revalidateTrackPConnectedContext(run, env);
    ensureOpen();
    checkTemp(env, run.temp);
    if (environment.readCwd() !== run.root) throw failure('STARTUP_REFUSED');
    ensureOpen();
    if (preferenceStore) {
      assertTrackPPreferenceStore(run, preferenceStore);
      assertTrackPPreferenceAuthority(run, preferenceStore, attachment?.authority, attachment?.slot);
      if (attachment && !attachment.authority.observe(
        readTrackPPreferenceObservation(run, preferenceStore, attachment.authority, attachment.slot))) throw failure('STARTUP_REFUSED');
    }
  }
  function closeStore(): void {
    if (preferenceStore && !storeClosed) {
      storeClosed = true;
      try { preferenceStore.close(); }
      catch { cleanupUncertain = true; }
    }
  }
  function holdClose(): void {
    if (attachment && preferenceStore) {
      try { holdTrackPPreferenceAuthorityClose(run, preferenceStore, attachment.authority, attachment.slot); }
      catch { cleanupUncertain = true; }
    }
  }
  function closeRegistration(): void {
    accepting = false;
    if (registration && !registrationClosed) {
      registrationClosed = true;
      try { registration.closeAdmission(); }
      catch { cleanupUncertain = true; }
    }
  }
  function beginClose(reason: Failure): Promise<void> {
    if (closeTask) return closeTask;
    stopping = true;
    accepting = false;
    clearTimeout(startupTimer);
    if (!readySettled) {
      readySettled = true;
      rejectReady(failure(reason));
    }
    let resolveClose!: () => void;
    let rejectClose!: (error: Error) => void;
    // Publish the single close promise before invoking any adapter that could
    // reenter close, including removeHandler.
    closeTask = new Promise<void>((resolve, reject) => {
      resolveClose = resolve;
      rejectClose = reject;
    });
    void closeTask.catch(() => undefined);
    // Revoke the exact U2A store before invoking handler-removal adapters or
    // awaiting anything. A close while its transaction is busy holds the root.
    const drainDeadline = performance.now() + TRACK_P_FOUNDATION_DRAIN_MS;
    if (attachment && (reason !== 'STARTUP_CANCELLED' || !startupCompleted)) cleanupUncertain = true;
    closeStore();
    if (cleanupUncertain) holdClose();
    const expireClose = () => {
      cleanupUncertain = true;
      holdClose();
      rejectClose(failure('SHUTDOWN_TIMEOUT'));
    };
    const remaining = Math.max(0, drainDeadline - performance.now());
    const deadline = setTimeout(expireClose, remaining);
    if (remaining === 0) expireClose();
    closeRegistration();
    void Promise.resolve().then(async () => {
      await startupTask;
      // Covers a close that occurred synchronously during registration.
      closeRegistration();
      await registration?.drain();
      if (cleanupUncertain) throw failure('SHUTDOWN_FAILED');
      if (attachment) {
        // A clean store close only made the root eligible. A late drain or
        // failed handler removal must never release that reservation.
        if (!preferenceStore || !registration || performance.now() >= drainDeadline) {
          cleanupUncertain = true;
          throw failure('SHUTDOWN_FAILED');
        }
        finishTrackPPreferenceAuthorityClose(run, preferenceStore, attachment.authority, attachment.slot, drainDeadline);
      }
    }).then(() => {
      clearTimeout(deadline);
      resolveClose();
    }, () => {
      clearTimeout(deadline);
      holdClose();
      rejectClose(failure('SHUTDOWN_FAILED'));
    });
    return closeTask;
  }

  function isAdmitting(): boolean {
    if (!accepting || stopping) return false;
    try {
      verifyPrepared();
      return accepting && !stopping;
    } catch {
      void beginClose('STARTUP_REFUSED');
      return false;
    }
  }

  const startupTimer = setTimeout(() => { void beginClose('STARTUP_TIMEOUT'); }, TRACK_P_FOUNDATION_STARTUP_MS);
  startupTask = Promise.resolve().then(async () => {
    ensureOpen();
    const env = environment.readEnv();
    ensureOpen();
    revalidateTrackPConnectedContext(run, env);
    checkTemp(env);
    ensureOpen();
    environment.setCwd(run.root);
    ensureOpen();
    for (const name of TEMP_NAMES) {
      environment.setTemp(name, run.temp);
      ensureOpen();
    }
    verifyPrepared();
    ensureOpen();
    if (attachment?.authority.snapshot().busy) throw failure('STARTUP_REFUSED');
    const modules = await options.load();
    ensureOpen();
    verifyPrepared();
    ensureOpen();
    const state = modules.createState(run);
    ensureOpen();
    verifyPrepared();
    ensureOpen();
    try {
      registration = modules.registerIpc({
        ipc: options.ipc, getOwner: options.getOwner, rendererIndex: options.rendererIndex,
        state, isAdmitting,
        ...(preferenceStore ? { preference: { run, store: preferenceStore,
          onRevoked: () => { void beginClose('STARTUP_REFUSED'); }, ...(attachment ? { attachment } : {}) } } : {})
      });
    } catch {
      // A failed registration must not be described as proven cleanup.
      cleanupUncertain = true;
      throw failure('STARTUP_REFUSED');
    }
    if (stopping) {
      closeRegistration();
      throw failure('STARTUP_CANCELLED');
    }
    verifyPrepared();
    ensureOpen();
    if (attachment?.authority.snapshot().busy) throw failure('STARTUP_REFUSED');
    accepting = true;
    startupCompleted = true;
    readySettled = true;
    clearTimeout(startupTimer);
    resolveReady(state);
  }).catch(() => {
    void beginClose('STARTUP_REFUSED');
  });
  return Object.freeze({ ready, close: () => beginClose('STARTUP_CANCELLED') });
}

/** RI-5 exclusively main-owned Node fixtures. A session, owner and contents
 * are independent expected identities, not derived from a renderer sender.
 * This API is never imported by the actual connected entry. */
type BootContents = TrackPConnectedIpcOwner['webContents'] & { readonly session: object };
export interface TrackPConnectedBootFixtureOptions {
  readonly preferenceStore: TrackPPreferenceStore;
  readonly environment: TrackPFoundationEnvironment;
  readonly ipc: TrackPConnectedIpcOptions['ipc'];
  readonly owner: TrackPConnectedIpcOwner;
  readonly contents: BootContents;
  readonly window: TrackPConnectedWindowPolicyInput;
  whenReady(): Promise<void>;
  load(): Promise<TrackPFoundationModules>;
  loadWindow(url: string, options: TrackPConnectedWindowPolicy['windowOptions']): Promise<void>;
  show(owner: object): boolean;
  writeReceipt(receipt: TrackPWindowLifecycleReceipt): boolean;
  destroy(owner: object): void | Promise<void>;
}
export interface TrackPConnectedBootFixture extends TrackPFoundation {
  /** True only after the genuine RI-1 latch AND final current owner proof. */
  readonly windowReady: Promise<boolean>;
  navigationStarted(event: unknown): boolean;
  documentCommitted(observation: unknown): boolean;
  loadCompleted(observation: unknown): boolean;
  paintObserved(observation: unknown): boolean;
  invalidate(owner: unknown, contents: unknown): boolean;
  windowClosed(owner: unknown, contents: unknown): boolean;
}

const bootSessions = new WeakSet<object>();
const bootOptionKeys = ['preferenceStore', 'environment', 'ipc', 'owner', 'contents', 'window',
  'whenReady', 'load', 'loadWindow', 'show', 'writeReceipt', 'destroy'] as const;
const bootObservationKeys = ['owner', 'contents', 'frame', 'indexUrl', 'epoch', 'ownerDestroyed', 'contentsDestroyed'] as const;
function bootFields(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || types.isProxy(value) || Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) ||
      Reflect.ownKeys(value).length !== keys.length) throw failure('STARTUP_REFUSED');
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) throw failure('STARTUP_REFUSED');
    result[key] = d.value;
  }
  return result;
}
function bootIdentity(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !types.isProxy(value) && !Array.isArray(value);
}
function bootMethods(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const result = bootFields(value, keys);
  if (keys.some(k => typeof result[k] !== 'function' || types.isProxy(result[k]))) throw failure('STARTUP_REFUSED');
  return Object.freeze(result);
}
function captureBootWindow(value: unknown): TrackPConnectedWindowPolicyInput {
  const w = bootFields(value, ['rendererRoot', 'rendererIndex', 'preload', 'session', 'assets']);
  const a = w.assets;
  if (!bootIdentity(w.session) || !Array.isArray(a) || types.isProxy(a) ||
      Object.getPrototypeOf(a) !== Array.prototype || a.length > 256 || Reflect.ownKeys(a).length !== a.length + 1)
    throw failure('STARTUP_REFUSED');
  const assets = [];
  for (let i = 0; i < a.length; i++) {
    const d = Object.getOwnPropertyDescriptor(a, String(i));
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) throw failure('STARTUP_REFUSED');
    assets.push(Object.freeze(bootFields(d.value, ['relativePath', 'resourceType'])));
  }
  return Object.freeze({ ...w, assets: Object.freeze(assets) }) as unknown as TrackPConnectedWindowPolicyInput;
}
function captureBootEnv(value: unknown): NodeJS.ProcessEnv {
  if (!bootIdentity(value) || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null))
    throw failure('STARTUP_REFUSED');
  const env: NodeJS.ProcessEnv = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !d?.enumerable || !Object.hasOwn(d, 'value') ||
        (d.value !== undefined && typeof d.value !== 'string')) throw failure('STARTUP_REFUSED');
    env[key] = d.value;
  }
  return env;
}
function sameBootEnv(a: NodeJS.ProcessEnv, b: NodeJS.ProcessEnv): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && a[k] === b[k]);
}

/** The old headless API remains a different mode. Here the exact store is
 * reserved while the controller is prepared, before any fixture callback.
 * The genuine RI-1 lifecycle is constructed by the private IPC factory;
 * neither a caller-shaped lifecycle nor a renderer epoch can authorize it. */
export function startTrackPConnectedBootFixture(run: unknown, input: TrackPConnectedBootFixtureOptions): TrackPConnectedBootFixture {
  if (process.versions.electron !== undefined) throw failure('STARTUP_REFUSED');
  assertTrackPConnectedContext(run);
  if (consumed.has(run)) throw failure('CONTEXT_REUSED');
  const raw = bootFields(input, bootOptionKeys);
  if (!('preferenceMode' in run) || run.preferenceMode !== 'synthetic-preferences-v1') throw failure('STARTUP_REFUSED');
  const bootRun = run;
  const rawStore = raw.preferenceStore;
  assertTrackPPreferenceStore(run, rawStore);
  const store: TrackPPreferenceStore = rawStore;
  assertTrackPPreferenceBootMode(run, store, false);
  assertTrackPPreferenceAuthority(run, store);
  const environment = bootMethods(raw.environment, ['readEnv', 'readCwd', 'setCwd', 'setTemp']) as unknown as TrackPFoundationEnvironment;
  // Both sides invoke the exact fixed observation functions without a
  // receiver; differing adapter records cannot select a different view.
  const { readEnv, readCwd } = environment;
  const ipc = bootMethods(raw.ipc, ['handle', 'removeHandler']) as unknown as TrackPConnectedIpcOptions['ipc'];
  const w = captureBootWindow(raw.window);
  if (!bootIdentity(raw.owner) || !bootIdentity(raw.contents) || bootSessions.has(w.session) ||
      new Set([run, store, raw.owner, raw.contents, w.session]).size !== 5 ||
      ['whenReady', 'load', 'loadWindow', 'show', 'writeReceipt', 'destroy'].some(k => typeof raw[k] !== 'function' || types.isProxy(raw[k])))
    throw failure('STARTUP_REFUSED');
  const options = Object.freeze(raw) as unknown as TrackPConnectedBootFixtureOptions;
  const owner = options.owner, contents = options.contents, session = w.session;
  const policy = createTrackPConnectedWindowPolicy(w);
  if (pathToFileURL(w.rendererIndex).href !== policy.indexUrl) throw failure('STARTUP_REFUSED');
  const authority = createTrackPCommitAuthority({ run, store, owner, contents,
    indexUrl: policy.indexUrl, runId: run.id, bootId: randomUUID() });
  const startupDeadline = performance.now() + TRACK_P_FOUNDATION_STARTUP_MS;
  if (!Number.isFinite(startupDeadline)) { authority.revoke(); throw failure('STARTUP_REFUSED'); }
  consumed.add(run);
  bootSessions.add(session);
  // The exact prepared reservation pins the full expected environment once.
  // Both runtime and the private closed proof use the same captured observers.
  let expectedPreparedEnv: Readonly<NodeJS.ProcessEnv>;
  try {
    expectedPreparedEnv = prepareTrackPPreferenceBootAuthority(run, store, authority, { readEnv, readCwd });
  } catch {
    // Admission owns the post-publication failure path. A pre-publication
    // refusal does not authorize closing the still-unattached store.
    authority.revoke();
    throw failure('STARTUP_REFUSED');
  }
  const preparedAt = performance.now();
  if (!Number.isFinite(preparedAt) || preparedAt >= startupDeadline) {
    authority.revoke();
    // Only a successful reservation permits this exact precommit close.
    try { store.close(); } catch { /* terminal refusal */ }
    throw failure('STARTUP_REFUSED');
  }

  let lifecycle!: TrackPWindowLifecycle;
  let registration: TrackPConnectedBootIpcRegistration | undefined;
  let slot: TrackPPreferenceOwnerSlot | undefined;
  let state: TrackPConnectedState | undefined;
  let frame: object | undefined;
  let stopping = false, accepting = false, prepared = false, checkingEvent = false;
  let storeClosed = false, registrationClosed = false, uncertain = false, closeSettled = false;
  let readyAccepted = false, readySettled = false, loadSettled = false, loadSeen = false, loadForwarded = false;
  let closeDeadline = 0;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let closeTask: Promise<void> | undefined;
  let startupTask: Promise<void>;
  let resolveReady!: (value: TrackPConnectedState) => void;
  let rejectReady!: (reason: Error) => void;
  let resolveWindowReady!: (value: boolean) => void;
  const ready = new Promise<TrackPConnectedState>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  void ready.catch(() => undefined);
  const windowReady = new Promise<boolean>(resolve => { resolveWindowReady = resolve; });
  const phaseLive = () => !stopping && authority.snapshot().phase !== 'revoked' &&
    (readyAccepted || performance.now() < startupDeadline);
  const closeProofLive = () => stopping && !uncertain && !closeSettled && performance.now() < closeDeadline;

  type ProofPhase = false | true | 'closed';
  function guard(closingProof: ProofPhase = false): void {
    // Graceful pre-revoke owner proof and private post-revoke environment
    // proof have different authority predicates. Never read another owner
    // adapter after direct store/authority revocation.
    const valid = closingProof === 'closed' ? closeProofLive() && authority.snapshot().phase === 'revoked'
      : closingProof ? closeProofLive() && authority.snapshot().phase === 'open' : phaseLive();
    if (!valid) throw failure('STARTUP_CANCELLED');
  }
  function readEnvironment(closingProof: ProofPhase = false): NodeJS.ProcessEnv {
    guard(closingProof);
    const env = captureBootEnv(readEnv());
    guard(closingProof);
    return env;
  }
  function provePreparedEnvironment(env: NodeJS.ProcessEnv, closingProof: ProofPhase = false): void {
    if (!sameBootEnv(env, expectedPreparedEnv) || env.LOCALAPPDATA !== bootRun.localAppData)
      throw failure('STARTUP_REFUSED');
    checkTemp(env, bootRun.temp);
    guard(closingProof);
    const cwd = readCwd();
    guard(closingProof);
    if (cwd !== bootRun.root || !sameBootEnv(readEnvironment(closingProof), expectedPreparedEnv))
      throw failure('STARTUP_REFUSED');
  }
  function proveEnvironment(requirePrepared: boolean, closingProof = false): NodeJS.ProcessEnv {
    const env = readEnvironment(closingProof);
    revalidateTrackPConnectedContext(run, env);
    guard(closingProof);
    if (requirePrepared) provePreparedEnvironment(env, closingProof);
    else checkTemp(env);
    guard(closingProof);
    return env;
  }
  function proveClosedEnvironment(): void {
    // After synchronous revocation do not use the public live-context
    // validator. Only fixed CWD/env observations are read here; admission's
    // private double proof uses the same pinned observers after its final
    // app-path callbacks, before the exact filesystem and committed pin.
    provePreparedEnvironment(readEnvironment('closed'), 'closed');
    guard('closed');
  }
  function proveOwner(closingProof = false): void {
    guard(closingProof);
    const ownerDestroyed = owner.isDestroyed;
    guard(closingProof);
    if (typeof ownerDestroyed !== 'function' || types.isProxy(ownerDestroyed) || ownerDestroyed.call(owner) !== false)
      throw failure('STARTUP_REFUSED');
    guard(closingProof);
    if (owner.webContents !== contents) throw failure('STARTUP_REFUSED');
    guard(closingProof);
    const contentsDestroyed = contents.isDestroyed;
    guard(closingProof);
    if (typeof contentsDestroyed !== 'function' || types.isProxy(contentsDestroyed) || contentsDestroyed.call(contents) !== false)
      throw failure('STARTUP_REFUSED');
    guard(closingProof);
    if (contents.session !== session) throw failure('STARTUP_REFUSED');
    guard(closingProof);
  }
  function observe(closingProof = false): TrackPAuthorityObservation {
    proveOwner(closingProof);
    const currentFrame = contents.mainFrame;
    guard(closingProof);
    if (!bootIdentity(currentFrame) || (frame !== undefined && frame !== currentFrame) ||
        currentFrame.url !== policy.indexUrl) throw failure('STARTUP_REFUSED');
    guard(closingProof);
    if (owner.webContents !== contents) throw failure('STARTUP_REFUSED');
    guard(closingProof);
    if (contents.session !== session) throw failure('STARTUP_REFUSED');
    guard(closingProof);
    if (contents.mainFrame !== currentFrame) throw failure('STARTUP_REFUSED');
    guard(closingProof);
    return Object.freeze({ owner, contents, frame: currentFrame, indexUrl: policy.indexUrl, epoch: 1,
      ownerDestroyed: false, contentsDestroyed: false });
  }
  function proveCurrent(closingProof = false): TrackPAuthorityObservation {
    proveEnvironment(true, closingProof);
    const current = observe(closingProof);
    // Owner callbacks may change the prepared environment. Reprove the
    // independent fixed snapshot after those callbacks, before publication.
    proveEnvironment(true, closingProof);
    if (!slot || !authority.observe(current)) throw failure('STARTUP_REFUSED');
    // Publish only a fresh proof of the SAME owned document to the flat slot.
    Object.assign(slot, current);
    guard(closingProof);
    return current;
  }
  function isAdmitting(): boolean {
    if (!accepting || !phaseLive()) return false;
    try { proveCurrent(); return accepting && phaseLive(); }
    catch { void beginClose(false); return false; }
  }
  function holdClose(): void {
    uncertain = true;
    authority.revoke();
    if (slot) {
      try { holdTrackPPreferenceAuthorityClose(run, store, authority, slot); }
      catch { /* pre-attach or already-held: never infer release eligibility */ }
    }
  }
  function closeStore(): void {
    if (storeClosed) return;
    storeClosed = true;
    try { store.close(); }
    catch { holdClose(); }
  }
  function closeRegistration(): void {
    accepting = false;
    if (!registration || registrationClosed) return;
    registrationClosed = true;
    try { registration.closeAdmission(); }
    catch { holdClose(); }
  }
  function beginClose(graceful: boolean): Promise<void> {
    if (closeTask) {
      if (!graceful && !closeSettled) holdClose();
      return closeTask;
    }
    stopping = true;
    accepting = false;
    if (startupTimer !== undefined) clearTimeout(startupTimer);
    startupTimer = undefined;
    closeDeadline = performance.now() + TRACK_P_FOUNDATION_DRAIN_MS;
    let resolveClose!: () => void;
    let rejectClose!: (error: Error) => void;
    closeTask = new Promise<void>((resolve, reject) => { resolveClose = resolve; rejectClose = reject; });
    void closeTask.catch(() => undefined);
    if (!readySettled) { readySettled = true; rejectReady(failure('STARTUP_CANCELLED')); }
    resolveWindowReady(false);
    const expire = () => {
      if (closeSettled) return;
      holdClose();
      closeSettled = true;
      clearTimeout(timer);
      rejectClose(failure('SHUTDOWN_TIMEOUT'));
    };
    const timer = setTimeout(expire, Math.max(0, closeDeadline - performance.now()));
    // Only the explicit healthy coordinator may close the store while the
    // authority is still open. Internal RI-1 close already revoked it.
    try {
      const snap = authority.snapshot();
      if (!graceful || !readyAccepted || !lifecycle.snapshot().startupCompleted ||
          lifecycle.snapshot().phase !== 'ready' || !registration?.isIdleReady() || !slot ||
          snap.phase !== 'open' || snap.busy || snap.abandonedLease) holdClose();
      else {
        proveCurrent(true);
        if (!registration.isIdleReady()) holdClose();
      }
    } catch { holdClose(); }
    closeStore();
    if (uncertain) holdClose();
    const closing = lifecycle.close();
    closeRegistration();
    void closing.then(result => {
      if (closeSettled) return;
      // An internal RI-1 timeout may settle first at the same monotonic
      // deadline as our timer. It is still a timeout, never clean cleanup.
      if (performance.now() >= closeDeadline) { expire(); return; }
      try {
        if (result !== 'closed' || uncertain || !registration || !slot || !closeProofLive())
          throw failure('SHUTDOWN_FAILED');
        proveClosedEnvironment();
        finishTrackPPreferenceAuthorityClose(run, store, authority, slot, closeDeadline);
        // The private finish is the final effect; no adapter after release.
        closeSettled = true;
        clearTimeout(timer);
        resolveClose();
      } catch {
        holdClose();
        closeSettled = true;
        clearTimeout(timer);
        rejectClose(failure('SHUTDOWN_FAILED'));
      }
    }, () => {
      if (closeSettled) return;
      holdClose(); closeSettled = true; clearTimeout(timer); rejectClose(failure('SHUTDOWN_FAILED'));
    });
    return closeTask;
  }

  // All adapter names are fixed, and the actual lifecycle is created by the
  // IPC factory. A timeout or invalidation inside RI-1 joins this same close.
  let boot: ReturnType<typeof createTrackPConnectedBootIpcFixture>;
  try {
    boot = createTrackPConnectedBootIpcFixture({ authority, policy, adapters: {
      currentObservation: () => proveCurrent(),
      show: candidate => {
        if (candidate !== owner) return false;
        proveCurrent();
        const shown = options.show(owner);
        proveCurrent();
        return shown === true;
      },
      writeReceipt: receipt => {
        if (receipt.phase === 'startup') {
          proveCurrent();
          const written = options.writeReceipt(receipt);
          proveCurrent();
          return written === true;
        }
        proveClosedEnvironment();
        const written = options.writeReceipt(receipt);
        proveClosedEnvironment();
        return written === true && closeProofLive();
      },
      closeStore: candidate => {
        if (candidate !== store) throw failure('SHUTDOWN_FAILED');
        if (!closeTask) void beginClose(false);
        closeStore();
      },
      closeAdmission: candidate => {
        if (candidate !== run) throw failure('SHUTDOWN_FAILED');
        closeRegistration();
      },
      drain: async candidate => {
        if (candidate !== run) return false;
        // Startup preparation/load is tracked independently of windowReady.
        // A pending paint ACK sees lifecycle.ready=false before this drain.
        await startupTask;
        closeRegistration();
        await registration?.drain();
        return !uncertain && performance.now() < closeDeadline;
      },
      destroy: candidate => {
        // RI-1 starts its internal close deadline after our store-first
        // proof. That later deadline must never extend our cleanup budget.
        const now = performance.now();
        if (candidate !== owner || !stopping || closeSettled || !Number.isFinite(now) || now >= closeDeadline)
          throw failure('SHUTDOWN_FAILED');
        return options.destroy(owner);
      }
    } });
    lifecycle = boot.lifecycle;
  } catch {
    authority.revoke();
    closeStore();
    throw failure('STARTUP_REFUSED');
  }

  function failEvent(): false { void beginClose(false); return false; }
  function ownedObservation(input: unknown): TrackPAuthorityObservation | null {
    const data = bootFields(input, bootObservationKeys);
    if (data.owner !== owner && data.contents !== contents) return null;
    const actual = observe();
    if (bootObservationKeys.some(key => data[key] !== actual[key])) throw failure('STARTUP_REFUSED');
    return actual;
  }
  function guardedEvent(work: () => boolean): boolean {
    if (!phaseLive()) return false;
    if (checkingEvent) return failEvent();
    checkingEvent = true;
    try { return work(); }
    catch { return failEvent(); }
    finally { checkingEvent = false; }
  }
  function forwardLoad(): boolean {
    if (!loadSeen || !loadSettled || loadForwarded) return phaseLive();
    loadForwarded = true;
    const observed = proveCurrent();
    return lifecycle.loadCompleted(observed) && phaseLive();
  }
  const shell: TrackPConnectedBootFixture = Object.freeze({
    ready, windowReady,
    navigationStarted: (event: unknown) => guardedEvent(() => {
      const nav = bootFields(event, ['owner', 'contents', 'url', 'isMainFrame']);
      if (nav.owner !== owner && nav.contents !== contents) return false;
      if (!prepared || nav.owner !== owner || nav.contents !== contents) return failEvent();
      proveEnvironment(true); proveOwner();
      return lifecycle.navigationStarted(nav);
    }),
    documentCommitted: (input: unknown) => guardedEvent(() => {
      // Do not register from the first sender or accept premature events.
      const observed = ownedObservation(input);
      if (!observed) return false;
      if (!prepared || !state || slot || registration) return failEvent();
      proveEnvironment(true);
      if (!lifecycle.documentCommitted(observed)) return false;
      frame = observed.frame;
      const attachedSlot: TrackPPreferenceOwnerSlot = { ...observed };
      attachTrackPPreferenceAuthority(run, store, authority, attachedSlot);
      slot = attachedSlot;
      proveCurrent();
      const created = registerTrackPConnectedBootIpc(boot.token, { ipc, getOwner: () => {
        // During registration the request gate is deliberately still shut.
        // Each install boundary gets its own exact prepared context proof.
        if (!registration) proveCurrent();
        return owner;
      }, rendererIndex: w.rendererIndex,
        state, isAdmitting, preference: { run, store, attachment: { authority, slot: attachedSlot },
          onRevoked: () => { void beginClose(false); } } });
      registration = created;
      if (!phaseLive()) { closeRegistration(); return false; }
      proveCurrent();
      accepting = true;
      return true;
    }),
    loadCompleted: (input: unknown) => guardedEvent(() => {
      const observed = ownedObservation(input);
      if (!observed) return false;
      if (!slot || !registration || loadSeen) return failEvent();
      proveCurrent();
      loadSeen = true;
      return forwardLoad();
    }),
    paintObserved: (input: unknown) => guardedEvent(() => {
      const observed = ownedObservation(input);
      if (!observed) return false;
      if (!slot || !registration) return failEvent();
      proveCurrent();
      return lifecycle.paintObserved(observed);
    }),
    invalidate: (candidate: unknown, candidateContents: unknown) => {
      if (candidate !== owner && candidateContents !== contents) return false;
      if (!closeSettled) void beginClose(false);
      return true;
    },
    windowClosed: (candidate: unknown, candidateContents: unknown) => {
      if (candidate !== owner && candidateContents !== contents) return false;
      if (candidate !== owner || candidateContents !== contents || !stopping) {
        void beginClose(false);
      }
      return lifecycle.windowClosed(candidate, candidateContents);
    },
    close: () => beginClose(true)
  });
  // The RI-1 timer is installed before these asynchronous adapters run.
  // Its ready promise cannot wait for the tracked startup/drain task.
  void lifecycle.ready.then(async value => {
    if (!value || !phaseLive()) { void beginClose(false); return; }
    try {
      const registered = registration;
      if (!registered || await registered.bootReady !== true || registered !== registration || !phaseLive())
        throw failure('STARTUP_REFUSED');
      proveCurrent();
      if (!loadSettled || !loadForwarded || lifecycle.snapshot().phase !== 'ready' ||
          !lifecycle.snapshot().startupCompleted || !accepting || !registered.confirmReady()) throw failure('STARTUP_REFUSED');
      readyAccepted = true;
      if (startupTimer !== undefined) clearTimeout(startupTimer);
      startupTimer = undefined;
      resolveWindowReady(true);
      // Fixed synchronous publication: no user/fixture adapter between the
      // checked commit and this one-shot reply. Unexpected failure is HOLD.
      if (!registered.publishReady()) throw failure('STARTUP_REFUSED');
    } catch { void beginClose(false); }
  });
  startupTask = Promise.resolve().then(async () => {
    const initialEnv = proveEnvironment(false);
    if (!sameBootEnv({ ...initialEnv, TEMP: run.temp, TMP: run.temp, TMPDIR: run.temp }, expectedPreparedEnv))
      throw failure('STARTUP_REFUSED');
    proveOwner();
    // The owner proof can itself change the observed environment. Refuse
    // before preparation writes rather than silently repinning a new baseline.
    const beforePreparation = readEnvironment();
    checkTemp(beforePreparation);
    if (!sameBootEnv({ ...beforePreparation, TEMP: run.temp, TMP: run.temp, TMPDIR: run.temp }, expectedPreparedEnv))
      throw failure('STARTUP_REFUSED');
    environment.setCwd(run.root);
    guard();
    for (const name of TEMP_NAMES) { environment.setTemp(name, run.temp); guard(); }
    proveEnvironment(true);
    await options.whenReady();
    proveEnvironment(true); proveOwner();
    const modules = await options.load();
    guard();
    // Exact existing trusted module identities, never a caller's fake state
    // creator or registration implementation.
    const m = bootFields(modules, ['createState', 'registerIpc']);
    if (m.createState !== createTrackPConnectedState || m.registerIpc !== registerTrackPConnectedReadOnlyIpc)
      throw failure('STARTUP_REFUSED');
    proveEnvironment(true); proveOwner();
    state = createTrackPConnectedState(run);
    guard();
    if (!lifecycle.beginInitialLoad(policy.indexUrl)) throw failure('STARTUP_REFUSED');
    prepared = true;
    readySettled = true;
    resolveReady(state);
    await options.loadWindow(policy.indexUrl, policy.windowOptions);
    guard();
    loadSettled = true;
    if (!forwardLoad()) throw failure('STARTUP_REFUSED');
  }).catch(() => { void beginClose(false); });
  // RI-1 owns its latch/timer; the outer cancellation only tightens it to
  // include synchronous reservation observations before RI-1 was created.
  startupTimer = setTimeout(() => { void beginClose(false); },
    Math.max(0, startupDeadline - performance.now()));
  return shell;
}
