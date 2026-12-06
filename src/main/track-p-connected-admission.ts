/**
 * Track P admission and synthetic preference provenance; no runtime or network.
 * This is app-level validation, not OS containment. Node cannot attest every
 * NTFS reparse tag, simultaneous tampering or the authenticity of LOCALAPPDATA.
 */
import nodeFs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { assertIsolationPlain, isolationLocalPath, type IsolationAppPaths } from './native-isolation.js';
import { TRACK_P_CONNECTED_BUILD, TRACK_P_CONNECTED_LANE, TRACK_P_CONNECTED_PORT } from './track-p-connected-policy.js';
import { decodeTrackPPreferences, encodeTrackPPreferences, type TrackPPreferenceBinding, type TrackPPreferenceSnapshot } from './track-p-connected-preferences.js';
import { assertTrackPCommitAuthority, type TrackPAuthorityObservation, type TrackPCommitAuthority } from './track-p-connected-commit-authority.js';
import { validateTrackPNativeArtifactPin, validateTrackPNativeBootDescriptor, decodeTrackPNativeBootDescriptor,
  encodeTrackPNativeBootDescriptor, type TrackPNativeBootDescriptor,
  type TrackPNativePreferencePin } from './track-p-connected-native-manifest.js';
import { matchTrackPNativeFixtureLayout, assertTrackPNativeFixtureTransition,
  type TrackPNativeFixtureLayoutMatch } from './track-p-connected-native-layout.js';

// Physical deployment/archive paths, not Electron's virtual ASAR filesystem.
const fs: typeof nodeFs = process.versions.electron
  ? createRequire(path.join(process.cwd(), '__gf_track_p_connected__.cjs'))('original-fs') as typeof nodeFs
  : nodeFs;

const REFUSAL = 'TRACK_P_CONNECTED_REFUSED';
const STAGES = [
  'PLATFORM', 'ENVIRONMENT', 'ARGUMENTS', 'DEPLOYMENT', 'RUN_ROOT', 'MARKER',
  'LAYOUT', 'CLAIM_READY', 'CLAIM_PATHS', 'CLAIM_TREE', 'CLAIM_LOCK', 'PRIMARY_TREE', 'ADMISSION',
  'CONTEXT', 'CONTEXT_ENVIRONMENT', 'CONTEXT_PATHS', 'CONTEXT_TREE', 'PREFERENCES', 'PREFERENCE_TRANSACTION'
] as const;
type Stage = typeof STAGES[number];
class AdmissionError extends Error {
  constructor(readonly stage: Stage) { super(REFUSAL); }
}
export function trackPConnectedRefusal(error: unknown): string {
  return REFUSAL + ':' + (error instanceof AdmissionError && STAGES.includes(error.stage) ? error.stage : 'ADMISSION');
}
function refuse(): never { throw new Error(REFUSAL); }

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/;
const PATH_NAMES = ['userData', 'sessionData', 'logs', 'crashDumps', 'temp'] as const;
const MARKER_KEYS = ['schema', 'build', 'mode', 'runId', 'root', 'createdAt'];
// The build selector is never a runtime override. Reject case aliases and
// inherited overrides, including empty-but-present values.
const OVERRIDE_KEY = /^(?:COS_GEMINI_STAGING(?:_|$)|CLF_BRIDGE(?:_|$)|NODE_|ELECTRON_|GF_NATIVE_ISOLATION(?:_|$)|GF_TRACK_P_CONNECTED(?:_|$)|GF_TRACK_P_RUNTIME(?:_|$)|GF_CONNECTED_BUILD(?:_|$))/i;

function canonicalLexical(value: string): string {
  const resolved = isolationLocalPath(value);
  if (resolved !== value || /[<>\"|?*]/.test(value)) refuse();
  return resolved;
}
function plain(value: string, kind: 'directory' | 'file'): nodeFs.Stats {
  canonicalLexical(value);
  const stat = assertIsolationPlain(value, kind);
  // The reused primitive uses Windows case-insensitive identity. This lane
  // additionally requires exact canonical spelling, not alternate aliases.
  if (fs.realpathSync.native(value) !== value) refuse();
  return stat;
}
function exactNames(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && [...actual].sort().every((name, i) => name === [...expected].sort()[i]);
}
function localAppDataLexical(env: NodeJS.ProcessEnv): string {
  const keys = Object.keys(env);
  if (keys.some(key => OVERRIDE_KEY.test(key) && env[key] !== undefined)) refuse();
  if (!exactNames(keys.filter(key => key.toUpperCase() === 'LOCALAPPDATA'), ['LOCALAPPDATA'])) refuse();
  const value = env.LOCALAPPDATA;
  if (typeof value !== 'string' || !value) refuse();
  return canonicalLexical(value);
}

interface TrackPConnectedInput {
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  resources: string;
  executable: string;
  packaged: boolean;
  platform: NodeJS.Platform;
}
export type TrackPConnectedAppPaths = IsolationAppPaths;
export interface TrackPConnectedRun {
  readonly id: string;
  readonly root: string;
  readonly createdAt: number;
  readonly userData: string;
  readonly sessionData: string;
  readonly logs: string;
  readonly crashDumps: string;
  readonly temp: string;
  readonly project: string;
  readonly evidence: string;
  readonly resources: string;
  readonly executable: string;
  readonly localAppData: string;
  readonly build: typeof TRACK_P_CONNECTED_BUILD;
  readonly lane: typeof TRACK_P_CONNECTED_LANE;
  readonly port: typeof TRACK_P_CONNECTED_PORT;
  readonly rootDevice: number;
  readonly rootInode: number;
}
export type TrackPConnectedAdmission =
  | { readonly kind: 'primary'; readonly run: TrackPConnectedRun }
  | { readonly kind: 'secondary' };

export interface TrackPPreferenceRun extends TrackPConnectedRun {
  readonly preferenceMode: 'synthetic-preferences-v1';
}
export interface TrackPPreferenceStore {
  read(): TrackPPreferenceSnapshot;
  save(expectedRevision: number, preferences: unknown): TrackPPreferenceSnapshot;
  close(): void;
}
/** RI-2 main-owned mutable observation data. Fixture publication only, not
 * a native window observation or an arbitrary callback into a transaction. */
export type TrackPPreferenceOwnerSlot = { -readonly [K in keyof TrackPAuthorityObservation]: TrackPAuthorityObservation[K] };
export interface TrackPPreferenceAuthorityAttachment {
  readonly authority: TrackPCommitAuthority;
  readonly slot: TrackPPreferenceOwnerSlot;
}
/** Capture main-owned data without importing the deferred IPC module. This
 * validates shape only; admission separately asserts exact attachment. */
export function captureTrackPPreferenceAuthorityAttachment(value: unknown): TrackPPreferenceAuthorityAttachment | undefined {
  if (value === undefined) return undefined;
  try {
    if (typeof value !== 'object' || value === null || types.isProxy(value) || Array.isArray(value)) refuse();
    const proto = Object.getPrototypeOf(value);
    if ((proto !== Object.prototype && proto !== null) || Reflect.ownKeys(value).length !== 2) refuse();
    const a = Object.getOwnPropertyDescriptor(value, 'authority'), s = Object.getOwnPropertyDescriptor(value, 'slot');
    if (!a?.enumerable || !s?.enumerable || !Object.hasOwn(a, 'value') || !Object.hasOwn(s, 'value')) refuse();
    const authority: unknown = a.value, slot: unknown = s.value;
    assertTrackPCommitAuthority(authority);
    readOwnerSlot(slot);
    return Object.freeze({ authority, slot: slot as TrackPPreferenceOwnerSlot });
  } catch { throw new AdmissionError('PREFERENCES'); }
}
export type TrackPPreferenceAdmission =
  | { readonly kind: 'primary'; readonly run: TrackPPreferenceRun; readonly store: TrackPPreferenceStore }
  | { readonly kind: 'secondary' };

// A frozen object or structurally matching marker is not provenance. Only this
// module can register the exact primary context after the postclaim checks.
type PreferenceOwnerRun = Pick<TrackPConnectedRun, 'id' | 'root' | 'userData' | 'localAppData'>;
const trustedContexts = new WeakMap<PreferenceOwnerRun, (env: NodeJS.ProcessEnv) => void>();
const trustedPreferenceStores = new WeakMap<PreferenceOwnerRun, TrackPPreferenceStore>();
interface PreferenceControl {
  prepareBoot(authority: unknown, observers: unknown): Readonly<NodeJS.ProcessEnv>;
  assertBootMode(boot: boolean): void;
  attach(authority: unknown, slot: unknown): void;
  assertAttachment(authority: unknown, slot: unknown): void;
  observation(): TrackPAuthorityObservation;
  operate(lease: unknown, kind: 'read' | 'save'): TrackPPreferenceSnapshot;
  closeOwned(): void;
  revokeOwned(): void;
}
const preferenceControls = new WeakMap<PreferenceOwnerRun, PreferenceControl>();
type BootEnvironmentObservers = Readonly<{
  readEnv: () => unknown;
  readCwd: () => unknown;
}>;
const BOOT_TEMP_NAMES = ['TEMP', 'TMP', 'TMPDIR'] as const;
const BOOT_PREPARE_MS = 15000;
function captureBootObservers(value: unknown): BootEnvironmentObservers {
  if (typeof value !== 'object' || value === null || types.isProxy(value) || Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) ||
      Reflect.ownKeys(value).length !== 2) refuse();
  const env = Object.getOwnPropertyDescriptor(value, 'readEnv'), cwd = Object.getOwnPropertyDescriptor(value, 'readCwd');
  if (!env?.enumerable || !cwd?.enumerable || !Object.hasOwn(env, 'value') || !Object.hasOwn(cwd, 'value') ||
      typeof env.value !== 'function' || typeof cwd.value !== 'function' ||
      types.isProxy(env.value) || types.isProxy(cwd.value)) refuse();
  return Object.freeze({ readEnv: env.value, readCwd: cwd.value });
}
function captureBootEnvironment(value: unknown): NodeJS.ProcessEnv {
  if (typeof value !== 'object' || value === null || types.isProxy(value) || Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) refuse();
  const captured: NodeJS.ProcessEnv = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !d?.enumerable || !Object.hasOwn(d, 'value') ||
        (d.value !== undefined && typeof d.value !== 'string')) refuse();
    if (BOOT_TEMP_NAMES.some(name => key !== name && key.toUpperCase() === name)) refuse();
    captured[key] = d.value;
  }
  return captured;
}
function sameBootEnvironment(actual: NodeJS.ProcessEnv, expected: Readonly<NodeJS.ProcessEnv>): boolean {
  const keys = Object.keys(actual);
  return keys.length === Object.keys(expected).length && keys.every(key => Object.hasOwn(expected, key) && actual[key] === expected[key]);
}
const observationFields = ['owner', 'contents', 'frame', 'indexUrl', 'epoch', 'ownerDestroyed', 'contentsDestroyed'] as const;
function readOwnerSlot(value: unknown): TrackPAuthorityObservation {
  if (typeof value !== 'object' || value === null || types.isProxy(value) || Array.isArray(value)) refuse();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) refuse();
  if (Reflect.ownKeys(value).length !== observationFields.length) refuse();
  const data: Record<string, unknown> = Object.create(null);
  for (const key of observationFields) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) refuse();
    data[key] = desc.value;
  }
  const { owner, contents, frame, indexUrl, epoch, ownerDestroyed, contentsDestroyed } = data;
  if (typeof owner !== 'object' || owner === null || typeof contents !== 'object' || contents === null ||
      typeof frame !== 'object' || frame === null || typeof indexUrl !== 'string' ||
      typeof epoch !== 'number' || typeof ownerDestroyed !== 'boolean' || typeof contentsDestroyed !== 'boolean') refuse();
  return Object.freeze({ owner, contents, frame, indexUrl, epoch, ownerDestroyed, contentsDestroyed });
}
// Synthetic in-process ownership only: a mock adapter can report a primary
// twice, so its answer alone is insufficient for a single preference owner.
// Held/ambiguous roots are intentionally not released for automatic recovery.
type PreferenceReservation = { readonly root: string; readonly token: object; readonly app: TrackPConnectedAppPaths };
const preferenceRoots = new Map<string, object>();
const preferenceApps = new WeakSet<TrackPConnectedAppPaths>();
// Active boot reservation ownership is released only by the exact attached
// clean close. The separate denial-only history never grants ownership:
// a previously issued genuine projection can outlive that clean release.
type BootProjectionReservation = Readonly<{ runId: string; token: object }>;
const bootProjectionRoots = new Map<string, BootProjectionReservation>();
const bootProjectionHistory = new Set<string>();
// Attached close revokes immediately but cannot release the root until the
// owning synthetic foundation has completed its independent cleanup/drain.
type ClosedPreferenceAuthority = {
  readonly store: TrackPPreferenceStore;
  readonly authority: TrackPCommitAuthority;
  readonly slot: unknown;
  readonly registry: PreferenceRegistry;
  readonly owns: () => boolean;
  readonly release: () => void;
  // Private, fixed proof over the original admitted context and the exact
  // committed pin at revocation. The caller cannot supply a proof or a path.
  readonly verifyClosed: (guard: () => void) => void;
  state: 'held' | 'pending' | 'finished';
  disqualified: boolean;
  proofToken?: object;
  deadline?: number;
};
const closedPreferenceAuthorities = new WeakMap<PreferenceOwnerRun, ClosedPreferenceAuthority>();
interface PreferenceRegistry {
  readonly contexts: WeakMap<PreferenceOwnerRun, (env: NodeJS.ProcessEnv) => void>;
  readonly stores: WeakMap<PreferenceOwnerRun, TrackPPreferenceStore>;
  readonly controls: WeakMap<PreferenceOwnerRun, PreferenceControl>;
  readonly closed: WeakMap<PreferenceOwnerRun, ClosedPreferenceAuthority>;
}
const legacyPreferenceRegistry: PreferenceRegistry = {
  contexts: trustedContexts, stores: trustedPreferenceStores, controls: preferenceControls, closed: closedPreferenceAuthorities
};
const CLOSED_PROOF_MS = 5000;
function reservePreferenceRoot(root: string, app: TrackPConnectedAppPaths): PreferenceReservation {
  if (preferenceRoots.has(root) || preferenceApps.has(app)) refuse();
  const token = Object.freeze({});
  preferenceApps.add(app);
  preferenceRoots.set(root, token);
  return { root, token, app };
}
function releasePreferenceRoot(reservation: PreferenceReservation): void {
  if (preferenceRoots.get(reservation.root) === reservation.token) preferenceRoots.delete(reservation.root);
}

