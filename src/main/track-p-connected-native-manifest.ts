/** RI-3 structural fixture contracts only. Neither an expected pin nor a
 * matching descriptor authenticates an artifact, launcher, process or Job.
 * Expected values must originate independently; this module performs no IO,
 * admission, process inspection, native action or ambient environment read. */
import { types } from 'node:util';
import { TRACK_P_CONNECTED_BUILD, TRACK_P_CONNECTED_LANE } from './track-p-connected-policy.js';
import { getTrackPNativeFixturePolicy, trackPNativeDescriptorName, trackPNativeReceiptName } from './track-p-connected-native-layout.js';

const REFUSED = 'TRACK_P_NATIVE_MANIFEST_REFUSED';
const MAX_RECORD_BYTES = 64 * 1024;
const MAX_MARKER_BYTES = 8192;
const MAX_FILES = 1_000_000;
const MAX_ARTIFACT_BYTES = Number.MAX_SAFE_INTEGER;
const MAX_PATH = 4096;
const MAX_COMPONENTS = 64;
const MAX_COMPONENT = 255;
const MAX_FILETIME = 18446744073709551615n;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{64}$/;

export type TrackPNativeVariant = 'discovery' | 'runtime';
export type TrackPNativeRole = 'primary' | 'secondary' | 'restart';
export interface TrackPNativeArtifactPin {
  readonly schema: 1;
  readonly build: typeof TRACK_P_CONNECTED_BUILD;
  readonly lane: typeof TRACK_P_CONNECTED_LANE;
  readonly variant: TrackPNativeVariant;
  readonly policyId: string;
  readonly policySha256: string;
  readonly artifactManifestSha256: string;
  readonly exeSha256: string;
  readonly asarSha256: string;
  readonly treeSha256: string;
  readonly fileCount: number;
  readonly totalBytes: number;
}
export interface TrackPNativePaths {
  readonly stageBase: string;
  readonly candidate: string;
  readonly resources: string;
  readonly executable: string;
  readonly asar: string;
  readonly root: string;
  readonly marker: string;
  readonly userData: string;
  readonly sessionData: string;
  readonly logs: string;
  readonly crashDumps: string;
  readonly temp: string;
  readonly project: string;
  readonly evidence: string;
  readonly localAppData: string;
}
export interface TrackPNativeEnvironment {
  readonly SystemRoot: string;
  readonly WINDIR: string;
  readonly SystemDrive: string;
  readonly OS: 'Windows_NT';
  readonly PROCESSOR_ARCHITECTURE: 'AMD64';
  readonly NUMBER_OF_PROCESSORS: string;
  readonly ComSpec: string;
  readonly PATH: string;
  readonly LOCALAPPDATA: string;
  readonly TEMP: string;
  readonly TMP: string;
  readonly TMPDIR: string;
}
export interface TrackPNativePreferencePin {
  readonly revision: number;
  readonly sha256: string;
  readonly bytes: number;
}
export interface TrackPNativePreviousExit {
  readonly bootId: string;
  readonly shutdownReceiptName: string;
  readonly shutdownSha256: string;
  readonly closedLayoutSha256: string;
  readonly exitCode: 0;
  readonly jobActive: 0;
  readonly ambiguousEffect: false;
  readonly preferences: TrackPNativePreferencePin | null;
}
export interface TrackPNativeBootDescriptor {
  readonly schema: 1;
  readonly artifactPin: TrackPNativeArtifactPin;
  readonly runId: string;
  readonly bootId: string;
  readonly role: TrackPNativeRole;
  readonly sequence: 1 | 2 | 3;
  readonly priorBootIds: readonly string[];
  readonly pid: number;
  readonly creationFileTime: string;
  readonly marker: Readonly<{ createdAt: number; sha256: string; byteLength: number }>;
  readonly preferences: TrackPNativePreferencePin | null;
  readonly paths: TrackPNativePaths;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: TrackPNativeEnvironment;
  readonly descriptorName: string;
  readonly startupReceiptName: string | null;
  readonly shutdownReceiptName: string | null;
  readonly previousExit: TrackPNativePreviousExit | null;
}

const PIN_KEYS = ['schema', 'build', 'lane', 'variant', 'policyId', 'policySha256', 'artifactManifestSha256',
  'exeSha256', 'asarSha256', 'treeSha256', 'fileCount', 'totalBytes'] as const;
