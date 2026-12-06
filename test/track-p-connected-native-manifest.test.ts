import { describe, expect, it, vi } from 'vitest';
import {
  decodeTrackPNativeArtifactPin, encodeTrackPNativeArtifactPin, validateTrackPNativeArtifactPin,
  decodeTrackPNativeBootDescriptor, encodeTrackPNativeBootDescriptor, validateTrackPNativeBootDescriptor,
  parseUntrustedTrackPNativeBootDescriptor,
  planTrackPDiscoveryLocalLaunch,
  type TrackPNativeArtifactPin, type TrackPNativeBootDescriptor, type TrackPNativeRole, type TrackPNativeVariant
} from '../src/main/track-p-connected-native-manifest.js';
import { getTrackPNativeFixturePolicy, trackPNativeDescriptorName, trackPNativeReceiptName } from '../src/main/track-p-connected-native-layout.js';
import { TRACK_P_CONNECTED_BUILD, TRACK_P_CONNECTED_LANE } from '../src/main/track-p-connected-policy.js';

const REFUSED = 'TRACK_P_NATIVE_MANIFEST_REFUSED';
const runId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const boots = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333'] as const;
const digest = (character: string) => character.repeat(64);
const stage = 'R:\\Fixture Workspace\\outputs\\gf-g2-20261130';
const system = 'S:\\Windows';
const roleSequence = { primary: 1, secondary: 2, restart: 3 } as const;
function artifact(variant: TrackPNativeVariant = 'runtime'): TrackPNativeArtifactPin {
  const policy = getTrackPNativeFixturePolicy(variant);
  return {
    schema: 1, build: TRACK_P_CONNECTED_BUILD, lane: TRACK_P_CONNECTED_LANE, variant,
    policyId: policy.id, policySha256: policy.digest, artifactManifestSha256: digest('a'), exeSha256: digest('b'),
    asarSha256: digest('c'), treeSha256: digest('d'), fileCount: 319, totalBytes: 618048586
  };
}
function boot(role: TrackPNativeRole = 'primary', variant: TrackPNativeVariant = 'runtime',
  stageBase = stage, SystemRoot = system): TrackPNativeBootDescriptor {
  const sequence = roleSequence[role], bootId = boots[sequence - 1]!;
  const priorBootIds = boots.slice(0, sequence - 1);
  const candidate = stageBase + '\\candidate-pragmatic-v1\\win-unpacked';
  const resources = candidate + '\\resources', root = stageBase + '\\native-pragmatic-runs-v1\\' + runId;
  const runtime = root + '\\runtime';
  const paths = {
    stageBase, candidate, resources, executable: candidate + '\\GemForge.exe', asar: resources + '\\app.asar',
    root, marker: root + '\\track-p-run.json', userData: runtime + '\\userData', sessionData: runtime + '\\sessionData',
    logs: runtime + '\\logs', crashDumps: runtime + '\\crashDumps', temp: runtime + '\\temp', project: root + '\\synthetic-project',
    evidence: root + '\\evidence', localAppData: stageBase + '\\track-p\\runtime-integration\\custody\\' + runId + '\\localAppData'
  };
  const preferences = variant === 'discovery' ? null : { revision: role === 'primary' ? 0 : 7, sha256: digest('e'), bytes: 345 };
  return {
    schema: 1, artifactPin: artifact(variant), runId, bootId, role, sequence, priorBootIds,
    pid: 12345 + sequence, creationFileTime: '133900000000000001',
    marker: { createdAt: 12345, sha256: digest('f'), byteLength: 350 }, preferences, paths,
    argv: ['--gf-track-p-root', root, '--gf-connected'], cwd: root,
    env: { SystemRoot, WINDIR: SystemRoot, SystemDrive: SystemRoot.slice(0, 2), OS: 'Windows_NT',
      PROCESSOR_ARCHITECTURE: 'AMD64', NUMBER_OF_PROCESSORS: '12', ComSpec: SystemRoot + '\\System32\\cmd.exe',
      PATH: [SystemRoot + '\\System32', SystemRoot, SystemRoot + '\\System32\\Wbem'].join(';'),
      LOCALAPPDATA: paths.localAppData, TEMP: paths.temp, TMP: paths.temp, TMPDIR: paths.temp },
    descriptorName: trackPNativeDescriptorName(role),
    startupReceiptName: role === 'secondary' ? null : trackPNativeReceiptName(bootId, 'startup'),
    shutdownReceiptName: role === 'secondary' ? null : trackPNativeReceiptName(bootId, 'shutdown'),
    previousExit: role === 'restart' ? { bootId: boots[0], shutdownReceiptName: trackPNativeReceiptName(boots[0], 'shutdown'),
      shutdownSha256: digest('1'), closedLayoutSha256: digest('2'), exitCode: 0, jobActive: 0, ambiguousEffect: false,
      preferences: preferences ? { ...preferences } : null } : null
  };
}
function frozen(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  expect(Object.isFrozen(value)).toBe(true);
  for (const item of Object.values(value)) frozen(item);
}
function refused(fn: () => unknown): void { expect(fn).toThrow(REFUSED); }
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const bytes = (value: string) => new TextEncoder().encode(value);
const withField = (value: object, key: PropertyKey, field: unknown): object => ({ ...value, [key]: field });

