import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { matchTrackPDiscoveryLocalObservations as match } from '../src/main/track-p-connected-discovery-admission.js';
import { encodeTrackPNativeBootDescriptor, type TrackPNativeBootDescriptor,
  type TrackPNativeRole, type TrackPNativeVariant } from '../src/main/track-p-connected-native-manifest.js';
import { getTrackPNativeFixturePolicy, trackPNativeDescriptorName,
  trackPNativeReceiptName } from '../src/main/track-p-connected-native-layout.js';
import { TRACK_P_CONNECTED_BUILD, TRACK_P_CONNECTED_LANE } from '../src/main/track-p-connected-policy.js';

const REFUSED = 'TRACK_P_DISCOVERY_OBSERVATION_REFUSED';
const runId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const boots = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333'] as const;
const sha = (v: Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (ch: string) => ch.repeat(64);
const utf8 = (v: string) => new TextEncoder().encode(v);
const stageBase = 'R:\\Fixture Workspace\\outputs\\gf-g2-20261130';
const root = stageBase + '\\native-pragmatic-runs-v1\\' + runId;
const candidate = stageBase + '\\candidate-pragmatic-v1\\win-unpacked';
const resources = candidate + '\\resources';
const runtime = root + '\\runtime';
const paths = {
  stageBase, candidate, resources, executable: candidate + '\\GemForge.exe', asar: resources + '\\app.asar',
  root, marker: root + '\\track-p-run.json', userData: runtime + '\\userData', sessionData: runtime + '\\sessionData',
  logs: runtime + '\\logs', crashDumps: runtime + '\\crashDumps', temp: runtime + '\\temp',
  project: root + '\\synthetic-project', evidence: root + '\\evidence',
  localAppData: stageBase + '\\track-p\\runtime-integration\\custody\\' + runId + '\\localAppData'
};
const SystemRoot = 'S:\\Windows';
const env = {
  SystemRoot, WINDIR: SystemRoot, SystemDrive: 'S:', OS: 'Windows_NT' as const,
  PROCESSOR_ARCHITECTURE: 'AMD64' as const, NUMBER_OF_PROCESSORS: '12',
  ComSpec: SystemRoot + '\\System32\\cmd.exe',
  PATH: [SystemRoot + '\\System32', SystemRoot, SystemRoot + '\\System32\\Wbem'].join(';'),
  LOCALAPPDATA: paths.localAppData, TEMP: paths.temp, TMP: paths.temp, TMPDIR: paths.temp
};
// Independent fixed marker schema/order from launcher EncodeMarkerFile,
// not a round-trip through the module under test.
const marker = {
  schema: 1, build: TRACK_P_CONNECTED_BUILD, mode: 'connected', runId, root, createdAt: 1764547200000
};
const goodMarker = () => utf8(JSON.stringify(marker));
function fixture(role: TrackPNativeRole = 'primary', variant: TrackPNativeVariant = 'discovery') {
  const sequence = ({ primary: 1, secondary: 2, restart: 3 } as const)[role];
  const bootId = boots[sequence - 1]!;
  const markerBytes = goodMarker(), policy = getTrackPNativeFixturePolicy(variant);
  const preferences = variant === 'discovery' ? null : { revision: role === 'primary' ? 0 : 1, sha256: digest('a'), bytes: 345 };
  const d: TrackPNativeBootDescriptor = {
    schema: 1, artifactPin: { schema: 1, build: TRACK_P_CONNECTED_BUILD, lane: TRACK_P_CONNECTED_LANE,
      variant, policyId: policy.id, policySha256: policy.digest, artifactManifestSha256: digest('b'),
      exeSha256: digest('c'), asarSha256: digest('d'), treeSha256: digest('e'), fileCount: 319, totalBytes: 618048586 },
    runId, bootId, role, sequence, priorBootIds: boots.slice(0, sequence - 1),
    pid: 12345 + sequence, creationFileTime: '18446744073709551615',
    marker: { createdAt: marker.createdAt, byteLength: markerBytes.length, sha256: sha(markerBytes) },
    preferences, paths: { ...paths }, argv: ['--gf-track-p-root', root, '--gf-connected'], cwd: root, env: { ...env },
    descriptorName: trackPNativeDescriptorName(role),
    startupReceiptName: role === 'secondary' ? null : trackPNativeReceiptName(bootId, 'startup'),
    shutdownReceiptName: role === 'secondary' ? null : trackPNativeReceiptName(bootId, 'shutdown'),
    previousExit: role === 'restart' ? { bootId: boots[0], shutdownReceiptName: trackPNativeReceiptName(boots[0], 'shutdown'),
      shutdownSha256: digest('1'), closedLayoutSha256: digest('2'), exitCode: 0, jobActive: 0,
      ambiguousEffect: false, preferences } : null
  };
  return { d, input: {
    descriptorBytes: encodeTrackPNativeBootDescriptor(d), descriptorName: d.descriptorName, pid: d.pid,
    platform: 'win32', arch: 'x64', packaged: true, execPath: d.paths.executable, resourcesPath: d.paths.resources,
    argv: [d.paths.executable, ...d.argv], cwd: root, env: { ...env }, root, runId, markerPath: d.paths.marker, markerBytes
  } };
}
function refused(value: unknown): void { expect(() => match(value)).toThrow(REFUSED); }
function frozen(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  expect(Object.isFrozen(value)).toBe(true);
  for (const child of Object.values(value)) frozen(child);
}

describe('RI-D2 supplied local consistency, not native admission', () => {
  it.each(['primary', 'secondary', 'restart'] as const)('matches %s structural observations, with all external proof false', role => {
    const { d, input } = fixture(role), result = match(input);
    expect(Object.keys(result)).toEqual(['kind', 'observed', 'descriptorClaims', 'limitations']);
    expect(result.kind).toBe('local-observation-match');
    expect(result.descriptorClaims).toEqual(d);
    expect(result.observed).toEqual({
      pid: d.pid, platform: 'win32', arch: 'x64', packaged: true, execPath: paths.executable,
      resourcesPath: paths.resources, argv: input.argv, cwd: root, env, root, runId, descriptorName: d.descriptorName,
      marker: { path: paths.marker, ...d.marker }
    });
    expect(result.limitations).toEqual({
      nativeAuthority: false, launcherAuthenticated: false, creationFileTimeVerified: false,
      artifactVerified: false, ntfsIdentityVerified: false, jobCustodyVerified: false,
      priorExitVerified: false, closedLayoutVerified: false
    });
    frozen(result);
    input.descriptorBytes.fill(0); input.markerBytes.fill(0); input.argv[0] = 'foreign';
    input.env.TEMP = 'foreign';
    expect(result.observed.argv[0]).toBe(paths.executable);
    expect(result.observed.env.TEMP).toBe(paths.temp);
    expect(result.descriptorClaims).toEqual(d);
  });

  it('accepts Buffer bytes and null-prototype data without reading ambient state', () => {
    const { input } = fixture();
    const copied = Object.assign(Object.create(null), input, {
      descriptorBytes: Buffer.from(input.descriptorBytes), markerBytes: Buffer.from(input.markerBytes),
      env: Object.assign(Object.create(null), input.env)
    });
    expect(match(copied).kind).toBe('local-observation-match');
  });

  it('does not convert self-consistent descriptor claims into custody or prior-exit proof', () => {
    const { d, input } = fixture('restart');
    const changed = { ...d, creationFileTime: '1', artifactPin: { ...d.artifactPin, asarSha256: digest('9') },
      previousExit: { ...d.previousExit!, closedLayoutSha256: digest('8') } };
    const result = match({ ...input, descriptorBytes: encodeTrackPNativeBootDescriptor(changed) });
    expect(result.descriptorClaims).toEqual(changed);
    expect(result.limitations.launcherAuthenticated).toBe(false);
    expect(result.limitations.priorExitVerified).toBe(false);
    expect(result.limitations.creationFileTimeVerified).toBe(false);
    expect(result.limitations.artifactVerified).toBe(false);
  });

  it.each(['primary', 'secondary', 'restart'] as const)('refuses coherent runtime %s even if every observation matches', role => {
    refused(fixture(role, 'runtime').input);
  });

  const drift: [string, unknown][] = [
    ['pid', 0], ['pid', 12347], ['pid', '12346'], ['pid', 4294967296],
    ['platform', 'linux'], ['arch', 'ia32'], ['packaged', false], ['packaged', 1],
    ['execPath', paths.executable.toLowerCase()], ['execPath', candidate + '\\Electron.exe'],
    ['resourcesPath', candidate], ['cwd', candidate], ['cwd', root + '\\'],
    ['root', root.toLowerCase()], ['runId', boots[0]],
    ['markerPath', paths.marker + ':ads'], ['markerPath', paths.marker.toLowerCase()],
    ['descriptorName', trackPNativeDescriptorName('secondary')], ['descriptorName', 'evidence/../launch-primary.json']
  ];
  it.each(drift)('rejects observed %s mismatch %j', (key, value) => {
    refused({ ...fixture().input, [key]: value });
  });

  it('requires the exact full argv with executable and three app args, dense data only', () => {
    const { input } = fixture(), args = input.argv;
    const getter = vi.fn(() => args[1]), trap = vi.fn(() => args.length);
    const sparse = [...args]; delete sparse[1];
    const hidden = Object.defineProperty([...args], '1', { enumerable: false });
    const accessor = Object.defineProperty([...args], '1', { enumerable: true, get: getter });
    for (const argv of [args.slice(1), [...args, '--extra'], [...args].reverse(),
      [args[0], args[1], args[2], '--GF-CONNECTED'], sparse, hidden, accessor,
      Object.assign([...args], { extra: true }), new Proxy(args, { get: trap })]) refused({ ...input, argv });
    expect(getter).not.toHaveBeenCalled(); expect(trap).not.toHaveBeenCalled();
  });

  it('requires exactly the twelve canonical environment fields and values, without aliases or overrides', () => {
    const { input } = fixture();
    for (const key of Object.keys(env) as Array<keyof typeof env>) {
      const missing = { ...input.env }; Reflect.deleteProperty(missing, key);
      refused({ ...input, env: missing });
      refused({ ...input, env: { ...input.env, [key]: '' } });
      refused({ ...input, env: { ...input.env, [key]: 'foreign' } });
    }
    for (const key of ['APPDATA', 'USERPROFILE', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE',
      'GF_TRACK_P_RUNTIME', 'gf_track_p_runtime_discovery_build', 'GF_CONNECTED_BUILD_OTHER', 'PATH_ALIAS',
      'Path', 'localappdata', 'UNRELATED']) {
      refused({ ...input, env: { ...input.env, [key]: '1' } });
      refused({ ...input, env: { ...input.env, [key]: '' } });
      refused({ ...input, env: { ...input.env, [key]: undefined } });
    }
    const alias = { ...env, Path: env.PATH };
    Reflect.deleteProperty(alias, 'PATH');
    refused({ ...input, env: alias });
    const reversed = Object.fromEntries(Object.entries(env).reverse());
    expect(match({ ...input, env: reversed }).observed.env).toEqual(env);
  });

  it('rejects wrong descriptor role/name, invalid bytes and discovery preference payload', () => {
    const { d, input } = fixture();
    const raw = new TextDecoder().decode(input.descriptorBytes);
    for (const descriptorBytes of [utf8(' ' + raw), utf8(raw + '\n'),
      utf8(raw.replace('"schema":1', '"schema":1,"schema":1')),
      utf8(JSON.stringify(Object.fromEntries(Object.entries(d).reverse()))),
      utf8(raw.replace('"preferences":null', '"preferences":{"revision":0,"sha256":"' + digest('f') + '","bytes":1}')),
      utf8(raw.replace('"descriptorName":"evidence/launch-primary.json"', '"descriptorName":"evidence/launch-secondary.json"')),
      new Uint8Array(65537), new Uint8Array(0), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), input.descriptorBytes]),
      new Uint8Array(new SharedArrayBuffer(input.descriptorBytes.length))]) refused({ ...input, descriptorBytes });
  });

  it('rejects independent marker byte length and digest drift before accepting any observation', () => {
    const { d, input } = fixture();
    const changed = new Uint8Array(input.markerBytes); changed[0] = changed[0]! ^ 1;
    refused({ ...input, markerBytes: changed });
    refused({ ...input, markerBytes: utf8('{}') });
    for (const markerPin of [{ ...d.marker, byteLength: d.marker.byteLength + 1 },
      { ...d.marker, sha256: digest('9') }]) refused({ ...input, descriptorBytes: encodeTrackPNativeBootDescriptor({ ...d, marker: markerPin }) });
  });

  it('rejects malformed or foreign marker even if descriptor length and hash are coherently repinned', () => {
    const { d, input } = fixture(), raw = JSON.stringify(marker);
    const malformed = [
      utf8(raw + '\n'), utf8(' ' + raw), utf8(raw.replace('"schema":1', '"schema":1,"schema":1')),
      utf8(JSON.stringify(Object.fromEntries(Object.entries(marker).reverse()))),
      utf8(JSON.stringify({ ...marker, schema: 2 })), utf8(JSON.stringify({ ...marker, mode: 'foreign' })),
      utf8(JSON.stringify({ ...marker, build: 'foreign' })), utf8(JSON.stringify({ ...marker, runId: boots[0] })),
      utf8(JSON.stringify({ ...marker, root: candidate })), utf8(JSON.stringify({ ...marker, createdAt: marker.createdAt + 1 })),
      utf8(JSON.stringify({ ...marker, extra: false })), utf8(raw.replace('"schema":1', '"schema":1.0')),
      utf8(raw.replace('"schema"', '"\\u0073chema"')), Uint8Array.of(0xff),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), input.markerBytes])
    ];
    for (const markerBytes of malformed) {
      const descriptorBytes = encodeTrackPNativeBootDescriptor({
        ...d, marker: { ...d.marker, byteLength: markerBytes.length, sha256: sha(markerBytes) }
      });
      refused({ ...input, markerBytes, descriptorBytes });
    }
  });

  it('rejects unbounded/non-genuine bytes and never invokes getters, proxies or inherited data', () => {
    const { input } = fixture(), getter = vi.fn(() => input.markerBytes), trap = vi.fn(() => []);
    const custom = Object.defineProperty(goodMarker(), 'byteLength', { get: getter });
    const revoked = Proxy.revocable(goodMarker(), {}); revoked.revoke();
    for (const markerBytes of [new Uint8Array(8193), new Uint8Array(0), Array.from(goodMarker()),
      new Uint16Array(2), new DataView(goodMarker().buffer), custom, revoked.proxy,
      new Proxy(goodMarker(), { ownKeys: trap }), new Uint8Array(new SharedArrayBuffer(goodMarker().length)),
      Object.assign(goodMarker(), { extra: true })]) refused({ ...input, markerBytes });
    const missing = { ...input }; Reflect.deleteProperty(missing, 'root');
    for (const bad of [null, missing, Object.create(input), { ...input, authority: true },
      { ...input, [Symbol('extra')]: true }, new Proxy(input, { ownKeys: trap }),
      Object.defineProperty({ ...input }, 'descriptorBytes', { enumerable: true, get: getter }),
      { ...input, env: new Proxy(env, { ownKeys: trap }) },
      { ...input, env: Object.defineProperty({ ...env }, 'TEMP', { enumerable: true, get: getter }) }]) refused(bad);
    expect(getter).not.toHaveBeenCalled(); expect(trap).not.toHaveBeenCalled();
  });
});
