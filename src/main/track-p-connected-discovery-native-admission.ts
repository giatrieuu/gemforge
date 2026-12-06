/** RI-D5a native Discovery preclaim, Option A app-level only.
 * Not reachable from the refusal entry until the separately reviewed
 * writer/adapter integration. No injectable native input or fallback.
 * A matching descriptor is not launcher authentication or Job custody. */
import { app } from 'electron';
import fs from 'original-fs';
import process from 'node:process';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { planTrackPDiscoveryLocalLaunch } from './track-p-connected-native-manifest.js';
import { createTrackPDiscoveryDiskReader, type TrackPDiscoveryClaimPhase, type TrackPDiscoveryOwnedEvidence } from './track-p-connected-discovery-disk.js';
import type { TrackPDiscoveryLocalConsistency } from './track-p-connected-discovery-admission.js';
import { bindTrackPDiscoveryCapturedReceipts } from './track-p-connected-discovery-receipts.js';
import { decodeTrackPNativeReceipt, type TrackPNativeReceiptPublication } from './track-p-connected-native-receipts.js';

const REFUSED = 'TRACK_P_DISCOVERY_NATIVE_ADMISSION_REFUSED';
const DIAG_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const keys = ['userData', 'sessionData', 'logs', 'crashDumps', 'temp'] as const;
const name = 'GemForge Track P Connected';
const methods = ['isReady', 'setName', 'getName', 'setPath', 'getPath', 'requestSingleInstanceLock'] as const;
type AppMethod = typeof methods[number];
type Plan = ReturnType<typeof planTrackPDiscoveryLocalLaunch>;
const ADMISSION_MS = 15_000, REPROOF_MS = 5_000;
type Snapshot = ReturnType<ReturnType<typeof createTrackPDiscoveryDiskReader>['capture']>;
type Status = 'unused' | 'claiming' | 'admitted' | 'consumed' | 'secondary' | 'hold';
let status: Status = 'unused';
function refuse(): never { throw new Error(REFUSED); }
function hold(): never { status = 'hold'; return refuse(); }
function diagCode(err: unknown): string {
  const raw = err instanceof Error && typeof err.message === 'string' && err.message ? err.message : 'UNKNOWN';
  return raw.replace(/[^A-Za-z0-9_:-]/g, '_').slice(0, 64) || 'UNKNOWN';
}
function emitNativeDiag(phase: string, err: unknown, runId?: string, bootId?: string): void {
  try {
    if (!process.versions || typeof process.versions.electron !== 'string' || !process.versions.electron ||
        process.type !== 'browser' || process.defaultApp === true) return;
    const p = phase.replace(/[^A-Za-z0-9_:-]/g, '_').slice(0, 40) || 'unknown';
    const c = diagCode(err);
    const pid = Number.isSafeInteger(process.pid) && process.pid > 0 ? String(process.pid) : '0';
    const r = typeof runId === 'string' && DIAG_UUID.test(runId) ? runId : 'none';
    const b = typeof bootId === 'string' && DIAG_UUID.test(bootId) ? bootId : 'none';
    const line = ('TRACK_P_DISCOVERY_DIAG phase=' + p + ' code=' + c + ' pid=' + pid + ' runId=' + r + ' bootId=' + b).slice(0, 256);
    console.error(line);
  } catch { /* diagnostic failure must never change control flow */ }
}
function clock(): number {
  const t = performance.now();
  if (!Number.isFinite(t) || t < 0) refuse();
  return t;
}
function nativeOnly(): void {
  if (typeof process.versions.electron !== 'string' || !process.versions.electron ||
      process.type !== 'browser' || process.defaultApp === true ||
      process.platform !== 'win32' || process.arch !== 'x64') refuse();
}
function collect(): Plan {
  nativeOnly();
  // Electron/Node surfaces are read directly, never supplied by the caller.
  // Do not silently project an environment allowlist: extra keys must fail.
  return planTrackPDiscoveryLocalLaunch({
    pid: process.pid, platform: process.platform, arch: process.arch, packaged: app.isPackaged,
    execPath: process.execPath, resourcesPath: process.resourcesPath, argv: [...process.argv],
    cwd: process.cwd(), env: Object.fromEntries(Object.entries(process.env))
  });
}
function same(a: unknown, b: unknown): boolean { return JSON.stringify(a) === JSON.stringify(b); }