describe('RI-D4a pure pre-read Discovery launch plan', () => {
  function launch() {
    const d = boot('primary', 'discovery');
    return { pid: d.pid, platform: 'win32', arch: 'x64', packaged: true,
      execPath: d.paths.executable, resourcesPath: d.paths.resources, argv: [d.paths.executable, ...d.argv],
      cwd: d.cwd, env: { ...d.env } };
  }
  it('derives exact fixed paths before descriptor or IO, with immutable copied data', () => {
    const input = launch(), d = boot('primary', 'discovery');
    const plan = planTrackPDiscoveryLocalLaunch(input);
    expect(plan).toEqual({ ...input, root: d.paths.root, runId: d.runId, paths: d.paths });
    frozen(plan);
    input.argv[2] = 'foreign'; input.env.TEMP = 'foreign';
    expect(plan.argv[2]).toBe(d.paths.root);
    expect(plan.env.TEMP).toBe(d.paths.temp);
    expect(plan).not.toHaveProperty('descriptorClaims');
    expect(plan).not.toHaveProperty('bootId');
    expect(plan).not.toHaveProperty('permit');
    // Original independent descriptor decoder remains exact.
    expect(decodeTrackPNativeBootDescriptor(encodeTrackPNativeBootDescriptor(d), d)).toEqual(d);
  });
  it.each([
    ['pid', 0], ['pid', 0x100000000], ['pid', -0], ['platform', 'linux'], ['arch', 'arm64'],
    ['packaged', false], ['execPath', 'R:\\Other\\GemForge.exe'], ['resourcesPath', stage + '\\resources'],
    ['cwd', stage], ['resourcesPath', 'R:\\Fixture Workspace\\outputs\\gf-g2-20261130\\candidate-pragmatic-v1\\win-unpacked\\Resources']
  ])('rejects invalid launch %s=%j', (key, value) => {
    refused(() => planTrackPDiscoveryLocalLaunch({ ...launch(), [String(key)]: value }));
  });
  it.each(['missing-exe', 'extra', 'wrong-flag', 'foreign-root', 'uppercase-id', 'alias', 'traversal', 'wrong-exe'] as const)(
    'rejects %s argv before any lookup', mode => {
      const input = launch();
      if (mode === 'missing-exe') input.argv.shift();
      if (mode === 'extra') input.argv.push('--extra');
      if (mode === 'wrong-flag') input.argv[3] = '--gf-disconnected';
      if (mode === 'foreign-root') input.argv[2] = 'C:\\Foreign\\' + runId;
      if (mode === 'uppercase-id') input.argv[2] = input.argv[2]!.toUpperCase();
      if (mode === 'alias') input.argv[2] = input.argv[2]! + '.';
      if (mode === 'traversal') input.argv[2] = input.argv[2]! + '\\..';
      if (mode === 'wrong-exe') input.argv[0] = 'R:\\Foreign\\GemForge.exe';
      refused(() => planTrackPDiscoveryLocalLaunch(input));
    });
  it.each(['extra','empty-override','undefined-extra','case-alias','foreign-local','temp-drift','path-extra','missing'] as const)(
    'rejects exact environment %s', mode => {
      const input = launch(), env: Record<string, unknown> = { ...input.env };
      if (mode === 'extra') env.APPDATA = 'R:\\Foreign';
      if (mode === 'empty-override') env.GF_TRACK_P_RUNTIME_BUILD = '';
      if (mode === 'undefined-extra') env.GF_CONNECTED_BUILD_UNUSED = undefined;
      if (mode === 'case-alias') { env.localappdata = env.LOCALAPPDATA; delete env.LOCALAPPDATA; }
      if (mode === 'foreign-local') env.LOCALAPPDATA = 'R:\\Foreign';
      if (mode === 'temp-drift') env.TMPDIR = 'R:\\Other';
      if (mode === 'path-extra') env.PATH += ';R:\\Other';
      if (mode === 'missing') delete env.TEMP;
      refused(() => planTrackPDiscoveryLocalLaunch({ ...input, env }));
    });
  it('rejects getters, proxies, sparse array, extra fields and forged descriptor without invoking traps', () => {
    const trap = vi.fn(() => { throw new Error('fixture trap'); });
    const input = launch();
    const sparse = [...input.argv]; delete sparse[2];
    const arrayGetter = Object.defineProperty([...input.argv], '2', { enumerable: true, get: trap });
    for (const value of [new Proxy(input, { ownKeys: trap }), Object.defineProperty({ ...input }, 'pid', { get: trap }),
      { ...input, env: new Proxy(input.env, { ownKeys: trap }) },
      { ...input, env: Object.defineProperty({ ...input.env }, 'TEMP', { get: trap }) },
      { ...input, argv: arrayGetter }, { ...input, argv: sparse }, { ...input, argv: new Proxy(input.argv, { get: trap }) },
      { ...input, descriptorBytes: encodeTrackPNativeBootDescriptor(boot()) }, { ...input, [Symbol('extra')]: true }])
      refused(() => planTrackPDiscoveryLocalLaunch(value));
    expect(trap).not.toHaveBeenCalled();
  });
});