export function assertTrackPConnectedContext(run: unknown): asserts run is TrackPConnectedRun {
  // No properties (including proxy traps), environment or filesystem access
  // until the original object identity is proven.
  if (typeof run !== 'object' || run === null || !trustedContexts.has(run as TrackPConnectedRun))
    throw new AdmissionError('CONTEXT');
}

/** The exact live store belongs to the exact admitted preference context. */
export function assertTrackPPreferenceStore(run: unknown, store: unknown): asserts store is TrackPPreferenceStore {
  assertTrackPConnectedContext(run);
  if (typeof store !== 'object' || store === null || trustedPreferenceStores.get(run) !== store)
    throw new AdmissionError('PREFERENCES');
}

function preferenceControl(run: unknown, store: unknown): PreferenceControl {
  assertTrackPConnectedContext(run);
  assertTrackPPreferenceStore(run, store);
  const control = preferenceControls.get(run);
  if (!control) throw new AdmissionError('PREFERENCES');
  return control;
}
/** RI-5 explicit legacy synthetic prepared reservation. No native-shaped
 * context or renderer/argv/environment switch can enter this path. */
export function prepareTrackPPreferenceBootAuthority(run: unknown, store: unknown, authority: unknown,
  observers: unknown): Readonly<NodeJS.ProcessEnv> {
  if (process.versions.electron !== undefined) throw new AdmissionError('PLATFORM');
  return preferenceControl(run, store).prepareBoot(authority, observers);
}
/** The boot origin is sticky across attachment: the old foundation/IPC
 * may not take over even with the correct open controller and slot. */
export function assertTrackPPreferenceBootMode(run: unknown, store: unknown, boot: boolean): void {
  if (process.versions.electron !== undefined) throw new AdmissionError('PLATFORM');
  preferenceControl(run, store).assertBootMode(boot);
}
/** Denial only; once a canonical legacy root has reserved boot authority,
 * no no-preference IPC projection for it can be used, even after clean close.
 * The caller still proves genuine state. */
export function assertTrackPNonBootProjection(root: unknown, runId: unknown): void {
  if (typeof root !== 'string' || typeof runId !== 'string' || !RUN_ID.test(runId) ||
      bootProjectionHistory.has(root)) throw new AdmissionError('PREFERENCES');
}
/** Explicit, fixture-only transfer to an exact RI-1 controller. No runtime
 * switch, arbitrary path, callback or replacement authority is accepted. */
export function attachTrackPPreferenceAuthority(run: unknown, store: unknown, authority: unknown, slot: unknown): void {
  if (process.versions.electron !== undefined) throw new AdmissionError('PLATFORM');
  preferenceControl(run, store).attach(authority, slot);
}
/** Absence is checked too: omitting the authority cannot bypass attachment. */
export function assertTrackPPreferenceAuthority(run: unknown, store: unknown, authority?: unknown, slot?: unknown): void {
  preferenceControl(run, store).assertAttachment(authority, slot);
}
export function readTrackPPreferenceObservation(run: unknown, store: unknown, authority: unknown, slot: unknown): TrackPAuthorityObservation {
  const control = preferenceControl(run, store);
  if (authority === undefined || slot === undefined) throw new AdmissionError('PREFERENCES');
  control.assertAttachment(authority, slot);
  return control.observation();
}
export function readTrackPAuthorizedPreferences(run: unknown, store: unknown, lease: unknown): TrackPPreferenceSnapshot {
  return preferenceControl(run, store).operate(lease, 'read');
}
export function saveTrackPAuthorizedPreferences(run: unknown, store: unknown, lease: unknown): TrackPPreferenceSnapshot {
  return preferenceControl(run, store).operate(lease, 'save');
}
function exactClosedPreferenceAuthority(run: unknown, store: unknown, authority: unknown, slot: unknown): ClosedPreferenceAuthority {
  if (process.versions.electron !== undefined) throw new AdmissionError('PLATFORM');
  if (typeof run !== 'object' || run === null) throw new AdmissionError('PREFERENCES');
  const record = closedPreferenceAuthorities.get(run as TrackPConnectedRun);
  if (!record || record.store !== store || record.authority !== authority || record.slot !== slot)
    throw new AdmissionError('PREFERENCES');
  return record;
}
function proveClosedPreferenceAuthority(run: PreferenceOwnerRun, record: ClosedPreferenceAuthority, deadline: number): void {
  if (record.disqualified || record.state !== 'held' || record.proofToken !== undefined) throw new AdmissionError('PREFERENCES');
  const token = Object.freeze({});
  record.proofToken = token;
  function guard(): void {
    const now = performance.now();
    const snap = record.authority.snapshot();
    if (!Number.isFinite(now) || !Number.isFinite(deadline) || now >= deadline ||
        record.disqualified || record.state !== 'held' || record.proofToken !== token || record.registry.closed.get(run) !== record ||
        record.registry.contexts.has(run) || record.registry.stores.has(run) || record.registry.controls.has(run) ||
        snap.phase !== 'revoked' || snap.busy || snap.abandonedLease ||
        !record.owns()) refuse();
  }
  try {
    guard();
    record.verifyClosed(guard);
    guard();
  } catch { record.disqualified = true; throw new AdmissionError('PREFERENCES'); }
  finally { if (record.proofToken === token) record.proofToken = undefined; }
}
/** Main-only synthetic cleanup completion notification. This does not prove
 * native cleanup; the caller must have independently completed owned drain.
 * The optional absolute monotonic deadline can only tighten the private bound.
 * No recovery of a held root, arbitrary callback or path. */
export function finishTrackPPreferenceAuthorityClose(run: unknown, store: unknown, authority: unknown, slot: unknown, deadline?: number): void {
  const pending = exactClosedPreferenceAuthority(run, store, authority, slot);
  finishPreferenceClose(run as TrackPConnectedRun, pending, deadline);
}
function finishPreferenceClose(run: PreferenceOwnerRun, pending: ClosedPreferenceAuthority, deadline?: number): void {
  // An exact reentrant finalization during either proof is uncertainty, not a
  // second attempt. Invalidate the in-flight token before denying it.
  if (pending.proofToken !== undefined) {
    pending.disqualified = true;
    pending.proofToken = undefined;
    throw new AdmissionError('PREFERENCES');
  }
  if (pending.state !== 'pending') throw new AdmissionError('PREFERENCES');
  // Consume eligibility before release; any failed proof leaves the root held.
  pending.state = 'held';
  if (pending.deadline === undefined || (deadline !== undefined && !Number.isFinite(deadline)))
    throw new AdmissionError('PREFERENCES');
  proveClosedPreferenceAuthority(run, pending, Math.min(pending.deadline, deadline ?? pending.deadline));
  pending.release();
  pending.state = 'finished';
}
/** Cleanup uncertainty permanently disqualifies this exact closed pair.
 * Repeated failure notification is harmless; it cannot affect a later owner. */
export function holdTrackPPreferenceAuthorityClose(run: unknown, store: unknown, authority: unknown, slot: unknown): void {
  const record = exactClosedPreferenceAuthority(run, store, authority, slot);
  if (record.state === 'finished') throw new AdmissionError('PREFERENCES');
  record.state = 'held';
  record.disqualified = true;
  record.proofToken = undefined;
}

export function revalidateTrackPConnectedContext(run: unknown, env: NodeJS.ProcessEnv): asserts run is TrackPConnectedRun {
  assertTrackPConnectedContext(run);
  try {
    trustedContexts.get(run)!(env);
    // A failed nested validation must not allow this context to become trusted again.
    assertTrackPConnectedContext(run);
  } catch (error) {
    trustedContexts.delete(run);
    throw new AdmissionError(error instanceof AdmissionError ? error.stage : 'CONTEXT');
  }
}

function deploymentParent(resources: string, executable: string): string {
  canonicalLexical(resources);
  canonicalLexical(executable);
  const unpacked = path.dirname(resources), candidate = path.dirname(unpacked), base = path.dirname(candidate);
  if (path.basename(resources) !== 'resources' || path.basename(unpacked) !== 'win-unpacked' ||
      path.basename(candidate) !== 'candidate-pragmatic-v1' || path.basename(base) !== 'gf-g2-20261130' ||
      path.basename(path.dirname(base)) !== 'outputs' ||
      executable !== path.join(unpacked, 'GemForge.exe')) refuse();
  return path.join(base, 'native-pragmatic-runs-v1');
}
function runPaths(root: string) {
  const runtime = path.join(root, 'runtime');
  return {
    userData: path.join(runtime, 'userData'),
    sessionData: path.join(runtime, 'sessionData'),
    logs: path.join(runtime, 'logs'),
    crashDumps: path.join(runtime, 'crashDumps'),
    temp: path.join(runtime, 'temp'),
    project: path.join(root, 'synthetic-project'),
    evidence: path.join(root, 'evidence')
  };
}

function readMarker(root: string, id: string, stat: nodeFs.Stats, preferenceMode: boolean): { createdAt: number; raw: string; bytes: Buffer } {
  if (stat.size > 8192) refuse();
  const file = path.join(root, 'track-p-run.json');
  const pinned = preferenceMode ? readPreferenceFile(file, identity(stat), 8192).bytes : undefined;
  const raw = pinned ? pinned.toString('utf8') : fs.readFileSync(file, 'utf8');
  const bytes = pinned ?? Buffer.from(raw, 'utf8');
  if (Buffer.byteLength(raw, 'utf8') > 8192 || (preferenceMode && !Buffer.from(raw, 'utf8').equals(bytes))) refuse();
  return { createdAt: markerCreatedAt(raw, root, id), raw, bytes };
}
function markerCreatedAt(raw: string, root: string, id: string): number {
  const marker: unknown = JSON.parse(raw);
  if (!marker || typeof marker !== 'object' || Array.isArray(marker) ||
      !exactNames(Object.keys(marker), MARKER_KEYS)) refuse();
  // Valid JSON plus the flat primitive schema below. Count key tokens too:
  // JSON.parse alone would silently discard repeated keys.
  const keyTokens = [...raw.matchAll(/"(?:\\[\s\S]|[^"\\])*"\s*:/g)];
  if (keyTokens.length !== MARKER_KEYS.length) refuse();
  const m = marker as Record<string, unknown>;
  if (m.schema !== 1 || m.build !== TRACK_P_CONNECTED_BUILD || m.mode !== 'connected' ||
      m.runId !== id || m.root !== root || typeof m.createdAt !== 'number' ||
      !Number.isSafeInteger(m.createdAt) || m.createdAt <= 0) refuse();
  return m.createdAt;
}

