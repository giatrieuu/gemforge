/** U2A canonical preference codec; no I/O or effective capability authority.
 * The binding identifies admitted marker bytes, not authentication or rollback protection. */
import { TRACK_P_CONNECTED_BUILD, TRACK_P_CONNECTED_LANE } from './track-p-connected-policy.js';

export type TrackPPreferenceValues = Readonly<{
  theme: 'dark' | 'light' | 'system';
  appearance: Readonly<{ fontSize: number }> | null;
  dualBrainVerify: boolean;
  geminiWorkerFirst: boolean;
  geminiContextMode: boolean;
}>;
export type TrackPPreferenceBinding = Readonly<{ runId: string; createdAt: number; markerSha256: string }>;
export type TrackPPreferenceSnapshot = Readonly<{ revision: number; preferences: TrackPPreferenceValues }>;

const REFUSED = 'TRACK_P_CONNECTED_PREFERENCES_REFUSED';
const MAX_BYTES = 64 * 1024;
const BINDING_KEYS = ['runId', 'createdAt', 'markerSha256'] as const;
const PREFERENCE_KEYS = ['theme', 'appearance', 'dualBrainVerify', 'geminiWorkerFirst', 'geminiContextMode'] as const;
const ENVELOPE_KEYS = ['schema', 'build', 'lane', ...BINDING_KEYS, 'revision', 'preferences'] as const;

function refuse(): never { throw new Error(REFUSED); }

/** Capture own enumerable data descriptors only. Never call input getters,
 * toJSON, coercions or inherited properties. */
function fields<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return refuse();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return refuse();
  const actual = Reflect.ownKeys(value);
  if (actual.length !== keys.length || actual.some(key => typeof key !== 'string' || !keys.includes(key as K))) return refuse();
  const result = Object.create(null) as Record<K, unknown>;
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return refuse();
    result[key] = descriptor.value;
  }
  return result;
}

function checkedBinding(value: unknown): TrackPPreferenceBinding {
  const { runId, createdAt, markerSha256 } = fields(value, BINDING_KEYS);
  if (typeof runId !== 'string' || runId.length !== 36 || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(runId) ||
      typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt <= 0 ||
      typeof markerSha256 !== 'string' || markerSha256.length !== 64 || !/^[0-9a-f]{64}$/.test(markerSha256)) return refuse();
  return { runId, createdAt, markerSha256 };
}

function checkedRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) return refuse();
  return value;
}

function checkedPreferences(value: unknown): TrackPPreferenceValues {
  const { theme, appearance, dualBrainVerify, geminiWorkerFirst, geminiContextMode } = fields(value, PREFERENCE_KEYS);
  if ((theme !== 'dark' && theme !== 'light' && theme !== 'system') || typeof dualBrainVerify !== 'boolean' ||
      typeof geminiWorkerFirst !== 'boolean' || typeof geminiContextMode !== 'boolean') return refuse();
  let size: TrackPPreferenceValues['appearance'] = null;
  if (appearance !== null) {
    const { fontSize } = fields(appearance, ['fontSize']);
    if (typeof fontSize !== 'number' || !Number.isInteger(fontSize) || fontSize < 12 || fontSize > 18) return refuse();
    size = Object.freeze({ fontSize });
  }
  return Object.freeze({ theme, appearance: size, dualBrainVerify, geminiWorkerFirst, geminiContextMode });
}

export function defaultTrackPPreferenceValues(): TrackPPreferenceValues {
  return Object.freeze({ theme: 'dark', appearance: null, dualBrainVerify: false, geminiWorkerFirst: false, geminiContextMode: false });
}

function canonical(binding: TrackPPreferenceBinding, revision: number, preferences: TrackPPreferenceValues): Uint8Array {
  const encoded = new TextEncoder().encode(JSON.stringify({ schema: 1,
    build: TRACK_P_CONNECTED_BUILD, lane: TRACK_P_CONNECTED_LANE,
    runId: binding.runId, createdAt: binding.createdAt, markerSha256: binding.markerSha256,
    revision, preferences }));
  if (encoded.length > MAX_BYTES) return refuse();
  return encoded;
}

export function encodeTrackPPreferences(binding: TrackPPreferenceBinding, revision: number, preferences: unknown): Uint8Array {
  try { return canonical(checkedBinding(binding), checkedRevision(revision), checkedPreferences(preferences)); }
  catch { return refuse(); }
}

/** Accept genuine byte views (including Buffer) only; use intrinsic metadata
 * rather than any overridden view accessor. Capture bounded private bytes. */
function copyBytes(value: Uint8Array): Uint8Array {
  if (!ArrayBuffer.isView(value)) return refuse();
  const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
  const get = (key: PropertyKey): unknown => Object.getOwnPropertyDescriptor(typedArray, key)!.get!.call(value);
  if (get(Symbol.toStringTag) !== 'Uint8Array') return refuse();
  const length = get('byteLength');
  if (typeof length !== 'number' || length <= 0 || length > MAX_BYTES || Reflect.ownKeys(value).length !== length ||
      !(get('buffer') instanceof ArrayBuffer)) return refuse();
  return new Uint8Array(value);
}

export function decodeTrackPPreferences(bytes: Uint8Array, binding: TrackPPreferenceBinding): TrackPPreferenceSnapshot {
  try {
    const expected = checkedBinding(binding);
    const captured = copyBytes(bytes);
    if (captured[0] === 0xef && captured[1] === 0xbb && captured[2] === 0xbf) return refuse();
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(captured);
    const envelope = fields(JSON.parse(text) as unknown, ENVELOPE_KEYS);
    if (envelope.schema !== 1 || envelope.build !== TRACK_P_CONNECTED_BUILD || envelope.lane !== TRACK_P_CONNECTED_LANE ||
        envelope.runId !== expected.runId || envelope.createdAt !== expected.createdAt || envelope.markerSha256 !== expected.markerSha256) return refuse();
    const revision = checkedRevision(envelope.revision), preferences = checkedPreferences(envelope.preferences);
    // This also rejects duplicate keys, reordered keys, whitespace, alternate
    // number/string encodings and any lossy JSON parse normalization.
    const encoded = canonical(expected, revision, preferences);
    if (encoded.length !== captured.length || encoded.some((byte, i) => byte !== captured[i])) return refuse();
    return Object.freeze({ revision, preferences });
  } catch { return refuse(); }
}