describe('RI-3 pure artifact pin', () => {
  it.each(['discovery', 'runtime'] as const)('round trips independently expected %s pin with exact canonical bytes', variant => {
    const actual = artifact(variant), expected = artifact(variant);
    const encoded = encodeTrackPNativeArtifactPin(actual);
    expect(text(encoded)).toBe(JSON.stringify(expected));
    const decoded = decodeTrackPNativeArtifactPin(Buffer.from(encoded), expected);
    expect(decoded).toEqual(expected); expect(decoded).not.toBe(actual); frozen(decoded);
    const captured = validateTrackPNativeArtifactPin(actual, expected);
    expect(captured).toEqual(decoded); frozen(captured);
    expect(encodeTrackPNativeArtifactPin(captured)).toEqual(encoded);
  });
  it.each([
    ['schema', 2], ['build', 'foreign'], ['lane', 'foreign'], ['variant', 'native'],
    ['policyId', 'caller-allowlist'], ['policySha256', digest('0')],
    ['artifactManifestSha256', digest('A')], ['exeSha256', 'abc'], ['asarSha256', digest('g')],
    ['treeSha256', digest('a') + '\n'], ['fileCount', 0], ['fileCount', 1], ['fileCount', 1_000_001], ['fileCount', '319'],
    ['fileCount', 1.5], ['totalBytes', -0], ['totalBytes', 0], ['totalBytes', 1], ['totalBytes', Infinity],
    ['totalBytes', Number.MAX_SAFE_INTEGER + 1], ['totalBytes', '10']
  ])('rejects invalid artifact %s=%s', (key, value) => {
    refused(() => encodeTrackPNativeArtifactPin(withField(artifact(), String(key), value)));
  });
  it('refuses structurally valid but independently different artifact digest/count/variant', () => {
    const expected = artifact();
    for (const actual of [{ ...expected, treeSha256: digest('0') }, { ...expected, totalBytes: expected.totalBytes + 1 },
      { ...expected, fileCount: 2 }, artifact('discovery')]) {
      const encoded = encodeTrackPNativeArtifactPin(actual);
      refused(() => decodeTrackPNativeArtifactPin(encoded, expected));
      refused(() => validateTrackPNativeArtifactPin(actual, expected));
    }
    refused(() => decodeTrackPNativeArtifactPin(encodeTrackPNativeArtifactPin(expected), undefined));
  });
  it('rejects inherited, accessor, symbol, proxy, extra and missing pin data without getter/trap calls', () => {
    const expected = artifact(), getter = vi.fn(() => expected.schema), trap = vi.fn(() => Reflect.ownKeys(expected));
    const { schema: _schema, ...missing } = expected;
    const revoked = Proxy.revocable(expected, {}); revoked.revoke();
    for (const actual of [null, [], missing, { ...expected, callback: getter }, { ...expected, [Symbol('extra')]: 1 },
      Object.create(expected), Object.defineProperty({ ...expected }, 'schema', { enumerable: true, get: getter }),
      new Proxy(expected, { ownKeys: trap }), revoked.proxy]) {
      refused(() => encodeTrackPNativeArtifactPin(actual));
      refused(() => validateTrackPNativeArtifactPin(expected, actual));
    }
    expect(getter).not.toHaveBeenCalled(); expect(trap).not.toHaveBeenCalled();
  });
});

