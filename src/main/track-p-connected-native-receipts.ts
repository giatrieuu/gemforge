/** RI-6 canonical receipt data and explicit test-owned directory writer.
 * These records are mock app observations, not process/launcher custody,
 * a native permit, proof of pixels, or crash-atomic publication. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { TRACK_P_CONNECTED_BUILD, TRACK_P_CONNECTED_LANE } from './track-p-connected-policy.js';
import { getTrackPNativeFixturePolicy, trackPNativeReceiptName } from './track-p-connected-native-layout.js';
import { validateTrackPNativeArtifactPin, type TrackPNativeArtifactPin,
  type TrackPNativePreferencePin, type TrackPNativeVariant } from './track-p-connected-native-manifest.js';

const REFUSED = 'TRACK_P_NATIVE_RECEIPT_REFUSED';
const HOLD = 'TRACK_P_NATIVE_RECEIPT_HOLD';
export const TRACK_P_NATIVE_RECEIPT_MAX_BYTES = 64 * 1024;
export type TrackPNativeReceiptKind = 'startup' | 'shutdown';
export type TrackPNativeReceiptRole = 'primary' | 'restart';
const PATH_KEYS = ['userData', 'sessionData', 'logs', 'crashDumps', 'temp', 'localAppData'] as const;
const LOCK_KEYS = ['projectLock', 'secretsShield', 'readOnly'] as const;
const CAP_KEYS = ['pairing', 'modelModeObservation', 'send', 'draftSubmission', 'queue', 'replay',
  'toolDispatch', 'workers', 'osFallback', 'goal', 'automation', 'provider', 'plugins', 'controlApi',
  'tunnel', 'updates'] as const;
const LIMIT_KEYS = ['appLevelOnly', 'osContainmentProof', 'externalCustodyProof', 'pixelVerificationProof',
  'crashAtomicPublication', 'networkActive'] as const;

export type TrackPNativeReceiptPaths = Readonly<Record<typeof PATH_KEYS[number], string>>;
export type TrackPNativeReceiptLocks = Readonly<Record<typeof LOCK_KEYS[number], true>>;
export type TrackPNativeReceiptCapabilities = Readonly<Record<typeof CAP_KEYS[number], false>>;
export type TrackPNativeReceiptLimitations = Readonly<{
  appLevelOnly: true; osContainmentProof: false; externalCustodyProof: false;
  pixelVerificationProof: false; crashAtomicPublication: false; networkActive: false;
}>;
interface TrackPNativeReceiptCommon {
  readonly schema: 1; readonly kind: TrackPNativeReceiptKind;
  readonly build: typeof TRACK_P_CONNECTED_BUILD; readonly lane: typeof TRACK_P_CONNECTED_LANE;
  readonly variant: TrackPNativeVariant; readonly runId: string; readonly bootId: string;
  readonly role: TrackPNativeReceiptRole; readonly sequence: 1 | 3;
  readonly pid: number; readonly creationFileTime: string; readonly receiptName: string;
  readonly artifactPin: TrackPNativeArtifactPin; readonly policyId: string; readonly policySha256: string;
  readonly paths: TrackPNativeReceiptPaths; readonly locks: TrackPNativeReceiptLocks;
  readonly capabilities: TrackPNativeReceiptCapabilities;
}
export interface TrackPNativeStartupReceipt extends TrackPNativeReceiptCommon {
  readonly kind: 'startup'; readonly stage: 'live';
  readonly timestamps: Readonly<{ startedAt: number; emittedAt: number }>;
  readonly startupOutcome: 'observed' | 'ready'; readonly windowObserved: true;
  readonly paintReady: true; readonly bootReadyAuthority: boolean;
  readonly preferences: TrackPNativePreferencePin | null; readonly limitations: TrackPNativeReceiptLimitations;
}
export interface TrackPNativeShutdownReceipt extends TrackPNativeReceiptCommon {
  readonly kind: 'shutdown'; readonly stage: 'closed' | 'closing';
  readonly timestamps: Readonly<{ startedAt: number; closingAt: number; emittedAt: number }>;
  readonly closeDisposition: 'closed' | 'hold'; readonly startupCompleted: boolean;
  readonly windowObserved: boolean; readonly paintReady: boolean;
  readonly preferences: TrackPNativePreferencePin | null; readonly ownedCleanupVerified: boolean;
  readonly limitations: TrackPNativeReceiptLimitations;
}
export type TrackPNativeReceipt = TrackPNativeStartupReceipt | TrackPNativeShutdownReceipt;
export interface TrackPNativeReceiptPublication {
  readonly receiptName: string; readonly bytes: Uint8Array; readonly byteLength: number;
  readonly sha256: string; readonly receipt: TrackPNativeReceipt;
}
export interface TrackPNativeReceiptSink {
  publish(publication: TrackPNativeReceiptPublication): boolean;
}
const COMMON = ['schema', 'kind', 'build', 'lane', 'variant', 'runId', 'bootId', 'role', 'sequence',
  'pid', 'creationFileTime', 'receiptName', 'artifactPin', 'policyId', 'policySha256', 'paths', 'locks',
  'capabilities'] as const;
const START = [...COMMON, 'stage', 'timestamps', 'startupOutcome', 'windowObserved', 'paintReady',
  'bootReadyAuthority', 'preferences', 'limitations'] as const;
const STOP = [...COMMON, 'stage', 'timestamps', 'closeDisposition', 'startupCompleted',
  'windowObserved', 'paintReady', 'preferences', 'ownedCleanupVerified', 'limitations'] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function refuse(): never { throw new Error(REFUSED); }
function hold(): never { throw new Error(HOLD); }
function plain(value: unknown): object {
  if (typeof value !== 'object' || value === null || types.isProxy(value) || Array.isArray(value)) refuse();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) refuse();
  return value;
}
function own(value: object, key: PropertyKey): unknown {
  const d = Object.getOwnPropertyDescriptor(value, key);
  if (!d?.enumerable || !Object.hasOwn(d, 'value')) refuse();
  return d.value;
}
function fields<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> {
  const raw = plain(value);
  if (Reflect.ownKeys(raw).length !== keys.length) refuse();
  const out = Object.create(null) as Record<K, unknown>;
  for (const k of keys) out[k] = own(raw, k);
  return out;
}
function integer(v: unknown, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || Object.is(v, -0) || v < min || v > max) refuse();
  return v;
}
function uuid(v: unknown): string {
  if (typeof v !== 'string' || v.length !== 36 || !UUID.test(v)) refuse();
  return v;
}
function digest(v: unknown): string {
  if (typeof v !== 'string' || v.length !== 64 || !/^[a-f0-9]{64}$/.test(v)) refuse();
  return v;
}
function fileTime(v: unknown): string {
  if (typeof v !== 'string' || v.length > 20 || !/^[1-9][0-9]*$/.test(v) || /[^0-9]/.test(v) ||
      BigInt(v) > 18446744073709551615n) refuse();
  return v;
}
function bool(v: unknown): boolean { if (typeof v !== 'boolean') refuse(); return v; }
/** Same lexical Windows spelling restrictions as RI-3. This is not realpath
 * or NTFS identity proof. Legacy mock paths are independent expected input. */