declare const nativeOwnerBrand: unique symbol;
/** Exact object identity is checked against a private owner. This is an
 * internal one-process local claim, not a cryptographic credential. */
export interface TrackPDiscoveryNativeOwner { readonly [nativeOwnerBrand]: true }
export type TrackPDiscoveryNativeAdmission =
  Readonly<{ kind: 'secondary' }> |
  Readonly<{ kind: 'primary' | 'restart'; owner: TrackPDiscoveryNativeOwner }>;
type NativeWindowBinding = Readonly<ReturnType<typeof bindTrackPDiscoveryCapturedReceipts> & { archivePath: string }>;
interface Active {
  owner: TrackPDiscoveryNativeOwner;
  match: TrackPDiscoveryLocalConsistency;
  proof: (expectedReady: boolean, deadline: number) => void;
  publish: (publication: TrackPNativeReceiptPublication, deadline: number, holdOnlyAfterReprove?: boolean) => void;
  windowReproved: boolean;
  reproveHeld: boolean;
  holdReceiptCommitted: boolean;
  terminal: boolean;
  binding?: NativeWindowBinding;
  bindingTaken?: boolean;
}
let active: Active | undefined;
let proving = false;

/** Actual selected preclaim source. A single attempt, including failures.
 * No retry, release, root cleanup, window, renderer, IPC or receipt effects. */