describe('RI-3 pure launcher descriptor', () => {
  for (const variant of ['discovery', 'runtime'] as const) {
    it.each(['primary', 'secondary', 'restart'] as const)('round trips ' + variant + ' %s with fixed paths, names, environment and prior boot proof', role => {
      const expected = boot(role, variant), actual = boot(role, variant);
      const encoded = encodeTrackPNativeBootDescriptor(actual);
      expect(text(encoded)).toBe(JSON.stringify(expected));
      const decoded = decodeTrackPNativeBootDescriptor(encoded, expected);
      expect(decoded).toEqual(expected); frozen(decoded);
      expect(validateTrackPNativeBootDescriptor(actual, expected)).toEqual(decoded);
      expect(decoded.descriptorName).toBe('evidence/launch-' + role + '.json');
      expect(decoded.startupReceiptName).toBe(role === 'secondary' ? null : 'evidence/' + decoded.bootId + '-startup.json');
      expect(decoded.shutdownReceiptName).toBe(role === 'secondary' ? null : 'evidence/' + decoded.bootId + '-shutdown.json');
      if (role === 'restart') {
        expect(decoded.previousExit?.bootId).toBe(boots[0]);
        expect(decoded.previousExit?.shutdownReceiptName).toBe('evidence/' + boots[0] + '-shutdown.json');
        expect(decoded.previousExit?.preferences).toEqual(decoded.preferences);
      }
      expect(decoded.paths.localAppData).toBe(stage + '\\track-p\\runtime-integration\\custody\\' + runId + '\\localAppData');
      // Subsequent source mutations cannot change frozen captured data.
      const mutable = structuredClone({ ...actual, marker: { ...actual.marker }, paths: { ...actual.paths }, priorBootIds: [...actual.priorBootIds] });
      const captured = validateTrackPNativeBootDescriptor(mutable, expected);
      mutable.marker.createdAt++; mutable.paths.root = 'R:\\Other'; mutable.priorBootIds.push(boots[0]);
      expect(captured).toEqual(decoded);
    });
  }

  it('requires the independently expected exact descriptor, including alternate structurally valid boot/stage/system identities', () => {
    const expected = boot('restart');
    const altered = [
      boot('primary'), boot('restart', 'discovery'), boot('restart', 'runtime', 'R:\\Other\\outputs\\gf-g2-20261130'),
      boot('restart', 'runtime', stage, 'T:\\Windows'),
      { ...expected, pid: expected.pid + 1 }, { ...expected, creationFileTime: '2' },
      { ...expected, marker: { ...expected.marker, sha256: digest('1') } },
      { ...expected, artifactPin: { ...expected.artifactPin, exeSha256: digest('2') } },
      { ...expected, previousExit: { ...expected.previousExit!, shutdownSha256: digest('3') } },
      { ...expected, previousExit: { ...expected.previousExit!, closedLayoutSha256: digest('4') } },
      { ...expected, preferences: { ...expected.preferences!, revision: 6 },
        previousExit: { ...expected.previousExit!, preferences: { ...expected.preferences!, revision: 6 } } }
    ];
    for (const actual of altered) {
      const encoded = encodeTrackPNativeBootDescriptor(actual);
      refused(() => decodeTrackPNativeBootDescriptor(encoded, expected));
      refused(() => validateTrackPNativeBootDescriptor(actual, expected));
    }
    refused(() => decodeTrackPNativeBootDescriptor(encodeTrackPNativeBootDescriptor(expected), undefined));
    refused(() => validateTrackPNativeBootDescriptor(expected, undefined));
  });

  it.each([
    'r:\\Fixture Workspace\\outputs\\gf-g2-20261130', 'R:relative\\outputs\\gf-g2-20261130',
    '\\\\server\\share\\outputs\\gf-g2-20261130', '\\\\?\\R:\\Fixture\\outputs\\gf-g2-20261130',
    '\\\\.\\R:\\Fixture\\outputs\\gf-g2-20261130', 'R:/Fixture/outputs/gf-g2-20261130',
    'R:\\Fixture\\..\\outputs\\gf-g2-20261130', 'R:\\Fixture\\.\\outputs\\gf-g2-20261130',
    'R:\\Fixture\\\\outputs\\gf-g2-20261130', 'R:\\FIXTUR~1\\outputs\\gf-g2-20261130',
    'R:\\Fixture:stream\\outputs\\gf-g2-20261130', 'R:\\CON.txt\\outputs\\gf-g2-20261130',
    'R:\\LPT¹.txt\\outputs\\gf-g2-20261130', 'R:\\CONIN$\\outputs\\gf-g2-20261130',
    'R:\\Fixture.\\outputs\\gf-g2-20261130', 'R:\\Fixture \\outputs\\gf-g2-20261130',
    'R:\\Fixture\\Outputs\\gf-g2-20261130', 'R:\\Fixture\\outputs\\wrong',
    'R:\\Fixtur\u0000e\\outputs\\gf-g2-20261130', 'R:\\Fixtur\uD800e\\outputs\\gf-g2-20261130',
    'R:\\Fixtur\u202Ee\\outputs\\gf-g2-20261130', 'R:\\Fixture%20Workspace\\outputs\\gf-g2-20261130',
    'R:\\Fixture#Workspace\\outputs\\gf-g2-20261130',
    'R:\\e\u0301\\outputs\\gf-g2-20261130', 'R:\\' + 'a'.repeat(256) + '\\outputs\\gf-g2-20261130',
    'R:\\' + 'a\\'.repeat(63) + 'outputs\\gf-g2-20261130',
    'R:\\' + ('a'.repeat(250) + '\\').repeat(17) + 'outputs\\gf-g2-20261130'
  ])('rejects invalid Windows stageBase %j even if all derived claims agree', stageBase => {
    refused(() => encodeTrackPNativeBootDescriptor(boot('primary', 'runtime', stageBase)));
  });

  it('checks all path roles exactly, including case, run-owned custody and five app paths', () => {
    const value = boot();
    for (const key of Object.keys(value.paths) as Array<keyof typeof value.paths>) {
      if (key === 'stageBase') continue;
      refused(() => encodeTrackPNativeBootDescriptor({ ...value, paths: { ...value.paths, [key]: value.paths[key] + '\\wrong' } }));
    }
    refused(() => encodeTrackPNativeBootDescriptor({ ...value, paths: { ...value.paths, candidate: value.paths.candidate.toUpperCase() } }));
    const foreignSpelling = boot('primary', 'runtime', stage.replace('Fixture Workspace', 'fixture workspace'));
    refused(() => validateTrackPNativeBootDescriptor(foreignSpelling, value));
    refused(() => encodeTrackPNativeBootDescriptor({ ...value, cwd: value.paths.candidate }));
    refused(() => encodeTrackPNativeBootDescriptor({ ...value, argv: ['--gf-track-p-root', value.paths.root, '--gf-connected', '--extra'] }));
    refused(() => encodeTrackPNativeBootDescriptor({ ...value, argv: ['--gf-connected', value.paths.root, '--gf-track-p-root'] }));
  });

  it('rejects every extra ambient environment entry and verifies exact pinned system environment', () => {
    const value = boot();
    for (const extra of ['APPDATA', 'USERPROFILE', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE',
      'GF_TRACK_P_RUNTIME_BUILD', 'CLF_BRIDGE_PORT', 'COS_GEMINI_STAGING', 'Path', 'localappdata', 'TOKEN']) {
      refused(() => encodeTrackPNativeBootDescriptor({ ...value, env: { ...value.env, [extra]: 'foreign' } }));
    }
    for (const [key, bad] of Object.entries({ WINDIR: 'T:\\Windows', SystemDrive: 'R:', OS: 'Linux',
      PROCESSOR_ARCHITECTURE: 'x86', NUMBER_OF_PROCESSORS: '01', ComSpec: 'R:\\cmd.exe',
      PATH: value.env.PATH + ';R:\\Foreign', LOCALAPPDATA: 'R:\\Foreign', TEMP: value.paths.logs,
      TMP: value.paths.logs, TMPDIR: value.paths.logs })) {
      refused(() => encodeTrackPNativeBootDescriptor({ ...value, env: { ...value.env, [key]: bad } }));
    }
    for (const bad of ['', '0', '65536', '-1', '1e3', '2\n', ' 2', 2]) {
      refused(() => encodeTrackPNativeBootDescriptor({ ...value, env: { ...value.env, NUMBER_OF_PROCESSORS: bad } }));
    }
    for (const systemRoot of ['S:\\Windows;Foreign', 'S:\\Win%64ows', 'S:\\Win\u202Edows', 'S:\\Windows#Other']) {
      const malformed = boot('primary', 'runtime', stage, systemRoot);
      refused(() => encodeTrackPNativeBootDescriptor(malformed));
      refused(() => validateTrackPNativeBootDescriptor(malformed, malformed));
    }
    refused(() => encodeTrackPNativeBootDescriptor({ ...value, env: { ...value.env, PATH: value.env.PATH.split(';').reverse().join(';') } }));
    const { TEMP: _TEMP, ...missing } = value.env;
    refused(() => encodeTrackPNativeBootDescriptor({ ...value, env: missing }));
  });

  it.each([
    ['schema', 0], ['runId', 'fake'], ['runId', runId.toUpperCase()], ['bootId', runId], ['bootId', 'fake'],
    ['role', 'other'], ['sequence', 2], ['pid', 0], ['pid', -0], ['pid', 2 ** 32], ['pid', 1.25], ['pid', '42'],
    ['creationFileTime', 42], ['creationFileTime', '0'], ['creationFileTime', '01'], ['creationFileTime', '-1'],
    ['creationFileTime', '1.0'], ['creationFileTime', '1e2'], ['creationFileTime', '1\n'],
    ['creationFileTime', '18446744073709551616'], ['descriptorName', 'evidence/launch-secondary.json'],
    ['startupReceiptName', null], ['shutdownReceiptName', 'evidence/foreign-shutdown.json']
  ])('rejects invalid descriptor %s=%s', (key, bad) => {
    refused(() => encodeTrackPNativeBootDescriptor(withField(boot(), String(key), bad)));
  });
  it('accepts exact uint32 PID and lossless uint64 FILETIME maxima', () => {
    const value = { ...boot(), pid: 0xffffffff, creationFileTime: '18446744073709551615' };
    expect(decodeTrackPNativeBootDescriptor(encodeTrackPNativeBootDescriptor(value), value).creationFileTime)
      .toBe('18446744073709551615');
  });
  it('bounds marker bytes, marker timestamp and preference revision/bytes without coercion', () => {
    const value = boot();
    for (const marker of [{ ...value.marker, createdAt: 0 }, { ...value.marker, createdAt: Number.MAX_SAFE_INTEGER + 1 },
      { ...value.marker, byteLength: 0 }, { ...value.marker, byteLength: 8193 }, { ...value.marker, byteLength: '350' },
      { ...value.marker, sha256: digest('G') }]) refused(() => encodeTrackPNativeBootDescriptor({ ...value, marker }));
    for (const preferences of [null, { ...value.preferences!, revision: 1 }, { ...value.preferences!, revision: -0 },
      { ...value.preferences!, revision: Number.MAX_SAFE_INTEGER + 1 }, { ...value.preferences!, bytes: 0 },
      { ...value.preferences!, bytes: 65537 }, { ...value.preferences!, sha256: 'foreign' }]) {
      refused(() => encodeTrackPNativeBootDescriptor({ ...value, preferences }));
    }
    refused(() => encodeTrackPNativeBootDescriptor({ ...boot('primary', 'discovery'), preferences: value.preferences }));
    const bound = { ...value, marker: { ...value.marker, byteLength: 8192 },
      preferences: { ...value.preferences!, bytes: 65536 } };
    expect(decodeTrackPNativeBootDescriptor(encodeTrackPNativeBootDescriptor(bound), bound)).toEqual(bound);
  });
  it('requires exact role-specific ordered distinct boot chain, prior primary proof and no secondary receipts', () => {
    const primary = boot(), secondary = boot('secondary'), restart = boot('restart');
    for (const priorBootIds of [[], [boots[0]], [boots[0], boots[0]], [boots[0], restart.bootId],
      [runId, boots[1]], ['foreign', boots[1]], [boots[0], boots[1], boots[2]]]) {
      refused(() => encodeTrackPNativeBootDescriptor({ ...restart, priorBootIds }));
    }
    // A reordered but otherwise consistent sequence is rejected by independent pins.
    const reordered = { ...restart, priorBootIds: [boots[1], boots[0]], previousExit: { ...restart.previousExit!,
      bootId: boots[1], shutdownReceiptName: trackPNativeReceiptName(boots[1], 'shutdown') } };
    refused(() => validateTrackPNativeBootDescriptor(reordered, restart));
    refused(() => encodeTrackPNativeBootDescriptor({ ...primary, priorBootIds: [boots[1]] }));
    refused(() => encodeTrackPNativeBootDescriptor({ ...secondary, startupReceiptName: trackPNativeReceiptName(secondary.bootId, 'startup') }));
    refused(() => encodeTrackPNativeBootDescriptor({ ...secondary, shutdownReceiptName: trackPNativeReceiptName(secondary.bootId, 'shutdown') }));
    refused(() => encodeTrackPNativeBootDescriptor({ ...secondary, previousExit: restart.previousExit }));
    refused(() => encodeTrackPNativeBootDescriptor({ ...restart, previousExit: null }));
    for (const [key, bad] of Object.entries({ bootId: boots[1], shutdownReceiptName: 'evidence/foreign-shutdown.json',
      shutdownSha256: 'bad', closedLayoutSha256: 'bad', exitCode: 1, jobActive: 1, ambiguousEffect: true,
      preferences: null })) {
      refused(() => encodeTrackPNativeBootDescriptor({ ...restart, previousExit: { ...restart.previousExit!, [key]: bad } }));
    }
    for (const bad of [{ ...restart.preferences!, revision: 6 }, { ...restart.preferences!, bytes: 346 },
      { ...restart.preferences!, sha256: digest('1') }]) {
      refused(() => encodeTrackPNativeBootDescriptor({ ...restart, previousExit: { ...restart.previousExit!, preferences: bad } }));
    }
    const discovery = boot('restart', 'discovery');
    refused(() => encodeTrackPNativeBootDescriptor({ ...discovery, previousExit: { ...discovery.previousExit!, preferences: restart.preferences } }));
  });
  it('rejects nested accessors, proxy traps, symbols, nondata arrays and inherited descriptors', () => {
    const value = boot('restart');
    const getter = vi.fn(() => value.paths.root), trap = vi.fn(() => Reflect.ownKeys(value));
    const badArgv = [...value.argv]; delete badArgv[1];
    const badPrior = new Array(2); badPrior[1] = boots[1];
    const arrayGetter = Object.defineProperty([...value.argv], '1', { enumerable: true, get: getter });
    const revoked = Proxy.revocable(value.marker, {}); revoked.revoke();
    for (const malformed of [Object.create(value), { ...value, [Symbol('extra')]: true },
      { ...value, paths: Object.defineProperty({ ...value.paths }, 'root', { enumerable: true, get: getter }) },
      { ...value, paths: new Proxy(value.paths, { ownKeys: trap }) }, { ...value, marker: revoked.proxy },
      { ...value, env: { ...value.env, toJSON: getter } }, { ...value, priorBootIds: badPrior },
      { ...value, argv: badArgv }, { ...value, argv: arrayGetter },
      { ...value, argv: Object.assign([...value.argv], { extra: true }) },
      { ...value, priorBootIds: new Proxy(value.priorBootIds, { ownKeys: trap }) },
      { ...value, previousExit: Object.create(value.previousExit!) },
      { ...value, preferences: { ...value.preferences!, [Symbol('extra')]: true } }]) {
      refused(() => encodeTrackPNativeBootDescriptor(malformed));
      refused(() => validateTrackPNativeBootDescriptor(value, malformed));
    }
    expect(getter).not.toHaveBeenCalled(); expect(trap).not.toHaveBeenCalled();
  });
});