const PATH_KEYS = ['stageBase', 'candidate', 'resources', 'executable', 'asar', 'root', 'marker', 'userData',
  'sessionData', 'logs', 'crashDumps', 'temp', 'project', 'evidence', 'localAppData'] as const;
const ENV_KEYS = ['SystemRoot', 'WINDIR', 'SystemDrive', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
  'ComSpec', 'PATH', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR'] as const;
const BOOT_KEYS = ['schema', 'artifactPin', 'runId', 'bootId', 'role', 'sequence', 'priorBootIds', 'pid',
  'creationFileTime', 'marker', 'preferences', 'paths', 'argv', 'cwd', 'env', 'descriptorName',
  'startupReceiptName', 'shutdownReceiptName', 'previousExit'] as const;

function refuse(): never { throw new Error(REFUSED); }
function fields<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> {
  if (typeof value !== 'object' || value === null || types.isProxy(value) || Array.isArray(value)) refuse();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) refuse();
  if (Reflect.ownKeys(value).length !== keys.length) refuse();
  const out = Object.create(null) as Record<K, unknown>;
  for (const key of keys) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) refuse();
    out[key] = desc.value;
  }
  return out;
}
/** Exact dense own-index array, without getters, iteration or inherited data. */
function items(value: unknown, length: number): readonly unknown[] {
  if (typeof value !== 'object' || value === null || types.isProxy(value) || !Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Array.prototype || value.length !== length ||
      Reflect.ownKeys(value).length !== length + 1) refuse();
  const out: unknown[] = [];
  for (let i = 0; i < length; i++) {
    const desc = Object.getOwnPropertyDescriptor(value, String(i));
    if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) refuse();
    out.push(desc.value);
  }
  return Object.freeze(out);
}
function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || Object.is(value, -0) ||
      value < min || value > max) refuse();
  return value;
}
function uuid(value: unknown): string {
  if (typeof value !== 'string' || value.length !== 36 || !UUID.test(value)) refuse();
  return value;
}
function digest(value: unknown): string {
  if (typeof value !== 'string' || value.length !== 64 || !SHA.test(value)) refuse();
  return value;
}
function creation(value: unknown): string {
  if (typeof value !== 'string' || value.length > 20 || !/^[1-9][0-9]*$/.test(value) ||
      /[^0-9]/.test(value) || BigInt(value) > MAX_FILETIME) refuse();
  return value;
}
/** Windows lexical canonical spelling only, not NTFS identity proof. Exact
 * independent comparison below rejects case changes to the pinned spelling. */