type Identity = readonly [device: number, inode: number];
type Snapshot = Map<string, Identity>;
function remember(snapshot: Snapshot, p: string, kind: 'directory' | 'file'): nodeFs.Stats {
  const stat = plain(p, kind);
  snapshot.set(p, [stat.dev, stat.ino]);
  return stat;
}
function sameSnapshot(before: Snapshot, after: Snapshot): boolean {
  return before.size === after.size && [...before].every(([p, identity]) => {
    const observed = after.get(p);
    return observed && observed[0] === identity[0] && observed[1] === identity[1];
  });
}

function absent(file: string): void {
  try { fs.lstatSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  refuse();
}

function validateLockfile(userData: string, names = fs.readdirSync(userData)): void {
  const lockfile = path.join(userData, 'lockfile');
  if (names.length === 0) {
    // Absence at the native lookup path as well as in the directory listing;
    // only ENOENT proves absence (including potential Win32 short-name alias).
    absent(lockfile);
    return;
  }
  if (!exactNames(names, ['lockfile']) || plain(lockfile, 'file').size !== 0) refuse();
}

const PREF_FILE = 'track-p-preferences-v1.json';
const PREF_TEMP = PREF_FILE + '.tmp';
const PREF_MAX_BYTES = 64 * 1024;
type FilePin<I = Identity> = { readonly identity: I; readonly bytes: Buffer };
function identity(stat: nodeFs.Stats): Identity { return [stat.dev, stat.ino]; }
function sameIdentity(a: Identity, b: Identity): boolean { return a[0] === b[0] && a[1] === b[1]; }
function preferenceMetadata(file: string, limit = PREF_MAX_BYTES): nodeFs.Stats {
  const stat = plain(file, 'file');
  if (!Number.isSafeInteger(stat.size) || stat.size < 0 || stat.size > limit) refuse();
  return stat;
}
function validatePreferenceLayout(userData: string, ownedTemp?: FilePin): nodeFs.Stats {
  const names = fs.readdirSync(userData);
  const allowed = [PREF_FILE, ...(ownedTemp ? [PREF_TEMP] : []), ...(names.includes('lockfile') ? ['lockfile'] : [])];
  if (!exactNames(names, allowed)) refuse();
  validateLockfile(userData, names.filter(name => name === 'lockfile'));
  if (ownedTemp) {
    const stat = preferenceMetadata(path.join(userData, PREF_TEMP));
    if (!sameIdentity(identity(stat), ownedTemp.identity) || stat.size !== ownedTemp.bytes.length) refuse();
  }
  else absent(path.join(userData, PREF_TEMP));
  return preferenceMetadata(path.join(userData, PREF_FILE));
}

// Bounded reads from a checked regular, single-link handle. Identity and
// length are checked again after the read; this is not an OS custody proof.
function readPreferenceFile(file: string, expected?: Identity, limit = PREF_MAX_BYTES): FilePin {
  const before = preferenceMetadata(file, limit);
  const id = identity(before);
  if (expected && !sameIdentity(id, expected)) refuse();
  const fd = fs.openSync(file, 'r');
  try {
    const checkHandle = (): void => {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.size !== before.size || !sameIdentity(identity(st), id)) refuse();
    };
    checkHandle();
    const bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      if (!Number.isSafeInteger(count) || count < 0 || count > bytes.length - offset) refuse();
      offset += count;
    }
    checkHandle();
    const after = preferenceMetadata(file, limit);
    if (offset !== before.size || after.size !== before.size || !sameIdentity(identity(after), id)) refuse();
    return { identity: id, bytes: bytes.subarray(0, offset) };
  } finally { fs.closeSync(fd); }
}
function verifyFilePin(file: string, pin: FilePin): void {
  if (!readPreferenceFile(file, pin.identity).bytes.equals(pin.bytes)) refuse();
}

function validateLayout(root: string, dirs: ReturnType<typeof runPaths>, snapshot: Snapshot,
  preferenceMode: boolean, ownedTemp?: FilePin): nodeFs.Stats | undefined {
  if (!exactNames(fs.readdirSync(root), ['evidence', 'runtime', 'synthetic-project', 'track-p-run.json'])) refuse();
  const runtime = path.join(root, 'runtime');
  remember(snapshot, runtime, 'directory');
  if (!exactNames(fs.readdirSync(runtime), PATH_NAMES)) refuse();
  for (const dir of Object.values(dirs)) remember(snapshot, dir, 'directory');
  // No config, imported grants/history, fixture contents or runtime output in 4a.
  let preferences: nodeFs.Stats | undefined;
  for (const dir of Object.values(dirs)) {
    if (dir === dirs.userData) {
      if (preferenceMode) preferences = validatePreferenceLayout(dir, ownedTemp);
      else validateLockfile(dir);
    }
    else if (fs.readdirSync(dir).length !== 0) refuse();
  }
  return preferences;
}
function verifyPaths(app: TrackPConnectedAppPaths, run: TrackPConnectedRun, guard?: () => void): void {
  for (const name of PATH_NAMES) {
    guard?.();
    if (app.getPath(name) !== run[name]) refuse();
    guard?.();
  }
}

/** Private fixed-slot effects. The only implementations are the existing
 * filesystem fixture and the RI-4 in-memory fixture below, never caller IO. */
interface PreferenceIo<I, H> {
  verifyDestination(pin: FilePin<I>): void;
  verifyTemporary(pin: FilePin<I>): void;
  prepare?(bytes: Buffer, next: TrackPPreferenceSnapshot): void;
  open(): H;
  identify(handle: H): I;
  verifyEmpty(identity: I): void;
  write(handle: H, bytes: Buffer, written: number): number;
  sync(handle: H): void;
  close(handle: H): void;
  rename(): void;
  unlink(): void;
  accepted?(): void;
}
interface PreferenceEngine<I, H> {
  readonly registry: PreferenceRegistry;
  readonly io: PreferenceIo<I, H>;
  readonly owns: () => boolean;
  readonly active: () => boolean;
  readonly release: () => void;
  readonly environment: () => void;
  readonly verifyContext: (env: NodeJS.ProcessEnv, ownedTemp?: FilePin<I>, guard?: () => void) => void;
  /** Private legacy-only decomposition of the same admitted context proof. */
  readonly legacyBootProof?: Readonly<{
    temp: string;
    verifyPaths: (guard: () => void) => void;
    verifyTree: (env: NodeJS.ProcessEnv) => void;
  }>;
  readonly requireAttachment?: boolean;
  readonly bootId?: string;
  readonly canAttach?: () => boolean;
  readonly revoked?: () => void;
  readonly directClose?: () => void;
}
function createPreferenceStore(run: TrackPPreferenceRun, admittedEnv: NodeJS.ProcessEnv, binding: TrackPPreferenceBinding,
  initialPin: FilePin, initialSnapshot: TrackPPreferenceSnapshot,
  verifyContext: (env: NodeJS.ProcessEnv, ownedTemp?: FilePin, guard?: () => void) => void,
  legacyBootProof: NonNullable<PreferenceEngine<Identity, number>['legacyBootProof']>,
  reservation: PreferenceReservation): TrackPPreferenceStore {
  const file = path.join(run.userData, PREF_FILE), temp = path.join(run.userData, PREF_TEMP);
  const owns = () => preferenceRoots.get(run.root) === reservation.token;
  const io: PreferenceIo<Identity, number> = {
    verifyDestination: pin => verifyFilePin(file, pin), verifyTemporary: pin => verifyFilePin(temp, pin),
    open: () => fs.openSync(temp, 'wx', 0o600),
    identify(fd) {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 0) refuse();
      return identity(stat);
    },
    verifyEmpty(id) {
      const opened = preferenceMetadata(temp);
      if (!sameIdentity(identity(opened), id) || opened.size !== 0) refuse();
    },
    write: (fd, bytes, written) => fs.writeSync(fd, bytes, written, bytes.length - written, written),
    sync: fd => fs.fsyncSync(fd), close: fd => fs.closeSync(fd),
    rename: () => fs.renameSync(temp, file), unlink: () => fs.unlinkSync(temp)
  };
  return createPreferenceEngine(run, admittedEnv, binding, initialPin, initialSnapshot, {
    registry: legacyPreferenceRegistry, io, owns, active: owns, release: () => releasePreferenceRoot(reservation),
    environment() { if (localAppDataLexical(admittedEnv) !== run.localAppData) refuse(); }, verifyContext, legacyBootProof
  });
}

/** Single private CAS/lease engine, shared by old filesystem fixtures and the
 * disconnected in-memory RI-4 fixture. No public temporary-file exception. */
