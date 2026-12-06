/** RI-D2 pure local consistency check on supplied observations. No actual
 * filesystem/process observation, path setters, lock, admission permit or
 * native runtime authority. Untrusted descriptor claims remain untrusted. */
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { parseUntrustedTrackPNativeBootDescriptor, type TrackPNativeBootDescriptor } from './track-p-connected-native-manifest.js';

const REFUSED = 'TRACK_P_DISCOVERY_OBSERVATION_REFUSED';
const OBSERVATION_KEYS = ['descriptorBytes', 'descriptorName', 'pid', 'platform', 'arch', 'packaged',
  'execPath', 'resourcesPath', 'argv', 'cwd', 'env', 'root', 'runId', 'markerPath', 'markerBytes'] as const;
const MAX_MARKER_BYTES = 8192;

export interface TrackPDiscoveryLocalConsistency {
  readonly kind: 'local-observation-match';
  readonly observed: Readonly<{
    pid: number; platform: 'win32'; arch: 'x64'; packaged: true;
    execPath: string; resourcesPath: string; argv: readonly string[]; cwd: string;
    env: TrackPNativeBootDescriptor['env']; root: string; runId: string; descriptorName: string;
    marker: Readonly<{ path: string; createdAt: number; byteLength: number; sha256: string }>;
  }>;
  /** Includes role, FILETIME, artifact pin and previousExit claims. Matching
   * local data does not prove their external provenance or prior history. */
  readonly descriptorClaims: TrackPNativeBootDescriptor;
  readonly limitations: Readonly<{
    nativeAuthority: false; launcherAuthenticated: false; creationFileTimeVerified: false;
    artifactVerified: false; ntfsIdentityVerified: false; jobCustodyVerified: false;
    priorExitVerified: false; closedLayoutVerified: false;
  }>;
}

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

function matchArgv(value: unknown, expected: readonly string[]): readonly string[] {
  if (typeof value !== 'object' || value === null || types.isProxy(value) || !Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Array.prototype || value.length !== expected.length ||
      Reflect.ownKeys(value).length !== expected.length + 1) refuse();
  for (let i = 0; i < expected.length; i++) {
    const field = Object.getOwnPropertyDescriptor(value, String(i));
    if (!field?.enumerable || !Object.hasOwn(field, 'value') || field.value !== expected[i]) refuse();
  }
  return Object.freeze([...expected]);
}

function copyMarkerBytes(value: unknown): Uint8Array {
  if (!ArrayBuffer.isView(value) || types.isProxy(value)) refuse();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Uint8Array.prototype && proto !== Buffer.prototype) refuse();
  const intrinsic = Object.getPrototypeOf(Uint8Array.prototype);
  const get = (key: PropertyKey): unknown => Object.getOwnPropertyDescriptor(intrinsic, key)!.get!.call(value);
  if (get(Symbol.toStringTag) !== 'Uint8Array') refuse();
  const length = get('byteLength');
  if (typeof length !== 'number' || length <= 0 || length > MAX_MARKER_BYTES ||
      !(get('buffer') instanceof ArrayBuffer) || Reflect.ownKeys(value).length !== length) refuse();
  return new Uint8Array(value as Uint8Array);
}

/** Full packaged argv includes the executable as index zero; the descriptor
 * contains the three app arguments only. No actual argv extraction/read is
 * authorized here. The eventual caller must independently capture all local
 * observations and derive fixed paths before any IO. */
export function matchTrackPDiscoveryLocalObservations(value: unknown): TrackPDiscoveryLocalConsistency {
  try {
    const input = fields(value, OBSERVATION_KEYS);
    const d = parseUntrustedTrackPNativeBootDescriptor(input.descriptorBytes);
    if (d.artifactPin.variant !== 'discovery' || d.preferences !== null ||
        input.platform !== 'win32' || input.arch !== 'x64' || input.packaged !== true ||
        input.pid !== d.pid || input.execPath !== d.paths.executable || input.resourcesPath !== d.paths.resources ||
        input.cwd !== d.cwd || input.root !== d.paths.root || input.runId !== d.runId ||
        input.descriptorName !== d.descriptorName || input.markerPath !== d.paths.marker) refuse();
    const argv = matchArgv(input.argv, [d.paths.executable, ...d.argv]);
    const envKeys = Object.keys(d.env) as Array<keyof typeof d.env>;
    const env = fields(input.env, envKeys);
    for (const key of envKeys) if (env[key] !== d.env[key]) refuse();

    const marker = copyMarkerBytes(input.markerBytes);
    // Reconstruct the exact launcher EncodeMarkerFile canonical v1 record.
    // This is byte equality to the existing provisioning schema, not a
    // second permissive JSON parser or independent external pin.
    const expectedMarker = new TextEncoder().encode(JSON.stringify({
      schema: 1, build: d.artifactPin.build, mode: 'connected',
      runId: d.runId, root: d.paths.root, createdAt: d.marker.createdAt
    }));
    const sha256 = createHash('sha256').update(marker).digest('hex');
    if (marker.length !== d.marker.byteLength || sha256 !== d.marker.sha256 ||
        marker.length !== expectedMarker.length || !marker.every((byte, i) => byte === expectedMarker[i])) refuse();
    return Object.freeze({
      kind: 'local-observation-match' as const,
      observed: Object.freeze({
        pid: d.pid, platform: 'win32' as const, arch: 'x64' as const, packaged: true as const,
        execPath: d.paths.executable, resourcesPath: d.paths.resources, argv, cwd: d.cwd,
        env: d.env, root: d.paths.root, runId: d.runId, descriptorName: d.descriptorName,
        marker: Object.freeze({ path: d.paths.marker, createdAt: d.marker.createdAt, byteLength: marker.length, sha256 })
      }),
      descriptorClaims: d,
      limitations: Object.freeze({
        nativeAuthority: false as const, launcherAuthenticated: false as const, creationFileTimeVerified: false as const,
        artifactVerified: false as const, ntfsIdentityVerified: false as const, jobCustodyVerified: false as const,
        priorExitVerified: false as const, closedLayoutVerified: false as const
      })
    });
  } catch { return refuse(); }
}