function absolute(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_PATH || !/^[A-Z]:\\/.test(value) ||
      /[\/<>"|?*%#\x00-\x1f\x7f-\x9f\uD800-\uDFFF\p{Cf}]/u.test(value) || value.normalize('NFC') !== value) refuse();
  const components = value.slice(3).split('\\');
  if (components.length > MAX_COMPONENTS) refuse();
  for (const component of components) {
    if (!component || component.length > MAX_COMPONENT || component === '.' || component === '..' ||
        /[:~]/.test(component) || /^[\s.]$/.test(component) || /^\s|[.\s]$/.test(component)) refuse();
    // Win32 device names remain reserved with extensions, including superscript
    // digit aliases. Reject possible 8.3 aliases (tilde) conservatively.
    const stem = component.split('.')[0]!.trimEnd();
    if (/^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])$/i.test(stem)) refuse();
  }
  return value;
}
function pin(value: unknown): TrackPNativeArtifactPin {
  const p = fields(value, PIN_KEYS);
  if (p.schema !== 1 || p.build !== TRACK_P_CONNECTED_BUILD || p.lane !== TRACK_P_CONNECTED_LANE ||
      (p.variant !== 'discovery' && p.variant !== 'runtime')) refuse();
  const policy = getTrackPNativeFixturePolicy(p.variant);
  if (p.policyId !== policy.id || digest(p.policySha256) !== policy.digest) refuse();
  return Object.freeze({ schema: 1, build: TRACK_P_CONNECTED_BUILD, lane: TRACK_P_CONNECTED_LANE,
    variant: p.variant, policyId: policy.id, policySha256: policy.digest,
    artifactManifestSha256: digest(p.artifactManifestSha256), exeSha256: digest(p.exeSha256),
    asarSha256: digest(p.asarSha256), treeSha256: digest(p.treeSha256),
    // The pinned tree must include at least the distinct EXE and ASAR;
    // other entries may be empty, so no count-to-bytes ratio is inferred.
    fileCount: integer(p.fileCount, 2, MAX_FILES), totalBytes: integer(p.totalBytes, 2, MAX_ARTIFACT_BYTES) });
}
function derivePaths(stageBase: string, runId: string): TrackPNativePaths {
  if (!stageBase.endsWith('\\outputs\\gf-g2-20261130')) refuse();
  const candidate = stageBase + '\\candidate-pragmatic-v1\\win-unpacked';
  const resources = candidate + '\\resources';
  const root = stageBase + '\\native-pragmatic-runs-v1\\' + runId;
  const runtime = root + '\\runtime';
  const expected: TrackPNativePaths = {
    stageBase, candidate, resources, executable: candidate + '\\GemForge.exe', asar: resources + '\\app.asar',
    root, marker: root + '\\track-p-run.json', userData: runtime + '\\userData', sessionData: runtime + '\\sessionData',
    logs: runtime + '\\logs', crashDumps: runtime + '\\crashDumps', temp: runtime + '\\temp',
    project: root + '\\synthetic-project', evidence: root + '\\evidence',
    localAppData: stageBase + '\\track-p\\runtime-integration\\custody\\' + runId + '\\localAppData'
  };
  return Object.freeze(expected);
}
function fixedPaths(value: unknown, runId: string): TrackPNativePaths {
  const p = fields(value, PATH_KEYS);
  const expected = derivePaths(absolute(p.stageBase), runId);
  for (const key of PATH_KEYS) if (absolute(p[key]) !== expected[key]) refuse();
  return expected;
}
function environment(value: unknown, paths: TrackPNativePaths): TrackPNativeEnvironment {
  const e = fields(value, ENV_KEYS);
  const SystemRoot = absolute(e.SystemRoot);
  // A legal filename containing a semicolon is not a safe PATH component.
  if (SystemRoot.includes(';')) refuse();
  const SystemDrive = SystemRoot.slice(0, 2);
  const count = e.NUMBER_OF_PROCESSORS;
  if (typeof count !== 'string' || count.length > 5 || !/^[1-9][0-9]*$/.test(count) ||
      /[^0-9]/.test(count) || Number(count) > 65535) refuse();
  const ComSpec = absolute(SystemRoot + '\\System32\\cmd.exe');
  const PATH = [absolute(SystemRoot + '\\System32'), SystemRoot, absolute(SystemRoot + '\\System32\\Wbem')].join(';');
  const expected: TrackPNativeEnvironment = { SystemRoot, WINDIR: SystemRoot, SystemDrive, OS: 'Windows_NT',
    PROCESSOR_ARCHITECTURE: 'AMD64', NUMBER_OF_PROCESSORS: count, ComSpec, PATH,
    LOCALAPPDATA: paths.localAppData, TEMP: paths.temp, TMP: paths.temp, TMPDIR: paths.temp };
  for (const key of ENV_KEYS) if (e[key] !== expected[key]) refuse();
  return Object.freeze(expected);
}

/** RI-D4a pre-read plan, derived only from supplied local launch facts.
 * No descriptor, ambient environment, file observation or permit. */