describe('RI-3 canonical byte boundary for both records', () => {
  it.each(['pin', 'descriptor'] as const)('refuses duplicate/reordered/alternate encodings and unbounded or non-byte input (%s)', kind => {
    const value = kind === 'pin' ? artifact() : boot('restart');
    const encode = kind === 'pin' ? encodeTrackPNativeArtifactPin : encodeTrackPNativeBootDescriptor;
    const decode = kind === 'pin' ? decodeTrackPNativeArtifactPin : decodeTrackPNativeBootDescriptor;
    const good = encode(value), canonical = text(good);
    const reordered = Object.fromEntries(Object.entries(value).reverse());
    const trap = vi.fn(() => Reflect.ownKeys(good)), getter = vi.fn(() => good.length);
    const custom = Object.defineProperty(new Uint8Array(good), 'byteLength', { get: getter });
    const revoked = Proxy.revocable(good, {}); revoked.revoke();
    const bad = [bytes(' ' + canonical), bytes(canonical + '\n'), bytes(canonical.replace('"schema":1', '"schema":1.0')),
      bytes(canonical.replace('"schema":1', '"schema":1,"schema":1')),
      bytes(canonical.replace('"schema"', '"\\u0073chema"')), bytes(JSON.stringify(reordered)),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), good]), Buffer.concat([good, Buffer.from([0xff])]),
      bytes(canonical.replace('"schema":1', '"schema":1,"unknown":false')), new Uint8Array(65537), new Uint8Array(0),
      canonical, Array.from(good), new DataView(good.buffer), new Uint16Array(4), new Uint8Array(new SharedArrayBuffer(good.length)),
      Object.assign(new Uint8Array(good), { extra: true }), custom, new Proxy(good, { ownKeys: trap }), revoked.proxy];
    for (const actual of bad) refused(() => decode(actual, value));
    if (kind === 'descriptor') {
      for (const actual of bad) refused(() => parseUntrustedTrackPNativeBootDescriptor(actual));
      expect(parseUntrustedTrackPNativeBootDescriptor(Buffer.from(good))).toEqual(value);
    }
    expect(trap).not.toHaveBeenCalled(); expect(getter).not.toHaveBeenCalled();
    expect(decode(Buffer.from(good), value)).toEqual(value);
  });
});