function createPreferenceEngine<I, H>(run: PreferenceOwnerRun, admittedEnv: NodeJS.ProcessEnv,
  binding: TrackPPreferenceBinding, initialPin: FilePin<I>, initialSnapshot: TrackPPreferenceSnapshot,
  engine: PreferenceEngine<I, H>): TrackPPreferenceStore {
  const { registry, io } = engine;
  let committed = initialPin, current = initialSnapshot;
  let busy = false, closed = false;
  let attached: { readonly authority: TrackPCommitAuthority; readonly slot: unknown } | undefined;
  // Legacy RI-5 only. Keep the reservation identity after attachment so an
  // old six-channel fixture cannot adopt a boot-owned store.
  type BootReservation = { readonly authority: TrackPCommitAuthority; readonly projection: BootProjectionReservation;
    readonly observers: BootEnvironmentObservers; readonly deadline: number; expectedPreparedEnv?: Readonly<NodeJS.ProcessEnv>;
    phase: 'preparing' | 'prepared' | 'attaching' | 'attached' };
  let boot: BootReservation | undefined;
  let effectLease: unknown;
  const denied = (): AdmissionError => new AdmissionError('PREFERENCE_TRANSACTION');
  function revoke(): void {
    closed = true;
    if (boot && !attached) boot.authority.revoke();
    if (attached) {
      attached.authority.revoke();
      if (!registry.closed.has(run)) {
        const pin = committed;
        const projection = boot?.projection;
        registry.closed.set(run, { store, ...attached, registry,
          owns: projection ? () => engine.owns() && bootProjectionRoots.get(run.root) === projection : engine.owns,
          release: projection ? () => {
            if (bootProjectionRoots.get(run.root) !== projection || !engine.owns()) refuse();
            engine.release();
            bootProjectionRoots.delete(run.root);
          } : engine.release,
          state: 'held', disqualified: false,
          verifyClosed(guard) {
            // No public context revalidation, no temporary-file exception and
            // no adoption of a new valid-looking file or revision after close.
            guard();
            engine.environment();
            guard();
            if (boot) {
              const proof = engine.legacyBootProof, expected = boot.expectedPreparedEnv;
              if (!proof || !expected || boot.phase !== 'attached') refuse();
              proof.verifyPaths(guard);
              guard();
              engine.environment();
              guard();
              // No app callback after the final fixed observation. Tree,
              // marker and destination pin are checked against owned data.
              const env = readBootEnvironment(boot, guard);
              if (!sameBootEnvironment(env, expected)) refuse();
              guard();
              const { readCwd } = boot.observers;
              const cwd = readCwd();
              guard();
              if (cwd !== run.root) refuse();
              const finalEnv = readBootEnvironment(boot, guard);
              if (!sameBootEnvironment(finalEnv, expected)) refuse();
              guard();
              proof.verifyTree(finalEnv);
              guard();
              io.verifyDestination(pin);
              guard();
            } else {
              engine.verifyContext(admittedEnv, undefined, guard);
              guard();
              io.verifyDestination(pin);
              guard();
              engine.environment();
              guard();
            }
          } });
      }
    }
    registry.contexts.delete(run);
    registry.stores.delete(run);
    registry.controls.delete(run);
    engine.revoked?.();
  }
  function baseGate(): void {
    if (closed || !registry.contexts.has(run) || !engine.active()) throw denied();
  }
  function observation(): TrackPAuthorityObservation {
    try {
      baseGate();
      if (!attached) refuse();
      return readOwnerSlot(attached.slot);
    } catch {
      if (attached) revoke();
      throw denied();
    }
  }
  function gate(): void {
    baseGate();
    if (!attached) return;
    try {
      const observed = observation();
      if (effectLease === undefined ? !attached.authority.observe(observed) :
          !attached.authority.checkEffect(effectLease, observed)) refuse();
      baseGate();
    } catch { revoke(); throw denied(); }
  }
  function markCommitted(): void {
    gate();
    if (attached && !attached.authority.commit(effectLease, observation())) {
      revoke();
      throw denied();
    }
    // No checkEffect call after the lease advances to committed.
    baseGate();
  }
  function close(): void {
    // Deny immediately. A reentrant close or an already revoked context is
    // not a clean handoff; keep the root held, even after the call unwinds.
    let clean = !closed && !busy && registry.contexts.has(run) && engine.active() &&
      (!(engine.requireAttachment || boot) || !!attached);
    if (clean && attached) {
      const snap = attached.authority.snapshot();
      try {
        clean = snap.phase === 'open' && !snap.busy && !snap.abandonedLease && attached.authority.observe(observation());
      } catch { clean = false; }
    }
    revoke();
    if (clean) {
      if (attached) {
        const record = registry.closed.get(run)!;
        // Start the private bound only after synchronous revoke. No app or FS
        // adapter can be invoked while admission is still open.
        try {
          record.deadline = performance.now() + CLOSED_PROOF_MS;
          proveClosedPreferenceAuthority(run, record, record.deadline);
          record.state = 'pending';
        } catch { throw denied(); }
      } else engine.release();
    }
  }
  function validate(expected = committed, ownedTemp?: FilePin<I>, env = admittedEnv): void {
    gate();
    try {
      engine.environment();
      engine.verifyContext(env, ownedTemp, gate);
      gate();
      engine.environment();
      io.verifyDestination(expected);
      if (ownedTemp) io.verifyTemporary(ownedTemp);
      gate();
    } catch {
      revoke();
      throw denied();
    }
  }
  function readBootEnvironment(reservation: BootReservation, guard: () => void): NodeJS.ProcessEnv {
    guard();
    const { readEnv } = reservation.observers;
    const raw = readEnv();
    guard();
    const env = captureBootEnvironment(raw);
    if (localAppDataLexical(env) !== run.localAppData) refuse();
    guard();
    return env;
  }
  function bootProofGuard(reservation: BootReservation, phase: 'preparing' | 'prepared' | 'attaching', slot?: unknown) {
    return () => {
      baseGate();
      const now = performance.now();
      if (!Number.isFinite(now) || now >= reservation.deadline || !busy || boot !== reservation ||
          reservation.phase !== phase || attached || bootProjectionRoots.get(run.root) !== reservation.projection) refuse();
      const snap = reservation.authority.snapshot();
      if (snap.busy || snap.abandonedLease) refuse();
      if (phase === 'attaching') {
        if (snap.phase !== 'open' || snap.epoch !== 1 || !reservation.authority.observe(readOwnerSlot(slot))) refuse();
      } else if (snap.phase !== 'prepared' || snap.epoch !== 0) refuse();
      baseGate();
    };
  }
  /** Fixed, read-only preparation proof; no effect lease. */
  function proveBoot(reservation: BootReservation, phase: 'preparing' | 'prepared' | 'attaching',
    env = admittedEnv, slot?: unknown): void {
    const guard = bootProofGuard(reservation, phase, slot);
    try {
      guard();
      engine.environment();
      guard();
      engine.verifyContext(env, undefined, guard);
      guard();
      engine.environment();
      guard();
      io.verifyDestination(committed);
      guard();
      engine.environment();
      guard();
    } catch { revoke(); throw denied(); }
  }
  function revalidatePrepared(env: NodeJS.ProcessEnv): void {
    const reservation = boot!;
    if (busy || reservation.phase !== 'prepared') { revoke(); throw denied(); }
    busy = true;
    try { proveBoot(reservation, 'prepared', env); }
    finally { busy = false; }
  }
  function exclusive<T>(work: () => T): T {
    if (busy) throw denied();
    gate();
    busy = true;
    try { return work(); }
    catch { throw denied(); }
    finally { busy = false; }
  }
  function commit(bytes: Buffer, next: TrackPPreferenceSnapshot): TrackPPreferenceSnapshot {
    let fd: H | undefined, tempId: I | undefined;
    let written = 0, renameAttempted = false, uncertain = false;
    const closeDescriptor = (): void => {
      if (fd === undefined) return;
      const owned = fd;
      // Never close the same descriptor again after an ambiguous close error.
      fd = undefined;
      try { io.close(owned); }
      catch { uncertain = true; throw denied(); }
    };
    const tempPin = (): FilePin<I> | undefined => tempId === undefined ? undefined : { identity: tempId, bytes: bytes.subarray(0, written) };
    try {
      validate();
      io.prepare?.(bytes, next);
      gate();
      fd = io.open();
      tempId = io.identify(fd);
      io.verifyEmpty(tempId);
      gate();
      while (written < bytes.length) {
        const count = io.write(fd, bytes, written);
        if (!Number.isSafeInteger(count) || count <= 0 || count > bytes.length - written) refuse();
        written += count;
        gate();
      }
      io.sync(fd);
      closeDescriptor();
      const nextPin = tempPin()!;
      validate(committed, nextPin);
      gate();
      renameAttempted = true;
      io.rename();
      validate(nextPin);
      markCommitted();
      committed = nextPin;
      current = next;
      io.accepted?.();
      return current;
    } catch {
      try { closeDescriptor(); } catch { /* uncertain is set; preserve evidence */ }
      if (renameAttempted || uncertain || closed || !registry.contexts.has(run)) {
        revoke();
        throw denied();
      }
      try {
        // Pre-rename rollback only: compare the old destination and the exact
        // owned partial/complete temp bytes, then remove that entry alone.
        // An open-after-effect or write-after-effect fault with unproven bytes
        // cannot pass these checks. Never repair an unknown directory entry.
        const ownedTemp = tempPin();
        validate(committed, ownedTemp);
        if (ownedTemp) {
          gate();
          io.unlink();
          validate();
        }
      } catch { revoke(); }
      throw denied();
    }
  }

  function save(expectedRevision: number, preferences: unknown): TrackPPreferenceSnapshot {
    validate();
    if (!Number.isSafeInteger(expectedRevision) || Object.is(expectedRevision, -0) ||
        expectedRevision !== current.revision || current.revision === Number.MAX_SAFE_INTEGER) throw denied();
    const bytes = Buffer.from(encodeTrackPPreferences(binding, current.revision + 1, preferences));
    const next = decodeTrackPPreferences(bytes, binding);
    gate();
    return commit(bytes, next);
  }
  const store: TrackPPreferenceStore = Object.freeze({
    read: () => {
      if (attached || boot || engine.requireAttachment) throw denied();
      return exclusive(() => { validate(); return current; });
    },
    save: (expectedRevision: number, preferences: unknown) => {
      if (attached || boot || engine.requireAttachment) throw denied();
      return exclusive(() => save(expectedRevision, preferences));
    },
    close: engine.directClose ? () => { engine.directClose!(); revoke(); } : close
  });
  registry.controls.set(run, {
    prepareBoot(authority, observerInput) {
      try {
        // Reject foreign/forged/prebound controllers before proof callbacks.
        // Only the legacy registry is eligible, even though the private CAS
        // engine is shared with RI-4's disconnected native-shaped fixture.
        if (registry !== legacyPreferenceRegistry || !engine.legacyBootProof || closed || attached) refuse();
        baseGate();
        assertTrackPCommitAuthority(authority);
        if (authority.binding.run !== run || authority.binding.store !== store || authority.binding.runId !== run.id ||
            !RUN_ID.test(authority.binding.bootId) || authority.binding.bootId === run.id) refuse();
        if (boot) {
          if (boot.authority === authority && busy) revoke();
          refuse();
        }
        const snap = authority.snapshot();
        if (busy || snap.phase !== 'prepared' || snap.epoch !== 0 || snap.busy || snap.abandonedLease ||
            bootProjectionRoots.has(run.root)) refuse();
        const observers = captureBootObservers(observerInput);
        const deadline = performance.now() + BOOT_PREPARE_MS;
        if (!Number.isFinite(deadline)) refuse();
        const projection: BootProjectionReservation = Object.freeze({ runId: run.id, token: Object.freeze({}) });
        const reservation: BootReservation = { authority, projection, observers, deadline, phase: 'preparing' };
        boot = reservation;
        bootProjectionRoots.set(run.root, projection);
        bootProjectionHistory.add(run.root);
        busy = true;
        try {
          const guard = bootProofGuard(reservation, 'preparing');
          const initial = readBootEnvironment(reservation, guard);
          const temp = engine.legacyBootProof.temp;
          const expected = Object.freeze({ ...initial, TEMP: temp, TMP: temp, TMPDIR: temp });
          reservation.expectedPreparedEnv = expected;
          proveBoot(reservation, 'preparing');
          guard();
          reservation.phase = 'prepared';
          return expected;
        } catch {
          revoke();
          refuse();
        } finally { busy = false; }
      } catch { throw new AdmissionError('PREFERENCES'); }
    },
    assertBootMode(expected) {
      baseGate();
      if (typeof expected !== 'boolean' || expected !== !!boot) throw new AdmissionError('PREFERENCES');
    },
    attach(authority, slot) {
      if (boot && !attached) {
        // A foreign attempt cannot disrupt the exact reserved owner. Exact
        // transfer is allowed only after the genuine controller has bound
        // its one initial document. A proof failure permanently holds root.
        const reservation = boot;
        if (authority !== reservation.authority) throw new AdmissionError('PREFERENCES');
        if (busy) { revoke(); throw new AdmissionError('PREFERENCES'); }
        try {
          baseGate();
          const snap = reservation.authority.snapshot();
          if (snap.phase === 'prepared' && snap.epoch === 0 && reservation.phase === 'prepared') refuse();
          if (reservation.phase !== 'prepared' || snap.phase !== 'open' || snap.epoch !== 1 || snap.busy || snap.abandonedLease) {
            revoke(); refuse();
          }
          reservation.phase = 'attaching';
          busy = true;
          try {
            proveBoot(reservation, 'attaching', admittedEnv, slot);
            attached = Object.freeze({ authority: reservation.authority, slot });
            reservation.phase = 'attached';
          } finally { busy = false; }
          return;
        } catch { throw new AdmissionError('PREFERENCES'); }
      }
      if (closed || busy || attached || (engine.canAttach && !engine.canAttach())) throw new AdmissionError('PREFERENCES');
      try {
        baseGate();
        assertTrackPCommitAuthority(authority);
        if (authority.binding.run !== run || authority.binding.store !== store || authority.binding.runId !== run.id ||
            (engine.bootId !== undefined && authority.binding.bootId !== engine.bootId)) refuse();
        const snap = authority.snapshot();
        if (snap.phase !== 'open' || snap.epoch !== 1 || snap.busy || snap.abandonedLease) refuse();
        const observed = readOwnerSlot(slot);
        if (!authority.observe(observed)) {
          // A genuine exact controller has now observed owned drift. Do not
          // let a failed transfer fall back to unleased U2A operations.
          attached = Object.freeze({ authority, slot });
          revoke();
          refuse();
        }
        attached = Object.freeze({ authority, slot });
      } catch { throw new AdmissionError('PREFERENCES'); }
    },
    assertAttachment(authority, slot) {
      if (boot && !attached) throw new AdmissionError('PREFERENCES');
      if (attached ? attached.authority !== authority || attached.slot !== slot : authority !== undefined || slot !== undefined)
        throw new AdmissionError('PREFERENCES');
    },
    observation, closeOwned: close, revokeOwned: revoke,
    operate(lease, kind) {
      if (!attached) throw denied();
      const authority = attached.authority;
      return exclusive(() => {
        const request = authority.begin(lease, observation());
        if (!request) {
          if (authority.snapshot().phase === 'revoked') revoke();
          throw denied();
        }
        effectLease = lease;
        try {
          if (request.kind !== kind) throw denied();
          if (request.kind === 'read') {
            validate();
            markCommitted();
            return current;
          }
          return save(request.expectedRevision, request.preferences);
        } catch {
          // Once begin consumed the lease, even a stale CAS or a known
          // pre-rename failure is not a clean RI-1 acknowledgement.
          revoke();
          throw denied();
        } finally { effectLease = undefined; }
      });
    }
  });
  registry.contexts.set(run, env => {
    if (boot && !attached) revalidatePrepared(env);
    else exclusive(() => validate(committed, undefined, env));
  });
  registry.stores.set(run, store);
  return store;
}

export function admitTrackPConnected(input: TrackPConnectedInput, app: TrackPConnectedAppPaths): TrackPConnectedAdmission {
  return admit(input, app, false);
}

/** Explicit synthetic fixture entry only; the real build entry never calls it. */
export function admitTrackPConnectedPreferences(input: TrackPConnectedInput, app: TrackPConnectedAppPaths): TrackPPreferenceAdmission {
  if (process.versions.electron !== undefined) throw new AdmissionError('PLATFORM');
  return admit(input, app, true);
}