export function planTrackPDiscoveryLocalLaunch(value: unknown) {
  try {
    const input = fields(value, ['pid', 'platform', 'arch', 'packaged', 'execPath', 'resourcesPath', 'argv', 'cwd', 'env']);
    if (input.platform !== 'win32' || input.arch !== 'x64' || input.packaged !== true) refuse();
    const pid = integer(input.pid, 1, 0xffffffff);
    const resources = absolute(input.resourcesPath), executable = absolute(input.execPath);
    const suffix = '\\candidate-pragmatic-v1\\win-unpacked\\resources';
    if (!resources.endsWith(suffix)) refuse();
    const stageBase = absolute(resources.slice(0, -suffix.length));
    const args = items(input.argv, 4);
    if (args[0] !== executable || args[1] !== '--gf-track-p-root' || args[3] !== '--gf-connected') refuse();
    const root = absolute(args[2]), runId = uuid(root.slice(-36));
    const paths = derivePaths(stageBase, runId);
    for (const key of PATH_KEYS) absolute(paths[key]);
    if (root !== paths.root || executable !== paths.executable || resources !== paths.resources || input.cwd !== root) refuse();
    const env = environment(input.env, paths);
    return Object.freeze({ pid, platform: 'win32' as const, arch: 'x64' as const, packaged: true as const,
      execPath: executable, resourcesPath: resources, argv: Object.freeze([executable, '--gf-track-p-root', root, '--gf-connected']),
      cwd: root, env, root, runId, paths });
  } catch { return refuse(); }
}
function preference(value: unknown, variant: TrackPNativeVariant): TrackPNativePreferencePin | null {
  if (variant === 'discovery') {
    if (value !== null) refuse();
    return null;
  }
  const p = fields(value, ['revision', 'sha256', 'bytes']);
  return Object.freeze({ revision: integer(p.revision, 0, Number.MAX_SAFE_INTEGER),
    sha256: digest(p.sha256), bytes: integer(p.bytes, 1, MAX_RECORD_BYTES) });
}
function previousExit(value: unknown, primaryBootId: string, variant: TrackPNativeVariant,
  preferences: TrackPNativePreferencePin | null): TrackPNativePreviousExit {
  const p = fields(value, ['bootId', 'shutdownReceiptName', 'shutdownSha256', 'closedLayoutSha256',
    'exitCode', 'jobActive', 'ambiguousEffect', 'preferences']);
  if (uuid(p.bootId) !== primaryBootId || p.shutdownReceiptName !== trackPNativeReceiptName(primaryBootId, 'shutdown') ||
      p.exitCode !== 0 || Object.is(p.exitCode, -0) || p.jobActive !== 0 || Object.is(p.jobActive, -0) ||
      p.ambiguousEffect !== false) refuse();
  const prior = preference(p.preferences, variant);
  if (JSON.stringify(prior) !== JSON.stringify(preferences)) refuse();
  return Object.freeze({ bootId: primaryBootId, shutdownReceiptName: trackPNativeReceiptName(primaryBootId, 'shutdown'),
    shutdownSha256: digest(p.shutdownSha256), closedLayoutSha256: digest(p.closedLayoutSha256),
    exitCode: 0, jobActive: 0, ambiguousEffect: false, preferences: prior });
}
function descriptor(value: unknown): TrackPNativeBootDescriptor {
  const d = fields(value, BOOT_KEYS);
  if (d.schema !== 1 || (d.role !== 'primary' && d.role !== 'secondary' && d.role !== 'restart')) refuse();
  const role = d.role;
  const sequence = role === 'primary' ? 1 : role === 'secondary' ? 2 : 3;
  if (d.sequence !== sequence) refuse();
  const artifactPin = pin(d.artifactPin);
  const runId = uuid(d.runId), bootId = uuid(d.bootId);
  const priorBootIds = Object.freeze(items(d.priorBootIds, sequence - 1).map(uuid));
  if (new Set([runId, bootId, ...priorBootIds]).size !== sequence + 1) refuse();
  const m = fields(d.marker, ['createdAt', 'sha256', 'byteLength']);
  const marker = Object.freeze({ createdAt: integer(m.createdAt, 1, Number.MAX_SAFE_INTEGER),
    sha256: digest(m.sha256), byteLength: integer(m.byteLength, 1, MAX_MARKER_BYTES) });
  const preferences = preference(d.preferences, artifactPin.variant);
  if (role === 'primary' && preferences && preferences.revision !== 0) refuse();
  const paths = fixedPaths(d.paths, runId);
  const argv = Object.freeze(['--gf-track-p-root', paths.root, '--gf-connected']);
  const actualArgs = items(d.argv, argv.length);
  if (actualArgs.some((arg, i) => arg !== argv[i]) || d.cwd !== paths.root) refuse();
  const env = environment(d.env, paths);
  const descriptorName = trackPNativeDescriptorName(role);
  const startupReceiptName = role === 'secondary' ? null : trackPNativeReceiptName(bootId, 'startup');
  const shutdownReceiptName = role === 'secondary' ? null : trackPNativeReceiptName(bootId, 'shutdown');
  if (d.descriptorName !== descriptorName || d.startupReceiptName !== startupReceiptName ||
      d.shutdownReceiptName !== shutdownReceiptName) refuse();
  const previous = role === 'restart' ? previousExit(d.previousExit, priorBootIds[0]!, artifactPin.variant, preferences) : null;
  if (role !== 'restart' && d.previousExit !== null) refuse();
  return Object.freeze({ schema: 1, artifactPin, runId, bootId, role, sequence, priorBootIds,
    pid: integer(d.pid, 1, 0xffffffff), creationFileTime: creation(d.creationFileTime), marker, preferences, paths,
    argv, cwd: paths.root, env, descriptorName, startupReceiptName, shutdownReceiptName, previousExit: previous });
}

