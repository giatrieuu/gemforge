import { describe, expect, it, vi } from 'vitest';
import {
  defaultTrackPPreferenceValues, encodeTrackPPreferences, decodeTrackPPreferences,
  type TrackPPreferenceBinding
} from '../src/main/track-p-connected-preferences.js';

const binding: TrackPPreferenceBinding = {
  runId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', createdAt: 12345, markerSha256: 'ab'.repeat(32)
};
const defaults = { theme: 'dark', appearance: null, dualBrainVerify: false, geminiWorkerFirst: false, geminiContextMode: false };
const changed = { theme: 'light', appearance: { fontSize: 15 }, dualBrainVerify: true, geminiWorkerFirst: true, geminiContextMode: true };
const envelope = (preferences: unknown = defaults, revision: unknown = 0) => ({
  schema: 1, build: 'GF_TRACK_P_CONNECTED_V1', lane: 'track-p-connected-v1', runId: binding.runId,
  createdAt: binding.createdAt, markerSha256: binding.markerSha256, revision, preferences
});
const bytes = (text: string) => new TextEncoder().encode(text);
const encoded = (value: unknown) => bytes(JSON.stringify(value));
const refusal = 'TRACK_P_CONNECTED_PREFERENCES_REFUSED';
const refuse = (fn: () => unknown) => expect(fn).toThrow(new Error(refusal));