function absolute(v: unknown): string {
  if (typeof v !== 'string' || v.length > 4096 || !/^[A-Z]:\\/.test(v) ||
      /[\/<>"|?*%#\x00-\x1f\x7f-\x9f\uD800-\uDFFF\p{Cf}]/u.test(v) || v.normalize('NFC') !== v) refuse();
  const pieces = v.slice(3).split('\\');
  if (pieces.length > 64) refuse();
  for (const c of pieces) {
    if (!c || c.length > 255 || c === '.' || c === '..' || /[:~]/.test(c) ||
        /^\s|[.\s]$/.test(c)) refuse();
    if (/^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])$/i.test(c.split('.')[0]!.trimEnd())) refuse();
  }
  return v;
}
function paths(value: unknown, runId: string): TrackPNativeReceiptPaths {
  const p = fields(value, PATH_KEYS);
  const out = Object.fromEntries(PATH_KEYS.map(k => [k, absolute(p[k])])) as Record<typeof PATH_KEYS[number], string>;
  const runtime = path.win32.dirname(out.userData);
  const root = path.win32.dirname(runtime);
  const runParent = path.win32.dirname(root), stageBase = path.win32.dirname(runParent);
  if (path.win32.basename(root) !== runId || path.win32.basename(runParent) !== 'native-pragmatic-runs-v1' ||
      path.win32.basename(stageBase) !== 'gf-g2-20261130' || path.win32.basename(path.win32.dirname(stageBase)) !== 'outputs' ||
      runtime !== path.win32.join(root, 'runtime')) refuse();
  for (const key of PATH_KEYS.slice(0, 5)) {
    if (out[key] !== path.win32.join(runtime, key)) refuse();
  }
  // Candidate-owned LOCALAPPDATA cannot overlap the admitted run root.
  const local = out.localAppData.toUpperCase();
  const rt = root.toUpperCase();
  if (local === rt || local.startsWith(rt + '\\') || rt.startsWith(local + '\\')) refuse();
  return Object.freeze(out);
}
function constants<K extends string, V extends boolean>(value: unknown, keys: readonly K[], flag: V): Readonly<Record<K,V>> {
  const p = fields(value, keys);
  for (const k of keys) if (p[k] !== flag) refuse();
  return Object.freeze(Object.fromEntries(keys.map(k => [k, flag])) as Record<K,V>);
}
function limitations(value: unknown): TrackPNativeReceiptLimitations {
  const p = fields(value, LIMIT_KEYS);
  for (const k of LIMIT_KEYS) if (p[k] !== (k === 'appLevelOnly')) refuse();
  return Object.freeze({ appLevelOnly: true, osContainmentProof: false, externalCustodyProof: false,
    pixelVerificationProof: false, crashAtomicPublication: false, networkActive: false });
}
function prefs(value: unknown, required: boolean): TrackPNativePreferencePin | null {
  if (!required) { if (value !== null) refuse(); return null; }
  const p = fields(value, ['revision', 'sha256', 'bytes']);
  return Object.freeze({ revision: integer(p.revision, 0), sha256: digest(p.sha256),
    bytes: integer(p.bytes, 1, TRACK_P_NATIVE_RECEIPT_MAX_BYTES) });
}
function capture(value: unknown): TrackPNativeReceipt {
  const kind = own(plain(value), 'kind');
  if (kind !== 'startup' && kind !== 'shutdown') refuse();
  const p = fields(value, kind === 'startup' ? START : STOP) as Record<typeof START[number] | typeof STOP[number], unknown>;
  if (p.schema !== 1 || p.build !== TRACK_P_CONNECTED_BUILD || p.lane !== TRACK_P_CONNECTED_LANE ||
      (p.variant !== 'discovery' && p.variant !== 'runtime') ||
      (p.role !== 'primary' && p.role !== 'restart') || p.sequence !== (p.role === 'primary' ? 1 : 3)) refuse();
  const runId = uuid(p.runId), bootId = uuid(p.bootId);
  if (runId === bootId || p.receiptName !== trackPNativeReceiptName(bootId, kind)) refuse();
  const pin = validateTrackPNativeArtifactPin(p.artifactPin, p.artifactPin);
  const policy = getTrackPNativeFixturePolicy(p.variant);
  if (pin.variant !== p.variant || p.policyId !== policy.id || p.policySha256 !== policy.digest) refuse();
  const common: TrackPNativeReceiptCommon = { schema: 1, kind, build: TRACK_P_CONNECTED_BUILD,
    lane: TRACK_P_CONNECTED_LANE, variant: p.variant, runId, bootId, role: p.role,
    sequence: p.role === 'primary' ? 1 : 3, pid: integer(p.pid, 1, 4294967295),
    creationFileTime: fileTime(p.creationFileTime), receiptName: trackPNativeReceiptName(bootId, kind),
    artifactPin: pin, policyId: policy.id, policySha256: policy.digest, paths: paths(p.paths, runId),
    locks: constants(p.locks, LOCK_KEYS, true), capabilities: constants(p.capabilities, CAP_KEYS, false) };
  const runtime = p.variant === 'runtime';
  const limits = limitations(p.limitations);
  if (kind === 'startup') {
    const t = fields(p.timestamps, ['startedAt', 'emittedAt']);
    const startedAt = integer(t.startedAt), emittedAt = integer(t.emittedAt, startedAt);
    const preferences = prefs(p.preferences, runtime);
    if (p.stage !== 'live' || p.startupOutcome !== (runtime ? 'ready' : 'observed') ||
        p.windowObserved !== true || p.paintReady !== true || p.bootReadyAuthority !== runtime ||
        (runtime && p.role === 'primary' && preferences?.revision !== 0)) refuse();
    return Object.freeze({ ...common, kind, stage: 'live', timestamps: Object.freeze({ startedAt, emittedAt }),
      startupOutcome: runtime ? 'ready' : 'observed', windowObserved: true, paintReady: true,
      bootReadyAuthority: runtime, preferences, limitations: limits });
  }
  const t = fields(p.timestamps, ['startedAt', 'closingAt', 'emittedAt']);
  const startedAt = integer(t.startedAt), closingAt = integer(t.closingAt, startedAt),
    emittedAt = integer(t.emittedAt, closingAt);
  const startupCompleted = bool(p.startupCompleted), windowObserved = bool(p.windowObserved), paintReady = bool(p.paintReady);
  if (p.closeDisposition !== 'closed' && p.closeDisposition !== 'hold') refuse();
  const closed = p.closeDisposition === 'closed';
  if (p.stage !== (closed ? 'closed' : 'closing') || p.ownedCleanupVerified !== closed ||
      (closed && (!startupCompleted || !windowObserved || !paintReady)) ||
      (paintReady && !windowObserved) || (startupCompleted && (!windowObserved || !paintReady))) refuse();
  return Object.freeze({ ...common, kind, stage: closed ? 'closed' : 'closing',
    timestamps: Object.freeze({ startedAt, closingAt, emittedAt }), closeDisposition: p.closeDisposition,
    startupCompleted, windowObserved, paintReady, preferences: prefs(p.preferences, closed && runtime),
    ownedCleanupVerified: closed, limitations: limits });
}
function canonical(receipt: TrackPNativeReceipt): Uint8Array {
  const bytes = new TextEncoder().encode(JSON.stringify(receipt));
  if (!bytes.length || bytes.length > TRACK_P_NATIVE_RECEIPT_MAX_BYTES) refuse();
  return bytes;
}
function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x,i) => x === b[i]);
}
function copyBytes(value: unknown): Uint8Array {
  if (!ArrayBuffer.isView(value) || types.isProxy(value)) refuse();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Uint8Array.prototype && proto !== Buffer.prototype) refuse();
  const intrinsic = Object.getPrototypeOf(Uint8Array.prototype);
  const get = (k: PropertyKey): unknown => Object.getOwnPropertyDescriptor(intrinsic,k)!.get!.call(value);
  const length = get('byteLength');
  if (get(Symbol.toStringTag) !== 'Uint8Array' || typeof length !== 'number' || length < 1 ||
      length > TRACK_P_NATIVE_RECEIPT_MAX_BYTES || !(get('buffer') instanceof ArrayBuffer) ||
      Reflect.ownKeys(value).length !== length) refuse();
  return new Uint8Array(value as Uint8Array);
}
export function encodeTrackPNativeReceipt(value: unknown): Uint8Array {
  try { return canonical(capture(value)); } catch { return refuse(); }
}
export function validateTrackPNativeReceipt(value: unknown, expected: unknown): TrackPNativeReceipt {
  try {
    const pinned = canonical(capture(expected)), actual = capture(value);
    if (!equal(canonical(actual), pinned)) refuse();
    return actual;
  } catch { return refuse(); }
}
export function decodeTrackPNativeReceipt(bytes: unknown, expected: unknown): TrackPNativeReceipt {
  try {
    const pinned = canonical(capture(expected)), raw = copyBytes(bytes);
    if (raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) refuse();
    const parsed = capture(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw)));
    const encoded = canonical(parsed);
    if (!equal(raw, encoded) || !equal(encoded, pinned)) refuse();
    return parsed;
  } catch { return refuse(); }
}
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export function buildTrackPNativeReceiptPublication(receipt: unknown): TrackPNativeReceiptPublication {
  try {
    const record = capture(receipt), bytes = canonical(record);
    return Object.freeze({ receiptName: record.receiptName, bytes, byteLength: bytes.length, sha256: sha(bytes), receipt: record });
  } catch { return refuse(); }
}