function canonical(value: TrackPNativeArtifactPin | TrackPNativeBootDescriptor): Uint8Array {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  if (bytes.length === 0 || bytes.length > MAX_RECORD_BYTES) refuse();
  return bytes;
}
function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}
/** Genuine bounded byte view, no proxy/shared buffer or custom properties.
 * Use intrinsic metadata and typed-array copying, never supplied accessors. */
function copyBytes(value: unknown): Uint8Array {
  if (!ArrayBuffer.isView(value) || types.isProxy(value)) refuse();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Uint8Array.prototype && proto !== Buffer.prototype) refuse();
  const intrinsic = Object.getPrototypeOf(Uint8Array.prototype);
  const get = (key: PropertyKey): unknown => Object.getOwnPropertyDescriptor(intrinsic, key)!.get!.call(value);
  if (get(Symbol.toStringTag) !== 'Uint8Array') refuse();
  const length = get('byteLength');
  if (typeof length !== 'number' || length <= 0 || length > MAX_RECORD_BYTES ||
      !(get('buffer') instanceof ArrayBuffer) || Reflect.ownKeys(value).length !== length) refuse();
  return new Uint8Array(value as Uint8Array);
}
function parseCanonical<T extends TrackPNativeArtifactPin | TrackPNativeBootDescriptor>(bytes: unknown,
  capture: (value: unknown) => T): T {
  const raw = copyBytes(bytes);
  if (raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) refuse();
  const decoded = capture(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw)));
  const encoded = canonical(decoded);
  // Equality to reconstruction rejects duplicate keys, reordered fields,
  // alternative encodings/whitespace and parse normalization.
  if (!equal(encoded, raw)) refuse();
  return decoded;
}
function decode<T extends TrackPNativeArtifactPin | TrackPNativeBootDescriptor>(bytes: unknown, expected: unknown,
  capture: (value: unknown) => T): T {
  const pinned = canonical(capture(expected));
  const decoded = parseCanonical(bytes, capture);
  if (!equal(canonical(decoded), pinned)) refuse();
  return decoded;
}
function validate<T extends TrackPNativeArtifactPin | TrackPNativeBootDescriptor>(value: unknown, expected: unknown,
  capture: (value: unknown) => T): T {
  const pinned = canonical(capture(expected)), actual = capture(value);
  if (!equal(pinned, canonical(actual))) refuse();
  return actual;
}

/** Encoders perform structural validation only, not trust establishment. */
export function encodeTrackPNativeArtifactPin(value: unknown): Uint8Array {
  try { return canonical(pin(value)); } catch { return refuse(); }
}
export function validateTrackPNativeArtifactPin(value: unknown, expected: unknown): TrackPNativeArtifactPin {
  try { return validate(value, expected, pin); } catch { return refuse(); }
}
export function decodeTrackPNativeArtifactPin(bytes: unknown, expected: unknown): TrackPNativeArtifactPin {
  try { return decode(bytes, expected, pin); } catch { return refuse(); }
}
export function encodeTrackPNativeBootDescriptor(value: unknown): Uint8Array {
  try { return canonical(descriptor(value)); } catch { return refuse(); }
}
export function validateTrackPNativeBootDescriptor(value: unknown, expected: unknown): TrackPNativeBootDescriptor {
  try { return validate(value, expected, descriptor); } catch { return refuse(); }
}
export function decodeTrackPNativeBootDescriptor(bytes: unknown, expected: unknown): TrackPNativeBootDescriptor {
  try { return decode(bytes, expected, descriptor); } catch { return refuse(); }
}

/** Structural-only parse of an UNTRUSTED canonical descriptor. This does
 * not compare independent expected bytes, authenticate a launcher, establish
 * custody or issue any permit. Independent decode/validate remain required
 * wherever their stronger contract is expected. */
export function parseUntrustedTrackPNativeBootDescriptor(bytes: unknown): TrackPNativeBootDescriptor {
  try { return parseCanonical(bytes, descriptor); } catch { return refuse(); }
}