export function admitTrackPDiscoveryNative(): TrackPDiscoveryNativeAdmission {
  if (status !== 'unused') return hold();
  status = 'claiming';
  let diagRunId: string | undefined;
  let diagBootId: string | undefined;
  try {
    nativeOnly();
    const deadline = clock() + ADMISSION_MS;
    const plan = collect();
    diagRunId = plan.runId;
    const reader = createTrackPDiscoveryDiskReader(plan, plan.paths.stageBase, fs, 'native');
    const captured = Object.fromEntries(methods.map(k => [k, app[k]])) as Record<AppMethod, (...args: never[]) => unknown>;
    if (methods.some(k => typeof captured[k] !== 'function')) refuse();
    const assigned = new Set<typeof keys[number]>();
    let named = false;
    function guard(end: number, phase: Status): void {
      nativeOnly();
      if (status !== phase || clock() >= end || methods.some(k => app[k] !== captured[k])) refuse();
    }
    function fresh(end: number, phase: Status): void {
      guard(end, phase);
      if (!same(plan, collect())) refuse();
      guard(end, phase);
    }
    function call(k: AppMethod, end: number, phase: Status, ...args: unknown[]): unknown {
      guard(end, phase);
      const result = Reflect.apply(captured[k], app, args);
      guard(end, phase);
      return result;
    }
    function appPaths(end: number, phase: Status, ready: boolean): void {
      if (call('isReady', end, phase) !== ready) refuse();
      if (named && call('getName', end, phase) !== name) refuse();
      for (const key of keys) if (assigned.has(key) && call('getPath', end, phase, key) !== plan.paths[key]) refuse();
      if (call('isReady', end, phase) !== ready) refuse();
      fresh(end, phase);
    }
    function snapshot(end: number, phase: Status, diskPhase: TrackPDiscoveryClaimPhase, allowSessionData = false): Snapshot {
      fresh(end, phase);
      const value = reader.stableCapture(diskPhase, end, undefined, allowSessionData);
      fresh(end, phase);
      return value;
    }
    const initial = snapshot(deadline, 'claiming', 'preclaim');
    const d = initial.match.descriptorClaims;
    diagBootId = d.bootId;
    function beforeEffect(): void {
      appPaths(deadline, 'claiming', false);
      if (reader.capture('preclaim', deadline).fingerprint !== initial.fingerprint) refuse();
      // Direct built-in observations only, no injectable callback at the
      // final boundary. Not an atomic guarantee about real Electron state.
      appPaths(deadline, 'claiming', false);
      guard(deadline, 'claiming');
    }
    beforeEffect();
    if (call('setName', deadline, 'claiming', name) !== undefined) refuse();
    named = true;
    appPaths(deadline, 'claiming', false);
    for (const key of keys) {
      beforeEffect();
      if (call('setPath', deadline, 'claiming', key, plan.paths[key]) !== undefined) refuse();
      assigned.add(key);
      appPaths(deadline, 'claiming', false);
    }
    beforeEffect();
    if (snapshot(deadline, 'claiming', 'preclaim').fingerprint !== initial.fingerprint) refuse();
    appPaths(deadline, 'claiming', false);
    const claimed = call('requestSingleInstanceLock', deadline, 'claiming',
      Object.freeze({ build: d.artifactPin.build, lane: d.artifactPin.lane, runId: d.runId }));
    if (claimed !== (d.role !== 'secondary')) refuse();
    appPaths(deadline, 'claiming', false);
    const post = snapshot(deadline, 'claiming', 'postclaim');
    if (post.invariantFingerprint !== initial.invariantFingerprint ||
        (d.role === 'secondary' && post.fingerprint !== initial.fingerprint)) refuse();
    appPaths(deadline, 'claiming', false);
    if (snapshot(deadline, 'claiming', 'postclaim').fingerprint !== post.fingerprint) refuse();
    guard(deadline, 'claiming');
    if (d.role === 'secondary') {
      status = 'secondary';
      return Object.freeze({ kind: 'secondary' });
    }
    const owner = Object.freeze(Object.create(null)) as TrackPDiscoveryNativeOwner;
    let receipts: TrackPDiscoveryOwnedEvidence['receipts'] = Object.freeze([]);
    let retained: Snapshot['extraEvidence'] = Object.freeze([]);
    const directoryPin = post.directoryPins.find(r => r.at === plan.paths.evidence)?.pin;
    if (!directoryPin) refuse();
    const evidenceDirectoryPin = directoryPin;

    function proveEvidence(ready: boolean, end: number, expected: TrackPDiscoveryOwnedEvidence['receipts']): Snapshot {
      appPaths(end, 'consumed', ready);
      const observed = reader.stableCapture('postclaim', end, { descriptor: d, receipts: expected }, ready);
      if (observed.baseFingerprint !== post.fingerprint ||
          retained.some(old => !observed.extraEvidence.some(row => same(old, row)))) refuse();
      fresh(end, 'consumed');
      return observed;
    }
    function writeOwned(publication: TrackPNativeReceiptPublication, end: number, holdOnlyAfterReprove = false): void {
      const r = publication.receipt;
      if (holdOnlyAfterReprove) {
        if (state.terminal || !state.reproveHeld || r.kind !== 'shutdown' || r.closeDisposition !== 'hold' ||
            r.startupCompleted || r.windowObserved || r.paintReady) refuse();
        state.reproveHeld = false;
      }
      const needsWindow = r.kind === 'startup' || r.closeDisposition === 'closed' || r.windowObserved || r.paintReady;
      if (state.terminal || (needsWindow && !state.windowReproved)) refuse();
      const expectedName = r.kind === 'startup' ? d.startupReceiptName : d.shutdownReceiptName;
      if (publication.receiptName !== expectedName || !expectedName) refuse();
      const expectedStatus: Status = holdOnlyAfterReprove ? 'hold' : 'consumed';
      const ready = call('isReady', end, expectedStatus);
      if (typeof ready !== 'boolean' || (needsWindow && !ready)) refuse();
      const bytes = Buffer.from(publication.bytes);
      if (bytes.length !== publication.byteLength || bytes.length <= 0 || bytes.length > 65536 ||
          createHash('sha256').update(bytes).digest('hex') !== publication.sha256) refuse();
      decodeTrackPNativeReceipt(bytes, r);
      const target = path.join(plan.paths.evidence, path.win32.basename(expectedName));
      if (path.dirname(target) !== plan.paths.evidence) refuse();
      const check = () => guard(end, expectedStatus);
      const io = <T>(work: () => T): T => { check(); const value = work(); check(); return value; };
      function directory(): void {
        const ancestors: string[] = [];
        let current = plan.paths.evidence;
        for (;;) {
          ancestors.push(current);
          const parent = path.dirname(current);
          if (parent === current) break;
          current = parent;
        }
        for (const at of ancestors.reverse()) {
          const pinned = post.directoryPins.find(row => row.at === at)?.pin;
          if (!pinned) refuse();
          const inspect = () => {
            const st = io(() => fs.lstatSync(at, { bigint: true }));
            if (!st.isDirectory() || st.isSymbolicLink() || String(st.dev) !== pinned.dev || String(st.ino) !== pinned.ino) refuse();
          };
          inspect();
          if (io(() => fs.realpathSync.native(at)) !== at) refuse();
          inspect();
        }
      }
      function pin(st: import('node:fs').BigIntStats, size: number) {
        if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1n || st.size !== BigInt(size) ||
            st.ino <= 0n || String(st.dev) !== evidenceDirectoryPin.dev) refuse();
        return { dev: String(st.dev), ino: String(st.ino), size: String(st.size),
          modified: String(st.mtimeNs), changed: String(st.ctimeNs) };
      }
      let fd: number | undefined;
      const closeHandle = () => { if (fd !== undefined) { const value = fd; fd = undefined; fs.closeSync(value); } };
      function file(size: number) {
        directory();
        const first = pin(io(() => fs.lstatSync(target, { bigint: true })), size);
        if (io(() => fs.realpathSync.native(target)) !== target) refuse();
        const last = pin(io(() => fs.lstatSync(target, { bigint: true })), size);
        if (!same(first, last)) refuse();
        return last;
      }
      function handle(size: number) { return pin(io(() => fs.fstatSync(fd!, { bigint: true })), size); }
      if (!holdOnlyAfterReprove) {
        const before = proveEvidence(ready, end, receipts);
        retained = before.extraEvidence;
      } else {
        appPaths(end, 'hold', ready);
      }
      try {
        directory();
        let absent = false;
        try { io(() => fs.lstatSync(target)); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; absent = true; }
        if (!absent) refuse();
        directory();
        check(); fd = fs.openSync(target, 'wx', 0o600); check();
        const born = handle(0);
        if (!same(born, file(0))) refuse();
        let offset = 0;
        while (offset < bytes.length) {
          const n = io(() => fs.writeSync(fd!, bytes, offset, bytes.length - offset, offset));
          if (!Number.isSafeInteger(n) || n <= 0 || n > bytes.length - offset) refuse();
          offset += n;
        }
        io(() => fs.fsyncSync(fd!));
        const final = handle(bytes.length);
        if (final.dev !== born.dev || final.ino !== born.ino || !same(final, file(bytes.length))) refuse();
        closeHandle(); check(); directory();
        if (!same(final, file(bytes.length))) refuse();
        check(); fd = fs.openSync(target, 'r'); check();
        if (!same(final, handle(bytes.length))) refuse();
        const readback = Buffer.alloc(bytes.length + 1);
        offset = 0;
        while (offset < readback.length) {
          const n = io(() => fs.readSync(fd!, readback, offset, readback.length - offset, offset));
          if (!Number.isSafeInteger(n) || n < 0 || n > readback.length - offset) refuse();
          if (n === 0) break;
          offset += n;
        }
        if (offset !== bytes.length || !same(final, handle(bytes.length)) || !bytes.equals(readback.subarray(0, offset))) refuse();
        closeHandle(); check(); directory();
        if (!same(final, file(bytes.length))) refuse();
        decodeTrackPNativeReceipt(readback.subarray(0, offset), r);
        const next = Object.freeze([...receipts, Object.freeze({ receiptName: expectedName,
          byteLength: publication.byteLength, sha256: publication.sha256 })]);
        if (!holdOnlyAfterReprove) {
          const after = proveEvidence(ready, end, next);
          const own = after.extraEvidence.find(row => row.at === target);
          if (!own || own.sha256 !== publication.sha256 || own.pin.dev !== final.dev || own.pin.ino !== final.ino ||
              own.pin.size !== final.size || own.pin.modified !== final.modified || own.pin.changed !== final.changed) refuse();
          receipts = next; retained = after.extraEvidence;
        } else {
          receipts = next;
          state.holdReceiptCommitted = true;
        }
        if (r.kind === 'shutdown') state.terminal = true;
      } finally { closeHandle(); }
    }
    const state: Active = { owner, match: post.match, windowReproved: false, reproveHeld: false, holdReceiptCommitted: false, terminal: false, publish: writeOwned, proof(expectedReady, end) {
      const phase = status;
      if (phase !== 'admitted' && phase !== 'consumed') refuse();
      appPaths(end, phase, expectedReady);
      if (snapshot(end, phase, 'postclaim', expectedReady).fingerprint !== post.fingerprint) refuse();
      appPaths(end, phase, expectedReady);
      if (reader.capture('postclaim', end, undefined, expectedReady).fingerprint !== post.fingerprint) refuse();
      fresh(end, phase);
    } };
    active = state;
    status = 'admitted';
    return Object.freeze({ kind: d.role, owner });
  } catch (err) {
    emitNativeDiag('admit', err, diagRunId, diagBootId);
    return hold();
  }
}
function proveOwner(owner: TrackPDiscoveryNativeOwner, expected: 'admitted' | 'consumed', ready: boolean, phaseLabel = 'prove'): Active {
  // Foreign data never acquires authority or effects; same-owner reentry
  // or invalid stage permanently holds the single local claim.
  if (!active || active.owner !== owner) refuse();
  if (proving || status !== expected) {
    active.reproveHeld = false;
    emitNativeDiag(phaseLabel + '_state', new Error(REFUSED), active.match.observed.runId, active.match.descriptorClaims.bootId);
    return hold();
  }
  proving = true;
  try {
    active.proof(ready, clock() + REPROOF_MS);
    if (status !== expected) refuse();
    return active;
  } catch (err) {
    active.reproveHeld = expected === 'consumed' && ready === true && !active.terminal;
    emitNativeDiag(phaseLabel, err, active.match.observed.runId, active.match.descriptorClaims.bootId);
    return hold();
  } finally { proving = false; }
}
/** One transfer to the future Discovery-only adapter. No caller-supplied
 * match/context or arbitrary destination. Entry is still refusal in D5a. */