function admit(input: TrackPConnectedInput, app: TrackPConnectedAppPaths, preferenceMode: false): TrackPConnectedAdmission;
function admit(input: TrackPConnectedInput, app: TrackPConnectedAppPaths, preferenceMode: true): TrackPPreferenceAdmission;
function admit(input: TrackPConnectedInput, app: TrackPConnectedAppPaths, preferenceMode: boolean): TrackPConnectedAdmission | TrackPPreferenceAdmission {
  let stage: Stage = 'PLATFORM';
  let reservation: PreferenceReservation | undefined;
  let claimAttempted = false;
  try {
    // The disconnected native-shaped fixture has its own permanent in-process
    // ownership. Its adapter/root must never be routed into legacy admission.
    if (nativeMockApps.has(app)) refuse();
    if (process.versions.electron === undefined) legacyMockApps.add(app);
    if (input.packaged !== true || input.platform !== 'win32') refuse();
    stage = 'ENVIRONMENT';
    const admittedEnv = input.env;
    const localAppData = localAppDataLexical(admittedEnv);
    stage = 'ARGUMENTS';
    if (input.argv.length !== 3 || input.argv[0] !== '--gf-track-p-root' || input.argv[2] !== '--gf-connected') refuse();
    // Reject wrong lane/flags/root lexically before inspecting any requested
    // foreign run path. The approved parent comes from the deployment shape.
    stage = 'DEPLOYMENT';
    const resources = input.resources, executable = input.executable;
    const parent = deploymentParent(resources, executable);
    stage = 'RUN_ROOT';
    const root = canonicalLexical(input.argv[1]!);
    const id = path.basename(root);
    if (!RUN_ID.test(id) || path.dirname(root) !== parent) refuse();
    if (nativeMockRoots.has(root.toLowerCase()) || nativeMockRunIds.has(id)) refuse();
    if (process.versions.electron === undefined) {
      legacyMockRoots.add(root.toLowerCase());
      legacyMockRunIds.add(id);
    }
    if (preferenceMode) {
      stage = 'PREFERENCES';
      reservation = reservePreferenceRoot(root, app);
    }

    const dirs = runPaths(root);
    const markerPath = path.join(root, 'track-p-run.json');
    // LOCALAPPDATA is explicit input, directory metadata only; never enumerate
    // it or derive/read Chrome paths at this stage.
    const inspect = (phase?: 'CLAIM_TREE' | 'PRIMARY_TREE' | 'CONTEXT_TREE', ownedTemp?: FilePin) => {
      const snapshot: Snapshot = new Map();
      stage = phase ?? 'ENVIRONMENT';
      remember(snapshot, localAppData, 'directory');
      stage = phase ?? 'DEPLOYMENT';
      remember(snapshot, resources, 'directory');
      remember(snapshot, executable, 'file');
      remember(snapshot, path.join(resources, 'app.asar'), 'file');
      remember(snapshot, parent, 'directory');
      stage = phase ?? 'RUN_ROOT';
      const rootStat = remember(snapshot, root, 'directory');
      stage = phase ?? 'MARKER';
      const marker = readMarker(root, id, remember(snapshot, markerPath, 'file'), preferenceMode);
      stage = phase ?? 'LAYOUT';
      const preferenceStat = validateLayout(root, dirs, snapshot, preferenceMode, ownedTemp);
      return { snapshot, rootStat, preferenceStat, ...marker };
    };

    const initial = inspect();
    const baseRun: TrackPConnectedRun = {
      id, root, createdAt: initial.createdAt, ...dirs,
      resources, executable, localAppData,
      build: TRACK_P_CONNECTED_BUILD, lane: TRACK_P_CONNECTED_LANE, port: TRACK_P_CONNECTED_PORT,
      rootDevice: initial.rootStat.dev, rootInode: initial.rootStat.ino
    };
    const preferenceRun: TrackPPreferenceRun | undefined = preferenceMode
      ? Object.freeze({ ...baseRun, preferenceMode: 'synthetic-preferences-v1' as const })
      : undefined;
    const run = preferenceRun ?? Object.freeze(baseRun);
    const revalidate = (phase: 'CLAIM_TREE' | 'PRIMARY_TREE' | 'CONTEXT_TREE', ownedTemp?: FilePin) => {
      const observed = inspect(phase, ownedTemp);
      if (observed.createdAt !== run.createdAt || !sameSnapshot(initial.snapshot, observed.snapshot)) refuse();
      if (preferenceMode && (!observed.bytes.equals(initial.bytes) ||
          (phase !== 'CONTEXT_TREE' && (!initial.preferenceStat || !observed.preferenceStat ||
            !sameIdentity(identity(initial.preferenceStat), identity(observed.preferenceStat)) ||
            initial.preferenceStat.size !== observed.preferenceStat.size)))) refuse();
      return observed;
    };

    stage = 'CLAIM_READY';
    if (app.isReady()) refuse();
    stage = 'CLAIM_PATHS';
    app.setName('GemForge Track P Connected');
    for (const name of PATH_NAMES) {
      app.setPath(name, run[name]);
      if (app.getPath(name) !== run[name]) refuse();
    }
    // A later setter may have changed an earlier path.
    verifyPaths(app, run);
    revalidate('CLAIM_TREE');
    stage = 'CLAIM_READY';
    if (app.isReady()) refuse();
    stage = 'CLAIM_LOCK';
    claimAttempted = true;
    const claimed = app.requestSingleInstanceLock({ build: run.build, lane: run.lane, runId: run.id });
    if (claimed === false) {
      if (reservation) releasePreferenceRoot(reservation);
      return Object.freeze({ kind: 'secondary' });
    }
    if (claimed !== true) refuse();

    stage = 'PRIMARY_TREE';
    verifyPaths(app, run);
    const admitted = revalidate('PRIMARY_TREE');
    const verifyContextTree = (env: NodeJS.ProcessEnv, ownedTemp?: FilePin) => {
      if (preferenceMode && localAppDataLexical(env) !== localAppData) refuse();
      const observed = revalidate('CONTEXT_TREE', ownedTemp);
      // Bind the actual marker admitted after the primary claim, not merely
      // another object with the same decoded field values.
      if (observed.raw !== admitted.raw || (preferenceMode && !observed.bytes.equals(admitted.bytes))) refuse();
    };
    const verifyContext = (env: NodeJS.ProcessEnv, ownedTemp?: FilePin, guard?: () => void) => {
      let contextStage: Stage = 'CONTEXT_ENVIRONMENT';
      try {
        if (localAppDataLexical(env) !== localAppData) refuse();
        contextStage = 'CONTEXT_PATHS';
        verifyPaths(app, run, guard);
        contextStage = 'CONTEXT_TREE';
        verifyContextTree(env, ownedTemp);
      } catch {
        throw new AdmissionError(contextStage);
      }
    };
    if (preferenceRun) {
      stage = 'PREFERENCES';
      if (!reservation || !admitted.preferenceStat || !Buffer.from(admitted.raw, 'utf8').equals(admitted.bytes)) refuse();
      const file = path.join(run.userData, PREF_FILE);
      const binding: TrackPPreferenceBinding = Object.freeze({ runId: run.id, createdAt: run.createdAt,
        markerSha256: createHash('sha256').update(admitted.bytes).digest('hex') });
      const committed = readPreferenceFile(file, identity(admitted.preferenceStat));
      const current = decodeTrackPPreferences(committed.bytes, binding);
      // No trust or store handle is published until the post-read tree and
      // file are still the admitted ones.
      verifyContext(admittedEnv);
      verifyFilePin(file, committed);
      const store = createPreferenceStore(preferenceRun, admittedEnv, binding, committed, current, verifyContext,
        Object.freeze({ temp: run.temp, verifyPaths: (guard: () => void) => verifyPaths(app, run, guard),
          verifyTree: (env: NodeJS.ProcessEnv) => verifyContextTree(env) }), reservation);
      return Object.freeze({ kind: 'primary', run: preferenceRun, store });
    }
    trustedContexts.set(run, env => verifyContext(env));
    return Object.freeze({ kind: 'primary', run });
  } catch {
    // Before any lock attempt there is no primary ownership to preserve. Once
    // a claim is attempted, failure/ambiguity keeps the root held. A clean
    // restart requires a new mock adapter, never a second claim on the old one.
    if (reservation && !claimAttempted) {
      releasePreferenceRoot(reservation);
      preferenceApps.delete(reservation.app);
    }
    // Deliberately discard underlying errors/paths/marker/env values.
    throw new AdmissionError(stage);
  }
}

/* RI-4 disconnected native-shaped fixture. These adapters hold only invented
 * Windows metadata and fixed byte slots. Neither the descriptor, a layout
 * match, nor the private permit proves native custody or grants execution. */
declare const nativeFixtureBrand: unique symbol;
declare const nativePermitBrand: unique symbol;
export type TrackPNativeMockFixture = Readonly<{ [nativeFixtureBrand]: true }>;
export type TrackPNativeMockPermit = Readonly<{ [nativePermitBrand]: true }>;
export interface TrackPNativeMockRun extends PreferenceOwnerRun {
  readonly bootId: string;
  readonly role: 'primary' | 'restart';
  readonly variant: 'discovery' | 'runtime';
  readonly preferenceMode: 'native-shaped-fixture-v1';
}
export type TrackPNativeMockAdmission = { readonly kind: 'secondary' } |
  { readonly kind: 'primary' | 'restart'; readonly run: TrackPNativeMockRun; readonly store?: TrackPPreferenceStore };

type MockIdentity = Readonly<{ volume: string; fileId: string }>;
type MockRow = Readonly<{ path: string; kind: string; identity: MockIdentity; bytes: number;
  sha256: string | null; links: number | null; reparse: boolean }>;
type MockEvidence = Readonly<{ path: string; bootId: string; identity: MockIdentity; sha256: string; bytes: number }>;
type MockMetadata = Readonly<{ rows: readonly MockRow[]; deployment: readonly MockRow[] }>;
type MockLayout = Readonly<{
  variant: string; policyId: string; policySha256: string; runId: string; bootId: string; role: string;
  sequence: number; priorBootIds: readonly string[]; stage: TrackPNativeFixtureLayoutMatch['stage'];
  marker: unknown; preferences: TrackPNativePreferencePin | null; preferenceIdentity: MockIdentity | null;
  anchors: unknown; deploymentPins: { executable: { sha256: string; bytes: number }; archive: { sha256: string; bytes: number } };
  evidencePins: readonly MockEvidence[]; lockfile: MockIdentity | null; previousExit: unknown;
}>;
type MockPlan = Readonly<{ expected: MockLayout; metadata: MockMetadata }>;
type MockArtifactFiles = Readonly<{ exeBytes: number; asarBytes: number }>;
const mockAppKeys = ['isReady', 'setName', 'setPath', 'getPath', 'requestSingleInstanceLock'] as const;
const mockSlotKeys = ['artifactPin', 'descriptorBytes', 'argv', 'cwd', 'env', 'metadata', 'markerBytes', 'preferenceBytes',
  'temporary', 'fault'] as const;
const mockFaults = ['none', 'open-after', 'write-after', 'close-after', 'rename-after'] as const;
type MockAppKey = typeof mockAppKeys[number];
type MockSlotKey = typeof mockSlotKeys[number];
interface MockFixtureRecord {
  readonly app: object;
  readonly methods: Record<MockAppKey, (...args: unknown[]) => unknown>;
  readonly slot: object;
  used: boolean;
}
interface MockPermitRecord {
  readonly fixture: MockFixtureRecord;
  readonly descriptor: TrackPNativeBootDescriptor;
  readonly root: MockRoot;
  readonly prelaunch: MockPlan;
  readonly preclaim: MockPlan;
  readonly postclaim: MockPlan;
  readonly previousClosed?: MockPlan;
  readonly primaryAfterSecondary?: MockPlan;
  state: 'issued' | 'admitting' | 'used';
}
interface MockRoot {
  readonly descriptor: TrackPNativeBootDescriptor;
  readonly artifactFiles: MockArtifactFiles;
  phase: 'reserved' | 'active' | 'closing' | 'closed' | 'held';
  pending?: MockPermitRecord;
  owner?: MockContext;
  secondaryBoot?: string;
  closed?: MockPlan;
}
interface MockContext {
  readonly run: TrackPNativeMockRun;
  readonly root: MockRoot;
  readonly fixture: MockFixtureRecord;
  readonly descriptor: TrackPNativeBootDescriptor;
  readonly previousClosed?: MockPlan;
  current: MockPlan;
  store?: TrackPPreferenceStore;
  control?: PreferenceControl;
  authority?: TrackPCommitAuthority;
  ownerSlot?: unknown;
  pendingAck?: unknown;
  savePlan?: MockPlan;
  renamed: boolean;
  proofPlan?: MockPlan;
  closure: 'none' | 'begin' | 'pending' | 'finish' | 'closed' | 'held';
  deadline?: number;
  busy: boolean;
}
const nativeMockFixtures = new WeakMap<object, MockFixtureRecord>();
const nativeMockPermits = new WeakMap<object, MockPermitRecord>();
const nativeMockApps = new WeakSet<object>();
const nativeMockSlots = new WeakSet<object>();
const legacyMockApps = new WeakSet<object>();
const legacyMockRoots = new Set<string>();
const legacyMockRunIds = new Set<string>();
const nativeMockRoots = new Map<string, MockRoot>();
const nativeMockRunIds = new Set<string>();
const nativeMockBootIds = new Set<string>();
const nativeMockContexts = new WeakMap<object, MockContext>();
const nativePreferenceRegistry: PreferenceRegistry = {
  contexts: new WeakMap(), stores: new WeakMap(), controls: new WeakMap(), closed: new WeakMap()
};
const MOCK_PREF_PATH = 'runtime/userData/' + PREF_FILE;