describe('Track P preference codec (synthetic intent only)', () => {
  it('returns only five frozen default preferences', () => {
    const value = defaultTrackPPreferenceValues();
    expect(value).toEqual(defaults);
    expect(Object.isFrozen(value)).toBe(true);
    expect(Reflect.set(value, 'dualBrainVerify', true)).toBe(false);
    expect(defaultTrackPPreferenceValues()).toEqual(defaults);
  });

  it('encodes exact compact canonical envelope in prescribed key order', () => {
    const expected = '{"schema":1,"build":"GF_TRACK_P_CONNECTED_V1","lane":"track-p-connected-v1","runId":"' + binding.runId +
      '","createdAt":12345,"markerSha256":"' + binding.markerSha256 + '","revision":0,"preferences":{"theme":"dark","appearance":null,"dualBrainVerify":false,"geminiWorkerFirst":false,"geminiContextMode":false}}';
    const actual = encodeTrackPPreferences(binding, 0, defaults);
    expect(actual).toBeInstanceOf(Uint8Array);
    expect(actual).toEqual(bytes(expected));
    const reordered = { geminiContextMode: false, geminiWorkerFirst: false, dualBrainVerify: false, appearance: null, theme: 'dark' };
    expect(encodeTrackPPreferences(binding, 0, reordered)).toEqual(actual);
    actual[0] = 0;
    expect(encodeTrackPPreferences(binding, 0, defaults)).toEqual(bytes(expected));
  });

  it.each([0, 1, Number.MAX_SAFE_INTEGER])('roundtrips revision %s with deeply frozen preferences and no authority fields', revision => {
    const input = { ...changed, appearance: { ...changed.appearance } };
    const output = decodeTrackPPreferences(encodeTrackPPreferences(binding, revision, input), binding);
    expect(output).toEqual({ revision, preferences: changed });
    expect(Object.isFrozen(output)).toBe(true);
    expect(Object.isFrozen(output.preferences)).toBe(true);
    expect(Object.isFrozen(output.preferences.appearance)).toBe(true);
    input.appearance.fontSize = 18;
    expect(output.preferences.appearance).toEqual({ fontSize: 15 });
    expect(Reflect.set(output.preferences, 'workers', true)).toBe(false);
    expect(Reflect.set(output.preferences.appearance!, 'fontSize', 18)).toBe(false);
  });

  it.each(['dark', 'light', 'system'])('accepts theme %s and both font size boundaries', theme => {
    for (const fontSize of [12, 18]) {
      const values = { ...defaults, theme, appearance: { fontSize } };
      expect(decodeTrackPPreferences(encodeTrackPPreferences(binding, 0, values), binding).preferences).toEqual(values);
    }
    expect(decodeTrackPPreferences(encodeTrackPPreferences(binding, 0, { ...defaults, theme }), binding).preferences).toEqual({ ...defaults, theme });
  });

  it('accepts a Buffer view with nonzero offset without reading adjacent bytes', () => {
    const data = encodeTrackPPreferences(binding, 1, changed);
    const padded = Buffer.concat([Buffer.from([0, 255]), Buffer.from(data), Buffer.from([255])]);
    expect(decodeTrackPPreferences(padded.subarray(2, -1), binding)).toEqual({ revision: 1, preferences: changed });
  });

  it.each([-1, -0, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '0', null, undefined])('rejects invalid revision %s', revision => {
    refuse(() => encodeTrackPPreferences(binding, revision as number, defaults));
    // JSON.stringify silently normalizes -0/nonfinite numbers; exercise actual noncanonical -0 separately.
    if (!Object.is(revision, -0)) refuse(() => decodeTrackPPreferences(encoded({ ...envelope(), revision }), binding));
  });

  it.each([
    { runId: 'aaaaaaaa-bbbb-1ccc-8ddd-eeeeeeeeeeee' }, { runId: binding.runId.toUpperCase() },
    { runId: binding.runId + '\n' }, { runId: 'foreign' }, { createdAt: 0 }, { createdAt: 1.5 },
    { createdAt: Number.MAX_SAFE_INTEGER + 1 }, { createdAt: '12345' }, { markerSha256: 'AB'.repeat(32) },
    { markerSha256: 'a'.repeat(63) }, { markerSha256: 'a'.repeat(64) + '\n' }, { markerSha256: 123 },
    { secret: 'never disclose' }
  ])('rejects invalid binding %j on encode and decode', invalid => {
    const bad = { ...binding, ...invalid } as TrackPPreferenceBinding;
    refuse(() => encodeTrackPPreferences(bad, 0, defaults));
    refuse(() => decodeTrackPPreferences(encoded(envelope()), bad));
  });

  it.each([
    { runId: '11111111-bbbb-4ccc-8ddd-eeeeeeeeeeee' }, { createdAt: 12346 }, { markerSha256: 'cd'.repeat(32) }
  ])('rejects foreign binding %j', foreign => {
    const other = { ...binding, ...foreign };
    refuse(() => decodeTrackPPreferences(encodeTrackPPreferences(other, 0, defaults), binding));
  });

  const invalidPreferences = [null, [], 'legacy', {}, { ...defaults, theme: 'auto' }, { ...defaults, theme: 'dark\n' },
    { ...defaults, appearance: {} }, { ...defaults, appearance: { fontSize: 11 } }, { ...defaults, appearance: { fontSize: 19 } },
    { ...defaults, appearance: { fontSize: 14.5 } }, { ...defaults, appearance: { fontSize: '14' } },
    { ...defaults, appearance: { fontSize: 14, css: 'x' } }, { ...defaults, appearance: { fontSize: null } },
    { ...defaults, dualBrainVerify: 1 }, { ...defaults, geminiWorkerFirst: 'true' }, { ...defaults, geminiContextMode: null },
    { ...defaults, geminiContextMode: undefined }, { ...defaults, capabilities: { workers: true } }, { ...defaults, readOnly: false },
    { ...defaults, project: '/foreign' }, { ...defaults, provider: 'gemini' }, { ...defaults, port: 34765 }];
  it.each(invalidPreferences.map(value => [value]))('rejects malformed/unsafe preference values %j', invalid => {
    refuse(() => encodeTrackPPreferences(binding, 0, invalid));
    refuse(() => decodeTrackPPreferences(encoded(envelope(invalid)), binding));
  });

  it.each([{ schema: 2 }, { build: 'GF_NATIVE_ISOLATION_DISCONNECTED_V1' }, { lane: 'track-p-connected-v2' },
    { runId: null }, { createdAt: -1 }, { markerSha256: null }, { extra: true }, { preferences: undefined }])('rejects invalid envelope %j', change => {
    refuse(() => decodeTrackPPreferences(encoded({ ...envelope(), ...change }), binding));
  });

  it.each([
    (s: string) => ' ' + s, (s: string) => s + '\n', (s: string) => '\ufeff' + s,
    (s: string) => s.replace('"schema":1', '"schema":1,"schema":1'),
    (s: string) => s.replace('"theme":"dark"', '"theme":"light","theme":"dark"'),
    (s: string) => s.replace('"theme":"dark"', '"theme":"d\\u0061rk"'),
    (s: string) => s.replace('"revision":0', '"revision":-0'),
    (s: string) => s.replace('"revision":0', '"revision":0.0'),
    (s: string) => s.replace('"revision":0', '"revision":0e0'),
    (s: string) => s.replace('"createdAt":12345', '"createdAt":1.2345e4'),
    (s: string) => s.replace('"theme":"dark","appearance":null', '"appearance":null,"theme":"dark"'),
    (s: string) => s.replace('"schema":1,"build":"GF_TRACK_P_CONNECTED_V1"', '"build":"GF_TRACK_P_CONNECTED_V1","schema":1'),
    (s: string) => s.slice(0, -1)
  ])('rejects duplicate, reordered, malformed or noncanonical JSON', modify => {
    refuse(() => decodeTrackPPreferences(bytes(modify(JSON.stringify(envelope()))), binding));
  });

  it('rejects duplicate nested appearance keys even when last value is valid', () => {
    const text = JSON.stringify(envelope(changed)).replace('"fontSize":15', '"fontSize":14,"fontSize":15');
    refuse(() => decodeTrackPPreferences(bytes(text), binding));
  });

  it('rejects malformed UTF-8, empty/oversized byte arrays and nonbyte inputs', () => {
    for (const bad of [new Uint8Array([0xc0, 0xaf]), new Uint8Array([0xff]), new Uint8Array(), new Uint8Array(65537),
      null, '{}', [123, 125], new Uint16Array([123, 125]), new DataView(new ArrayBuffer(2))]) {
      refuse(() => decodeTrackPPreferences(bad as Uint8Array, binding));
    }
    const valid = bytes(JSON.stringify(envelope()));
    const bad = new Uint8Array(valid.length + 1); bad.set(valid); bad[bad.length - 1] = 0x80;
    refuse(() => decodeTrackPPreferences(bad, binding));
  });

  it('rejects accessors, nonenumerable fields, symbols, inherited data and classes without evaluating getters', () => {
    const getter = vi.fn(() => { throw new Error('private/path'); });
    const prefs = Object.defineProperty({ ...defaults }, 'theme', { get: getter });
    const appearance = Object.defineProperty({}, 'fontSize', { enumerable: true, get: getter });
    const secretBinding = Object.defineProperty({ ...binding }, 'markerSha256', { get: getter });
    refuse(() => encodeTrackPPreferences(binding, 0, prefs));
    refuse(() => encodeTrackPPreferences(binding, 0, { ...defaults, appearance }));
    refuse(() => encodeTrackPPreferences(secretBinding, 0, defaults));
    refuse(() => decodeTrackPPreferences(encoded(envelope()), secretBinding));
    expect(getter).not.toHaveBeenCalled();
    for (const value of [Object.assign({ ...defaults }, { [Symbol('extra')]: true }),
      Object.defineProperty({ ...defaults }, 'theme', { enumerable: false }),
      Object.create(defaults), Object.assign(new (class Preferences {})(), defaults),
      { ...defaults, appearance: Object.assign({ fontSize: 14 }, { [Symbol('extra')]: true }) }]) {
      refuse(() => encodeTrackPPreferences(binding, 0, value));
    }
    refuse(() => encodeTrackPPreferences(Object.assign({ ...binding }, { [Symbol('extra')]: true }), 0, defaults));
  });

  it('sanitizes throwing proxies and rejects extra byte-array properties without invoking accessors', () => {
    const proxy = new Proxy(defaults, { ownKeys() { throw new Error('private/path'); } });
    refuse(() => encodeTrackPPreferences(binding, 0, proxy));
    const data = encoded(envelope()); const getter = vi.fn(() => { throw new Error('private'); });
    Object.defineProperty(data, 'byteLength', { get: getter });
    refuse(() => decodeTrackPPreferences(data, binding));
    expect(getter).not.toHaveBeenCalled();
  });
});