/** Explicitly test-owned, existing directory supplied by main fixture; Node
 * only. No mkdir, repair, retry, rename or unlink. These checks are bounded
 * Node metadata observations, not full NTFS reparse/ADS or OS custody proof. */
type Identity = Readonly<{ dev: bigint; ino: bigint }>;
function identity(st: fs.BigIntStats): Identity {
  if (st.dev < 0n || st.ino <= 0n) hold();
  return Object.freeze({ dev: st.dev, ino: st.ino });
}
function same(a: Identity, b: Identity): boolean { return a.dev === b.dev && a.ino === b.ino; }
function directory(dir: unknown): Identity {
  if (process.versions.electron !== undefined || typeof dir !== 'string' ||
      !path.isAbsolute(dir) || path.resolve(dir) !== dir || path.basename(dir) !== 'evidence' ||
      dir.length > 4096 || /[\x00-\x1f~]/.test(dir) || (process.platform === 'win32' && absolute(dir) !== dir)) hold();
  // Check every ancestor, not only the final segment, then exact real spelling.
  const first = fs.lstatSync(dir, { bigint: true });
  if (!first.isDirectory() || first.isSymbolicLink()) hold();
  const pinned = identity(first);
  let at = dir;
  for (;;) {
    const st = fs.lstatSync(at, { bigint: true });
    if (!st.isDirectory() || st.isSymbolicLink()) hold();
    const parent = path.dirname(at);
    if (parent === at) break;
    at = parent;
  }
  if (fs.realpathSync.native(dir) !== dir) hold();
  const last = fs.lstatSync(dir, { bigint: true });
  if (!last.isDirectory() || last.isSymbolicLink() || !same(pinned, identity(last))) hold();
  return pinned;
}
function fileStat(st: fs.BigIntStats, size: number, pin?: Identity): Identity {
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1n || st.size !== BigInt(size)) hold();
  const id = identity(st);
  if (pin && !same(pin,id)) hold();
  return id;
}
function filePath(target: string, size: number, pin?: Identity): Identity {
  if (fs.realpathSync.native(target) !== target) hold();
  return fileStat(fs.lstatSync(target, { bigint: true }), size, pin);
}
function absent(target: string): void {
  try { fs.lstatSync(target); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  hold();
}
function publishFile(dir: string, pub: TrackPNativeReceiptPublication, dirPin: Identity): TrackPNativeReceiptPublication {
  let fd: number | undefined;
  const reprove = () => { if (!same(directory(dir), dirPin)) hold(); };
  try {
    reprove();
    const name = pub.receiptName.slice('evidence/'.length), target = path.join(dir, name);
    if (path.dirname(target) !== dir || path.basename(target) !== name) hold();
    // Keep mock receipts outside the legacy run root and candidate local data.
    const base = path.win32.dirname(path.win32.dirname(pub.receipt.paths.userData)).toUpperCase();
    const local = pub.receipt.paths.localAppData.toUpperCase(), dest = dir.toUpperCase();
    if (dest === base || dest.startsWith(base + '\\') || dest === local || dest.startsWith(local + '\\')) hold();
    absent(target);
    reprove();
    fd = fs.openSync(target, 'wx', 0o600);
    const pin = fileStat(fs.fstatSync(fd, { bigint: true }), 0);
    if (pin.dev !== dirPin.dev) hold();
    filePath(target, 0, pin);
    let written = 0;
    while (written < pub.byteLength) {
      const n = fs.writeSync(fd, pub.bytes, written, pub.byteLength - written, written);
      if (!Number.isSafeInteger(n) || n <= 0 || n > pub.byteLength - written) hold();
      written += n;
    }
    fs.fsyncSync(fd);
    fileStat(fs.fstatSync(fd, { bigint: true }), pub.byteLength, pin);
    filePath(target, pub.byteLength, pin);
    const owned = fd; fd = undefined;
    fs.closeSync(owned);
    reprove();
    filePath(target, pub.byteLength, pin);
    fd = fs.openSync(target, 'r');
    fileStat(fs.fstatSync(fd, { bigint: true }), pub.byteLength, pin);
    const read = Buffer.alloc(pub.byteLength + 1);
    let count = 0;
    while (count < read.length) {
      const n = fs.readSync(fd, read, count, read.length - count, count);
      if (!Number.isSafeInteger(n) || n < 0 || n > read.length - count) hold();
      if (n === 0) break;
      count += n;
    }
    fileStat(fs.fstatSync(fd, { bigint: true }), pub.byteLength, pin);
    const reader = fd; fd = undefined;
    fs.closeSync(reader);
    if (count !== pub.byteLength || !equal(read.subarray(0,count), pub.bytes) ||
        sha(read.subarray(0,count)) !== pub.sha256) hold();
    decodeTrackPNativeReceipt(read.subarray(0,count), pub.receipt);
    reprove();
    filePath(target, pub.byteLength, pin);
    return pub;
  } catch {
    if (fd !== undefined) { const owned = fd; fd = undefined; try { fs.closeSync(owned); } catch { /* HOLD */ } }
    return hold();
  }
}
export function writeTrackPNativeReceiptFile(evidenceDir: string, receipt: unknown, expected?: unknown): TrackPNativeReceiptPublication {
  const pub = buildTrackPNativeReceiptPublication(receipt);
  if (expected !== undefined) validateTrackPNativeReceipt(pub.receipt, expected);
  try { return publishFile(evidenceDir, pub, directory(evidenceDir)); } catch { return hold(); }
}
export function createTrackPNativeTempReceiptSink(options: Readonly<{ evidenceDir: string }>): TrackPNativeReceiptSink {
  try {
    const p = fields(options, ['evidenceDir']);
    if (typeof p.evidenceDir !== 'string') hold();
    const dir = p.evidenceDir, pin = directory(dir);
    let failed = false, busy = false;
    return Object.freeze({ publish(value: TrackPNativeReceiptPublication): boolean {
      if (failed || busy) { failed = true; return false; }
      busy = true;
      try {
        const v = fields(value, ['receiptName','bytes','byteLength','sha256','receipt']);
        const pub = buildTrackPNativeReceiptPublication(v.receipt);
        if (v.receiptName !== pub.receiptName || v.byteLength !== pub.byteLength ||
            v.sha256 !== pub.sha256 || !equal(copyBytes(v.bytes), pub.bytes)) hold();
        publishFile(dir, pub, pin);
        return !failed;
      } catch { failed = true; return false; }
      finally { busy = false; }
    } });
  } catch { return hold(); }
}