function mockPlatform(): void {
  if (process.versions.electron !== undefined) throw new AdmissionError('PLATFORM');
}
function mockObject(value: unknown): object {
  if (typeof value !== 'object' || value === null || types.isProxy(value) || Array.isArray(value)) refuse();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) refuse();
  return value;
}
function mockFields<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> {
  const obj = mockObject(value);
  if (Reflect.ownKeys(obj).length !== keys.length) refuse();
  const out = Object.create(null) as Record<K, unknown>;
  for (const k of keys) {
    const d = Object.getOwnPropertyDescriptor(obj, k);
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) refuse();
    out[k] = d.value;
  }
  return out;
}
/** Bounded deep data capture before any adapter effect. No proxy/accessor,
 * arbitrary serializer, iterator or supplied callback. RI-3 checks exact schemas. */
function mockJson(value: unknown, budget = { nodes: 20000, chars: 4 * 1024 * 1024 }, depth = 0): unknown {
  if (--budget.nodes < 0 || depth > 16) refuse();
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) refuse();
    return value;
  }
  if (typeof value === 'string') {
    // RI-3 PATH consists of three independently bounded absolute paths.
    if (value.length > 16384 || (budget.chars -= value.length) < 0) refuse();
    return value;
  }
  if (typeof value !== 'object' || value === null || types.isProxy(value)) refuse();
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype || value.length > 512 ||
        Reflect.ownKeys(value).length !== value.length + 1) refuse();
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      const d = Object.getOwnPropertyDescriptor(value, String(i));
      if (!d?.enumerable || !Object.hasOwn(d, 'value')) refuse();
      out.push(mockJson(d.value, budget, depth + 1));
    }
    return Object.freeze(out);
  }
  const obj = mockObject(value), keys = Reflect.ownKeys(obj);
  if (keys.length > 64 || keys.some(k => typeof k !== 'string' || k.length > 128)) refuse();
  const out: Record<string, unknown> = Object.create(null);
  for (const key of (keys as string[]).sort()) {
    const d = Object.getOwnPropertyDescriptor(obj, key);
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) refuse();
    out[key] = mockJson(d.value, budget, depth + 1);
  }
  return Object.freeze(out);
}
function mockSame(a: unknown, b: unknown): boolean { return JSON.stringify(mockJson(a)) === JSON.stringify(mockJson(b)); }
function mockHash(bytes: Uint8Array): string { return createHash('sha256').update(bytes).digest('hex'); }
function mockBytes(value: unknown, limit: number, empty = false): Buffer {
  if (!ArrayBuffer.isView(value) || types.isProxy(value)) refuse();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Uint8Array.prototype && proto !== Buffer.prototype) refuse();
  const intrinsic = Object.getPrototypeOf(Uint8Array.prototype);
  const get = (key: PropertyKey): unknown => Object.getOwnPropertyDescriptor(intrinsic, key)!.get!.call(value);
  const length = get('byteLength');
  if (get(Symbol.toStringTag) !== 'Uint8Array' || typeof length !== 'number' || length < (empty ? 0 : 1) ||
      length > limit || !(get('buffer') instanceof ArrayBuffer) || Reflect.ownKeys(value).length !== length) refuse();
  return Buffer.from(new Uint8Array(value as Uint8Array));
}
function mockPlan(value: unknown, prior?: MockPlan): MockPlan {
  const captured = mockJson(value);
  const s = mockFields(captured, ['expected', 'metadata']);
  matchTrackPNativeFixtureLayout(s.expected, s.metadata, prior);
  return captured as MockPlan;
}
function mockMatch(plan: MockPlan, prior?: MockPlan): TrackPNativeFixtureLayoutMatch {
  return matchTrackPNativeFixtureLayout(plan.expected, plan.metadata, prior);
}
function mockTransition(a: MockPlan, b: MockPlan, prior?: MockPlan): TrackPNativeFixtureLayoutMatch {
  return assertTrackPNativeFixtureTransition(a.expected, a.metadata, b.expected, b.metadata, prior);
}
function crossBindMockPlan(plan: MockPlan, d: TrackPNativeBootDescriptor, files: MockArtifactFiles, initial: boolean): void {
  const e = plan.expected, a = d.artifactPin, bytes = encodeTrackPNativeBootDescriptor(d);
  if (e.variant !== a.variant || e.policyId !== a.policyId || e.policySha256 !== a.policySha256 ||
      e.runId !== d.runId || e.bootId !== d.bootId || e.role !== d.role || e.sequence !== d.sequence ||
      !mockSame(e.priorBootIds, d.priorBootIds) || !mockSame(e.marker, d.marker) ||
      !mockSame(e.previousExit, d.previousExit) || (initial && !mockSame(e.preferences, d.preferences)) ||
      e.deploymentPins.executable.sha256 !== a.exeSha256 || e.deploymentPins.archive.sha256 !== a.asarSha256 ||
      e.deploymentPins.executable.bytes !== files.exeBytes || e.deploymentPins.archive.bytes !== files.asarBytes) refuse();
  const descriptor = e.evidencePins.find(p => p.path === d.descriptorName);
  if (!descriptor || descriptor.bootId !== d.bootId || descriptor.bytes !== bytes.length || descriptor.sha256 !== mockHash(bytes)) refuse();
}
function readMockSlot(fixture: MockFixtureRecord): Record<MockSlotKey, unknown> {
  const slot = mockFields(fixture.slot, mockSlotKeys);
  if (!(mockFaults as readonly unknown[]).includes(slot.fault)) refuse();
  return slot;
}
function writeMockSlot(fixture: MockFixtureRecord, key: 'temporary' | 'preferenceBytes' | 'metadata', value: unknown): void {
  // No arbitrary path/key writer; these three fixed memory slots only.
  readMockSlot(fixture);
  const d = Object.getOwnPropertyDescriptor(fixture.slot, key);
  if (!d?.writable || !Object.hasOwn(d, 'value') || !Reflect.defineProperty(fixture.slot, key, { ...d, value })) refuse();
}
function mockMethods(fixture: MockFixtureRecord): void {
  const actual = mockFields(fixture.app, mockAppKeys);
  if (mockAppKeys.some(k => actual[k] !== fixture.methods[k])) refuse();
}
function callMockApp(fixture: MockFixtureRecord, key: MockAppKey, args: unknown[], guard: () => void): unknown {
  guard(); mockMethods(fixture);
  const result = Reflect.apply(fixture.methods[key], fixture.app, args);
  guard(); mockMethods(fixture);
  return result;
}
function mockPaths(fixture: MockFixtureRecord, d: TrackPNativeBootDescriptor, guard: () => void): void {
  for (const name of PATH_NAMES) if (callMockApp(fixture, 'getPath', [name], guard) !== d.paths[name]) refuse();
}
function mockTemp(fixture: MockFixtureRecord): FilePin<MockIdentity> | null {
  const value = readMockSlot(fixture).temporary;
  if (value === null) return null;
  const t = mockFields(value, ['identity', 'bytes']);
  return { identity: mockJson(t.identity) as MockIdentity, bytes: mockBytes(t.bytes, PREF_MAX_BYTES, true) };
}
function checkMockTemp(fixture: MockFixtureRecord, expected?: FilePin<MockIdentity>): void {
  const slot = readMockSlot(fixture);
  if (!expected) { if (slot.temporary !== null) refuse(); return; }
  const actual = mockTemp(fixture);
  if (!actual || !mockSame(actual.identity, expected.identity) || !actual.bytes.equals(expected.bytes)) refuse();
}
function observeMock(fixture: MockFixtureRecord, d: TrackPNativeBootDescriptor, plan: MockPlan,
  prior: MockPlan | undefined, guard: () => void, ownedTemp?: FilePin<MockIdentity>): void {
  guard(); mockMethods(fixture);
  const observed = readMockSlot(fixture);
  validateTrackPNativeArtifactPin(observed.artifactPin, d.artifactPin);
  decodeTrackPNativeBootDescriptor(observed.descriptorBytes, d);
  if (!mockSame(observed.argv, d.argv) || observed.cwd !== d.cwd || !mockSame(observed.env, d.env)) refuse();
  const actual = matchTrackPNativeFixtureLayout(plan.expected, observed.metadata, prior);
  if (actual.layoutSha256 !== mockMatch(plan, prior).layoutSha256) refuse();
  const marker = mockBytes(observed.markerBytes, 8192);
  if (marker.length !== d.marker.byteLength || mockHash(marker) !== d.marker.sha256 ||
      markerCreatedAt(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(marker), d.paths.root, d.runId) !== d.marker.createdAt) refuse();
  if (d.artifactPin.variant === 'discovery' && observed.preferenceBytes !== null) refuse();
  // In particular the secondary runtime-shaped branch never inspects or
  // decodes the preference byte slot; digest metadata is independently pinned.
  checkMockTemp(fixture, ownedTemp);
  guard();
}
function readMockPreference(fixture: MockFixtureRecord, plan: MockPlan): FilePin<MockIdentity> {
  const { preferences, preferenceIdentity } = plan.expected;
  if (!preferences || !preferenceIdentity) refuse();
  const bytes = mockBytes(readMockSlot(fixture).preferenceBytes, PREF_MAX_BYTES);
  if (bytes.length !== preferences.bytes || mockHash(bytes) !== preferences.sha256) refuse();
  return { identity: preferenceIdentity, bytes };
}
function sameMockPin(a: FilePin<MockIdentity>, b: FilePin<MockIdentity>): boolean {
  return mockSame(a.identity, b.identity) && a.bytes.equals(b.bytes);
}
function exactMockFixture(value: unknown): MockFixtureRecord {
  const record = typeof value === 'object' && value !== null ? nativeMockFixtures.get(value) : undefined;
  if (!record) refuse();
  return record;
}
function sameMockRun(root: MockRoot, d: TrackPNativeBootDescriptor, files: MockArtifactFiles): void {
  const a = root.descriptor;
  if (a.runId !== d.runId || !mockSame(a.artifactPin, d.artifactPin) || !mockSame(root.artifactFiles, files) ||
      !mockSame(a.paths, d.paths) || !mockSame(a.env, d.env) || !mockSame(a.marker, d.marker) ||
      !mockSame(a.argv, d.argv) || a.cwd !== d.cwd) refuse();
}
function markMockHeld(root: MockRoot): void {
  root.phase = 'held';
  if (root.pending) root.pending.state = 'used';
  root.pending = undefined;
  if (root.owner) {
    root.owner.closure = 'held';
    const closed = nativePreferenceRegistry.closed.get(root.owner.run);
    if (closed && closed.state !== 'finished') {
      closed.state = 'held'; closed.disqualified = true; closed.proofToken = undefined;
    }
  }
}
function holdMockRoot(root: MockRoot): void {
  markMockHeld(root);
  root.owner?.control?.revokeOwned();
}
function activeMock(c: MockContext): boolean {
  return c.root.owner === c && c.root.phase === 'active' && c.root.pending === undefined &&
    (c.closure === 'none' || c.closure === 'begin');
}
function guardActiveMock(c: MockContext): void { if (!activeMock(c)) refuse(); }
function checkMockIdle(c: MockContext): void {
  if (c.busy || c.pendingAck !== undefined) refuse();
  if (c.authority) {
    const snap = c.authority.snapshot();
    if (snap.busy && snap.phase === 'open') refuse();
    try {
      if (snap.phase !== 'open' || snap.abandonedLease || !c.authority.observe(readOwnerSlot(c.ownerSlot))) refuse();
    } catch { holdMockRoot(c.root); refuse(); }
  }
}
function verifyPriorMockClosed(root: MockRoot, prior: MockPlan, guard: () => void): void {
  const owner = root.owner;
  if (!owner || owner.closure !== 'closed' || owner.descriptor.role !== 'primary' || root.closed !== prior) refuse();
  // A retained structural proof is not a license to accept a silently changed
  // prior fixture slot. No app callbacks or actual filesystem operations here.
  observeMock(owner.fixture, owner.descriptor, prior, undefined, guard);
  if (prior.expected.preferences) readMockPreference(owner.fixture, prior);
  guard();
}