export function consumeTrackPDiscoveryNativeOwner(owner: TrackPDiscoveryNativeOwner): TrackPDiscoveryLocalConsistency {
  const state = proveOwner(owner, 'admitted', false, 'consume');
  status = 'consumed';
  return state.match;
}
/** Reprove the retained postclaim evidence at each pre-window/load effect
 * boundary. The one-way observation latch grants no additional authority.
 * This is not a live/closing footprint acceptance mechanism. */
export function reproveTrackPDiscoveryNativeBeforeWindow(owner: TrackPDiscoveryNativeOwner): void {
  const state = proveOwner(owner, 'consumed', true, 'reprove_window');
  if (state.terminal) hold();
  state.windowReproved = true;
}

/** Native writer has no public path, sink or supplied expected record. The
 * exact admitted owner is transferred once into this fixed binding. All
 * publication failures are sticky; partial bytes are never repaired. */
export function createTrackPDiscoveryNativeReceiptBinding(owner: TrackPDiscoveryNativeOwner) {
  const state = proveOwner(owner, 'admitted', false, 'bind');
  status = 'consumed';
  const scope = () => {
    nativeOnly();
    const holdAllowed = status === 'hold' && (state.reproveHeld || state.holdReceiptCommitted);
    if (active !== state || state.owner !== owner || (status !== 'consumed' && !holdAllowed)) refuse();
  };
  try {
    const binding = bindTrackPDiscoveryCapturedReceipts(state.match, Object.freeze({
      publish(publication: TrackPNativeReceiptPublication): boolean {
        if (proving || state.terminal) { state.reproveHeld = false; status = 'hold'; return false; }
        proving = true;
        const holdOnly = status === 'hold' && state.reproveHeld;
        try { scope(); state.publish(publication, clock() + REPROOF_MS, holdOnly); scope(); return true; }
        catch (err) {
          state.reproveHeld = false;
          status = 'hold';
          emitNativeDiag('publish_' + publication.receipt.kind, err, state.match.observed.runId, state.match.descriptorClaims.bootId);
          return false;
        }
        finally { proving = false; }
      }
    }), scope);
    state.binding = Object.freeze({ ...binding, archivePath: state.match.descriptorClaims.paths.asar });
    return state.binding;
  } catch (err) {
    state.reproveHeld = false;
    emitNativeDiag('bind_setup', err, state.match.observed.runId, state.match.descriptorClaims.bootId);
    return hold();
  }
}

/** The selected entry creates the binding synchronously before the deferred
 * adapter import can cross app.ready. Retrieval does not consume the owner
 * again, accept caller data, or itself authorize a window effect. */
export function takeTrackPDiscoveryNativeWindowBinding(owner: TrackPDiscoveryNativeOwner): NativeWindowBinding {
  if (!active || active.owner !== owner) refuse();
  const state = active;
  try {
    nativeOnly();
    if (proving || status !== 'consumed' || state.terminal || state.windowReproved || state.bindingTaken ||
        !state.binding) refuse();
    state.bindingTaken = true;
    return state.binding;
  } catch (err) {
    state.reproveHeld = false;
    emitNativeDiag('take_binding', err, state.match.observed.runId, state.match.descriptorClaims.bootId);
    return hold();
  }
}