describe('RI-D2 untrusted descriptor parsing is not independent verification', () => {
  it.each(['primary', 'secondary', 'restart'] as const)('captures both %s variants as immutable structural data', role => {
    for (const variant of ['discovery', 'runtime'] as const) {
      const value = boot(role, variant);
      const raw = encodeTrackPNativeBootDescriptor(value);
      const captured = parseUntrustedTrackPNativeBootDescriptor(raw);
      expect(captured).toEqual(value);
      frozen(captured);
      raw.fill(0);
      expect(captured).toEqual(value);
    }
  });
  it('accepts structurally coherent untrusted claims without weakening the independent expected APIs', () => {
    const expected = boot('restart', 'discovery');
    const other = { ...expected, pid: expected.pid + 1, creationFileTime: '18446744073709551615',
      artifactPin: { ...expected.artifactPin, treeSha256: digest('9') },
      previousExit: { ...expected.previousExit!, closedLayoutSha256: digest('8') } };
    const raw = encodeTrackPNativeBootDescriptor(other);
    expect(parseUntrustedTrackPNativeBootDescriptor(raw)).toEqual(other);
    refused(() => decodeTrackPNativeBootDescriptor(raw, expected));
    refused(() => validateTrackPNativeBootDescriptor(other, expected));
    refused(() => decodeTrackPNativeBootDescriptor(raw, undefined));
  });
});