/** Main/test-only registration; no app methods are invoked here. Actual
 * Electron is refused before even examining caller data. */
export function createTrackPNativeMockFixture(app: unknown, observationSlot: unknown): TrackPNativeMockFixture {
  mockPlatform();
  try {
    const object = mockObject(app), slot = mockObject(observationSlot);
    if (nativeMockApps.has(object) || legacyMockApps.has(object) || preferenceApps.has(object as TrackPConnectedAppPaths) ||
        nativeMockSlots.has(slot)) refuse();
    const methods = mockFields(object, mockAppKeys);
    for (const k of mockAppKeys) if (typeof methods[k] !== 'function' || types.isProxy(methods[k])) refuse();
    mockFields(slot, mockSlotKeys);
    for (const key of ['temporary', 'preferenceBytes', 'metadata'] as const)
      if (!Object.getOwnPropertyDescriptor(slot, key)?.writable) refuse();
    const fixture = Object.freeze({}) as TrackPNativeMockFixture;
    nativeMockFixtures.set(fixture, { app: object, methods: methods as MockFixtureRecord['methods'], slot, used: false });
    nativeMockApps.add(object); nativeMockSlots.add(slot);
    return fixture;
  } catch { throw new AdmissionError('ADMISSION'); }
}

/** All planned records are captured independently of the fixture observation
 * slot. A planned snapshot is data, not an observation or permit. */
export function createTrackPNativeMockPermit(fixture: unknown, expected: unknown): TrackPNativeMockPermit {
  mockPlatform();
  try {
    const f = exactMockFixture(fixture);
    if (f.used) refuse();
    const p = mockFields(expected, ['artifactPin', 'artifactFiles', 'descriptor', 'prelaunch', 'preclaim', 'postclaim',
      'previousClosed', 'primaryAfterSecondary']);
    const artifact = validateTrackPNativeArtifactPin(p.artifactPin, p.artifactPin);
    const d = validateTrackPNativeBootDescriptor(p.descriptor, p.descriptor);
    validateTrackPNativeArtifactPin(d.artifactPin, artifact);
    const sizes = mockFields(p.artifactFiles, ['exeBytes', 'asarBytes']);
    const size = (v: unknown): number => {
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0 || v > 8 * 1024 ** 3) refuse();
      return v;
    };
    const files = Object.freeze({ exeBytes: size(sizes.exeBytes), asarBytes: size(sizes.asarBytes) });
    if (files.exeBytes > artifact.totalBytes - files.asarBytes) refuse();
    const proposedPrior = d.role === 'restart' ? mockPlan(p.previousClosed) : undefined;
    if (d.role !== 'restart' && p.previousClosed !== null) refuse();
    const key = d.paths.root.toLowerCase();
    let root = nativeMockRoots.get(key);
    if (legacyMockRoots.has(key) || legacyMockRunIds.has(d.runId) || preferenceRoots.has(d.paths.root) ||
        nativeMockBootIds.has(d.bootId) || nativeMockRunIds.has(d.bootId) || nativeMockBootIds.has(d.runId)) refuse();
    let prior: MockPlan | undefined;
    if (d.role === 'primary') {
      if (root || nativeMockRunIds.has(d.runId)) refuse();
      root = { descriptor: d, artifactFiles: files, phase: 'reserved' };
    } else {
      if (!root || root.pending || root.phase === 'held') refuse();
      sameMockRun(root, d, files);
      if (d.role === 'secondary') {
        if (root.phase !== 'active' || root.secondaryBoot || !root.owner || root.owner.descriptor.role !== 'primary' ||
            root.owner.current.expected.stage !== 'live' || d.priorBootIds[0] !== root.owner.descriptor.bootId) refuse();
      } else {
        if (root.phase !== 'closed' || !root.closed || !root.secondaryBoot || root.owner?.descriptor.role !== 'primary' ||
            d.priorBootIds[1] !== root.secondaryBoot || !proposedPrior ||
            mockMatch(proposedPrior).layoutSha256 !== mockMatch(root.closed).layoutSha256) refuse();
        prior = root.closed;
      }
    }
    const prelaunch = mockPlan(p.prelaunch, prior), preclaim = mockPlan(p.preclaim, prior), postclaim = mockPlan(p.postclaim, prior);
    for (const [plan, stage] of [[prelaunch, 'prelaunch'], [preclaim, 'preclaim'], [postclaim, 'postclaim']] as const) {
      if (plan.expected.stage !== stage) refuse();
      crossBindMockPlan(plan, d, files, true);
    }
    mockTransition(prelaunch, preclaim, prior); mockTransition(preclaim, postclaim, prior);
    let returned: MockPlan | undefined;
    if (d.role === 'secondary') {
      const owner = root.owner!;
      returned = mockPlan(p.primaryAfterSecondary);
      crossBindMockPlan(returned, owner.descriptor, files, false);
      mockTransition(owner.current, prelaunch);
      mockTransition(postclaim, returned);
      checkMockIdle(owner);
    } else if (p.primaryAfterSecondary !== null) refuse();
    if (prior) mockTransition(prior, prelaunch);
    // One in-process reservation, including held/closed history. No matching
    // caller-provided closed snapshot can manufacture a restart or secondary.
    const permit = Object.freeze({}) as TrackPNativeMockPermit;
    const record: MockPermitRecord = { fixture: f, descriptor: d, root, prelaunch, preclaim, postclaim,
      previousClosed: prior, primaryAfterSecondary: returned, state: 'issued' };
    f.used = true; root.pending = record;
    nativeMockRoots.set(key, root); nativeMockRunIds.add(d.runId); nativeMockBootIds.add(d.bootId);
    nativeMockPermits.set(permit, record);
    return permit;
  } catch { throw new AdmissionError('ADMISSION'); }
}

export function admitTrackPNativeMock(permit: unknown, fixture: unknown, app: unknown): TrackPNativeMockAdmission {
  mockPlatform();
  const p = typeof permit === 'object' && permit !== null ? nativeMockPermits.get(permit) : undefined;
  const f = typeof fixture === 'object' && fixture !== null ? nativeMockFixtures.get(fixture) : undefined;
  if (!p || !f || p.fixture !== f || f.app !== app) throw new AdmissionError('ADMISSION');
  const { root, descriptor: d, previousClosed: prior } = p;
  if (p.state === 'admitting' && root.pending === p) {
    holdMockRoot(root); throw new AdmissionError('ADMISSION');
  }
  if (p.state !== 'issued' || root.pending !== p || root.phase === 'held') throw new AdmissionError('ADMISSION');
  p.state = 'admitting';
  const guard = () => { if (p.state !== 'admitting' || root.pending !== p || root.phase === 'held') refuse(); };
  let stage: Stage = 'CLAIM_TREE';
  try {
    const secondaryOwner = d.role === 'secondary' ? root.owner : undefined;
    if (secondaryOwner) {
      checkMockIdle(secondaryOwner);
      observeMock(secondaryOwner.fixture, secondaryOwner.descriptor, secondaryOwner.current, undefined, guard);
    }
    if (prior) verifyPriorMockClosed(root, prior, guard);
    observeMock(f, d, p.preclaim, prior, guard);
    stage = 'CLAIM_READY';
    if (callMockApp(f, 'isReady', [], guard) !== false) refuse();
    stage = 'CLAIM_PATHS';
    callMockApp(f, 'setName', ['GemForge Track P Connected'], guard);
    for (const name of PATH_NAMES) {
      callMockApp(f, 'setPath', [name, d.paths[name]], guard);
      if (callMockApp(f, 'getPath', [name], guard) !== d.paths[name]) refuse();
    }
    stage = 'CLAIM_READY';
    if (callMockApp(f, 'isReady', [], guard) !== false) refuse();
    mockPaths(f, d, guard);
    stage = 'CLAIM_TREE';
    observeMock(f, d, p.preclaim, prior, guard);
    if (secondaryOwner) {
      checkMockIdle(secondaryOwner);
      observeMock(secondaryOwner.fixture, secondaryOwner.descriptor, secondaryOwner.current, undefined, guard);
    }
    if (prior) verifyPriorMockClosed(root, prior, guard);
    stage = 'CLAIM_LOCK';
    const claimed = callMockApp(f, 'requestSingleInstanceLock', [{ build: d.artifactPin.build,
      lane: d.artifactPin.lane, runId: d.runId, bootId: d.bootId, role: d.role }], guard);
    if (claimed !== (d.role !== 'secondary')) refuse();
    stage = 'PRIMARY_TREE';
    if (callMockApp(f, 'isReady', [], guard) !== false) refuse();
    mockPaths(f, d, guard);
    observeMock(f, d, p.postclaim, prior, guard);
    if (prior) verifyPriorMockClosed(root, prior, guard);
    if (d.role === 'secondary') {
      const owner = root.owner!, returned = p.primaryAfterSecondary!;
      // Confirm the exact shared logical metadata after false claim. Never
      // decode either boot's preference payload or create a secondary store.
      if (root.phase !== 'active' || owner.busy || owner.pendingAck !== undefined) refuse();
      if (owner.authority) {
        const snap = owner.authority.snapshot();
        if (snap.phase !== 'open' || snap.busy || snap.abandonedLease ||
            !owner.authority.observe(readOwnerSlot(owner.ownerSlot))) refuse();
      }
      observeMock(owner.fixture, owner.descriptor, returned, undefined, guard);
      owner.current = returned; root.secondaryBoot = d.bootId;
      p.state = 'used'; root.pending = undefined;
      return Object.freeze({ kind: 'secondary' });
    }
    const binding: TrackPPreferenceBinding = Object.freeze({ runId: d.runId, createdAt: d.marker.createdAt, markerSha256: d.marker.sha256 });
    let initialPin: FilePin<MockIdentity> | undefined, snapshot: TrackPPreferenceSnapshot | undefined;
    if (d.artifactPin.variant === 'runtime') {
      stage = 'PREFERENCES';
      initialPin = readMockPreference(f, p.postclaim);
      snapshot = decodeTrackPPreferences(initialPin.bytes, binding);
      if (snapshot.revision !== d.preferences?.revision) refuse();
      mockPaths(f, d, guard);
      observeMock(f, d, p.postclaim, prior, guard);
      if (!sameMockPin(initialPin, readMockPreference(f, p.postclaim))) refuse();
    }
    if (prior) verifyPriorMockClosed(root, prior, guard);
    guard();
    const run: TrackPNativeMockRun = Object.freeze({ id: d.runId, bootId: d.bootId, role: d.role,
      variant: d.artifactPin.variant, root: d.paths.root, userData: d.paths.userData, localAppData: d.paths.localAppData,
      preferenceMode: 'native-shaped-fixture-v1' });
    const context: MockContext = { run, root, fixture: f, descriptor: d, previousClosed: prior,
      current: p.postclaim, renamed: false, closure: 'none', busy: false };
    root.owner = context; root.phase = 'active'; root.pending = undefined; p.state = 'used';
    nativeMockContexts.set(run, context);
    if (initialPin && snapshot) {
      context.store = createMockPreferenceEngine(context, binding, initialPin, snapshot);
      context.control = nativePreferenceRegistry.controls.get(run)!;
      return Object.freeze({ kind: d.role, run, store: context.store });
    }
    return Object.freeze({ kind: d.role, run });
  } catch {
    p.state = 'used'; holdMockRoot(root);
    throw new AdmissionError(stage);
  }
}

function exactMockContext(run: unknown): MockContext {
  mockPlatform();
  const c = typeof run === 'object' && run !== null ? nativeMockContexts.get(run) : undefined;
  if (!c || c.root.owner !== c) throw new AdmissionError('CONTEXT');
  return c;
}
function exactMockStore(run: unknown, store: unknown): MockContext {
  const c = exactMockContext(run);
  if (!c.store || c.store !== store || !c.control) throw new AdmissionError('PREFERENCES');
  return c;
}
function enterMock(c: MockContext, closing = false): void {
  if (c.busy || c.root.pending?.state === 'admitting') { holdMockRoot(c.root); throw new AdmissionError('CONTEXT'); }
  if (closing ? c.root.phase !== 'closing' || c.closure !== 'pending' : !activeMock(c))
    throw new AdmissionError('CONTEXT');
  c.busy = true;
}
function targetMockPlan(c: MockContext): MockPlan { return c.proofPlan ?? (c.renamed ? c.savePlan! : c.current); }
function verifyMockContext(c: MockContext, plan: MockPlan, guard: () => void, temp?: FilePin<MockIdentity>): void {
  observeMock(c.fixture, c.descriptor, plan, c.previousClosed, guard, temp);
  mockPaths(c.fixture, c.descriptor, guard);
  observeMock(c.fixture, c.descriptor, plan, c.previousClosed, guard, temp);
}
function verifyMockKnownPayload(c: MockContext, plan: MockPlan): void {
  if (plan.expected.preferences) {
    const pin = readMockPreference(c.fixture, plan);
    const binding = { runId: c.run.id, createdAt: c.descriptor.marker.createdAt, markerSha256: c.descriptor.marker.sha256 };
    if (decodeTrackPPreferences(pin.bytes, binding).revision !== plan.expected.preferences.revision) refuse();
  }
}
function nextMockPlan(c: MockContext, input: unknown, stage: TrackPNativeFixtureLayoutMatch['stage']): MockPlan {
  const next = mockPlan(input, c.previousClosed);
  if (next.expected.stage !== stage) refuse();
  crossBindMockPlan(next, c.descriptor, c.root.artifactFiles, false);
  mockTransition(c.current, next, c.previousClosed);
  return next;
}
function createMockPreferenceEngine(c: MockContext, binding: TrackPPreferenceBinding,
  initialPin: FilePin<MockIdentity>, snapshot: TrackPPreferenceSnapshot): TrackPPreferenceStore {
  const f = c.fixture;
  let handle: object | undefined;
  function checkedHandle(value: object): void { if (handle !== value) refuse(); }
  function tempPin(): FilePin<MockIdentity> { const pin = mockTemp(f); if (!pin) refuse(); return pin; }
  function putTemp(pin: FilePin<MockIdentity>): void { writeMockSlot(f, 'temporary', { identity: pin.identity, bytes: Buffer.from(pin.bytes) }); }
  function fault(name: string): void { if (readMockSlot(f).fault === name) refuse(); }
  const io: PreferenceIo<MockIdentity, object> = {
    verifyDestination(pin) { if (!sameMockPin(readMockPreference(f, targetMockPlan(c)), pin)) refuse(); },
    verifyTemporary(pin) { checkMockTemp(f, pin); },
    prepare(bytes, next) {
      const plan = c.savePlan;
      if (!plan || c.current.expected.stage !== 'live' || !plan.expected.preferences || !plan.expected.preferenceIdentity ||
          !mockSame(plan.expected.preferences, { revision: next.revision, sha256: mockHash(bytes), bytes: bytes.length })) refuse();
      mockTransition(c.current, plan, c.previousClosed);
    },
    open() {
      if (handle || readMockSlot(f).temporary !== null || !c.savePlan?.expected.preferenceIdentity) refuse();
      const token = Object.freeze({});
      putTemp({ identity: c.savePlan.expected.preferenceIdentity, bytes: Buffer.alloc(0) });
      // An after-effect failure leaves the unproven temp untouched.
      fault('open-after');
      handle = token;
      return token;
    },
    identify(value) { checkedHandle(value); return tempPin().identity; },
    verifyEmpty(id) { checkMockTemp(f, { identity: id, bytes: Buffer.alloc(0) }); },
    write(value, bytes, written) {
      checkedHandle(value);
      const old = tempPin();
      if (old.bytes.length !== written || !old.bytes.equals(bytes.subarray(0, written))) refuse();
      putTemp({ identity: old.identity, bytes });
      fault('write-after');
      return bytes.length - written;
    },
    sync(value) { checkedHandle(value); },
    close(value) { checkedHandle(value); handle = undefined; fault('close-after'); },
    rename() {
      const plan = c.savePlan;
      if (handle || !plan?.expected.preferenceIdentity || !plan.expected.preferences) refuse();
      const temp = tempPin(), pref = plan.expected.preferences;
      if (!mockSame(temp.identity, plan.expected.preferenceIdentity) || temp.bytes.length !== pref.bytes ||
          mockHash(temp.bytes) !== pref.sha256) refuse();
      // Only replace the exact known preference row. No resetting the rest of
      // the observed layout, no mutation of marker/evidence/lock/canary slots.
      const metadata = mockJson(readMockSlot(f).metadata) as MockMetadata;
      matchTrackPNativeFixtureLayout(c.current.expected, metadata, c.previousClosed);
      const nextRow = plan.metadata.rows.find(row => row.path === MOCK_PREF_PATH);
      if (!nextRow) refuse();
      const updated = { rows: metadata.rows.map(row => row.path === MOCK_PREF_PATH ? nextRow : row), deployment: metadata.deployment };
      matchTrackPNativeFixtureLayout(plan.expected, updated, c.previousClosed);
      writeMockSlot(f, 'preferenceBytes', Buffer.from(temp.bytes));
      writeMockSlot(f, 'metadata', updated);
      writeMockSlot(f, 'temporary', null);
      c.renamed = true;
      fault('rename-after');
    },
    unlink() { writeMockSlot(f, 'temporary', null); },
    accepted() { c.current = c.savePlan!; c.renamed = false; }
  };
  return createPreferenceEngine(c.run, Object.freeze({}), binding, initialPin, snapshot, {
    registry: nativePreferenceRegistry, io,
    active: () => activeMock(c),
    owns: () => c.root.owner === c && c.root.phase === 'closing' && (c.closure === 'begin' || c.closure === 'finish'),
    release() { /* retain root history; only finish publishes the closed plan */ },
    environment() { /* exact env checked by the fixed observation below */ },
    verifyContext(_env, temp, guard = () => guardActiveMock(c)) { verifyMockContext(c, targetMockPlan(c), guard, temp); },
    requireAttachment: true, bootId: c.run.bootId, canAttach: () => c.current.expected.stage === 'live',
    revoked() {
      if (c.closure === 'begin' && c.root.owner === c && c.root.phase === 'active') c.root.phase = 'closing';
      else if (c.root.owner === c && c.closure !== 'closed') markMockHeld(c.root);
    },
    directClose() { if (c.root.owner === c && c.closure !== 'closed') markMockHeld(c.root); }
  });
}

/** Structural stage progression only; no window/readiness or native receipt. */
export function advanceTrackPNativeMockStage(run: unknown, expected: unknown): TrackPNativeFixtureLayoutMatch {
  const c = exactMockContext(run); enterMock(c);
  try {
    const stage = c.current.expected.stage;
    const nextStage = stage === 'postclaim' ? 'pre-window' : stage === 'pre-window' ? 'committed-document' :
      stage === 'committed-document' ? 'live' : undefined;
    if (!nextStage) refuse();
    const next = nextMockPlan(c, expected, nextStage);
    verifyMockContext(c, next, () => guardActiveMock(c));
    verifyMockKnownPayload(c, next);
    guardActiveMock(c); c.current = next;
    return mockMatch(next, c.previousClosed);
  } catch { holdMockRoot(c.root); throw new AdmissionError('CONTEXT'); }
  finally { c.busy = false; }
}
export function attachTrackPNativeMockPreferenceAuthority(run: unknown, store: unknown, authority: unknown, slot: unknown): void {
  const c = exactMockStore(run, store); enterMock(c);
  try {
    c.control!.attach(authority, slot);
    assertTrackPCommitAuthority(authority);
    c.authority = authority; c.ownerSlot = slot;
    try {
      const guard = () => { guardActiveMock(c); if (!authority.observe(readOwnerSlot(slot))) refuse(); };
      verifyMockContext(c, c.current, guard);
      verifyMockKnownPayload(c, c.current);
      guard();
    } catch { holdMockRoot(c.root); throw new AdmissionError('PREFERENCES'); }
  } finally { c.busy = false; }
}
function operateMockPreferences(run: unknown, store: unknown, lease: unknown, kind: 'read' | 'save', expected?: unknown): TrackPPreferenceSnapshot {
  const c = exactMockStore(run, store); enterMock(c);
  try {
    if (c.pendingAck !== undefined || !c.authority) refuse();
    if (kind === 'save') c.savePlan = nextMockPlan(c, expected, 'live');
    const result = c.control!.operate(lease, kind);
    guardActiveMock(c); c.pendingAck = lease;
    return result;
  } catch { throw new AdmissionError('PREFERENCE_TRANSACTION'); }
  finally { c.savePlan = undefined; c.busy = false; }
}
export function readTrackPNativeMockAuthorizedPreferences(run: unknown, store: unknown, lease: unknown): TrackPPreferenceSnapshot {
  return operateMockPreferences(run, store, lease, 'read');
}
export function saveTrackPNativeMockAuthorizedPreferences(run: unknown, store: unknown, lease: unknown, expected: unknown): TrackPPreferenceSnapshot {
  return operateMockPreferences(run, store, lease, 'save', expected);
}
export function acknowledgeTrackPNativeMockOperation(run: unknown, store: unknown, lease: unknown): void {
  const c = exactMockStore(run, store);
  if (c.pendingAck === undefined || c.pendingAck !== lease || !c.authority) throw new AdmissionError('PREFERENCES');
  enterMock(c);
  try {
    const guard = () => { guardActiveMock(c); if (c.pendingAck !== lease || !c.authority!.observe(readOwnerSlot(c.ownerSlot))) refuse(); };
    guard(); verifyMockContext(c, c.current, guard); verifyMockKnownPayload(c, c.current); guard();
    if (!c.authority.acknowledge(lease, readOwnerSlot(c.ownerSlot)) || !c.authority.release(lease)) refuse();
    c.pendingAck = undefined;
  } catch { holdMockRoot(c.root); throw new AdmissionError('PREFERENCE_TRANSACTION'); }
  finally { c.busy = false; }
}
function discoveryCloseProof(c: MockContext, plan: MockPlan): void {
  const guard = () => {
    const now = performance.now();
    if (c.root.owner !== c || c.root.phase !== 'closing' || !c.busy ||
        (c.closure !== 'begin' && c.closure !== 'finish') || c.deadline === undefined ||
        !Number.isFinite(now) || now >= c.deadline) refuse();
  };
  guard(); verifyMockContext(c, plan, guard); guard();
}
/** Exact main-owned synthetic close notification. Admission is synchronously
 * revoked before callbacks; the second proof requires a distinct completion. */
export function beginTrackPNativeMockClose(run: unknown, expected: unknown): void {
  const c = exactMockContext(run);
  if (c.busy || c.root.pending) { holdMockRoot(c.root); throw new AdmissionError('PREFERENCES'); }
  enterMock(c);
  try {
    if (c.pendingAck !== undefined || c.current.expected.stage !== 'live') refuse();
    if (c.store && (!c.authority || c.authority.snapshot().busy || c.authority.snapshot().abandonedLease)) refuse();
    const plan = nextMockPlan(c, expected, 'closing');
    c.proofPlan = plan; c.closure = 'begin';
    if (c.store) {
      c.control!.closeOwned();
      if (nativePreferenceRegistry.closed.get(c.run)?.state !== 'pending' || c.root.phase !== 'closing') refuse();
    } else {
      c.root.phase = 'closing';
      c.deadline = performance.now() + CLOSED_PROOF_MS;
      if (!Number.isFinite(c.deadline)) refuse();
      discoveryCloseProof(c, plan);
    }
    c.current = plan; c.closure = 'pending';
  } catch { holdMockRoot(c.root); throw new AdmissionError('PREFERENCES'); }
  finally { c.proofPlan = undefined; c.busy = false; }
}
export function finishTrackPNativeMockClose(run: unknown, expected: unknown): void {
  const c = exactMockContext(run); enterMock(c, true);
  c.closure = 'finish';
  try {
    const plan = nextMockPlan(c, expected, 'closed');
    c.proofPlan = plan;
    if (c.store) {
      const record = nativePreferenceRegistry.closed.get(c.run);
      if (!record || record.store !== c.store || record.authority !== c.authority || record.slot !== c.ownerSlot) refuse();
      finishPreferenceClose(c.run, record);
      if (record.state !== 'finished' || c.root.phase !== 'closing' || c.closure !== 'finish') refuse();
    } else discoveryCloseProof(c, plan);
    c.current = plan; c.closure = 'closed'; c.root.closed = plan; c.root.phase = 'closed';
  } catch { holdMockRoot(c.root); throw new AdmissionError('PREFERENCES'); }
  finally { c.proofPlan = undefined; c.busy = false; }
}
export function holdTrackPNativeMockClose(run: unknown): void {
  const c = exactMockContext(run);
  if (c.closure === 'closed') throw new AdmissionError('PREFERENCES');
  holdMockRoot(c.root);
}

