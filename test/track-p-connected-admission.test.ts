import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir, DIR_LINK } from './helpers.js';
import {
  admitTrackPConnected, assertTrackPConnectedContext, revalidateTrackPConnectedContext,
  trackPConnectedRefusal, type TrackPConnectedAppPaths,
  admitTrackPConnectedPreferences, assertTrackPPreferenceStore, type TrackPPreferenceStore,
  prepareTrackPPreferenceBootAuthority, assertTrackPPreferenceBootMode, assertTrackPNonBootProjection,
  attachTrackPPreferenceAuthority, assertTrackPPreferenceAuthority, readTrackPPreferenceObservation,
  readTrackPAuthorizedPreferences, saveTrackPAuthorizedPreferences, finishTrackPPreferenceAuthorityClose,
  holdTrackPPreferenceAuthorityClose, captureTrackPPreferenceAuthorityAttachment,
  type TrackPPreferenceOwnerSlot,
  createTrackPNativeMockFixture, createTrackPNativeMockPermit, admitTrackPNativeMock,
  advanceTrackPNativeMockStage, attachTrackPNativeMockPreferenceAuthority,
  readTrackPNativeMockAuthorizedPreferences, saveTrackPNativeMockAuthorizedPreferences,
  acknowledgeTrackPNativeMockOperation, beginTrackPNativeMockClose, finishTrackPNativeMockClose,
  holdTrackPNativeMockClose
} from '../src/main/track-p-connected-admission.js';
import { createTrackPCommitAuthority, type TrackPOperationLease } from '../src/main/track-p-connected-commit-authority.js';
import { defaultTrackPPreferenceValues, encodeTrackPPreferences, type TrackPPreferenceBinding } from '../src/main/track-p-connected-preferences.js';
import { createTrackPConnectedState } from '../src/main/track-p-connected-state.js';
import { encodeTrackPNativeBootDescriptor, type TrackPNativeBootDescriptor,
  type TrackPNativeArtifactPin, type TrackPNativePreviousExit, type TrackPNativeRole,
  type TrackPNativeVariant, type TrackPNativePreferencePin } from '../src/main/track-p-connected-native-manifest.js';
import { getTrackPNativeFixturePolicy, matchTrackPNativeFixtureLayout } from '../src/main/track-p-connected-native-layout.js';
import {
  TRACK_P_CONNECTED_BUILD, TRACK_P_CONNECTED_LANE, TRACK_P_CONNECTED_PORT
} from '../src/main/track-p-connected-policy.js';

const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const names = ['userData', 'sessionData', 'logs', 'crashDumps', 'temp'] as const;
const refusal = 'TRACK_P_CONNECTED_REFUSED:';
let dir: string, base: string, resources: string, executable: string, parent: string;
let root: string, localAppData: string, markerPath: string, userData: string;
const marker = () => ({
  schema: 1, build: TRACK_P_CONNECTED_BUILD, mode: 'connected', runId: id,
  root, createdAt: 12345
});
function writeMarker(value: unknown = marker()) {
  fs.writeFileSync(markerPath, JSON.stringify(value));
}
function makeRun(p: string) {
  fs.mkdirSync(path.join(p, 'runtime'), { recursive: true });
  for (const name of names) fs.mkdirSync(path.join(p, 'runtime', name));
  fs.mkdirSync(path.join(p, 'synthetic-project'));
  fs.mkdirSync(path.join(p, 'evidence'));
  fs.writeFileSync(path.join(p, 'track-p-run.json'), JSON.stringify(marker()));
}
function input(overrides: Partial<Parameters<typeof admitTrackPConnected>[0]> = {}) {
  return { argv: ['--gf-track-p-root', root, '--gf-connected'],
    env: { LOCALAPPDATA: localAppData }, resources, executable,
    packaged: true, platform: 'win32' as const, ...overrides };
}
function mockApp(primary = true, duringClaim: () => void = () => {}) {
  const values = new Map<string, string>(), calls: string[] = [];
  const app = {
    isReady: vi.fn(() => false),
    setName: vi.fn((_name: string) => { calls.push('name'); }),
    setPath: vi.fn((name: string, value: string) => { calls.push('set:' + name); values.set(name, value); }),
    getPath: vi.fn((name: string) => { calls.push('get:' + name); return values.get(name)!; }),
    requestSingleInstanceLock: vi.fn((_data?: Record<string, unknown>) => { calls.push('lock'); duringClaim(); return primary; })
  } satisfies TrackPConnectedAppPaths;
  return { app, calls, values };
}
function refused(action: () => unknown, stage?: string) {
  let error: unknown;
  try { action(); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(Error);
  const message = trackPConnectedRefusal(error);
  expect(message.startsWith(refusal)).toBe(true);
  if (stage) expect(message).toBe(refusal + stage);
  expect(message).not.toContain(root);
  expect(message).not.toContain('synthetic-secret');
}

function primary(fake = mockApp()) {
  const result = admitTrackPConnected(input(), fake.app);
  if (result.kind !== 'primary') throw new Error('primary expected');
  return { ...fake, run: result.run };
}

function refuseWithoutFs(run: unknown, env: NodeJS.ProcessEnv = input().env) {
  const stat = vi.spyOn(fs, 'lstatSync');
  const read = vi.spyOn(fs, 'readFileSync');
  const list = vi.spyOn(fs, 'readdirSync');
  const realpath = vi.spyOn(fs.realpathSync, 'native');
  try {
    refused(() => assertTrackPConnectedContext(run), 'CONTEXT');
    refused(() => revalidateTrackPConnectedContext(run, env), 'CONTEXT');
    for (const spy of [stat, read, list, realpath]) expect(spy).not.toHaveBeenCalled();
  } finally {
    for (const spy of [stat, read, list, realpath]) spy.mockRestore();
  }
}

beforeEach(async () => {
  dir = fs.realpathSync.native(await makeTempDir('gf-track-p-connected-'));
  base = path.join(dir, 'outputs', 'gf-g2-20261130');
  const unpacked = path.join(base, 'candidate-pragmatic-v1', 'win-unpacked');
  resources = path.join(unpacked, 'resources');
  executable = path.join(unpacked, 'GemForge.exe');
  parent = path.join(base, 'native-pragmatic-runs-v1');
  root = path.join(parent, id);
  markerPath = path.join(root, 'track-p-run.json');
  userData = path.join(root, 'runtime', 'userData');
  localAppData = path.join(dir, 'SyntheticLocalAppData');
  fs.mkdirSync(resources, { recursive: true });
  fs.mkdirSync(parent);
  fs.mkdirSync(localAppData);
  fs.writeFileSync(executable, 'synthetic executable');
  fs.writeFileSync(path.join(resources, 'app.asar'), 'synthetic archive');
  makeRun(root);
});

describe('Track P trusted primary context', () => {
  it('registers the exact successful primary and revalidates with the original app without mutating or locking again', () => {
    const fake = primary(mockApp(true, () => fs.writeFileSync(path.join(userData, 'lockfile'), '')));
    assertTrackPConnectedContext(fake.run);
    fake.app.getPath.mockClear();
    const counts = [fake.app.setName.mock.calls.length, fake.app.setPath.mock.calls.length];
    revalidateTrackPConnectedContext(fake.run, { LOCALAPPDATA: localAppData });
    expect(fake.app.getPath.mock.calls).toEqual(names.map(name => [name]));
    expect([fake.app.setName.mock.calls.length, fake.app.setPath.mock.calls.length]).toEqual(counts);
    expect(fake.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    // The native zero-byte lockfile may disappear; both states remain permitted.
    fs.unlinkSync(path.join(userData, 'lockfile'));
    revalidateTrackPConnectedContext(fake.run, input().env);
    assertTrackPConnectedContext(fake.run);
  });

  it('rejects copies, fabricated contexts, inherited properties and proxies before any filesystem or env reads', () => {
    const { run } = primary();
    const revoked = Proxy.revocable(run, {});
    revoked.revoke();
    const env = new Proxy(input().env, { ownKeys: () => { throw new Error('unexpected env inspection'); } });
    for (const candidate of [undefined, null, {}, Object.freeze({ ...run }), Object.create(run),
      new Proxy(run, { get: () => { throw new Error('unexpected context property read'); } }), revoked.proxy]) {
      refuseWithoutFs(candidate, env);
    }
    assertTrackPConnectedContext(run);
  });

  it('does not establish trust for secondary, invalid lock results or failed postclaim validation', () => {
    const secondary = admitTrackPConnected(input(), mockApp(false).app);
    expect(secondary).toEqual({ kind: 'secondary' });
    refuseWithoutFs(secondary);
    const invalidLock = mockApp();
    invalidLock.app.requestSingleInstanceLock.mockReturnValueOnce(undefined as unknown as boolean);
    refused(() => admitTrackPConnected(input(), invalidLock.app), 'CLAIM_LOCK');
    const invalidTree = mockApp(true, () => fs.writeFileSync(path.join(userData, 'foreign'), 'canary'));
    refused(() => admitTrackPConnected(input(), invalidTree.app), 'PRIMARY_TREE');
    refuseWithoutFs(Object.freeze({ id, root, createdAt: 12345, localAppData }));
  });

  it('captures admission path values rather than subsequently reading the mutable input object', () => {
    const args = input(), fake = mockApp();
    const result = admitTrackPConnected(args, fake.app);
    if (result.kind !== 'primary') throw new Error('primary expected');
    args.resources = path.join(dir, 'foreign-resources');
    args.executable = path.join(dir, 'foreign-exe');
    args.argv = ['--gf-track-p-root', path.join(dir, 'foreign-root'), '--gf-connected'];
    args.env.LOCALAPPDATA = path.join(dir, 'foreign-local');
    revalidateTrackPConnectedContext(result.run, input().env);
    expect(fake.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
  });

  it.each([
    'changed canonical directory', 'absent', 'case alias', 'duplicate alias', 'relative', 'unsafe override', 'empty override'
  ])('revokes trust on %s LOCALAPPDATA/environment before filesystem inspection', change => {
    const fake = primary();
    const env: NodeJS.ProcessEnv = { LOCALAPPDATA: localAppData };
    switch (change) {
      case 'changed canonical directory': env.LOCALAPPDATA = dir; break;
      case 'absent': delete env.LOCALAPPDATA; break;
      case 'case alias': delete env.LOCALAPPDATA; env.localappdata = localAppData; break;
      case 'duplicate alias': env.LocalAppData = localAppData; break;
      case 'relative': env.LOCALAPPDATA = 'relative'; break;
      case 'unsafe override': env.node_options = 'synthetic-secret'; break;
      case 'empty override': env.CLF_BRIDGE_PORTS = ''; break;
    }
    const stat = vi.spyOn(fs, 'lstatSync'), read = vi.spyOn(fs, 'readFileSync');
    try {
      refused(() => revalidateTrackPConnectedContext(fake.run, env), 'CONTEXT_ENVIRONMENT');
      expect(stat).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    } finally { stat.mockRestore(); read.mockRestore(); }
    refuseWithoutFs(fake.run);
    expect(fake.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
  });

  it.each(names)('revokes trust if the original app adapter resets %s, even after repair', name => {
    const fake = primary();
    fake.values.set(name, dir);
    refused(() => revalidateTrackPConnectedContext(fake.run, input().env), 'CONTEXT_PATHS');
    fake.values.set(name, fake.run[name]);
    refuseWithoutFs(fake.run);
    expect(fake.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
  });

  it.each(['root', 'userData', 'sessionData', 'logs', 'crashDumps', 'temp', 'project', 'evidence', 'localAppData', 'resources'] as const)(
    'rejects replacement of captured %s identity and permanently invalidates context', key => {
      const fake = primary();
      const original = fake.run[key], displaced = path.join(dir, 'displaced');
      fs.renameSync(original, displaced);
      if (key === 'root') makeRun(root);
      else {
        fs.mkdirSync(original);
        if (key === 'resources') fs.writeFileSync(path.join(original, 'app.asar'), 'synthetic archive');
      }
      refused(() => revalidateTrackPConnectedContext(fake.run, input().env), 'CONTEXT_TREE');
      refuseWithoutFs(fake.run);
      expect(fake.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['marker replacement', 'marker value', 'marker bytes', 'archive replacement', 'executable replacement', 'foreign project entry', 'foreign userData entry', 'nonempty lockfile'])(
    'rejects changed %s and refuses all further use of context', change => {
      const fake = primary();
      switch (change) {
        case 'marker replacement': fs.renameSync(markerPath, path.join(dir, 'old-marker')); writeMarker(); break;
        case 'marker value': writeMarker({ ...marker(), createdAt: 12346 }); break;
        case 'marker bytes': fs.writeFileSync(markerPath, JSON.stringify(marker(), null, 2)); break;
        case 'archive replacement': {
          const archive = path.join(resources, 'app.asar');
          fs.renameSync(archive, path.join(dir, 'old-archive'));
          fs.writeFileSync(archive, 'synthetic archive'); break;
        }
        case 'executable replacement': fs.renameSync(executable, path.join(dir, 'old-exe')); fs.writeFileSync(executable, 'synthetic executable'); break;
        case 'foreign project entry': fs.writeFileSync(path.join(fake.run.project, 'foreign'), 'canary'); break;
        case 'foreign userData entry': fs.writeFileSync(path.join(userData, 'foreign'), 'canary'); break;
        case 'nonempty lockfile': fs.writeFileSync(path.join(userData, 'lockfile'), 'foreign'); break;
      }
      refused(() => revalidateTrackPConnectedContext(fake.run, input().env), 'CONTEXT_TREE');
      refuseWithoutFs(fake.run);
      expect(fake.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    }
  );
});

/** RI-4 mock-only invented Windows metadata; no native filesystem mapping. */
let nativeSerial = 0;
const nativeUuid = () => '10000000-0000-4000-8000-' + (++nativeSerial).toString(16).padStart(12, '0');
const nativeSha = (c: string) => c.repeat(64);
const nativeHash = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const nativeId = (n: number) => ({ volume: '0000000000000001', fileId: n.toString(16).padStart(32, '0') });
type NativeIdentity = ReturnType<typeof nativeId>;
type NativeEvidence = { path: string; bootId: string; identity: NativeIdentity; sha256: string; bytes: number };
type NativeRow = { path: string; kind: string; identity: NativeIdentity; bytes: number; sha256: string | null; links: number | null; reparse: boolean };
const nativeDir = (path: string, identity: NativeIdentity): NativeRow => ({ path, kind: 'directory', identity, bytes: 0, sha256: null, links: null, reparse: false });
const nativeFile = (path: string, identity: NativeIdentity, bytes: number, sha256: string): NativeRow => ({ path, kind: 'file', identity, bytes, sha256, links: 1, reparse: false });
const nativePrefPath = 'runtime/userData/track-p-preferences-v1.json';
const nativeLockPath = 'runtime/userData/lockfile';
const nativeAnchorKeys = ['root', 'runtime', 'userData', 'sessionData', 'logs', 'crashDumps', 'temp', 'project', 'evidence',
  'marker', 'stageBase', 'candidate', 'deployment', 'resources', 'executable', 'archive', 'runParent', 'trackP',
  'integration', 'custody', 'custodyRun', 'localAppData'] as const;
type NativeAnchors = Record<typeof nativeAnchorKeys[number], NativeIdentity>;
type NativeStage = 'prelaunch'|'preclaim'|'postclaim'|'pre-window'|'committed-document'|'live'|'closing'|'closed';

function nativeWorld(variant: TrackPNativeVariant = 'runtime') {
  const runId = nativeUuid(), primaryId = nativeUuid(), secondaryId = nativeUuid(), restartId = nativeUuid();
  const stageBase = 'R:\\Mock-' + runId + '\\outputs\\gf-g2-20261130';
  const candidate = stageBase + '\\candidate-pragmatic-v1\\win-unpacked', resources = candidate + '\\resources';
  const root = stageBase + '\\native-pragmatic-runs-v1\\' + runId, runtime = root + '\\runtime';
  const paths = { stageBase, candidate, resources, executable: candidate + '\\GemForge.exe', asar: resources + '\\app.asar',
    root, marker: root + '\\track-p-run.json', userData: runtime + '\\userData', sessionData: runtime + '\\sessionData',
    logs: runtime + '\\logs', crashDumps: runtime + '\\crashDumps', temp: runtime + '\\temp',
    project: root + '\\synthetic-project', evidence: root + '\\evidence',
    localAppData: stageBase + '\\track-p\\runtime-integration\\custody\\' + runId + '\\localAppData' };
  const env = { SystemRoot: 'S:\\Windows', WINDIR: 'S:\\Windows', SystemDrive: 'S:', OS: 'Windows_NT' as const,
    PROCESSOR_ARCHITECTURE: 'AMD64' as const, NUMBER_OF_PROCESSORS: '8', ComSpec: 'S:\\Windows\\System32\\cmd.exe',
    PATH: 'S:\\Windows\\System32;S:\\Windows;S:\\Windows\\System32\\Wbem', LOCALAPPDATA: paths.localAppData,
    TEMP: paths.temp, TMP: paths.temp, TMPDIR: paths.temp };
  const policy = getTrackPNativeFixturePolicy(variant);
  const artifactPin: TrackPNativeArtifactPin = { schema: 1, build: TRACK_P_CONNECTED_BUILD, lane: TRACK_P_CONNECTED_LANE,
    variant, policyId: policy.id, policySha256: policy.digest, artifactManifestSha256: nativeSha('a'),
    exeSha256: nativeSha('b'), asarSha256: nativeSha('c'), treeSha256: nativeSha('d'), fileCount: 319, totalBytes: 618048586 };
  const artifactFiles = { exeBytes: 246124544, asarBytes: 73822968 };
  const markerBytes = Buffer.from(JSON.stringify({ schema: 1, build: TRACK_P_CONNECTED_BUILD, mode: 'connected', runId, root, createdAt: 12345 }));
  const markerPin = { createdAt: 12345, sha256: nativeHash(markerBytes), byteLength: markerBytes.length };
  const binding = { runId, createdAt: markerPin.createdAt, markerSha256: markerPin.sha256 };
  const initialBytes = variant === 'runtime' ? Buffer.from(encodeTrackPPreferences(binding, 0, defaultTrackPPreferenceValues())) : null;
  const initialPreference: TrackPNativePreferencePin | null = initialBytes ? { revision: 0, sha256: nativeHash(initialBytes), bytes: initialBytes.length } : null;
  const initialIdentity = initialPreference ? nativeId(30) : null;
  const anchors = Object.fromEntries(nativeAnchorKeys.map((k, i) => [k, nativeId(i + 1)])) as NativeAnchors;
  const runDirs: Array<[string, keyof NativeAnchors]> = [['', 'root'], ['runtime', 'runtime'],
    ...names.map(n => ['runtime/' + n, n] as [string, keyof NativeAnchors]), ['synthetic-project', 'project'], ['evidence', 'evidence']];
  const deploymentDirs: Array<[string, keyof NativeAnchors]> = [['', 'stageBase'], ['candidate-pragmatic-v1', 'candidate'],
    ['candidate-pragmatic-v1/win-unpacked', 'deployment'], ['candidate-pragmatic-v1/win-unpacked/resources', 'resources'],
    ['native-pragmatic-runs-v1', 'runParent'], ['track-p', 'trackP'], ['track-p/runtime-integration', 'integration'],
    ['track-p/runtime-integration/custody', 'custody'], ['track-p/runtime-integration/custody/' + runId, 'custodyRun'],
    ['track-p/runtime-integration/custody/' + runId + '/localAppData', 'localAppData']];
  function descriptor(role: TrackPNativeRole, preferences = initialPreference, previousExit: TrackPNativePreviousExit | null = null): TrackPNativeBootDescriptor {
    const sequence = role === 'primary' ? 1 : role === 'secondary' ? 2 : 3;
    const bootId = [primaryId, secondaryId, restartId][sequence - 1]!;
    return { schema: 1, artifactPin, runId, bootId, role, sequence, priorBootIds: [primaryId, secondaryId].slice(0, sequence - 1),
      pid: 12340 + sequence, creationFileTime: '133900000000000001', marker: markerPin, preferences,
      paths, argv: ['--gf-track-p-root', root, '--gf-connected'], cwd: root, env,
      descriptorName: 'evidence/launch-' + role + '.json',
      startupReceiptName: role === 'secondary' ? null : 'evidence/' + bootId + '-startup.json',
      shutdownReceiptName: role === 'secondary' ? null : 'evidence/' + bootId + '-shutdown.json', previousExit };
  }
  function descriptorPin(d: TrackPNativeBootDescriptor): NativeEvidence {
    const bytes = encodeTrackPNativeBootDescriptor(d);
    return { path: d.descriptorName, bootId: d.bootId, identity: nativeId(40 + d.sequence), sha256: nativeHash(bytes), bytes: bytes.length };
  }
  function receipt(d: TrackPNativeBootDescriptor, kind: 'startup' | 'shutdown'): NativeEvidence {
    return { path: 'evidence/' + d.bootId + '-' + kind + '.json', bootId: d.bootId,
      identity: nativeId(50 + d.sequence * 2 + (kind === 'shutdown' ? 1 : 0)), sha256: nativeSha(kind === 'startup' ? 'e' : 'f'), bytes: 500 };
  }
  function plan(d: TrackPNativeBootDescriptor, stage: NativeStage, evidencePins: NativeEvidence[],
    preferences = d.preferences, preferenceIdentity = initialIdentity, lockfile: NativeIdentity | null = null) {
    const deploymentPins = { executable: { sha256: artifactPin.exeSha256, bytes: artifactFiles.exeBytes },
      archive: { sha256: artifactPin.asarSha256, bytes: artifactFiles.asarBytes } };
    const expected = { variant, policyId: policy.id, policySha256: policy.digest, runId, bootId: d.bootId, role: d.role,
      sequence: d.sequence, priorBootIds: [...d.priorBootIds], stage, marker: { ...markerPin }, preferences, anchors,
      deploymentPins, preferenceIdentity, evidencePins, lockfile, previousExit: d.previousExit };
    const rows = runDirs.map(([p, k]) => nativeDir(p, anchors[k]));
    rows.push(nativeFile('track-p-run.json', anchors.marker, markerPin.byteLength, markerPin.sha256));
    if (preferences && preferenceIdentity) rows.push(nativeFile(nativePrefPath, preferenceIdentity, preferences.bytes, preferences.sha256));
    if (lockfile) rows.push(nativeFile(nativeLockPath, lockfile, 0, nativeHash(Buffer.alloc(0))));
    for (const pin of evidencePins) rows.push(nativeFile(pin.path, pin.identity, pin.bytes, pin.sha256));
    const deployment = deploymentDirs.map(([p, k]) => nativeDir(p, anchors[k]));
    deployment.push(nativeFile('candidate-pragmatic-v1/win-unpacked/GemForge.exe', anchors.executable, artifactFiles.exeBytes, artifactPin.exeSha256),
      nativeFile('candidate-pragmatic-v1/win-unpacked/resources/app.asar', anchors.archive, artifactFiles.asarBytes, artifactPin.asarSha256));
    return structuredClone({ expected, metadata: { rows, deployment } });
  }
  return { variant, runId, primaryId, secondaryId, restartId, paths, env, artifactPin, artifactFiles, markerBytes,
    markerPin, binding, initialBytes, initialPreference, initialIdentity, anchors, descriptor, descriptorPin, receipt, plan };
}
type NativeWorld = ReturnType<typeof nativeWorld>;
type NativePlan = ReturnType<NativeWorld['plan']>;
function nativeBoot(w = nativeWorld(), role: TrackPNativeRole = 'primary', options: {
  preferences?: TrackPNativePreferencePin | null; preferenceBytes?: unknown; preferenceIdentity?: NativeIdentity | null;
  previousExit?: TrackPNativePreviousExit; previousClosed?: NativePlan; priorEvidence?: NativeEvidence[];
  primaryAfterSecondary?: NativePlan; postLock?: NativeIdentity | null; claim?: unknown; duringClaim?: () => void;
} = {}) {
  const preferences = options.preferences === undefined ? w.initialPreference : options.preferences;
  const preferenceIdentity = options.preferenceIdentity === undefined ? w.initialIdentity : options.preferenceIdentity;
  const d = w.descriptor(role, preferences, options.previousExit);
  const ownEvidence = [...(options.priorEvidence ?? []), w.descriptorPin(d)];
  const stagePlan = (stage: NativeStage, evidence = ownEvidence, pin = preferences, identity = preferenceIdentity, lock = options.postLock ?? null) =>
    w.plan(d, stage, evidence, pin, identity, lock);
  const prelaunch = stagePlan('prelaunch', ownEvidence, preferences, preferenceIdentity, null);
  const preclaim = stagePlan('preclaim', ownEvidence, preferences, preferenceIdentity, null);
  const postclaim = stagePlan('postclaim');
  const slot = { artifactPin: structuredClone(w.artifactPin) as unknown, descriptorBytes: Buffer.from(encodeTrackPNativeBootDescriptor(d)) as unknown,
    argv: [...d.argv] as unknown, cwd: w.paths.root as unknown, env: structuredClone(w.env) as unknown, metadata: structuredClone(preclaim.metadata),
    markerBytes: Buffer.from(w.markerBytes) as unknown,
    preferenceBytes: options.preferenceBytes === undefined ? w.initialBytes && Buffer.from(w.initialBytes) : options.preferenceBytes,
    temporary: null as unknown, fault: 'none' as string };
  const fake = mockApp(role !== 'secondary', () => { slot.metadata = structuredClone(postclaim.metadata); options.duringClaim?.(); });
  if (options.claim !== undefined) fake.app.requestSingleInstanceLock.mockImplementation(() => {
    slot.metadata = structuredClone(postclaim.metadata); options.duringClaim?.(); return options.claim as boolean;
  });
  const adapter = createTrackPNativeMockFixture(fake.app, slot);
  const expected = structuredClone({ artifactPin: w.artifactPin, artifactFiles: w.artifactFiles, descriptor: d,
    prelaunch, preclaim, postclaim, previousClosed: options.previousClosed ?? null, primaryAfterSecondary: options.primaryAfterSecondary ?? null });
  const issue = () => createTrackPNativeMockPermit(adapter, expected);
  const admit = () => admitTrackPNativeMock(issue(), adapter, fake.app);
  return { w, role, d, slot, fake, adapter, expected, stagePlan, ownEvidence, issue, admit };
}
type NativeBoot = ReturnType<typeof nativeBoot>;
function nativePrimary(b = nativeBoot()) {
  const result = b.admit();
  if (result.kind === 'secondary') throw Error('primary fixture expected');
  return { b, run: result.run, store: result.store };
}
function nativeLive(p: ReturnType<typeof nativePrimary>) {
  const evidence = [...p.b.ownEvidence, p.b.w.receipt(p.b.d, 'startup')];
  for (const stage of ['pre-window', 'committed-document', 'live'] as const) {
    const plan = p.b.stagePlan(stage, stage === 'live' ? evidence : p.b.ownEvidence);
    p.b.slot.metadata = structuredClone(plan.metadata); advanceTrackPNativeMockStage(p.run, plan);
  }
  return evidence;
}
function nativeAuthority(p: ReturnType<typeof nativePrimary>) {
  const store = p.store!, owner = {}, contents = {}, frame = {}, indexUrl = 'file:///R:/mock/index.html';
  const authority = createTrackPCommitAuthority({ run: p.run, store, owner, contents, indexUrl, runId: p.run.id, bootId: p.run.bootId });
  const observation = { owner, contents, frame, indexUrl, epoch: 1, ownerDestroyed: false, contentsDestroyed: false };
  expect(authority.bindDocument(observation)).toBe(true);
  attachTrackPNativeMockPreferenceAuthority(p.run, store, authority, observation);
  const sender = { sender: contents, senderFrame: frame };
  const reserveRead = () => authority.reserve(observation, { kind: 'read' }, sender)!;
  const reserveSave = (revision: number, values: unknown) => authority.reserve(observation, { kind: 'save', expectedRevision: revision, preferences: values }, sender)!;
  return { store, authority, observation, reserveRead, reserveSave };
}
function nativeSecondary(p: ReturnType<typeof nativePrimary>, evidence: NativeEvidence[],
  preferences = p.b.w.initialPreference, preferenceIdentity = p.b.w.initialIdentity, preferenceBytes: unknown = null) {
  const w = p.b.w, d = w.descriptor('secondary', preferences), secondaryPin = w.descriptorPin(d);
  const returned = p.b.stagePlan('live', [...evidence, secondaryPin], preferences, preferenceIdentity);
  const secondary = nativeBoot(w, 'secondary', { preferences, preferenceIdentity, preferenceBytes, priorEvidence: evidence,
    primaryAfterSecondary: returned, duringClaim: () => { p.b.slot.metadata = structuredClone(returned.metadata); } });
  return { secondary, returned, evidence: [...evidence, secondaryPin] };
}
function nativeClose(p: ReturnType<typeof nativePrimary>, evidence: NativeEvidence[],
  preferences = p.b.w.initialPreference, preferenceIdentity = p.b.w.initialIdentity) {
  const closing = p.b.stagePlan('closing', evidence, preferences, preferenceIdentity);
  p.b.slot.metadata = structuredClone(closing.metadata); beginTrackPNativeMockClose(p.run, closing);
  const closed = p.b.stagePlan('closed', [...evidence, p.b.w.receipt(p.b.d, 'shutdown')], preferences, preferenceIdentity, null);
  p.b.slot.metadata = structuredClone(closed.metadata); finishTrackPNativeMockClose(p.run, closed);
  return closed;
}

describe('RI-4 native-shaped mock admission', () => {
  it('admits discovery without store or legacy context and models primary-only closure', () => {
    const b = nativeBoot(nativeWorld('discovery')), permit = b.issue();
    expect(b.fake.calls).toEqual([]);
    const p = admitTrackPNativeMock(permit, b.adapter, b.fake.app);
    if (p.kind === 'secondary') throw Error('primary');
    expect(p.kind).toBe('primary'); expect(p.store).toBeUndefined(); expect(Object.isFrozen(p.run)).toBe(true);
    refused(() => assertTrackPConnectedContext(p.run), 'CONTEXT');
    expect(b.fake.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(b.fake.app.setPath.mock.calls).toEqual(names.map(n => [n, b.w.paths[n]]));
    refused(() => admitTrackPNativeMock(permit, b.adapter, b.fake.app));
    const primary = { b, run: p.run, store: p.store };
    nativeClose(primary, nativeLive(primary));
  });
  it('binds exact one-use permit/app/adapter; fake, cloned, foreign and wrong app produce no effects', () => {
    const b = nativeBoot(), other = nativeBoot(), permit = b.issue(), trap = vi.fn(() => { throw Error('trap'); });
    for (const forged of [null, {}, Object.freeze({ ...permit }), new Proxy(permit, { get: trap })])
      refused(() => admitTrackPNativeMock(forged, b.adapter, b.fake.app));
    refused(() => admitTrackPNativeMock(permit, other.adapter, other.fake.app));
    refused(() => admitTrackPNativeMock(permit, b.adapter, other.fake.app));
    expect(b.fake.calls).toEqual([]); expect(other.fake.calls).toEqual([]); expect(trap).not.toHaveBeenCalled();
    expect(admitTrackPNativeMock(permit, b.adapter, b.fake.app).kind).toBe('primary');
    refused(() => admitTrackPNativeMock(permit, b.adapter, b.fake.app)); refused(() => b.issue());
    expect(b.fake.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
  });
  it.each(['descriptor bytes', 'artifact', 'marker bytes', 'argv', 'cwd', 'env', 'unknown row', 'deployment identity', 'custody identity', 'preference pin'] as const)(
    'holds on observed %s drift before claim without modifying fixture preference bytes', change => {
      const b = nativeBoot(), permit = b.issue(), original = b.slot.preferenceBytes;
      switch (change) {
        case 'descriptor bytes': b.slot.descriptorBytes = Buffer.from('foreign'); break;
        case 'artifact': b.slot.artifactPin = { ...b.w.artifactPin, treeSha256: nativeSha('8') }; break;
        case 'marker bytes': b.slot.markerBytes = Buffer.from('foreign'); break;
        case 'argv': b.slot.argv = ['--gf-track-p-root', b.w.paths.temp, '--gf-connected']; break;
        case 'cwd': b.slot.cwd = b.w.paths.temp; break;
        case 'env': b.slot.env = { ...b.w.env, LOCALAPPDATA: b.w.paths.temp }; break;
        case 'unknown row': b.slot.metadata.rows.push(nativeFile('runtime/userData/canary', nativeId(99), 3, nativeSha('9'))); break;
        case 'deployment identity': b.slot.metadata.deployment.find(r => r.path.endsWith('/GemForge.exe'))!.identity = nativeId(99); break;
        case 'custody identity': b.slot.metadata.deployment.find(r => r.path.endsWith('/localAppData'))!.identity = nativeId(99); break;
        case 'preference pin': b.slot.metadata.rows.find(r => r.path === nativePrefPath)!.sha256 = nativeSha('9'); break;
      }
      refused(() => admitTrackPNativeMock(permit, b.adapter, b.fake.app));
      expect(b.fake.app.requestSingleInstanceLock).not.toHaveBeenCalled(); expect(b.slot.preferenceBytes).toBe(original);
      expect(b.slot.temporary).toBeNull(); refused(() => b.issue());
    });
  it('rejects drift during setters and same-permit reentry before any lock', () => {
    const b = nativeBoot(), permit = b.issue();
    b.fake.app.setName.mockImplementation(() => { b.slot.cwd = b.w.paths.temp; });
    refused(() => admitTrackPNativeMock(permit, b.adapter, b.fake.app)); expect(b.fake.app.requestSingleInstanceLock).not.toHaveBeenCalled();
    const n = nativeBoot(), nested = n.issue();
    n.fake.app.setName.mockImplementation(() => { refused(() => admitTrackPNativeMock(nested, n.adapter, n.fake.app)); });
    refused(() => admitTrackPNativeMock(nested, n.adapter, n.fake.app)); expect(n.fake.app.requestSingleInstanceLock).not.toHaveBeenCalled();
  });
  it('holds on false/ambiguous primary lock, postclaim drift, and same-permit reentry at lock', () => {
    for (const claim of [false, null, 'true']) {
      const b = nativeBoot(nativeWorld(), 'primary', { claim }); refused(() => b.admit());
      expect(b.fake.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1); refused(() => b.issue());
    }
    const b = nativeBoot();
    b.fake.app.requestSingleInstanceLock.mockImplementation(() => { b.slot.metadata.rows.push(nativeDir('runtime/sessionData/Cache', nativeId(99))); return true; });
    refused(() => b.admit()); expect(b.fake.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1); refused(() => b.issue());
    const n = nativeBoot(), permit = n.issue();
    n.fake.app.requestSingleInstanceLock.mockImplementation(() => { refused(() => admitTrackPNativeMock(permit, n.adapter, n.fake.app)); return true; });
    refused(() => admitTrackPNativeMock(permit, n.adapter, n.fake.app)); expect(n.fake.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
  });
  it('accepts false secondary without reading preference payload; true secondary holds', () => {
    const p = nativePrimary(), evidence = nativeLive(p), trap = vi.fn(() => { throw Error('payload read'); });
    const s = nativeSecondary(p, evidence, p.b.w.initialPreference, p.b.w.initialIdentity, new Proxy({}, { get: trap, ownKeys: trap }));
    expect(s.secondary.admit()).toEqual({ kind: 'secondary' }); expect(trap).not.toHaveBeenCalled();
    expect(s.secondary.fake.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1); refused(() => s.secondary.issue());
    const bad = nativePrimary(), prior = nativeLive(bad), second = nativeSecondary(bad, prior);
    second.secondary.fake.app.requestSingleInstanceLock.mockReturnValueOnce(true);
    refused(() => second.secondary.admit()); refused(() => second.secondary.issue());
  });
  it('captures independent pins before app effects and rejects jointly valid but cross-inconsistent plans', () => {
    const mutations: Array<(b: NativeBoot) => void> = [
      b => { b.expected.artifactPin = { ...b.expected.artifactPin, treeSha256: nativeSha('9') }; },
      b => { b.expected.artifactFiles.exeBytes++; },
      b => { for (const s of [b.expected.prelaunch, b.expected.preclaim, b.expected.postclaim]) {
        s.expected.marker.sha256 = nativeSha('8'); s.metadata.rows.find(r => r.path === 'track-p-run.json')!.sha256 = nativeSha('8');
      } },
      b => { for (const s of [b.expected.prelaunch, b.expected.preclaim, b.expected.postclaim]) {
        s.expected.preferences = { ...s.expected.preferences!, sha256: nativeSha('9') };
        s.metadata.rows.find(r => r.path === nativePrefPath)!.sha256 = nativeSha('9');
      } },
      b => { for (const s of [b.expected.prelaunch, b.expected.preclaim, b.expected.postclaim]) {
        s.expected.evidencePins[0]!.bytes++; s.metadata.rows.find(r => r.path === b.d.descriptorName)!.bytes++;
      } },
      b => { for (const s of [b.expected.prelaunch, b.expected.preclaim, b.expected.postclaim]) {
        s.expected.deploymentPins.executable.sha256 = nativeSha('7');
        s.metadata.deployment.find(r => r.path.endsWith('/GemForge.exe'))!.sha256 = nativeSha('7');
      } },
      b => { const other = nativeBoot(nativeWorld('discovery'));
        b.expected.prelaunch = other.expected.prelaunch; b.expected.preclaim = other.expected.preclaim; b.expected.postclaim = other.expected.postclaim; },
      b => { const other = nativeBoot();
        b.expected.prelaunch = other.expected.prelaunch; b.expected.preclaim = other.expected.preclaim; b.expected.postclaim = other.expected.postclaim; }
    ];
    for (const mutate of mutations) {
      const b = nativeBoot(); mutate(b); refused(() => b.issue()); expect(b.fake.calls).toEqual([]);
    }
    const b = nativeBoot(), permit = b.issue();
    b.expected.artifactFiles.exeBytes++; b.expected.preclaim.expected.marker.sha256 = nativeSha('9');
    expect(admitTrackPNativeMock(permit, b.adapter, b.fake.app).kind).toBe('primary');
  });
  it('rejects structurally valid but independently different descriptor bytes, malicious data, and unknown temp before effects', () => {
    const b = nativeBoot(), permit = b.issue();
    b.slot.descriptorBytes = encodeTrackPNativeBootDescriptor({ ...b.d, pid: b.d.pid + 1 });
    refused(() => admitTrackPNativeMock(permit, b.adapter, b.fake.app)); expect(b.fake.calls).toEqual([]);
    const n = nativeBoot(), trap = vi.fn(() => { throw Error('trap'); });
    refused(() => createTrackPNativeMockPermit(n.adapter, new Proxy(n.expected, { ownKeys: trap })));
    refused(() => createTrackPNativeMockPermit(n.adapter, { ...n.expected, preclaim: Object.defineProperty({}, 'metadata', { enumerable: true, get: trap }) }));
    const next = n.issue();
    n.slot.metadata = new Proxy(n.slot.metadata, { ownKeys: trap });
    refused(() => admitTrackPNativeMock(next, n.adapter, n.fake.app)); expect(trap).not.toHaveBeenCalled();
    expect(n.fake.calls).toEqual([]);
    const t = nativeBoot(), one = t.issue(), foreign = { identity: nativeId(99), bytes: Buffer.from('canary') };
    t.slot.temporary = foreign;
    refused(() => admitTrackPNativeMock(one, t.adapter, t.fake.app)); expect(t.fake.calls).toEqual([]);
    expect(t.slot.temporary).toBe(foreign); expect(foreign.bytes).toEqual(Buffer.from('canary'));
  });
  it('blocks native fixture entry in Electron, before caller traps or app/FS effects', () => {
    const b = nativeBoot(), permit = b.issue(), trap = vi.fn(() => { throw Error('trap'); });
    const evil = new Proxy({}, { get: trap, ownKeys: trap });
    const prior = Object.getOwnPropertyDescriptor(process.versions, 'electron');
    Object.defineProperty(process.versions, 'electron', { value: '44.3.0', configurable: true });
    try {
      refused(() => createTrackPNativeMockFixture(evil, evil), 'PLATFORM');
      refused(() => createTrackPNativeMockPermit(evil, evil), 'PLATFORM');
      refused(() => admitTrackPNativeMock(permit, b.adapter, b.fake.app), 'PLATFORM');
      expect(b.fake.calls).toEqual([]); expect(trap).not.toHaveBeenCalled();
    } finally {
      if (prior) Object.defineProperty(process.versions, 'electron', prior);
      else Reflect.deleteProperty(process.versions, 'electron');
    }
    expect(admitTrackPNativeMock(permit, b.adapter, b.fake.app).kind).toBe('primary');
  });
  it('fences exact adapters and duplicate root/run/boot, and does not route mock paths into filesystem APIs', () => {
    const b = nativeBoot(), permit = b.issue(), duplicate = nativeBoot(b.w);
    refused(() => duplicate.issue()); expect(duplicate.fake.calls).toEqual([]);
    refused(() => createTrackPNativeMockFixture(b.fake.app, { ...b.slot }));
    refused(() => createTrackPNativeMockFixture(mockApp().app, b.slot));
    const spies = [vi.spyOn(fs, 'openSync'), vi.spyOn(fs, 'readFileSync'), vi.spyOn(fs, 'lstatSync'), vi.spyOn(fs, 'readdirSync')];
    try {
      refused(() => admitTrackPConnected(input(), b.fake.app));
      refused(() => admitTrackPConnectedPreferences(input(), b.fake.app));
      expect(admitTrackPNativeMock(permit, b.adapter, b.fake.app).kind).toBe('primary');
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally { for (const spy of spies) spy.mockRestore(); }
  });
  it('checks all prepared path readbacks and argv again after setters, and holds on ready drift after claim', () => {
    const b = nativeBoot(), set = b.fake.app.setPath.getMockImplementation()!;
    b.fake.app.setPath.mockImplementation((name, value) => { set(name, value); if (name === 'temp') b.fake.values.set('userData', 'foreign'); });
    refused(() => b.admit()); expect(b.fake.app.requestSingleInstanceLock).not.toHaveBeenCalled();
    const n = nativeBoot();
    n.fake.app.setName.mockImplementation(() => { n.slot.argv = ['foreign']; });
    refused(() => n.admit()); expect(n.fake.app.requestSingleInstanceLock).not.toHaveBeenCalled();
    const ready = nativeBoot();
    ready.fake.app.isReady.mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValueOnce(true);
    refused(() => ready.admit()); expect(ready.fake.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
  });
  it('reproves the retained primary metadata immediately before secondary lock after its setters', () => {
    const p = nativePrimary(), evidence = nativeLive(p), a = nativeAuthority(p);
    const s = nativeSecondary(p, evidence, p.b.w.initialPreference, p.b.w.initialIdentity, null);
    const original = p.b.slot.preferenceBytes;
    s.secondary.fake.app.setName.mockImplementation(() => {
      p.b.slot.metadata.rows.push(nativeDir('runtime/sessionData/Cache', nativeId(99)));
    });
    refused(() => s.secondary.admit()); expect(s.secondary.fake.app.requestSingleInstanceLock).not.toHaveBeenCalled();
    expect(p.b.slot.preferenceBytes).toBe(original); expect(a.authority.snapshot().phase).toBe('revoked');
    expect(p.b.slot.metadata.rows.some(r => r.path.endsWith('/Cache'))).toBe(true);
  });
  it('refuses exact pinned but malformed marker or canonical preference bytes rather than trusting digest alone', () => {
    const w = nativeWorld('discovery');
    w.markerBytes = Buffer.from(JSON.stringify({ schema: 1, build: TRACK_P_CONNECTED_BUILD, mode: 'connected',
      runId: w.runId, root: w.paths.temp, createdAt: 12345 }));
    w.markerPin.sha256 = nativeHash(w.markerBytes); w.markerPin.byteLength = w.markerBytes.length;
    const badMarker = nativeBoot(w); refused(() => badMarker.admit()); expect(badMarker.fake.calls).toEqual([]);
    const runtime = nativeWorld(), bytes = Buffer.from('not canonical preferences');
    const b = nativeBoot(runtime, 'primary', { preferences: { revision: 0, sha256: nativeHash(bytes), bytes: bytes.length }, preferenceBytes: bytes });
    refused(() => b.admit()); expect(b.fake.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(b.slot.preferenceBytes).toBe(bytes); expect(b.slot.temporary).toBeNull();
  });
  it('models only the exact zero-byte lock addition/removal and never changes lock, marker or evidence on CAS', () => {
    const b = nativeBoot(nativeWorld(), 'primary', { postLock: nativeId(90) }), p = nativePrimary(b), evidence = nativeLive(p), a = nativeAuthority(p);
    expect(b.slot.metadata.rows.find(r => r.path === nativeLockPath)).toEqual(nativeFile(nativeLockPath, nativeId(90), 0, nativeHash(Buffer.alloc(0))));
    const before = structuredClone(b.slot.metadata.rows.filter(r => r.path !== nativePrefPath));
    const values = { ...defaultTrackPPreferenceValues(), theme: 'light' as const }, bytes = Buffer.from(encodeTrackPPreferences(b.w.binding, 1, values));
    const pin = { revision: 1, sha256: nativeHash(bytes), bytes: bytes.length }, next = b.stagePlan('live', evidence, pin, nativeId(31));
    const lease = a.reserveSave(0, values);
    saveTrackPNativeMockAuthorizedPreferences(p.run, a.store, lease, next);
    expect(b.slot.metadata.rows.filter(r => r.path !== nativePrefPath)).toEqual(before);
    expect(b.slot.markerBytes).toEqual(b.w.markerBytes);
    acknowledgeTrackPNativeMockOperation(p.run, a.store, lease);
    nativeClose(p, evidence, pin, nativeId(31));
    expect(b.slot.metadata.rows.some(r => r.path === nativeLockPath)).toBe(false);
  });
  it('refuses wrong boot authority and foreign/forged lease without reading or writing preference slots', () => {
    const p = nativePrimary(); nativeLive(p);
    const owner = {}, contents = {}, frame = {}, indexUrl = 'file:///R:/mock/index.html';
    const wrong = createTrackPCommitAuthority({ run: p.run, store: p.store!, owner, contents, indexUrl,
      runId: p.run.id, bootId: nativeUuid() });
    const slot = { owner, contents, frame, indexUrl, epoch: 1, ownerDestroyed: false, contentsDestroyed: false };
    expect(wrong.bindDocument(slot)).toBe(true);
    const calls = p.b.fake.calls.length;
    refused(() => attachTrackPNativeMockPreferenceAuthority(p.run, p.store, wrong, slot));
    expect(p.b.fake.calls.length).toBe(calls); refused(() => p.store!.read());
    const other = nativePrimary(), target = nativePrimary(); nativeLive(other); nativeLive(target);
    const a = nativeAuthority(other), b = nativeAuthority(target), foreign = a.reserveRead(), own = b.reserveRead(), original = target.b.slot.preferenceBytes;
    for (const lease of [foreign, {}, new Proxy(own, { get() { throw Error('trap'); } })])
      refused(() => readTrackPNativeMockAuthorizedPreferences(target.run, b.store, lease));
    expect(target.b.slot.preferenceBytes).toBe(original); expect(target.b.slot.temporary).toBeNull();
    expect(readTrackPNativeMockAuthorizedPreferences(target.run, b.store, own).revision).toBe(0);
    acknowledgeTrackPNativeMockOperation(target.run, b.store, own);
  });
  it.each(['open-after', 'write-after', 'close-after'] as const)('preserves exact temp evidence and holds on %s', fault => {
    const p = nativePrimary(), evidence = nativeLive(p), a = nativeAuthority(p);
    const values = { ...defaultTrackPPreferenceValues(), theme: 'light' as const }, bytes = Buffer.from(encodeTrackPPreferences(p.b.w.binding, 1, values));
    const next = p.b.stagePlan('live', evidence, { revision: 1, sha256: nativeHash(bytes), bytes: bytes.length }, nativeId(31));
    p.b.slot.fault = fault;
    const lease = a.reserveSave(0, values);
    refused(() => saveTrackPNativeMockAuthorizedPreferences(p.run, a.store, lease, next));
    expect(p.b.slot.preferenceBytes).toEqual(p.b.w.initialBytes);
    expect(p.b.slot.temporary).toEqual({ identity: nativeId(31), bytes: fault === 'open-after' ? Buffer.alloc(0) : bytes });
    expect(a.authority.snapshot().phase).toBe('revoked'); refused(() => acknowledgeTrackPNativeMockOperation(p.run, a.store, lease));
  });
  it('refuses independently pinned next layout not matching codec bytes before temp creation', () => {
    const p = nativePrimary(), evidence = nativeLive(p), a = nativeAuthority(p);
    const values = { ...defaultTrackPPreferenceValues(), theme: 'light' as const }, bytes = Buffer.from(encodeTrackPPreferences(p.b.w.binding, 1, values));
    const next = p.b.stagePlan('live', evidence, { revision: 1, sha256: nativeSha('9'), bytes: bytes.length }, nativeId(31));
    const lease = a.reserveSave(0, values);
    refused(() => saveTrackPNativeMockAuthorizedPreferences(p.run, a.store, lease, next));
    expect(p.b.slot.temporary).toBeNull(); expect(p.b.slot.preferenceBytes).toEqual(p.b.w.initialBytes);
    expect(a.authority.snapshot().phase).toBe('revoked');
  });
  it.each(['before rename', 'after rename'] as const)('reentrant close %s cannot publish an acknowledgement or clean root', phase => {
    const p = nativePrimary(), evidence = nativeLive(p), a = nativeAuthority(p);
    const values = { ...defaultTrackPPreferenceValues(), theme: 'light' as const }, bytes = Buffer.from(encodeTrackPPreferences(p.b.w.binding, 1, values));
    const next = p.b.stagePlan('live', evidence, { revision: 1, sha256: nativeHash(bytes), bytes: bytes.length }, nativeId(31));
    const lease = a.reserveSave(0, values), get = p.b.fake.app.getPath.getMockImplementation()!;
    let fired = false;
    p.b.fake.app.getPath.mockImplementation(name => {
      const effect = phase === 'before rename' ? p.b.slot.temporary !== null : Buffer.from(p.b.slot.preferenceBytes as Uint8Array).equals(bytes);
      if (!fired && effect) { fired = true; a.store.close(); }
      return get(name);
    });
    refused(() => saveTrackPNativeMockAuthorizedPreferences(p.run, a.store, lease, next));
    expect(fired).toBe(true); expect(a.authority.snapshot().phase).toBe('revoked');
    expect(p.b.slot.preferenceBytes).toEqual(phase === 'before rename' ? p.b.w.initialBytes : bytes);
    expect(p.b.slot.temporary === null).toBe(phase === 'after rename');
    refused(() => acknowledgeTrackPNativeMockOperation(p.run, a.store, lease));
  });
  it('verifies exact marker-bound preference bytes after true claim and denies unleased and legacy store access', () => {
    const wrong = nativeBoot(); wrong.slot.preferenceBytes = Buffer.from('foreign');
    refused(() => wrong.admit()); expect(wrong.fake.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    const p = nativePrimary(); expect(p.store).toBeDefined();
    refused(() => p.store!.read()); refused(() => p.store!.save(0, defaultTrackPPreferenceValues()));
    refused(() => assertTrackPPreferenceStore(p.run, p.store)); refused(() => attachTrackPPreferenceAuthority(p.run, p.store, {}, {}));
    nativeLive(p); const a = nativeAuthority(p), lease = a.reserveRead();
    expect(readTrackPNativeMockAuthorizedPreferences(p.run, a.store, lease)).toEqual({ revision: 0, preferences: defaultTrackPPreferenceValues() });
    acknowledgeTrackPNativeMockOperation(p.run, a.store, lease);
    refused(() => readTrackPNativeMockAuthorizedPreferences(p.run, a.store, lease));
    expect(p.b.slot.temporary).toBeNull(); expect(Buffer.from(p.b.slot.preferenceBytes as Uint8Array)).toEqual(p.b.w.initialBytes);
  });
  it('performs one independently pinned CAS using exact lease and new identity, with no direct save bypass', () => {
    const p = nativePrimary(), evidence = nativeLive(p), a = nativeAuthority(p);
    const values = { ...defaultTrackPPreferenceValues(), theme: 'light' as const };
    const bytes = Buffer.from(encodeTrackPPreferences(p.b.w.binding, 1, values));
    const pin = { revision: 1, sha256: nativeHash(bytes), bytes: bytes.length };
    const next = p.b.stagePlan('live', evidence, pin, nativeId(31)), lease = a.reserveSave(0, values);
    expect(saveTrackPNativeMockAuthorizedPreferences(p.run, a.store, lease, next)).toEqual({ revision: 1, preferences: values });
    expect(Buffer.from(p.b.slot.preferenceBytes as Uint8Array)).toEqual(bytes);
    expect(p.b.slot.metadata.rows.find(r => r.path === nativePrefPath)?.identity).toEqual(nativeId(31));
    expect(p.b.slot.temporary).toBeNull(); acknowledgeTrackPNativeMockOperation(p.run, a.store, lease);
    refused(() => saveTrackPNativeMockAuthorizedPreferences(p.run, a.store, lease, next));
    const read = a.reserveRead(); expect(readTrackPNativeMockAuthorizedPreferences(p.run, a.store, read).revision).toBe(1);
    acknowledgeTrackPNativeMockOperation(p.run, a.store, read);
  });
  it('holds on ambiguous rename, retains exact committed bytes and denies late acknowledgement/cleanup', () => {
    const p = nativePrimary(), evidence = nativeLive(p), a = nativeAuthority(p);
    const values = { ...defaultTrackPPreferenceValues(), theme: 'light' as const };
    const bytes = Buffer.from(encodeTrackPPreferences(p.b.w.binding, 1, values));
    const next = p.b.stagePlan('live', evidence, { revision: 1, sha256: nativeHash(bytes), bytes: bytes.length }, nativeId(31));
    p.b.slot.fault = 'rename-after'; const lease = a.reserveSave(0, values);
    refused(() => saveTrackPNativeMockAuthorizedPreferences(p.run, a.store, lease, next));
    expect(Buffer.from(p.b.slot.preferenceBytes as Uint8Array)).toEqual(bytes); expect(p.b.slot.temporary).toBeNull();
    expect(a.authority.snapshot().phase).toBe('revoked'); refused(() => acknowledgeTrackPNativeMockOperation(p.run, a.store, lease));
    refused(() => beginTrackPNativeMockClose(p.run, p.b.stagePlan('closing', evidence))); refused(() => p.b.issue());
  });
  it('restarts only from retained exact closed primary and completed false secondary', () => {
    const p = nativePrimary(), evidence = nativeLive(p), a = nativeAuthority(p);
    const values = { ...defaultTrackPPreferenceValues(), theme: 'light' as const, appearance: { fontSize: 16 },
      dualBrainVerify: true, geminiWorkerFirst: true, geminiContextMode: true };
    const bytes = Buffer.from(encodeTrackPPreferences(p.b.w.binding, 1, values));
    const pin = { revision: 1, sha256: nativeHash(bytes), bytes: bytes.length }, replacement = nativeId(31);
    const lease = a.reserveSave(0, values), next = p.b.stagePlan('live', evidence, pin, replacement);
    saveTrackPNativeMockAuthorizedPreferences(p.run, a.store, lease, next);
    acknowledgeTrackPNativeMockOperation(p.run, a.store, lease);
    const second = nativeSecondary(p, evidence, pin, replacement); expect(second.secondary.admit()).toEqual({ kind: 'secondary' });
    const closed = nativeClose(p, second.evidence, pin, replacement);
    expect(a.authority.snapshot().phase).toBe('revoked');
    const previousExit: TrackPNativePreviousExit = { bootId: p.b.d.bootId, shutdownReceiptName: p.b.d.shutdownReceiptName!,
      shutdownSha256: p.b.w.receipt(p.b.d, 'shutdown').sha256, closedLayoutSha256: matchTrackPNativeFixtureLayout(closed.expected, closed.metadata).layoutSha256,
      exitCode: 0, jobActive: 0, ambiguousEffect: false, preferences: pin };
    const restart = nativeBoot(p.b.w, 'restart', { previousExit, previousClosed: closed, priorEvidence: closed.expected.evidencePins,
      preferences: pin, preferenceIdentity: replacement, preferenceBytes: Buffer.from(bytes) });
    const r = nativePrimary(restart); expect(r.run.bootId).toBe(p.b.w.restartId); expect(r.store).toBeDefined();
    expect(restart.fake.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1); refused(() => assertTrackPConnectedContext(r.run)); refused(() => restart.issue());
    nativeLive(r);
    const authority = nativeAuthority(r), read = authority.reserveRead();
    expect(readTrackPNativeMockAuthorizedPreferences(r.run, authority.store, read)).toEqual({ revision: 1, preferences: values });
    acknowledgeTrackPNativeMockOperation(r.run, authority.store, read);
    refused(() => holdTrackPNativeMockClose(p.run));
    a.store.close(); // old finished handle cannot revoke the later owner
    expect(authority.authority.snapshot().phase).toBe('open');
  });
  it('rejects a self-consistent caller prior snapshot without module history, and a silently changed retained closed fixture', () => {
    const w = nativeWorld(), d = w.descriptor('primary'), s = w.descriptor('secondary');
    const fabricated = w.plan(d, 'closed', [w.descriptorPin(d), w.receipt(d, 'startup'), w.descriptorPin(s), w.receipt(d, 'shutdown')]);
    const exit = (world: NativeWorld, primary: TrackPNativeBootDescriptor, closed: NativePlan): TrackPNativePreviousExit => ({
      bootId: primary.bootId, shutdownReceiptName: primary.shutdownReceiptName!, shutdownSha256: world.receipt(primary, 'shutdown').sha256,
      closedLayoutSha256: matchTrackPNativeFixtureLayout(closed.expected, closed.metadata).layoutSha256,
      exitCode: 0, jobActive: 0, ambiguousEffect: false, preferences: closed.expected.preferences });
    const f = nativeBoot(w, 'restart', { previousExit: exit(w, d, fabricated), previousClosed: fabricated, priorEvidence: fabricated.expected.evidencePins });
    refused(() => f.issue()); expect(f.fake.calls).toEqual([]);
    const p = nativePrimary(), evidence = nativeLive(p); nativeAuthority(p);
    const second = nativeSecondary(p, evidence); second.secondary.admit();
    const closed = nativeClose(p, second.evidence);
    const restart = nativeBoot(p.b.w, 'restart', { previousExit: exit(p.b.w, p.b.d, closed),
      previousClosed: closed, priorEvidence: closed.expected.evidencePins });
    const permit = restart.issue();
    p.b.slot.preferenceBytes = Buffer.from(encodeTrackPPreferences(p.b.w.binding, 0, { ...defaultTrackPPreferenceValues(), theme: 'light' }));
    refused(() => admitTrackPNativeMock(permit, restart.adapter, restart.fake.app));
    expect(restart.fake.app.requestSingleInstanceLock).not.toHaveBeenCalled(); refused(() => restart.issue());
  });
  it.each(['begin', 'finish'] as const)('holds permanently on exact reentrant close notification during %s proof', phase => {
    const p = nativePrimary(), evidence = nativeLive(p), a = nativeAuthority(p);
    const closing = p.b.stagePlan('closing', evidence), closed = p.b.stagePlan('closed', [...evidence, p.b.w.receipt(p.b.d, 'shutdown')]);
    p.b.slot.metadata = structuredClone(closing.metadata);
    if (phase === 'finish') {
      beginTrackPNativeMockClose(p.run, closing); p.b.slot.metadata = structuredClone(closed.metadata);
    }
    const get = p.b.fake.app.getPath.getMockImplementation()!;
    let observed = false;
    p.b.fake.app.getPath.mockImplementation(name => {
      observed = true; expect(a.authority.snapshot().phase).toBe('revoked');
      holdTrackPNativeMockClose(p.run);
      return get(name);
    });
    refused(() => phase === 'begin' ? beginTrackPNativeMockClose(p.run, closing) : finishTrackPNativeMockClose(p.run, closed));
    expect(observed).toBe(true); expect(p.b.slot.preferenceBytes).toEqual(p.b.w.initialBytes); expect(p.b.slot.temporary).toBeNull();
    refused(() => finishTrackPNativeMockClose(p.run, closed));
  });
  it('cannot repin a valid same-revision changed preference during pending close', () => {
    const p = nativePrimary(), evidence = nativeLive(p); nativeAuthority(p);
    const closing = p.b.stagePlan('closing', evidence);
    p.b.slot.metadata = structuredClone(closing.metadata); beginTrackPNativeMockClose(p.run, closing);
    const changed = Buffer.from(encodeTrackPPreferences(p.b.w.binding, 0, { ...defaultTrackPPreferenceValues(), theme: 'light' }));
    const repinned = p.b.stagePlan('closed', [...evidence, p.b.w.receipt(p.b.d, 'shutdown')],
      { revision: 0, sha256: nativeHash(changed), bytes: changed.length });
    p.b.slot.metadata = structuredClone(repinned.metadata); p.b.slot.preferenceBytes = changed;
    refused(() => finishTrackPNativeMockClose(p.run, repinned));
    expect(p.b.slot.preferenceBytes).toBe(changed); expect(p.b.slot.temporary).toBeNull();
    refused(() => finishTrackPNativeMockClose(p.run, repinned));
  });
  it('revokes before close callbacks, holds after cleanup mutation and late ack without retry', () => {
    const p = nativePrimary(), evidence = nativeLive(p), a = nativeAuthority(p);
    const closing = p.b.stagePlan('closing', evidence); p.b.slot.metadata = structuredClone(closing.metadata);
    const get = p.b.fake.app.getPath.getMockImplementation()!;
    p.b.fake.app.getPath.mockImplementation(name => { expect(a.authority.snapshot().phase).toBe('revoked'); return get(name); });
    beginTrackPNativeMockClose(p.run, closing);
    const closed = p.b.stagePlan('closed', [...evidence, p.b.w.receipt(p.b.d, 'shutdown')]);
    p.b.slot.metadata = structuredClone(closed.metadata); p.b.slot.preferenceBytes = Buffer.from('foreign');
    refused(() => finishTrackPNativeMockClose(p.run, closed)); p.b.slot.preferenceBytes = p.b.w.initialBytes;
    refused(() => finishTrackPNativeMockClose(p.run, closed));
    const busy = nativePrimary(), e2 = nativeLive(busy), a2 = nativeAuthority(busy), lease = a2.reserveRead();
    readTrackPNativeMockAuthorizedPreferences(busy.run, a2.store, lease);
    refused(() => beginTrackPNativeMockClose(busy.run, busy.b.stagePlan('closing', e2)));
    refused(() => acknowledgeTrackPNativeMockOperation(busy.run, a2.store, lease));
    expect(a2.authority.snapshot().phase).toBe('revoked'); holdTrackPNativeMockClose(busy.run);
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await removeTempDir(dir);
});

describe('U2A synthetic preference admission and transaction', () => {
  const pref = () => path.join(userData, 'track-p-preferences-v1.json');
  const tmp = () => pref() + '.tmp';
  const binding = (): TrackPPreferenceBinding => ({
    runId: id, createdAt: 12345, markerSha256: createHash('sha256').update(fs.readFileSync(markerPath)).digest('hex')
  });
  const changed = () => ({
    theme: 'light' as const, appearance: { fontSize: 18 },
    dualBrainVerify: true, geminiWorkerFirst: true, geminiContextMode: true
  });
  function provision(revision = 0, values: unknown = defaultTrackPPreferenceValues()) {
    fs.writeFileSync(pref(), encodeTrackPPreferences(binding(), revision, values), { flag: 'wx' });
  }
  function openStore(fake = mockApp(), args = input()) {
    const result = admitTrackPConnectedPreferences(args, fake.app);
    if (result.kind !== 'primary') throw new Error('preference primary expected');
    return { ...fake, ...result, env: args.env };
  }
  function expectClosed(run: unknown, store: TrackPPreferenceStore) {
    refused(() => assertTrackPPreferenceStore(run, store));
    refused(() => store.read(), 'PREFERENCE_TRANSACTION');
    refused(() => store.save(0, changed()), 'PREFERENCE_TRANSACTION');
    refused(() => assertTrackPConnectedContext(run), 'CONTEXT');
  }
  function expectRootHeld(fake = mockApp()) {
    const open = vi.spyOn(fs, 'openSync'), write = vi.spyOn(fs, 'writeSync');
    try {
      refused(() => admitTrackPConnectedPreferences(input(), fake.app), 'PREFERENCES');
      expect(fake.app.requestSingleInstanceLock).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    } finally { open.mockRestore(); write.mockRestore(); }
  }
  // Inspect only this test's own temp fixture. Every other entry and byte
  // (including the marker and synthetic deployment) must remain unchanged.
  function otherFixtureEntries(): Record<string, string> {
    const entries: Record<string, string> = {};
    function walk(p: string): void {
      for (const item of fs.readdirSync(p, { withFileTypes: true })) {
        const file = path.join(p, item.name);
        if (file === pref()) continue;
        const key = path.relative(dir, file);
        if (item.isDirectory()) { entries[key] = 'directory'; walk(file); }
        else {
          expect(item.isFile()).toBe(true);
          entries[key] = 'file:' + fs.readFileSync(file).toString('hex');
        }
      }
    }
    walk(dir);
    return entries;
  }

  function authorityFixture(live = openStore(), bind = true) {
    const owner = Object.freeze({}), contents = Object.freeze({}), frame = Object.freeze({});
    const indexUrl = pathToFileURL(path.join(resources, 'renderer', 'index.html')).href;
    const authority = createTrackPCommitAuthority({ run: live.run, store: live.store, owner, contents,
      indexUrl, runId: live.run.id, bootId: '11111111-2222-4333-8444-555555555555' });
    const slot: TrackPPreferenceOwnerSlot = { owner, contents, frame, indexUrl, epoch: 1,
      ownerDestroyed: false, contentsDestroyed: false };
    if (bind) expect(authority.bindDocument(slot)).toBe(true);
    const sender = { sender: contents, senderFrame: frame };
    const bootEnvironment = { cwd: dir };
    const bootObservers = {
      readEnv: vi.fn<() => unknown>(() => ({ ...live.env })),
      readCwd: vi.fn<() => unknown>(() => bootEnvironment.cwd)
    };
    return { ...live, authority, slot, sender, bootEnvironment, bootObservers };
  }
  function attachedFixture(revision = 0) {
    provision(revision);
    const f = authorityFixture();
    attachTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot);
    return f;
  }
  type AuthorityFixture = ReturnType<typeof authorityFixture>;
  function observation(f: AuthorityFixture) {
    return readTrackPPreferenceObservation(f.run, f.store, f.authority, f.slot);
  }
  function reserve(f: AuthorityFixture, request: unknown = { kind: 'save', expectedRevision: 0, preferences: changed() }) {
    const lease = f.authority.reserve(observation(f), request, f.sender);
    if (!lease) throw new Error('fixture lease required');
    return lease;
  }
  function acknowledge(f: AuthorityFixture, lease: TrackPOperationLease) {
    expect(f.authority.acknowledge(lease, observation(f))).toBe(true);
    expect(f.authority.release(lease)).toBe(true);
  }
  function finishClose(f: AuthorityFixture) {
    finishTrackPPreferenceAuthorityClose(f.run, f.store, f.authority, f.slot);
  }
  function holdClose(f: AuthorityFixture) {
    holdTrackPPreferenceAuthorityClose(f.run, f.store, f.authority, f.slot);
  }
  function expectAuthorityHeld(f: AuthorityFixture, lease: TrackPOperationLease) {
    expect(f.authority.snapshot()).toMatchObject({ phase: 'revoked', abandonedLease: true, busy: false });
    expect(f.authority.acknowledge(lease, f.slot)).toBe(false);
    expect(f.authority.release(lease)).toBe(false);
    expectClosed(f.run, f.store);
    f.store.close();
    holdClose(f); holdClose(f);
    refused(() => finishClose(f), 'PREFERENCES');
    expectRootHeld();
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
  }

  describe('RI-5 prepared synthetic boot reservation', () => {
    function prepared() {
      provision();
      return authorityFixture(openStore(), false);
    }
    function prepare(f: AuthorityFixture) {
      const expected = prepareTrackPPreferenceBootAuthority(f.run, f.store, f.authority, f.bootObservers);
      f.env.TEMP = f.run.temp; f.env.TMP = f.run.temp; f.env.TMPDIR = f.run.temp;
      f.bootEnvironment.cwd = f.run.root;
      return expected;
    }
    function attach(f: AuthorityFixture) {
      expect(f.authority.bindDocument(f.slot)).toBe(true);
      attachTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot);
    }
    function expectPreparedHeld(f: AuthorityFixture, epoch: 0 | 1) {
      expect(f.authority.snapshot()).toMatchObject({ phase: 'revoked', epoch, busy: false });
      expectClosed(f.run, f.store);
      f.store.close();
      refused(() => prepare(f));
      refused(() => attachTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot));
      refused(() => finishClose(f), 'PREFERENCES');
      expectRootHeld();
      expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    }
    it('reserves genuine epoch0 before callbacks, denies direct and old-mode operations, transfers exactly once after bind', () => {
      const f = prepared(), before = fs.readFileSync(pref()), canaries = otherFixtureEntries();
      assertTrackPPreferenceBootMode(f.run, f.store, false);
      const get = f.app.getPath.getMockImplementation()!;
      let checked = false;
      f.app.getPath.mockImplementation(name => {
        if (!checked) {
          checked = true;
          assertTrackPPreferenceBootMode(f.run, f.store, true);
          refused(() => assertTrackPPreferenceBootMode(f.run, f.store, false));
          refused(() => f.store.read(), 'PREFERENCE_TRANSACTION');
          refused(() => f.store.save(0, changed()), 'PREFERENCE_TRANSACTION');
          refused(() => assertTrackPPreferenceAuthority(f.run, f.store));
          expect(f.authority.reserve(f.slot, { kind: 'read' }, f.sender)).toBeNull();
        }
        return get(name);
      });
      prepare(f);
      expect(checked).toBe(true);
      expect(f.authority.snapshot()).toEqual({ phase: 'prepared', epoch: 0, busy: false, abandonedLease: false });
      const observation = captureTrackPPreferenceAuthorityAttachment({ authority: f.authority, slot: f.slot })!;
      refused(() => assertTrackPPreferenceAuthority(f.run, f.store, observation.authority, observation.slot));
      refused(() => readTrackPPreferenceObservation(f.run, f.store, observation.authority, observation.slot));
      refused(() => readTrackPAuthorizedPreferences(f.run, f.store, {}));
      refused(() => saveTrackPAuthorizedPreferences(f.run, f.store, {}));
      refused(() => attachTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot));
      refused(() => prepare(f));
      expect(f.authority.snapshot().phase).toBe('prepared');
      assertTrackPPreferenceBootMode(f.run, f.store, true);
      f.env.TEMP = f.run.temp; f.env.TMP = f.run.temp; f.env.TMPDIR = f.run.temp;
      revalidateTrackPConnectedContext(f.run, { ...f.env });
      expect(fs.readFileSync(pref())).toEqual(before);
      expect(otherFixtureEntries()).toEqual(canaries);
      attach(f);
      assertTrackPPreferenceBootMode(f.run, f.store, true);
      refused(() => assertTrackPPreferenceBootMode(f.run, f.store, false));
      refused(() => assertTrackPPreferenceAuthority(f.run, f.store));
      assertTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot);
      refused(() => prepare(f));
      refused(() => attachTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot));
      refused(() => assertTrackPPreferenceAuthority(f.run, f.store, f.authority, { ...f.slot }));
      refused(() => f.store.read());
      refused(() => f.store.save(0, changed()));
      const lease = reserve(f);
      expect(saveTrackPAuthorizedPreferences(f.run, f.store, lease)).toEqual({ revision: 1, preferences: changed() });
      acknowledge(f, lease);
      f.store.close();
      expectRootHeld();
      finishClose(f);
      expect(otherFixtureEntries()).toEqual(canaries);
      const fresh = authorityFixture(openStore(), false);
      prepare(fresh); attach(fresh);
      const read = reserve(fresh, { kind: 'read' });
      expect(readTrackPAuthorizedPreferences(fresh.run, fresh.store, read)).toEqual({ revision: 1, preferences: changed() });
      acknowledge(fresh, read);
      refused(() => prepare(f));
      refused(() => holdClose(f));
      fresh.store.close(); finishClose(fresh);
    });
    it('permanently denies no-preference projections after boot reservation while allowing fresh boot ownership and unrelated ordinary roots', () => {
      const f = prepared(), state = createTrackPConnectedState(f.run);
      const guard = () => assertTrackPNonBootProjection(state.paths.root, state.runId);
      const staleState = createTrackPConnectedState(f.run);
      const staleGuard = () => assertTrackPNonBootProjection(staleState.paths.root, staleState.runId);
      const unrelatedId = '99999999-8888-4777-8666-555555555555';
      const unrelatedRoot = path.join(parent, unrelatedId);
      makeRun(unrelatedRoot);
      fs.writeFileSync(path.join(unrelatedRoot, 'track-p-run.json'), JSON.stringify({
        ...marker(), runId: unrelatedId, root: unrelatedRoot
      }));
      const ordinary = admitTrackPConnected(input({ argv: ['--gf-track-p-root', unrelatedRoot, '--gf-connected'] }), mockApp().app);
      if (ordinary.kind !== 'primary') throw new Error('ordinary primary expected');
      const ordinaryState = createTrackPConnectedState(ordinary.run);
      const ordinaryGuard = () => assertTrackPNonBootProjection(ordinaryState.paths.root, ordinaryState.runId);
      ordinaryGuard();
      guard();
      const get = f.app.getPath.getMockImplementation()!;
      let checked = false;
      f.app.getPath.mockImplementation(name => {
        checked = true; refused(guard, 'PREFERENCES');
        return get(name);
      });
      prepare(f); expect(checked).toBe(true); refused(guard, 'PREFERENCES');
      ordinaryGuard();
      attach(f); refused(guard, 'PREFERENCES');
      f.store.close(); refused(guard, 'PREFERENCES'); expectRootHeld();
      finishClose(f); refused(guard, 'PREFERENCES');
      // This genuine projection was never checked during the active boot.
      refused(staleGuard, 'PREFERENCES');
      ordinaryGuard();
      const fresh = authorityFixture(openStore(), false), freshState = createTrackPConnectedState(fresh.run);
      expect(fresh.run).not.toBe(f.run);
      expect(fresh.store.read().revision).toBe(0);
      refused(() => assertTrackPNonBootProjection(freshState.paths.root, freshState.runId), 'PREFERENCES');
      prepare(fresh);
      refused(guard, 'PREFERENCES');
      refused(() => assertTrackPNonBootProjection(freshState.paths.root, freshState.runId), 'PREFERENCES');
      refused(() => finishClose(f));
      refused(() => holdClose(f));
      refused(guard, 'PREFERENCES');
      attach(fresh); fresh.store.close(); finishClose(fresh);
      refused(guard, 'PREFERENCES');
      refused(staleGuard, 'PREFERENCES');
      refused(() => assertTrackPNonBootProjection(freshState.paths.root, freshState.runId), 'PREFERENCES');
      ordinaryGuard();
      revalidateTrackPConnectedContext(ordinary.run, input().env);
    });
    it.each(['precommit', 'attached uncertainty'] as const)('keeps no-preference projection denied after %s HOLD without I/O', phase => {
      const f = prepared(), state = createTrackPConnectedState(f.run);
      const guard = () => assertTrackPNonBootProjection(state.paths.root, state.runId);
      prepare(f);
      if (phase === 'attached uncertainty') {
        attach(f); f.store.close(); holdClose(f);
      } else f.store.close();
      expectRootHeld();
      const trap = vi.fn(() => { throw Error('synthetic-secret'); });
      const evil = new Proxy({}, { get: trap, ownKeys: trap });
      const stat = vi.spyOn(fs, 'lstatSync'), open = vi.spyOn(fs, 'openSync'), calls = f.calls.length;
      try {
        refused(guard, 'PREFERENCES');
        refused(() => assertTrackPNonBootProjection(state.paths.root, '99999999-8888-4777-8666-555555555555'), 'PREFERENCES');
        refused(() => assertTrackPNonBootProjection(evil, state.runId), 'PREFERENCES');
        refused(() => assertTrackPNonBootProjection(state.paths.root, evil), 'PREFERENCES');
        assertTrackPNonBootProjection(path.join(dir, 'unrelated-fixture'), state.runId);
        expect(stat).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled();
        expect(f.calls.length).toBe(calls); expect(trap).not.toHaveBeenCalled();
      } finally { stat.mockRestore(); open.mockRestore(); }
    });
    it('denies forged/foreign/prebound and wrong mode without I/O or consuming a valid reservation', () => {
      const f = prepared();
      const wrong = createTrackPCommitAuthority({ ...f.authority.binding, run: {}, store: {}, owner: {}, contents: {} });
      const trap = vi.fn(() => { throw Error('synthetic-secret'); });
      const forged = new Proxy(f.authority, { get: trap, getOwnPropertyDescriptor: trap });
      const stat = vi.spyOn(fs, 'lstatSync'), open = vi.spyOn(fs, 'openSync');
      try {
        const calls = f.calls.length;
        for (const value of [{}, { ...f.authority }, wrong, forged]) {
          refused(() => prepareTrackPPreferenceBootAuthority(f.run, f.store, value, f.bootObservers));
        }
        refused(() => prepareTrackPPreferenceBootAuthority({ ...f.run }, f.store, f.authority, f.bootObservers));
        refused(() => prepareTrackPPreferenceBootAuthority(f.run, { ...f.store }, f.authority, f.bootObservers));
        refused(() => assertTrackPPreferenceBootMode(f.run, f.store, true));
        refused(() => assertTrackPPreferenceBootMode(f.run, f.store, 1 as unknown as boolean));
        expect(f.calls.length).toBe(calls); expect(stat).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled();
        expect(trap).not.toHaveBeenCalled();
        expect(f.bootObservers.readEnv).not.toHaveBeenCalled(); expect(f.bootObservers.readCwd).not.toHaveBeenCalled();
      } finally { stat.mockRestore(); open.mockRestore(); }
      prepare(f);
      refused(() => prepareTrackPPreferenceBootAuthority(f.run, f.store, wrong, f.bootObservers));
      refused(() => attachTrackPPreferenceAuthority(f.run, f.store, wrong, f.slot));
      expect(f.authority.snapshot().phase).toBe('prepared');
      attach(f);
      f.store.close(); finishClose(f);
      const prebound = authorityFixture(openStore());
      refused(() => prepare(prebound));
      assertTrackPPreferenceBootMode(prebound.run, prebound.store, false);
      expect(prebound.store.read().revision).toBe(0);
      prebound.store.close();
    });
    it('rejects actual Electron before identity inspection or adapter effects; old and RI4 modes are not boot fixtures', () => {
      const f = prepared(), trap = vi.fn(() => { throw Error('synthetic-secret'); });
      const evil = new Proxy({}, { get: trap, ownKeys: trap });
      const prior = Object.getOwnPropertyDescriptor(process.versions, 'electron');
      const calls = f.calls.length;
      Object.defineProperty(process.versions, 'electron', { value: '44.3.0', configurable: true });
      try {
        refused(() => prepareTrackPPreferenceBootAuthority(evil, evil, evil, evil), 'PLATFORM');
        refused(() => prepare(f), 'PLATFORM');
        refused(() => assertTrackPPreferenceBootMode(evil, evil, true), 'PLATFORM');
        refused(() => assertTrackPPreferenceBootMode(f.run, f.store, false), 'PLATFORM');
        expect(f.calls.length).toBe(calls); expect(trap).not.toHaveBeenCalled();
      } finally {
        if (prior) Object.defineProperty(process.versions, 'electron', prior);
        else Reflect.deleteProperty(process.versions, 'electron');
      }
      assertTrackPPreferenceBootMode(f.run, f.store, false);
      prepare(f);
      f.store.close();
      expectPreparedHeld(f, 0);
      const native = nativePrimary(); nativeLive(native);
      const n = nativeAuthority(native);
      refused(() => assertTrackPPreferenceBootMode(native.run, n.store, false));
      refused(() => assertTrackPPreferenceBootMode(native.run, n.store, true));
      refused(() => prepareTrackPPreferenceBootAuthority(native.run, n.store, n.authority, f.bootObservers));
      const lease = n.reserveRead();
      expect(readTrackPNativeMockAuthorizedPreferences(native.run, n.store, lease).revision).toBe(0);
      acknowledgeTrackPNativeMockOperation(native.run, n.store, lease);
    });
    it.each(['before bind', 'after bind', 'revoked before bind'] as const)('close %s retains root and exact bytes/canaries', phase => {
      const f = prepared(), bytes = fs.readFileSync(pref()), canaries = otherFixtureEntries();
      prepare(f);
      if (phase === 'after bind') expect(f.authority.bindDocument(f.slot)).toBe(true);
      if (phase === 'revoked before bind') f.authority.revoke();
      f.store.close();
      expectPreparedHeld(f, phase === 'after bind' ? 1 : 0);
      expect(fs.readFileSync(pref())).toEqual(bytes); expect(otherFixtureEntries()).toEqual(canaries);
    });
    it.each(['reservation', 'prepared reproof', 'attachment'] as const)('refuses a valid same-revision changed preference during %s without adopting it', phase => {
      const f = prepared();
      if (phase !== 'reservation') prepare(f);
      const bytes = Buffer.from(encodeTrackPPreferences(binding(), 0, changed()));
      fs.writeFileSync(pref(), bytes);
      const canaries = otherFixtureEntries();
      if (phase === 'reservation') refused(() => prepare(f));
      else if (phase === 'prepared reproof') refused(() => revalidateTrackPConnectedContext(f.run, f.env));
      else {
        expect(f.authority.bindDocument(f.slot)).toBe(true);
        refused(() => attachTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot));
      }
      expectPreparedHeld(f, phase === 'attachment' ? 1 : 0);
      expect(fs.readFileSync(pref())).toEqual(bytes); expect(otherFixtureEntries()).toEqual(canaries);
    });
    it.each(['marker', 'path', 'environment', 'foreign temp', 'lockfile', 'identity'] as const)('holds on %s drift at pre-attach reproof, preserving evidence', drift => {
      const f = prepared();
      prepare(f);
      const bytes = fs.readFileSync(pref());
      switch (drift) {
        case 'marker': writeMarker({ ...marker(), createdAt: 12346 }); break;
        case 'path': f.values.set('logs', root); break;
        case 'environment': f.env.LOCALAPPDATA = dir; break;
        case 'foreign temp': fs.writeFileSync(tmp(), 'foreign-canary'); break;
        case 'lockfile': fs.writeFileSync(path.join(userData, 'lockfile'), 'nonzero'); break;
        case 'identity': {
          const replacement = path.join(userData, 'replacement');
          fs.writeFileSync(replacement, bytes); fs.renameSync(replacement, pref()); break;
        }
      }
      const canaries = otherFixtureEntries();
      expect(f.authority.bindDocument(f.slot)).toBe(true);
      refused(() => attachTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot));
      expectPreparedHeld(f, 1);
      expect(fs.readFileSync(pref())).toEqual(bytes); expect(otherFixtureEntries()).toEqual(canaries);
    });
    it.each(['close', 'prepare', 'attach', 'revalidate', 'bind'] as const)('holds on exact %s reentry inside reservation proof', action => {
      const f = prepared(), before = fs.readFileSync(pref()), canaries = otherFixtureEntries();
      const get = f.app.getPath.getMockImplementation()!;
      let fired = false;
      f.app.getPath.mockImplementation(name => {
        if (!fired) {
          fired = true;
          switch (action) {
            case 'close': f.store.close(); break;
            case 'prepare': refused(() => prepare(f)); break;
            case 'attach': refused(() => attachTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot)); break;
            case 'revalidate': refused(() => revalidateTrackPConnectedContext(f.run, f.env)); break;
            case 'bind': expect(f.authority.bindDocument(f.slot)).toBe(true); break;
          }
        }
        return get(name);
      });
      refused(() => prepare(f)); expect(fired).toBe(true);
      expectPreparedHeld(f, action === 'bind' ? 1 : 0);
      expect(fs.readFileSync(pref())).toEqual(before); expect(otherFixtureEntries()).toEqual(canaries);
    });
    it.each(['close', 'prepare', 'attach', 'revalidate', 'reserve', 'slot drift'] as const)('holds on %s during attachment proof', action => {
      const f = prepared(); prepare(f); expect(f.authority.bindDocument(f.slot)).toBe(true);
      const before = fs.readFileSync(pref()), canaries = otherFixtureEntries(), get = f.app.getPath.getMockImplementation()!;
      let fired = false;
      f.app.getPath.mockImplementation(name => {
        if (!fired) {
          fired = true;
          switch (action) {
            case 'close': f.store.close(); break;
            case 'prepare': refused(() => prepare(f)); break;
            case 'attach': refused(() => attachTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot)); break;
            case 'revalidate': refused(() => revalidateTrackPConnectedContext(f.run, f.env)); break;
            case 'reserve': {
              const lease = f.authority.reserve(f.slot, { kind: 'save', expectedRevision: 0, preferences: changed() }, f.sender);
              expect(lease).not.toBeNull();
              refused(() => saveTrackPAuthorizedPreferences(f.run, f.store, lease));
              break;
            }
            case 'slot drift': f.slot.epoch = 2; break;
          }
        }
        return get(name);
      });
      refused(() => attachTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot)); expect(fired).toBe(true);
      expectPreparedHeld(f, 1);
      expect(fs.readFileSync(pref())).toEqual(before); expect(otherFixtureEntries()).toEqual(canaries);
    });
    it('does not treat open epoch without exact attachment as a prepared proof or permit a leased effect', () => {
      const f = prepared(); prepare(f); expect(f.authority.bindDocument(f.slot)).toBe(true);
      const lease = f.authority.reserve(f.slot, { kind: 'read' }, f.sender);
      expect(lease).not.toBeNull();
      refused(() => readTrackPAuthorizedPreferences(f.run, f.store, lease));
      refused(() => attachTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot));
      expectPreparedHeld(f, 1);
      expect(f.authority.snapshot().abandonedLease).toBe(true);
    });
    it('revokes on open-before-attach revalidation rather than adopting a new proof phase', () => {
      const f = prepared(); prepare(f); expect(f.authority.bindDocument(f.slot)).toBe(true);
      refused(() => revalidateTrackPConnectedContext(f.run, f.env));
      expectPreparedHeld(f, 1);
    });
    it('rejects malformed exact attachment slot without invoking accessors and permanently holds the prepared root', () => {
      const f = prepared(); prepare(f); expect(f.authority.bindDocument(f.slot)).toBe(true);
      const trap = vi.fn(() => { throw Error('synthetic-secret'); });
      Object.defineProperty(f.slot, 'frame', { enumerable: true, get: trap });
      refused(() => attachTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot));
      expect(trap).not.toHaveBeenCalled(); expectPreparedHeld(f, 1);
    });
    it.each(['reservation', 'prepared reproof', 'attachment'] as const)('holds on close reentry after the exact preference handle read in %s', phase => {
      const f = prepared();
      if (phase !== 'reservation') prepare(f);
      if (phase === 'attachment') expect(f.authority.bindDocument(f.slot)).toBe(true);
      const before = fs.readFileSync(pref()), canaries = otherFixtureEntries();
      const open = fs.openSync, close = fs.closeSync;
      let fd: number | undefined, fired = false;
      const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
        const opened = open(file, flags, mode);
        if (file === pref() && flags === 'r') fd = opened;
        return opened;
      });
      const closeSpy = vi.spyOn(fs, 'closeSync').mockImplementation(handle => {
        close(handle);
        if (!fired && handle === fd) { fired = true; f.store.close(); }
      });
      try {
        if (phase === 'reservation') refused(() => prepare(f));
        else if (phase === 'prepared reproof') refused(() => revalidateTrackPConnectedContext(f.run, f.env));
        else refused(() => attachTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot));
        expect(fired).toBe(true);
      } finally { openSpy.mockRestore(); closeSpy.mockRestore(); }
      expectPreparedHeld(f, phase === 'attachment' ? 1 : 0);
      expect(fs.readFileSync(pref())).toEqual(before); expect(otherFixtureEntries()).toEqual(canaries);
    });
    it('retains RI2 two closed-pin proofs for attached boot store; valid replacement while pending never releases root', () => {
      const f = prepared(); prepare(f); attach(f);
      f.store.close(); expectRootHeld();
      const bytes = Buffer.from(encodeTrackPPreferences(binding(), 0, changed()));
      fs.writeFileSync(pref(), bytes);
      refused(() => finishClose(f));
      expectRootHeld(); expect(fs.readFileSync(pref())).toEqual(bytes);
      refused(() => finishClose(f)); expect(fs.existsSync(tmp())).toBe(false);
    });

    it('rejects malformed observer bindings before effects or reservation, and keeps the first exact binding immutable', () => {
      const f = prepared(), trap = vi.fn(() => { throw Error('synthetic-secret'); });
      const evil = new Proxy(f.bootObservers, { ownKeys: trap, get: trap, getOwnPropertyDescriptor: trap });
      const invalid = [undefined, null, [], {}, evil, { ...f.bootObservers, extra: true },
        Object.create(f.bootObservers), { readEnv: f.bootObservers.readEnv },
        { ...f.bootObservers, readCwd: 'cwd' },
        { ...f.bootObservers, readEnv: new Proxy(f.bootObservers.readEnv, { apply: trap }) },
        Object.defineProperty({ ...f.bootObservers }, 'readEnv', { enumerable: true, get: trap }),
        Object.defineProperty({ ...f.bootObservers }, 'readCwd', { enumerable: false }),
        Object.assign({ ...f.bootObservers }, { [Symbol('extra')]: true })];
      const stat = vi.spyOn(fs, 'lstatSync'), calls = f.calls.length;
      try {
        for (const observers of invalid) refused(() =>
          prepareTrackPPreferenceBootAuthority(f.run, f.store, f.authority, observers), 'PREFERENCES');
        expect(f.calls.length).toBe(calls);
        expect(stat).not.toHaveBeenCalled(); expect(trap).not.toHaveBeenCalled();
        expect(f.bootObservers.readEnv).not.toHaveBeenCalled(); expect(f.bootObservers.readCwd).not.toHaveBeenCalled();
        assertTrackPPreferenceBootMode(f.run, f.store, false);
        assertTrackPNonBootProjection(f.run.root, f.run.id);
      } finally { stat.mockRestore(); }
      const originalEnv = f.bootObservers.readEnv, originalCwd = f.bootObservers.readCwd;
      f.env.SYNTHETIC_FLAG = 'original'; f.env.SYNTHETIC_UNSET = undefined;
      originalEnv.mockImplementationOnce(() => {
        assertTrackPPreferenceBootMode(f.run, f.store, true);
        refused(() => assertTrackPNonBootProjection(f.run.root, f.run.id), 'PREFERENCES');
        refused(() => f.store.read(), 'PREFERENCE_TRANSACTION');
        return { ...f.env };
      });
      const expected = prepare(f);
      expect(expected).toEqual({ LOCALAPPDATA: localAppData, SYNTHETIC_FLAG: 'original',
        SYNTHETIC_UNSET: undefined, TEMP: f.run.temp, TMP: f.run.temp, TMPDIR: f.run.temp });
      expect(Object.hasOwn(expected, 'SYNTHETIC_UNSET')).toBe(true);
      expect(Object.isFrozen(expected)).toBe(true);
      expect(originalEnv).toHaveBeenCalledTimes(1); expect(originalCwd).not.toHaveBeenCalled();
      const replacement = { readEnv: vi.fn(trap), readCwd: vi.fn(trap) };
      refused(() => prepareTrackPPreferenceBootAuthority(f.run, f.store, f.authority, replacement));
      Object.assign(f.bootObservers, replacement);
      attach(f); f.store.close(); finishClose(f);
      expect(originalEnv.mock.calls.length).toBeGreaterThan(1);
      expect(originalCwd).toHaveBeenCalledTimes(2);
      expect(replacement.readEnv).not.toHaveBeenCalled(); expect(replacement.readCwd).not.toHaveBeenCalled();
      expect(expected.SYNTHETIC_FLAG).toBe('original');
      const fresh = authorityFixture(openStore(), false);
      prepare(fresh); attach(fresh); fresh.store.close(); finishClose(fresh);
    });

    it('invokes the exact bound environment observers without a receiver during reservation and both closed proofs', () => {
      const f = prepared();
      const envReceivers: unknown[] = [], cwdReceivers: unknown[] = [];
      f.bootObservers.readEnv.mockImplementation(function (this: unknown) {
        envReceivers.push(this);
        return { ...f.env };
      });
      f.bootObservers.readCwd.mockImplementation(function (this: unknown) {
        cwdReceivers.push(this);
        return f.bootEnvironment.cwd;
      });
      prepare(f);
      expect(envReceivers).toEqual([undefined]);
      expect(cwdReceivers).toEqual([]);
      attach(f);
      f.store.close();
      finishClose(f);
      expect(envReceivers).toEqual(Array(5).fill(undefined));
      expect(cwdReceivers).toEqual([undefined, undefined]);
    });

    it.each(['throw', 'proxy', 'accessor', 'extra-symbol', 'temp-alias', 'wrong-localappdata', 'invalid-value',
      'reentry', 'close', 'deadline'] as const)('holds after initial observer %s without a later app/path callback', fault => {
      const f = prepared(), before = fs.readFileSync(pref()), canaries = otherFixtureEntries();
      const trap = vi.fn(() => { throw Error('synthetic-secret'); }), calls = f.calls.length;
      let now = 1000;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
      f.bootObservers.readEnv.mockImplementation(() => {
        const env = { ...f.env };
        switch (fault) {
          case 'throw': throw Error('synthetic-secret');
          case 'proxy': return new Proxy(env, { ownKeys: trap, get: trap });
          case 'accessor': return Object.defineProperty(env, 'SYNTHETIC_FLAG', { enumerable: true, get: trap });
          case 'extra-symbol': return Object.assign(env, { [Symbol('extra')]: true });
          case 'temp-alias': return { ...env, Temp: dir };
          case 'wrong-localappdata': return { ...env, LOCALAPPDATA: dir };
          case 'invalid-value': return { ...env, SYNTHETIC_FLAG: 123 };
          case 'reentry': refused(() => prepare(f)); break;
          case 'close': f.store.close(); break;
          case 'deadline': now = 16000; break;
        }
        return env;
      });
      try {
        refused(() => prepare(f), 'PREFERENCES');
        expect(f.calls.length).toBe(calls); expect(f.bootObservers.readEnv).toHaveBeenCalledTimes(1);
        expect(f.bootObservers.readCwd).not.toHaveBeenCalled(); expect(trap).not.toHaveBeenCalled();
      } finally { clock.mockRestore(); }
      expectPreparedHeld(f, 0);
      expect(fs.readFileSync(pref())).toEqual(before); expect(otherFixtureEntries()).toEqual(canaries);
    });

    it.each(['cwd', 'TEMP', 'TMP', 'TMPDIR', 'extra-key', 'missing-key', 'changed-value'] as const)(
      'holds if the last app path callback silently changes %s during final closed proof', drift => {
        const f = prepared();
        f.env.SYNTHETIC_FLAG = 'pinned'; f.env.SYNTHETIC_UNSET = undefined;
        prepare(f); attach(f); f.store.close(); expectRootHeld();
        const before = fs.readFileSync(pref()), canaries = otherFixtureEntries(), get = f.app.getPath.getMockImplementation()!;
        let fired = false;
        f.app.getPath.mockImplementation(name => {
          const result = get(name);
          if (name === 'temp') {
            fired = true;
            switch (drift) {
              case 'cwd': f.bootEnvironment.cwd = dir; break;
              case 'TEMP': case 'TMP': case 'TMPDIR': f.env[drift] = dir; break;
              case 'extra-key': f.env.EXTRA = undefined; break;
              case 'missing-key': delete f.env.SYNTHETIC_UNSET; break;
              case 'changed-value': f.env.SYNTHETIC_FLAG = 'changed'; break;
            }
          }
          return result;
        });
        refused(() => finishClose(f), 'PREFERENCES'); expect(fired).toBe(true);
        refused(() => finishClose(f), 'PREFERENCES'); expectRootHeld();
        expect(fs.readFileSync(pref())).toEqual(before); expect(otherFixtureEntries()).toEqual(canaries);
      });

    it.each(['cwd', 'TEMP', 'TMP', 'TMPDIR', 'LOCALAPPDATA', 'extra-key'] as const)(
      'holds if the last app path callback changes %s during first closed proof', drift => {
        const f = prepared();
        prepare(f); attach(f);
        const before = fs.readFileSync(pref()), canaries = otherFixtureEntries(), get = f.app.getPath.getMockImplementation()!;
        let fired = false;
        f.app.getPath.mockImplementation(name => {
          const result = get(name);
          if (name === 'temp') {
            fired = true;
            if (drift === 'cwd') f.bootEnvironment.cwd = dir;
            else if (drift === 'extra-key') f.env.EXTRA = undefined;
            else f.env[drift] = dir;
          }
          return result;
        });
        refused(() => f.store.close(), 'PREFERENCE_TRANSACTION'); expect(fired).toBe(true);
        refused(() => finishClose(f), 'PREFERENCES'); expectRootHeld();
        expect(fs.readFileSync(pref())).toEqual(before); expect(otherFixtureEntries()).toEqual(canaries);
      });

    it('holds final close on live LOCALAPPDATA drift after the last app path callback', () => {
      const f = prepared(); prepare(f); attach(f); f.store.close();
      const before = fs.readFileSync(pref()), canaries = otherFixtureEntries(), get = f.app.getPath.getMockImplementation()!;
      let fired = false;
      f.app.getPath.mockImplementation(name => {
        const result = get(name);
        if (name === 'temp') { fired = true; f.env.LOCALAPPDATA = dir; }
        return result;
      });
      refused(() => finishClose(f), 'PREFERENCES'); expect(fired).toBe(true);
      refused(() => finishClose(f), 'PREFERENCES'); expectRootHeld();
      expect(fs.readFileSync(pref())).toEqual(before); expect(otherFixtureEntries()).toEqual(canaries);
    });

    it.each(['first', 'second'] as const)('checks the committed pin after the bound environment callback during %s closed proof', phase => {
      const f = prepared(); prepare(f); attach(f);
      if (phase === 'second') f.store.close();
      const changedBytes = Buffer.from(encodeTrackPPreferences(binding(), 0, changed()));
      const canaries = otherFixtureEntries();
      let fired = false;
      f.bootObservers.readEnv.mockImplementation(() => {
        if (!fired) { fired = true; fs.writeFileSync(pref(), changedBytes); }
        return { ...f.env };
      });
      if (phase === 'first') refused(() => f.store.close(), 'PREFERENCE_TRANSACTION');
      else refused(() => finishClose(f), 'PREFERENCES');
      expect(fired).toBe(true); refused(() => finishClose(f), 'PREFERENCES'); expectRootHeld();
      expect(fs.readFileSync(pref())).toEqual(changedBytes); expect(otherFixtureEntries()).toEqual(canaries);
    });

    it.each(['reentrant finish', 'explicit hold', 'deadline', 'cwd-mutates-env'] as const)(
      'holds final release if the fixed observer reports %s after app path proof', fault => {
        const f = prepared(); prepare(f); attach(f);
        let now = 1000;
        const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
        try {
          f.store.close();
          const before = fs.readFileSync(pref()), canaries = otherFixtureEntries();
          let fired = false;
          f.bootObservers.readCwd.mockImplementation(() => {
            fired = true;
            if (fault === 'reentrant finish') refused(() => finishClose(f), 'PREFERENCES');
            else if (fault === 'explicit hold') holdClose(f);
            else if (fault === 'deadline') now = 6000;
            else f.env.TMP = dir;
            return f.bootEnvironment.cwd;
          });
          refused(() => finishClose(f), 'PREFERENCES'); expect(fired).toBe(true);
          refused(() => finishClose(f), 'PREFERENCES'); expectRootHeld();
          expect(fs.readFileSync(pref())).toEqual(before); expect(otherFixtureEntries()).toEqual(canaries);
        } finally { clock.mockRestore(); }
      });
  });

  describe('RI-2 explicit synthetic preference authority attachment', () => {
    it('attaches exact open idle authority once, denies unleased operations and commits/acknowledges captured five values', () => {
      provision();
      const f = authorityFixture();
      const canaries = otherFixtureEntries(), state = createTrackPConnectedState(f.run);
      assertTrackPPreferenceAuthority(f.run, f.store);
      attachTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot);
      assertTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot);
      expect(Object.isFrozen(observation(f))).toBe(true);
      const open = vi.spyOn(fs, 'openSync');
      try {
        refused(() => attachTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot), 'PREFERENCES');
        refused(() => assertTrackPPreferenceAuthority(f.run, f.store), 'PREFERENCES');
        refused(() => assertTrackPPreferenceAuthority(f.run, f.store, f.authority, { ...f.slot }), 'PREFERENCES');
        refused(() => assertTrackPPreferenceAuthority(f.run, f.store, f.authority), 'PREFERENCES');
        refused(() => readTrackPPreferenceObservation(f.run, f.store, { ...f.authority }, f.slot), 'PREFERENCES');
        refused(() => f.store.read(), 'PREFERENCE_TRANSACTION');
        refused(() => f.store.save(0, changed()), 'PREFERENCE_TRANSACTION');
        expect(open).not.toHaveBeenCalled();
      } finally { open.mockRestore(); }
      const readLease = reserve(f, { kind: 'read' });
      expect(readTrackPAuthorizedPreferences(f.run, f.store, readLease)).toEqual({ revision: 0, preferences: defaultTrackPPreferenceValues() });
      acknowledge(f, readLease);
      const values = changed(), request = { kind: 'save', expectedRevision: 0, preferences: values };
      const saveLease = reserve(f, request);
      request.expectedRevision = 8; values.appearance.fontSize = 12; values.geminiWorkerFirst = false;
      const snapshot = saveTrackPAuthorizedPreferences(f.run, f.store, saveLease);
      expect(snapshot).toEqual({ revision: 1, preferences: changed() });
      expect(Object.isFrozen(snapshot.preferences.appearance)).toBe(true);
      expect(f.authority.snapshot()).toMatchObject({ phase: 'open', busy: true });
      acknowledge(f, saveLease);
      refused(() => saveTrackPAuthorizedPreferences(f.run, f.store, saveLease), 'PREFERENCE_TRANSACTION');
      expect(fs.readFileSync(pref())).toEqual(Buffer.from(encodeTrackPPreferences(binding(), 1, changed())));
      expect(otherFixtureEntries()).toEqual(canaries);
      expect(createTrackPConnectedState(f.run)).toEqual(state);
      expect(fs.existsSync(tmp())).toBe(false);
      expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
      f.store.close();
      expect(f.authority.snapshot()).toMatchObject({ phase: 'revoked', abandonedLease: false });
      expectRootHeld();
      finishClose(f);
      const restarted = authorityFixture();
      attachTrackPPreferenceAuthority(restarted.run, restarted.store, restarted.authority, restarted.slot);
      const nextRead = reserve(restarted, { kind: 'read' });
      expect(readTrackPAuthorizedPreferences(restarted.run, restarted.store, nextRead)).toEqual(snapshot);
      acknowledge(restarted, nextRead);
      restarted.store.close();
      finishClose(restarted);
    });

    it('keeps even a clean attached close reserved until exact one-shot synthetic cleanup completion', () => {
      const f = attachedFixture(), original = fs.readFileSync(pref());
      refused(() => finishClose(f), 'PREFERENCES');
      f.store.close();
      expectClosed(f.run, f.store);
      expectRootHeld();
      f.store.close();
      const trap = vi.fn(() => { throw new Error('synthetic-secret'); });
      const open = vi.spyOn(fs, 'openSync'), unlink = vi.spyOn(fs, 'unlinkSync'), write = vi.spyOn(fs, 'writeSync');
      try {
        for (const [run, store, authority, slot] of [
          [{ ...f.run }, f.store, f.authority, f.slot],
          [new Proxy(f.run, { get: trap }), f.store, f.authority, f.slot],
          [f.run, { ...f.store }, f.authority, f.slot],
          [f.run, f.store, { ...f.authority }, f.slot],
          [f.run, f.store, f.authority, { ...f.slot }]
        ]) refused(() => finishTrackPPreferenceAuthorityClose(run, store, authority, slot), 'PREFERENCES');
        expect(trap).not.toHaveBeenCalled();
        expect(open).not.toHaveBeenCalled(); expect(unlink).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
        finishClose(f);
        expect(open).toHaveBeenCalled();
        expect(unlink).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
        open.mockClear();
        refused(() => finishClose(f), 'PREFERENCES');
        expect(open).not.toHaveBeenCalled();
      } finally { open.mockRestore(); unlink.mockRestore(); write.mockRestore(); }
      const restarted = openStore();
      refused(() => finishClose(f), 'PREFERENCES');
      refused(() => holdClose(f), 'PREFERENCES');
      expectRootHeld();
      expect(fs.readFileSync(pref())).toEqual(original);
      restarted.store.close();
    });

    it('permanently disqualifies a clean pending close after an exact cleanup-failure notification', () => {
      const f = attachedFixture(), original = fs.readFileSync(pref());
      refused(() => holdClose(f), 'PREFERENCES');
      f.store.close();
      expectRootHeld();
      const trap = vi.fn(() => { throw new Error('synthetic-secret'); });
      const open = vi.spyOn(fs, 'openSync'), unlink = vi.spyOn(fs, 'unlinkSync'), write = vi.spyOn(fs, 'writeSync');
      try {
        refused(() => holdTrackPPreferenceAuthorityClose(new Proxy(f.run, { get: trap }), f.store, f.authority, f.slot), 'PREFERENCES');
        refused(() => holdTrackPPreferenceAuthorityClose(f.run, f.store, f.authority, { ...f.slot }), 'PREFERENCES');
        holdClose(f); holdClose(f); f.store.close();
        refused(() => finishClose(f), 'PREFERENCES');
        expect(trap).not.toHaveBeenCalled();
        expect(open).not.toHaveBeenCalled(); expect(unlink).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
      } finally { open.mockRestore(); unlink.mockRestore(); write.mockRestore(); }
      expectClosed(f.run, f.store);
      expectRootHeld();
      expect(fs.readFileSync(pref())).toEqual(original);
    });

    it('does not permit completion for pre-revoked idle authority or unattached store', () => {
      provision(); const unattached = openStore();
      unattached.store.close();
      refused(() => finishTrackPPreferenceAuthorityClose(unattached.run, unattached.store, {}, {}), 'PREFERENCES');
      refused(() => holdTrackPPreferenceAuthorityClose(unattached.run, unattached.store, {}, {}), 'PREFERENCES');
      const f = authorityFixture();
      attachTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot);
      f.authority.revoke();
      f.store.close();
      refused(() => finishClose(f), 'PREFERENCES');
      expectRootHeld();
    });

    describe('RI2-F01 closed-context proof', () => {
      it('captures only exact main attachment data without executing getters or proxies', () => {
        const f = attachedFixture(), trap = vi.fn(() => { throw new Error('synthetic-secret'); });
        const getter = vi.fn(() => f.authority);
        const open = vi.spyOn(fs, 'openSync');
        try {
          expect(captureTrackPPreferenceAuthorityAttachment(undefined)).toBeUndefined();
          const captured = captureTrackPPreferenceAuthorityAttachment({ authority: f.authority, slot: f.slot });
          expect(captured?.authority).toBe(f.authority); expect(captured?.slot).toBe(f.slot);
          expect(Object.isFrozen(captured)).toBe(true);
          const raw = { authority: f.authority, slot: f.slot };
          for (const malformed of [null, {}, { ...raw, path: 'foreign' }, Object.create(raw),
            Object.defineProperty({ ...raw }, 'authority', { enumerable: true, get: getter }),
            new Proxy(raw, { ownKeys: trap }), { ...raw, authority: { ...f.authority } },
            { ...raw, slot: new Proxy(f.slot, { ownKeys: trap }) }, { ...raw, slot: { ...f.slot, callback: getter } }])
            refused(() => captureTrackPPreferenceAuthorityAttachment(malformed), 'PREFERENCES');
          expect(getter).not.toHaveBeenCalled(); expect(trap).not.toHaveBeenCalled();
          expect(open).not.toHaveBeenCalled();
        } finally { open.mockRestore(); }
        f.store.close(); finishClose(f);
      });

      it.each(['before close', 'pending'] as const)('holds on valid marker-bound canonical bytes changed on the same inode %s', phase => {
        const f = attachedFixture(), lease = reserve(f);
        expect(saveTrackPAuthorizedPreferences(f.run, f.store, lease).revision).toBe(1);
        acknowledge(f, lease);
        const old = fs.readFileSync(pref()), originalStat = fs.statSync(pref()), canaries = otherFixtureEntries();
        if (phase === 'pending') f.store.close();
        // Valid binding, new revision/values: it is still NOT our last pin.
        const tampered = Buffer.from(encodeTrackPPreferences(binding(), 2, defaultTrackPPreferenceValues()));
        fs.writeFileSync(pref(), tampered);
        const stat = fs.statSync(pref());
        expect([stat.dev, stat.ino]).toEqual([originalStat.dev, originalStat.ino]);
        if (phase === 'before close') refused(() => f.store.close(), 'PREFERENCE_TRANSACTION');
        refused(() => finishClose(f), 'PREFERENCES');
        expect(fs.readFileSync(pref())).toEqual(tampered); expect(fs.existsSync(tmp())).toBe(false);
        expect(otherFixtureEntries()).toEqual(canaries); expectClosed(f.run, f.store); expectRootHeld();
        expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
        // Even if a fixture restores the bytes, there is no second proof.
        fs.writeFileSync(pref(), old);
        refused(() => finishClose(f), 'PREFERENCES'); expectRootHeld();
      });

      it.each(['before close', 'pending'] as const)('holds on same revision with different valid preference values %s', phase => {
        const f = attachedFixture(), originalStat = fs.statSync(pref());
        if (phase === 'pending') f.store.close();
        const tampered = Buffer.from(encodeTrackPPreferences(binding(), 0, changed()));
        fs.writeFileSync(pref(), tampered);
        const stat = fs.statSync(pref());
        expect([stat.dev, stat.ino]).toEqual([originalStat.dev, originalStat.ino]);
        if (phase === 'before close') refused(() => f.store.close(), 'PREFERENCE_TRANSACTION');
        refused(() => finishClose(f), 'PREFERENCES');
        expect(fs.readFileSync(pref())).toEqual(tampered); expect(fs.existsSync(tmp())).toBe(false);
        expectClosed(f.run, f.store); expectRootHeld(); expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
      });

      it.each(['before close', 'pending'] as const)('rejects a replaced preference file identity with identical bytes %s', phase => {
        const f = attachedFixture(), original = fs.readFileSync(pref());
        if (phase === 'pending') f.store.close();
        const displaced = path.join(dir, 'old-preference'); fs.renameSync(pref(), displaced); fs.writeFileSync(pref(), original);
        if (phase === 'before close') refused(() => f.store.close(), 'PREFERENCE_TRANSACTION');
        refused(() => finishClose(f), 'PREFERENCES');
        expect(fs.readFileSync(pref())).toEqual(original); expect(fs.readFileSync(displaced)).toEqual(original);
        expect(fs.existsSync(tmp())).toBe(false); expectClosed(f.run, f.store); expectRootHeld();
      });

      it.each(['app path', 'environment', 'marker bytes', 'tree entry', 'foreign temp'] as const)('rejects %s drift during pending cleanup without repair', change => {
        const f = attachedFixture(), old = fs.readFileSync(pref());
        f.store.close();
        switch (change) {
          case 'app path': f.values.set('sessionData', dir); break;
          case 'environment': Object.assign(f.env, { NODE_OPTIONS: 'synthetic-secret' }); break;
          case 'marker bytes': fs.writeFileSync(markerPath, JSON.stringify(marker(), null, 2)); break;
          case 'tree entry': fs.writeFileSync(path.join(f.run.evidence, 'foreign'), 'synthetic-secret'); break;
          case 'foreign temp': fs.writeFileSync(tmp(), 'synthetic-secret'); break;
        }
        const observed = otherFixtureEntries();
        refused(() => finishClose(f), 'PREFERENCES');
        expect(fs.readFileSync(pref())).toEqual(old); expect(otherFixtureEntries()).toEqual(observed);
        expectClosed(f.run, f.store); expectRootHeld(); expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
      });

      it.each(['hold', 'finish'] as const)('revokes before the initial close proof and permanently holds on reentrant %s', action => {
        const f = attachedFixture(), old = fs.readFileSync(pref()), get = f.app.getPath.getMockImplementation()!;
        let reentered = false;
        f.app.getPath.mockImplementation(name => {
          if (!reentered) {
            reentered = true;
            expectClosed(f.run, f.store); expect(f.authority.snapshot().phase).toBe('revoked');
            if (action === 'hold') holdClose(f); else refused(() => finishClose(f), 'PREFERENCES');
          }
          return get(name);
        });
        refused(() => f.store.close(), 'PREFERENCE_TRANSACTION');
        expect(reentered).toBe(true); refused(() => finishClose(f), 'PREFERENCES');
        expect(fs.readFileSync(pref())).toEqual(old); expect(fs.existsSync(tmp())).toBe(false); expectRootHeld();
      });

      it.each(['hold', 'finish'] as const)('consumes pending eligibility before the final proof and permanently holds on reentrant %s', action => {
        const f = attachedFixture(), old = fs.readFileSync(pref()), get = f.app.getPath.getMockImplementation()!;
        f.store.close(); let reentered = false;
        f.app.getPath.mockImplementation(name => {
          if (!reentered) {
            reentered = true;
            expectClosed(f.run, f.store); expect(f.authority.snapshot().phase).toBe('revoked');
            if (action === 'hold') holdClose(f); else refused(() => finishClose(f), 'PREFERENCES');
          }
          return get(name);
        });
        refused(() => finishClose(f), 'PREFERENCES');
        expect(reentered).toBe(true); refused(() => finishClose(f), 'PREFERENCES');
        expect(fs.readFileSync(pref())).toEqual(old); expect(fs.existsSync(tmp())).toBe(false); expectRootHeld();
      });

      it('consumes pending eligibility when the supplied monotonic deadline already expired', () => {
        const f = attachedFixture(), old = fs.readFileSync(pref());
        f.store.close();
        const open = vi.spyOn(fs, 'openSync');
        try {
          refused(() => finishTrackPPreferenceAuthorityClose(f.run, f.store, f.authority, f.slot, performance.now() - 1), 'PREFERENCES');
          refused(() => finishClose(f), 'PREFERENCES'); expect(open).not.toHaveBeenCalled();
        } finally { open.mockRestore(); }
        expectRootHeld(); expect(fs.readFileSync(pref())).toEqual(old); expect(fs.existsSync(tmp())).toBe(false);
      });

      it('checks the deadline again after the final closed proof, not only before the synchronous reads', () => {
        const f = attachedFixture(), old = fs.readFileSync(pref());
        let now = 1000;
        const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
        try {
          f.store.close();
          const close = fs.closeSync;
          const spy = vi.spyOn(fs, 'closeSync').mockImplementation(fd => { close(fd); now = 2000; });
          try { refused(() => finishTrackPPreferenceAuthorityClose(f.run, f.store, f.authority, f.slot, 1500), 'PREFERENCES'); }
          finally { spy.mockRestore(); }
          refused(() => finishClose(f), 'PREFERENCES');
        } finally { clock.mockRestore(); }
        expectRootHeld(); expect(fs.readFileSync(pref())).toEqual(old); expect(fs.existsSync(tmp())).toBe(false);
      });
    });

    it('rejects wrong pair, prepared/busy authority, extra/accessor/proxy slot and malformed data without file access or getter effects', () => {
      provision();
      const f = authorityFixture(openStore(), false), getter = vi.fn(() => f.slot.owner);
      const trap = vi.fn(() => { throw new Error('synthetic-secret'); });
      const accessor = Object.defineProperty({ ...f.slot }, 'owner', { enumerable: true, get: getter });
      const proxy = new Proxy(f.slot, { ownKeys: trap });
      const open = vi.spyOn(fs, 'openSync');
      try {
        refused(() => attachTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot), 'PREFERENCES');
        expect(f.authority.bindDocument(f.slot)).toBe(true);
        for (const authority of [undefined, {}, { ...f.authority }, new Proxy(f.authority, { get: trap })])
          refused(() => attachTrackPPreferenceAuthority(f.run, f.store, authority, f.slot), 'PREFERENCES');
        for (const slot of [null, accessor, proxy, Object.create(f.slot), { ...f.slot, path: 'foreign' },
          { ...f.slot, frame: () => true }, { ...f.slot, ownerDestroyed: 0 }])
          refused(() => attachTrackPPreferenceAuthority(f.run, f.store, f.authority, slot), 'PREFERENCES');
        refused(() => attachTrackPPreferenceAuthority({ ...f.run }, f.store, f.authority, f.slot), 'CONTEXT');
        refused(() => attachTrackPPreferenceAuthority(f.run, { ...f.store }, f.authority, f.slot), 'PREFERENCES');
        const reserved = f.authority.reserve(f.slot, { kind: 'read' }, f.sender)!;
        expect(reserved).toBeDefined();
        refused(() => attachTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot), 'PREFERENCES');
        expect(f.authority.release(reserved)).toBe(true);
        assertTrackPPreferenceAuthority(f.run, f.store);
        expect(open).not.toHaveBeenCalled();
        expect(getter).not.toHaveBeenCalled(); expect(trap).not.toHaveBeenCalled();
      } finally { open.mockRestore(); }
      attachTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot);
      f.store.close();
    });

    it('does not fall back to unleased access when the genuine controller observes drift during attachment', () => {
      provision(); const f = authorityFixture();
      f.slot.frame = Object.freeze({});
      refused(() => attachTrackPPreferenceAuthority(f.run, f.store, f.authority, f.slot), 'PREFERENCES');
      expect(f.authority.snapshot().phase).toBe('revoked');
      expectClosed(f.run, f.store);
      expectRootHeld();
    });

    it('denies forged/copied/proxied and cross-context leases without I/O or disturbing the reserved lease', () => {
      const f = attachedFixture(), valid = reserve(f);
      const owner = Object.freeze({}), contents = Object.freeze({}), frame = Object.freeze({});
      const foreign = createTrackPCommitAuthority({ run: Object.freeze({}), store: Object.freeze({}), owner, contents,
        indexUrl: f.slot.indexUrl, runId: '22222222-3333-4444-8555-666666666666', bootId: '33333333-4444-4555-8666-777777777777' });
      const other = { ...f.slot, owner, contents, frame };
      expect(foreign.bindDocument(other)).toBe(true);
      const otherLease = foreign.reserve(other, { kind: 'read' }, { sender: contents, senderFrame: frame });
      const trap = vi.fn(() => { throw new Error('synthetic-secret'); });
      const open = vi.spyOn(fs, 'openSync');
      try {
        for (const bad of [null, {}, { ...valid }, Object.create(valid), new Proxy(valid, { get: trap }), otherLease]) {
          refused(() => saveTrackPAuthorizedPreferences(f.run, f.store, bad), 'PREFERENCE_TRANSACTION');
          refused(() => readTrackPAuthorizedPreferences(f.run, f.store, bad), 'PREFERENCE_TRANSACTION');
        }
        expect(open).not.toHaveBeenCalled(); expect(trap).not.toHaveBeenCalled();
        expect(f.authority.snapshot()).toMatchObject({ phase: 'open', busy: true });
      } finally { open.mockRestore(); }
      expect(saveTrackPAuthorizedPreferences(f.run, f.store, valid).revision).toBe(1);
      acknowledge(f, valid); f.store.close();
    });

    it.each(['stale revision', 'wrong operation'] as const)('holds exact root after %s consumes an effect lease', kind => {
      const f = attachedFixture(), original = fs.readFileSync(pref());
      const lease = reserve(f, kind === 'stale revision' ? { kind: 'save', expectedRevision: 1, preferences: changed() } : { kind: 'read' });
      refused(() => saveTrackPAuthorizedPreferences(f.run, f.store, lease), 'PREFERENCE_TRANSACTION');
      expect(fs.readFileSync(pref())).toEqual(original); expect(fs.existsSync(tmp())).toBe(false);
      expectAuthorityHeld(f, lease);
    });

    it('reads the maximum revision but cannot reserve an overflowing save', () => {
      const f = attachedFixture(Number.MAX_SAFE_INTEGER), original = fs.readFileSync(pref());
      expect(f.authority.reserve(observation(f), { kind: 'save', expectedRevision: Number.MAX_SAFE_INTEGER,
        preferences: changed() }, f.sender)).toBeNull();
      const lease = reserve(f, { kind: 'read' });
      expect(readTrackPAuthorizedPreferences(f.run, f.store, lease).revision).toBe(Number.MAX_SAFE_INTEGER);
      acknowledge(f, lease); expect(fs.readFileSync(pref())).toEqual(original); f.store.close();
    });

    it.each(['before wx', 'before rename', 'after rename'] as const)('rejects observable owner-slot drift %s, without a success or retry', stage => {
      const f = attachedFixture(), original = fs.readFileSync(pref()), lease = reserve(f);
      const get = f.app.getPath.getMockImplementation()!, flush = fs.fsyncSync, rename = fs.renameSync;
      let observed = false;
      const drift = () => { observed = true; f.slot.frame = Object.freeze({}); };
      if (stage === 'before wx') f.app.getPath.mockImplementation(name => { drift(); return get(name); });
      const flushSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => { flush(fd); if (stage === 'before rename') drift(); });
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        rename(from, to); if (stage === 'after rename' && from === tmp() && to === pref()) drift();
      });
      try { refused(() => saveTrackPAuthorizedPreferences(f.run, f.store, lease), 'PREFERENCE_TRANSACTION'); }
      finally { flushSpy.mockRestore(); renameSpy.mockRestore(); }
      expect(observed).toBe(true);
      expect(fs.readFileSync(pref())).toEqual(stage === 'after rename' ? Buffer.from(encodeTrackPPreferences(binding(), 1, changed())) : original);
      expect(fs.existsSync(tmp())).toBe(stage === 'before rename');
      if (stage === 'before rename') expect(fs.readFileSync(tmp())).toEqual(Buffer.from(encodeTrackPPreferences(binding(), 1, changed())));
      expectAuthorityHeld(f, lease);
    });

    it.each(['before', 'after'] as const)('holds on synchronous close %s rename with exact bytes and no late acknowledgement', phase => {
      const f = attachedFixture(), lease = reserve(f), old = fs.readFileSync(pref());
      const flush = fs.fsyncSync, rename = fs.renameSync;
      const flushSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => { flush(fd); if (phase === 'before') f.store.close(); });
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        rename(from, to); if (phase === 'after' && from === tmp() && to === pref()) f.store.close();
      });
      try { refused(() => saveTrackPAuthorizedPreferences(f.run, f.store, lease), 'PREFERENCE_TRANSACTION'); }
      finally { flushSpy.mockRestore(); renameSpy.mockRestore(); }
      expect(fs.readFileSync(pref())).toEqual(phase === 'after' ? Buffer.from(encodeTrackPPreferences(binding(), 1, changed())) : old);
      expect(fs.existsSync(tmp())).toBe(phase === 'before');
      expectAuthorityHeld(f, lease);
    });

    it('denies reentrant leased/unleased operations while the exact private temp exists', () => {
      const f = attachedFixture(), lease = reserve(f), flush = fs.fsyncSync;
      let nested = false;
      const spy = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
        flush(fd); nested = true;
        expect(fs.existsSync(tmp())).toBe(true);
        refused(() => saveTrackPAuthorizedPreferences(f.run, f.store, lease), 'PREFERENCE_TRANSACTION');
        refused(() => readTrackPAuthorizedPreferences(f.run, f.store, lease), 'PREFERENCE_TRANSACTION');
        refused(() => f.store.read(), 'PREFERENCE_TRANSACTION');
        expect(f.authority.reserve(observation(f), { kind: 'read' }, f.sender)).toBeNull();
        expect(f.authority.acknowledge(lease, observation(f))).toBe(false);
      });
      try { expect(saveTrackPAuthorizedPreferences(f.run, f.store, lease).revision).toBe(1); }
      finally { spy.mockRestore(); }
      expect(nested).toBe(true); acknowledge(f, lease);
      expect(fs.existsSync(tmp())).toBe(false); f.store.close();
    });

    it('does not invoke an injected accessor after attachment and revokes on malformed observation', () => {
      const f = attachedFixture(), lease = reserve(f), getter = vi.fn(() => f.slot.frame);
      Object.defineProperty(f.slot, 'frame', { enumerable: true, configurable: true, get: getter });
      const open = vi.spyOn(fs, 'openSync');
      try { refused(() => saveTrackPAuthorizedPreferences(f.run, f.store, lease), 'PREFERENCE_TRANSACTION');
        expect(open).not.toHaveBeenCalled(); expect(getter).not.toHaveBeenCalled(); }
      finally { open.mockRestore(); }
      expectAuthorityHeld(f, lease);
    });

    it('holds a committed but unacknowledged lease on close and suppresses late acknowledgement', () => {
      const f = attachedFixture(), lease = reserve(f);
      expect(saveTrackPAuthorizedPreferences(f.run, f.store, lease).revision).toBe(1);
      f.store.close();
      expect(fs.readFileSync(pref())).toEqual(Buffer.from(encodeTrackPPreferences(binding(), 1, changed())));
      expect(fs.existsSync(tmp())).toBe(false);
      expectAuthorityHeld(f, lease);
    });

    it('preserves an after-effect rename exception without claiming commit or deleting unknown evidence', () => {
      const f = attachedFixture(), lease = reserve(f), rename = fs.renameSync;
      const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        rename(from, to);
        if (from === tmp() && to === pref()) throw new Error('synthetic-secret');
      });
      const unlink = vi.spyOn(fs, 'unlinkSync');
      try { refused(() => saveTrackPAuthorizedPreferences(f.run, f.store, lease), 'PREFERENCE_TRANSACTION');
        expect(unlink).not.toHaveBeenCalled(); }
      finally { spy.mockRestore(); unlink.mockRestore(); }
      expect(fs.readFileSync(pref())).toEqual(Buffer.from(encodeTrackPPreferences(binding(), 1, changed())));
      expect(fs.existsSync(tmp())).toBe(false);
      expectAuthorityHeld(f, lease);
    });
  });

  it('keeps original admission strict and requires the separate exact file', () => {
    const fake = mockApp();
    refused(() => admitTrackPConnectedPreferences(input(), fake.app), 'LAYOUT');
    expect(fake.app.requestSingleInstanceLock).not.toHaveBeenCalled();
    provision();
    refused(() => admitTrackPConnected(input(), fake.app), 'LAYOUT');
    expect(fake.app.requestSingleInstanceLock).not.toHaveBeenCalled();
    expect(fs.readdirSync(userData)).toEqual([path.basename(pref())]);
  });

  it('refuses the explicit synthetic wrapper in Electron before any filesystem or app access', () => {
    const fake = mockApp();
    const descriptor = Object.getOwnPropertyDescriptor(process.versions, 'electron');
    const stat = vi.spyOn(fs, 'lstatSync'), open = vi.spyOn(fs, 'openSync');
    try {
      Object.defineProperty(process.versions, 'electron', { configurable: true, value: 'fixture' });
      refused(() => admitTrackPConnectedPreferences(input(), fake.app), 'PLATFORM');
      expect(fake.app.isReady).not.toHaveBeenCalled();
      expect(stat).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    } finally {
      if (descriptor) Object.defineProperty(process.versions, 'electron', descriptor);
      else Reflect.deleteProperty(process.versions, 'electron');
      stat.mockRestore();
      open.mockRestore();
    }
  });

  it('commits all five inert preferences and reloads exact committed bytes in a fresh synthetic primary', () => {
    provision();
    const unchanged = otherFixtureEntries();
    const first = openStore();
    const { run, store } = first;
    expect(run.preferenceMode).toBe('synthetic-preferences-v1');
    expect(Object.isFrozen(run)).toBe(true);
    expect(Object.isFrozen(store)).toBe(true);
    assertTrackPPreferenceStore(run, store);
    const effective = createTrackPConnectedState(run);
    expect(effective.config.readOnly).toBe(true);
    expect(effective.config.ui).toEqual({ projectLock: true, secretsShield: true });
    expect(effective.config.capabilities).toEqual({ pairing: false, modelModeObservation: false, send: false,
      draftSubmission: false, queue: false, replay: false, toolDispatch: false, workers: false,
      osFallback: false, goal: false, automation: false, provider: false, plugins: false,
      controlApi: false, tunnel: false, updates: false });
    expect(effective.model).toBeNull();
    expect(effective.provider).toBeNull();
    expect(effective.connection).toEqual({ state: 'unavailable', port: null });
    expect(store.read()).toEqual({ revision: 0, preferences: defaultTrackPPreferenceValues() });
    const next = store.save(0, changed());
    expect(next).toEqual({ revision: 1, preferences: changed() });
    expect(Object.isFrozen(next)).toBe(true);
    expect(Object.isFrozen(next.preferences)).toBe(true);
    expect(Object.isFrozen(next.preferences.appearance)).toBe(true);
    expect(store.read()).toBe(next);
    revalidateTrackPConnectedContext(run, first.env);
    expect(fs.readFileSync(pref())).toEqual(Buffer.from(encodeTrackPPreferences(binding(), 1, changed())));
    expect(createTrackPConnectedState(run)).toEqual(effective);
    expect(otherFixtureEntries()).toEqual(unchanged);
    expect(fs.readdirSync(userData)).toEqual([path.basename(pref())]);
    for (const name of names.filter(name => name !== 'userData')) expect(fs.readdirSync(run[name])).toEqual([]);
    expect(fs.readdirSync(run.project)).toEqual([]);
    expect(fs.readdirSync(run.evidence)).toEqual([]);
    expect(first.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(first.app.setPath).toHaveBeenCalledTimes(5);
    store.close();
    store.close();
    expectClosed(run, store);
    const second = openStore();
    expect(second.run).not.toBe(run);
    expect(second.store.read()).toEqual(next);
    expect(createTrackPConnectedState(second.run)).toEqual(effective);
    expect(otherFixtureEntries()).toEqual(unchanged);
    expect(second.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    refused(() => assertTrackPPreferenceStore(second.run, store));
    second.store.close();
  });

  it('does not read preference payload or establish store authority for secondary', () => {
    // Invalid content is not parsed before claim; metadata alone is allowed.
    fs.writeFileSync(pref(), 'invalid fixture payload');
    const open = vi.spyOn(fs, 'openSync');
    const read = vi.spyOn(fs, 'readFileSync');
    const write = vi.spyOn(fs, 'writeSync');
    const secondary = mockApp(false);
    const result = admitTrackPConnectedPreferences(input(), secondary.app);
    expect(result).toEqual({ kind: 'secondary' });
    refused(() => assertTrackPPreferenceStore(result, {}));
    expect(open.mock.calls.some(args => args[0] === pref())).toBe(false);
    expect(read.mock.calls.some(args => args[0] === pref())).toBe(false);
    expect(write).not.toHaveBeenCalled();
    expect(secondary.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    const primary = mockApp();
    refused(() => admitTrackPConnectedPreferences(input(), primary.app), 'PREFERENCES');
    expect(open.mock.calls.some(args => args[0] === pref())).toBe(true);
  });

  it('does not read preference payload or establish authority for invalid or ambiguous lock result', () => {
    provision();
    const invalid = mockApp();
    const open = vi.spyOn(fs, 'openSync'), write = vi.spyOn(fs, 'writeSync');
    invalid.app.requestSingleInstanceLock.mockReturnValueOnce(undefined as unknown as boolean);
    try {
      refused(() => admitTrackPConnectedPreferences(input(), invalid.app), 'CLAIM_LOCK');
      expect(open.mock.calls.some(args => args[0] === pref())).toBe(false);
      expect(write).not.toHaveBeenCalled();
    } finally { open.mockRestore(); write.mockRestore(); }
    expectRootHeld();
  });

  it('rejects forged, cloned, wrong-run and proxied store identity before touching fields or disk', () => {
    provision();
    const first = openStore();
    const trap = vi.fn(() => { throw new Error('synthetic-secret'); });
    const stat = vi.spyOn(fs, 'lstatSync'), open = vi.spyOn(fs, 'openSync');
    for (const [run, store] of [
      [{ ...first.run }, first.store], [new Proxy(first.run, { get: trap }), first.store],
      [first.run, { ...first.store }], [first.run, new Proxy(first.store, { get: trap })],
      [first.run, null]
    ]) refused(() => assertTrackPPreferenceStore(run, store));
    expect(trap).not.toHaveBeenCalled();
    expect(stat).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    stat.mockRestore();
    open.mockRestore();
    first.store.close();
    const second = openStore();
    const restartStat = vi.spyOn(fs, 'lstatSync'), restartOpen = vi.spyOn(fs, 'openSync');
    try {
      refused(() => assertTrackPPreferenceStore(second.run, first.store), 'PREFERENCES');
      refused(() => assertTrackPPreferenceStore(first.run, second.store), 'CONTEXT');
      expect(restartStat).not.toHaveBeenCalled();
      expect(restartOpen).not.toHaveBeenCalled();
    } finally { restartStat.mockRestore(); restartOpen.mockRestore(); }
    second.store.close();
  });

  it('refuses duplicate live root ownership and a second claim using an old adapter', () => {
    provision();
    const first = openStore();
    const original = fs.readFileSync(pref());
    expectRootHeld();
    expect(first.store.read().revision).toBe(0);
    expect(fs.readFileSync(pref())).toEqual(original);
    first.store.close();
    const open = vi.spyOn(fs, 'openSync');
    try {
      refused(() => admitTrackPConnectedPreferences(input(), first.app), 'PREFERENCES');
      expect(first.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
      expect(open).not.toHaveBeenCalled();
    } finally { open.mockRestore(); }
    const second = openStore();
    expect(second.store.read().revision).toBe(0);
    second.store.close();
  });

  it('reserves ownership before app callbacks and prevents reentrant admission before the primary claim', () => {
    provision();
    const nested = mockApp();
    const outer = mockApp();
    outer.app.setName.mockImplementation(() => expectRootHeld(nested));
    const live = openStore(outer);
    expect(outer.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(nested.app.requestSingleInstanceLock).not.toHaveBeenCalled();
    expect(live.store.read().revision).toBe(0);
    live.store.close();
  });

  it.each(['tmp', 'extra', 'alias', 'hardlink', 'junction', 'oversize'] as const)(
    'rejects invalid preclaim layout %s without reading preference bytes', kind => {
      provision();
      switch (kind) {
        case 'tmp': fs.writeFileSync(tmp(), 'foreign'); break;
        case 'extra': fs.writeFileSync(path.join(userData, 'secrets.bin'), 'foreign'); break;
        case 'alias': fs.renameSync(pref(), path.join(userData, 'PREF-ALIAS')); break;
        case 'hardlink': fs.linkSync(pref(), path.join(dir, 'hardlink')); break;
        case 'junction': fs.unlinkSync(pref()); fs.symlinkSync(localAppData, pref(), DIR_LINK); break;
        case 'oversize': fs.writeFileSync(pref(), Buffer.alloc(65537)); break;
      }
      const open = vi.spyOn(fs, 'openSync');
      const fake = mockApp();
      refused(() => admitTrackPConnectedPreferences(input(), fake.app), 'LAYOUT');
      expect(fake.app.requestSingleInstanceLock).not.toHaveBeenCalled();
      expect(open.mock.calls.some(args => args[0] === pref())).toBe(false);
    }
  );

  it.each(['foreign marker binding', 'invalid utf8', 'duplicate', 'unknown preferences', 'noncanonical'] as const)(
    'refuses malformed committed payload %s after primary without rewriting', kind => {
      provision();
      const original = fs.readFileSync(pref());
      switch (kind) {
        case 'foreign marker binding': fs.writeFileSync(pref(), encodeTrackPPreferences({ ...binding(), markerSha256: 'a'.repeat(64) }, 0, changed())); break;
        case 'invalid utf8': fs.writeFileSync(pref(), Buffer.concat([original, Buffer.from([0xff])])); break;
        case 'duplicate': fs.writeFileSync(pref(), original.toString().replace('{', '{"schema":1,')); break;
        case 'unknown preferences': {
          const data = JSON.parse(original.toString());
          data.preferences.projectLock = false;
          fs.writeFileSync(pref(), JSON.stringify(data)); break;
        }
        case 'noncanonical': fs.writeFileSync(pref(), original.toString() + '\n'); break;
      }
      const bad = fs.readFileSync(pref());
      const fake = mockApp();
      refused(() => admitTrackPConnectedPreferences(input(), fake.app), 'PREFERENCES');
      expect(fake.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(pref())).toEqual(bad);
      expect(fs.existsSync(tmp())).toBe(false);
    }
  );

  it('rejects identity replacement during claim before parsing the new preference file', () => {
    provision();
    const fake = mockApp(true, () => {
      fs.renameSync(pref(), path.join(dir, 'old-prefs'));
      fs.copyFileSync(path.join(dir, 'old-prefs'), pref());
    });
    const open = vi.spyOn(fs, 'openSync');
    refused(() => admitTrackPConnectedPreferences(input(), fake.app), 'PRIMARY_TREE');
    expect(open.mock.calls.some(args => args[0] === pref())).toBe(false);
  });

  it.each(['env', 'paths', 'root', 'marker', 'file identity', 'file bytes', 'tmp', 'extra', 'deployment'] as const)(
    'revokes live context when captured %s changes', kind => {
      provision();
      const live = openStore();
      switch (kind) {
        case 'env': live.env.NODE_OPTIONS = 'synthetic-secret'; break;
        case 'paths': live.values.set('sessionData', dir); break;
        case 'root': {
          fs.renameSync(root, root + '-old');
          makeRun(root);
          fs.copyFileSync(path.join(root + '-old', 'runtime', 'userData', path.basename(pref())), pref()); break;
        }
        case 'marker': fs.writeFileSync(markerPath, JSON.stringify(marker(), null, 2)); break;
        case 'file identity': fs.renameSync(pref(), path.join(dir, 'old-prefs')); fs.copyFileSync(path.join(dir, 'old-prefs'), pref()); break;
        case 'file bytes': fs.writeFileSync(pref(), encodeTrackPPreferences(binding(), 1, changed())); break;
        case 'tmp': fs.writeFileSync(tmp(), 'foreign'); break;
        case 'extra': fs.writeFileSync(path.join(userData, 'foreign'), 'foreign'); break;
        case 'deployment': fs.renameSync(executable, executable + '.old'); fs.copyFileSync(executable + '.old', executable); break;
      }
      refused(() => live.store.read(), 'PREFERENCE_TRANSACTION');
      expectClosed(live.run, live.store);
      expect(live.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
      if (kind === 'tmp') expect(fs.readFileSync(tmp(), 'utf8')).toBe('foreign');
    }
  );

  it('rejects stale/invalid revisions and unsafe preference fields without advancing or revoking a valid store', () => {
    provision();
    const { store } = openStore();
    const previous = store.read();
    const bytes = fs.readFileSync(pref());
    for (const revision of [-0, -1, 1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      refused(() => store.save(revision, changed()), 'PREFERENCE_TRANSACTION');
    }
    refused(() => store.save(0, { ...changed(), readOnly: false }), 'PREFERENCE_TRANSACTION');
    refused(() => store.save(0, { ...changed(), appearance: { fontSize: 19 } }), 'PREFERENCE_TRANSACTION');
    expect(store.read()).toBe(previous);
    expect(fs.readFileSync(pref())).toEqual(bytes);
    expect(fs.existsSync(tmp())).toBe(false);
    store.save(0, changed());
    refused(() => store.save(0, defaultTrackPPreferenceValues()), 'PREFERENCE_TRANSACTION');
    expect(store.read().revision).toBe(1);
    store.close();
  });

  it('refuses revision overflow at MAX_SAFE_INTEGER without changing the file', () => {
    provision(Number.MAX_SAFE_INTEGER);
    const { store } = openStore();
    const original = fs.readFileSync(pref());
    refused(() => store.save(Number.MAX_SAFE_INTEGER, changed()), 'PREFERENCE_TRANSACTION');
    expect(store.read().revision).toBe(Number.MAX_SAFE_INTEGER);
    expect(fs.readFileSync(pref())).toEqual(original);
    store.close();
  });

  it('rejects synchronous reentry from the app adapter before a second transaction', () => {
    provision();
    const live = openStore();
    const get = live.app.getPath.getMockImplementation()!;
    let attempted = false;
    live.app.getPath.mockImplementation(name => {
      if (!attempted) {
        attempted = true;
        refused(() => live.store.save(0, changed()), 'PREFERENCE_TRANSACTION');
        refused(() => live.store.read(), 'PREFERENCE_TRANSACTION');
      }
      return get(name);
    });
    expect(live.store.save(0, changed()).revision).toBe(1);
    expect(attempted).toBe(true);
    live.store.close();
  });

  it('does not allow close during app revalidation to create a temp or publish a save', () => {
    provision();
    const live = openStore();
    const get = live.app.getPath.getMockImplementation()!;
    const original = fs.readFileSync(pref());
    live.app.getPath.mockImplementation(name => { live.store.close(); expectRootHeld(); return get(name); });
    refused(() => live.store.save(0, changed()), 'PREFERENCE_TRANSACTION');
    expect(fs.readFileSync(pref())).toEqual(original);
    expect(fs.existsSync(tmp())).toBe(false);
    expectClosed(live.run, live.store);
    expectRootHeld();
  });

  it('rejects close/reentry during codec descriptor capture before creating a temp', () => {
    provision();
    const live = openStore();
    const original = fs.readFileSync(pref());
    const values = new Proxy(changed(), { ownKeys(target) {
      live.store.close();
      expectRootHeld();
      return Reflect.ownKeys(target);
    } });
    refused(() => live.store.save(0, values), 'PREFERENCE_TRANSACTION');
    expect(fs.readFileSync(pref())).toEqual(original);
    expect(fs.existsSync(tmp())).toBe(false);
    expectClosed(live.run, live.store);
    expectRootHeld();
  });

  it('public revalidation refuses the private in-flight temp and prevents commit', () => {
    provision();
    const live = openStore();
    const original = fs.readFileSync(pref());
    const flush = fs.fsyncSync;
    const spy = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      flush(fd);
      refused(() => revalidateTrackPConnectedContext(live.run, live.env));
    });
    try { refused(() => live.store.save(0, changed()), 'PREFERENCE_TRANSACTION'); }
    finally { spy.mockRestore(); }
    expect(fs.readFileSync(pref())).toEqual(original);
    expect(fs.existsSync(tmp())).toBe(true);
    expectClosed(live.run, live.store);
    expectRootHeld();
  });

  it('completes short writes to the exact temp before verified replacement', () => {
    provision();
    const live = openStore();
    const write = fs.writeSync;
    let calls = 0;
    const spy = vi.spyOn(fs, 'writeSync').mockImplementation(((fd: number, bytes: Buffer, offset: number, length: number, position: number) => {
      calls++;
      return write(fd, bytes, offset, Math.min(length, 23), position);
    }) as typeof fs.writeSync);
    try { expect(live.store.save(0, changed())).toEqual({ revision: 1, preferences: changed() }); }
    finally { spy.mockRestore(); }
    expect(calls).toBeGreaterThan(1);
    expect(fs.readFileSync(pref())).toEqual(Buffer.from(encodeTrackPPreferences(binding(), 1, changed())));
    expect(fs.existsSync(tmp())).toBe(false);
    live.store.close();
  });

  it('does not close a possibly recycled temp descriptor again after ambiguous close', () => {
    provision();
    const live = openStore();
    const original = fs.readFileSync(pref());
    const open = fs.openSync, close = fs.closeSync;
    let tempFd: number | undefined, closeAttempts = 0;
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      const fd = open(file, flags, mode);
      if (file === tmp() && flags === 'wx') tempFd = fd;
      return fd;
    });
    const closeSpy = vi.spyOn(fs, 'closeSync').mockImplementation(fd => {
      if (tempFd !== undefined && fd === tempFd) {
        closeAttempts++;
        if (closeAttempts === 1) close(fd);
        throw new Error('synthetic-secret');
      }
      close(fd);
    });
    const unlink = vi.spyOn(fs, 'unlinkSync'), rename = vi.spyOn(fs, 'renameSync');
    try {
      refused(() => live.store.save(0, changed()), 'PREFERENCE_TRANSACTION');
      expect(closeAttempts).toBe(1);
      expect(unlink).not.toHaveBeenCalled();
      expect(rename).not.toHaveBeenCalled();
    } finally { openSpy.mockRestore(); closeSpy.mockRestore(); unlink.mockRestore(); rename.mockRestore(); }
    expect(fs.readFileSync(pref())).toEqual(original);
    expect(fs.existsSync(tmp())).toBe(true);
    expectClosed(live.run, live.store);
    expectRootHeld();
  });

  it.each(['create before', 'write before', 'flush before', 'flush after'] as const)(
    'safely rolls back known pre-rename %s failure without advancing committed state', fault => {
      provision();
      const live = openStore();
      const original = fs.readFileSync(pref());
      const open = fs.openSync, write = fs.writeSync, flush = fs.fsyncSync;
      const error = new Error('synthetic-secret');
      let active = false;
      const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
        if (file === tmp() && flags === 'wx') {
          if (fault === 'create before') throw error;
          active = true;
        }
        return open(file, flags, mode);
      });
      // Cast only the fault spy to the numeric-buffer overload used by the store.
      const writeSpy = vi.spyOn(fs, 'writeSync').mockImplementation(((fd: number, bytes: Buffer, offset: number, length: number, position: number) => {
        if (active && fault === 'write before') throw error;
        return write(fd, bytes, offset, length, position);
      }) as typeof fs.writeSync);
      const flushSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
        if (active && fault === 'flush before') throw error;
        flush(fd);
        if (active && fault === 'flush after') throw error;
      });
      try { refused(() => live.store.save(0, changed()), 'PREFERENCE_TRANSACTION'); }
      finally { openSpy.mockRestore(); writeSpy.mockRestore(); flushSpy.mockRestore(); }
      expect(fs.readFileSync(pref())).toEqual(original);
      expect(fs.existsSync(tmp())).toBe(false);
      expect(live.store.read().revision).toBe(0);
      live.store.close();
    }
  );

  it.each(['create after', 'write after', 'rename before', 'rename after', 'postverify', 'close after rename', 'foreign temp'] as const)(
    'preserves evidence and revokes on ambiguous %s effect', fault => {
      provision();
      const live = openStore();
      const original = fs.readFileSync(pref());
      const open = fs.openSync, write = fs.writeSync, rename = fs.renameSync, flush = fs.fsyncSync;
      const error = new Error('synthetic-secret');
      let active = false, renamed = false;
      const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
        if (file === tmp() && flags === 'wx') {
          active = true;
          const fd = open(file, flags, mode);
          if (fault === 'create after') { fs.closeSync(fd); throw error; }
          return fd;
        }
        if (file === pref() && renamed && fault === 'postverify') throw error;
        return open(file, flags, mode);
      });
      const writeSpy = vi.spyOn(fs, 'writeSync').mockImplementation(((fd: number, bytes: Buffer, offset: number, length: number, position: number) => {
        const count = write(fd, bytes, offset, length, position);
        if (active && fault === 'write after') throw error;
        return count;
      }) as typeof fs.writeSync);
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (from === tmp() && to === pref()) {
          if (fault === 'rename before') throw error;
          rename(from, to);
          renamed = true;
          if (fault === 'close after rename') live.store.close();
          if (fault === 'rename after') throw error;
          return;
        }
        rename(from, to);
      });
      const flushSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
        flush(fd);
        if (active && fault === 'foreign temp') {
          // Content changes on the very same owned inode must also prevent cleanup.
          fs.writeSync(fd, Buffer.from('foreign'), 0, 7, 0);
          throw error;
        }
      });
      const unlink = vi.spyOn(fs, 'unlinkSync');
      try {
        refused(() => live.store.save(0, changed()), 'PREFERENCE_TRANSACTION');
        expect(unlink.mock.calls.some(args => args[0] === tmp())).toBe(false);
      } finally {
        openSpy.mockRestore(); writeSpy.mockRestore(); renameSpy.mockRestore(); flushSpy.mockRestore(); unlink.mockRestore();
      }
      expectClosed(live.run, live.store);
      expectRootHeld();
      if (renamed) {
        expect(fs.readFileSync(pref())).toEqual(Buffer.from(encodeTrackPPreferences(binding(), 1, changed())));
        expect(fs.existsSync(tmp())).toBe(false);
      } else {
        expect(fs.readFileSync(pref())).toEqual(original);
        expect(fs.existsSync(tmp())).toBe(true);
      }
    }
  );
});


describe('Track P connected admission', () => {
  describe('RI-D0 future selector and tooling environment fence', () => {
    const overrides: [string, NodeJS.ProcessEnv][] = [
      ['discovery selector', { GF_TRACK_P_RUNTIME_DISCOVERY_BUILD: '1' }],
      ['runtime selector', { GF_TRACK_P_RUNTIME_BUILD: '1' }],
      ['tooling suffix', { GF_CONNECTED_BUILD_RECIPE: 'synthetic-secret' }],
      ['lowercase selector', { gf_track_p_runtime_discovery_build: '1' }],
      ['mixed-case tooling', { Gf_Connected_Build_Output: 'synthetic-secret' }],
      ['bare runtime family', { GF_TRACK_P_RUNTIME: 'synthetic-secret' }],
      ['bare tooling family', { gf_connected_build: 'synthetic-secret' }],
      ['arbitrary runtime suffix', { GF_TRACK_P_RUNTIME_OTHER: 'synthetic-secret' }],
      ['empty runtime selector', { GF_TRACK_P_RUNTIME_BUILD: '' }],
      ['empty tooling override', { gf_connected_build_override: '' }],
      ['co-present runtime aliases', { GF_TRACK_P_RUNTIME_BUILD: undefined, gf_track_p_runtime_build: '' }],
      ['co-present tooling aliases', { GF_CONNECTED_BUILD_RECIPE: 'synthetic-secret', gf_connected_build_recipe: undefined }]
    ];
    function provisionPreferences(): void {
      const binding = { runId: id, createdAt: 12345,
        markerSha256: createHash('sha256').update(fs.readFileSync(markerPath)).digest('hex') };
      fs.writeFileSync(path.join(userData, 'track-p-preferences-v1.json'),
        encodeTrackPPreferences(binding, 0, defaultTrackPPreferenceValues()), { flag: 'wx' });
    }
    function withoutAppOrFsEffects(fake: ReturnType<typeof mockApp>, action: () => void): void {
      const methods = [fake.app.isReady, fake.app.setName, fake.app.setPath, fake.app.getPath, fake.app.requestSingleInstanceLock];
      const counts = methods.map(method => method.mock.calls.length);
      const spies = [vi.spyOn(fs, 'lstatSync'), vi.spyOn(fs, 'statSync'), vi.spyOn(fs.realpathSync, 'native'),
        vi.spyOn(fs, 'readFileSync'), vi.spyOn(fs, 'readdirSync'), vi.spyOn(fs, 'openSync')];
      try {
        action();
        for (const spy of spies) expect(spy).not.toHaveBeenCalled();
        expect(methods.map(method => method.mock.calls.length)).toEqual(counts);
      } finally { for (const spy of spies) spy.mockRestore(); }
    }
    it.each(overrides)('denies %s before paths, claim or filesystem in both admission modes', (_label, override) => {
      const env = { LOCALAPPDATA: localAppData, ...override };
      const ordinary = mockApp();
      withoutAppOrFsEffects(ordinary, () => refused(() => admitTrackPConnected(input({ env }), ordinary.app), 'ENVIRONMENT'));
      provisionPreferences();
      const preference = mockApp();
      withoutAppOrFsEffects(preference, () => refused(() => admitTrackPConnectedPreferences(input({ env }), preference.app), 'ENVIRONMENT'));
    });
    it.each([
      ['runtime', { gf_track_p_runtime_discovery_build: '1' }],
      ['tooling', { GF_CONNECTED_BUILD_RECIPE: '' }]
    ] as [string, NodeJS.ProcessEnv][])('revokes ordinary context on %s drift before path or filesystem reads', (_label, override) => {
      const fake = primary(), env = { LOCALAPPDATA: localAppData, ...override };
      withoutAppOrFsEffects(fake, () => refused(() => revalidateTrackPConnectedContext(fake.run, env), 'CONTEXT_ENVIRONMENT'));
      refuseWithoutFs(fake.run);
    });
    it.each([
      ['runtime', { GF_TRACK_P_RUNTIME_BUILD: '' }],
      ['tooling', { gf_connected_build_recipe: 'synthetic-secret' }]
    ] as [string, NodeJS.ProcessEnv][])('revokes preference store on %s drift before path or filesystem reads', (_label, override) => {
      provisionPreferences();
      const fake = mockApp(), env: NodeJS.ProcessEnv = { LOCALAPPDATA: localAppData };
      const live = admitTrackPConnectedPreferences(input({ env }), fake.app);
      if (live.kind !== 'primary') throw new Error('preference primary expected');
      expect(live.store.read().revision).toBe(0);
      Object.assign(env, override);
      withoutAppOrFsEffects(fake, () => refused(() => live.store.read(), 'PREFERENCE_TRANSACTION'));
      for (const key of Object.keys(override)) delete env[key];
      withoutAppOrFsEffects(fake, () => refused(() => live.store.read(), 'PREFERENCE_TRANSACTION'));
      refuseWithoutFs(live.run);
    });
    it.each(['ordinary', 'preferences'] as const)('preserves %s admission for near-match names and undefined entries', mode => {
      const fake = mockApp();
      const env: NodeJS.ProcessEnv = { LOCALAPPDATA: localAppData, GF_TRACK_P_RUNTIMEISH: 'unrelated',
        GF_CONNECTED_BUILDX: '', X_GF_TRACK_P_RUNTIME_BUILD: 'unrelated', X_GF_CONNECTED_BUILD: 'unrelated',
        GF_TRACK_P_RUNTIME_BUILD: undefined, gf_connected_build_recipe: undefined };
      if (mode === 'preferences') {
        provisionPreferences();
        const live = admitTrackPConnectedPreferences(input({ env }), fake.app);
        if (live.kind !== 'primary') throw new Error('preference primary expected');
        expect(live.store.read().revision).toBe(0);
        live.store.close();
      } else {
        const live = admitTrackPConnected(input({ env }), fake.app);
        if (live.kind !== 'primary') throw new Error('primary expected');
        revalidateTrackPConnectedContext(live.run, env);
      }
      expect(fake.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    });
  });

  it('claims one exact run with immutable context and five verified paths before lock', () => {
    const { app, calls } = mockApp(true, () => fs.writeFileSync(path.join(userData, 'lockfile'), ''));
    const result = admitTrackPConnected(input(), app);
    expect(result.kind).toBe('primary');
    if (result.kind !== 'primary') throw new Error('primary expected');
    const run = result.run;
    expect(Object.isFrozen(run)).toBe(true);
    expect(run).toMatchObject({
      id, root, resources, executable, localAppData, createdAt: 12345,
      build: TRACK_P_CONNECTED_BUILD, lane: TRACK_P_CONNECTED_LANE, port: TRACK_P_CONNECTED_PORT,
      project: path.join(root, 'synthetic-project'), evidence: path.join(root, 'evidence')
    });
    for (const name of names) expect(run[name]).toBe(path.join(root, 'runtime', name));
    expect(new Set([...names.map(name => run[name]), run.project, run.evidence]).size).toBe(7);
    const lockIndex = calls.indexOf('lock');
    for (const name of names) {
      expect(calls.indexOf('set:' + name)).toBeGreaterThanOrEqual(0);
      expect(calls.indexOf('get:' + name)).toBeGreaterThan(calls.indexOf('set:' + name));
      expect(calls.lastIndexOf('set:' + name)).toBeLessThan(lockIndex);
      expect(calls.indexOf('get:' + name)).toBeLessThan(lockIndex);
    }
    expect(app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(app.requestSingleInstanceLock).toHaveBeenCalledWith({
      build: TRACK_P_CONNECTED_BUILD, lane: TRACK_P_CONNECTED_LANE, runId: id
    });
  });

  it('returns secondary immediately, without primary context or post-claim inspection', () => {
    fs.writeFileSync(path.join(userData, 'lockfile'), '');
    const { app } = mockApp(false, () => fs.writeFileSync(path.join(userData, 'unrelated'), 'canary'));
    expect(admitTrackPConnected(input(), app)).toEqual({ kind: 'secondary' });
    expect(app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
  });

  it('refuses unpackaged and non-Windows input before any app calls', () => {
    const { app } = mockApp();
    refused(() => admitTrackPConnected(input({ packaged: false }), app), 'PLATFORM');
    refused(() => admitTrackPConnected(input({ platform: 'linux' }), app), 'PLATFORM');
    expect(app.isReady).not.toHaveBeenCalled();
    expect(app.requestSingleInstanceLock).not.toHaveBeenCalled();
  });

  it.each([
    [], ['--gf-track-p-root', 'relative', '--gf-connected'],
    ['--gf-isolated-root', '__ROOT__', '--gf-connected'],
    ['--gf-track-p-root', '__ROOT__', '--gf-disconnected'],
    ['--gf-track-p-root', '__ROOT__', '--gf-connected', '--no-sandbox'],
    ['--gf-track-p-root', '__ROOT__', '--gf-connected', '--user-data-dir=foreign'],
    ['--GF-TRACK-P-ROOT', '__ROOT__', '--gf-connected']
  ].map(argv => ({ argv })))('rejects malformed flags %# before any app path or lock', ({ argv }) => {
    const { app } = mockApp();
    refused(() => admitTrackPConnected(input({ argv: argv.map(a => a === '__ROOT__' ? root : a) }), app));
    expect(app.setName).not.toHaveBeenCalled();
    expect(app.requestSingleInstanceLock).not.toHaveBeenCalled();
  });

  it.each([
    'COS_GEMINI_STAGING', 'cos_gemini_staging_data', 'CLF_BRIDGE_PORTS', 'clf_bridge_ports',
    'NODE_OPTIONS', 'node_path', 'ELECTRON_RUN_AS_NODE', 'electron_no_asar',
    'ELECTRON_RENDERER_URL', 'ELECTRON_EXTRA_LAUNCH_ARGS', 'ELECTRON_LOG_FILE',
    'GF_NATIVE_ISOLATION_BUILD', 'gf_track_p_connected_build'
  ])('rejects inherited override %s without exposing the value', key => {
    const { app } = mockApp();
    refused(() => admitTrackPConnected(input({ env: { LOCALAPPDATA: localAppData, [key]: 'synthetic-secret' } }), app), 'ENVIRONMENT');
    expect(app.setName).not.toHaveBeenCalled();
    expect(app.requestSingleInstanceLock).not.toHaveBeenCalled();
  });

  it('requires explicit canonical LOCALAPPDATA and never inspects Chrome descendants', () => {
    const google = path.join(localAppData, 'Google');
    fs.mkdirSync(google);
    fs.mkdirSync(path.join(google, 'Chrome'));
    const app = mockApp().app;
    const lstat = vi.spyOn(fs, 'lstatSync'), realpath = vi.spyOn(fs.realpathSync, 'native');
    const read = vi.spyOn(fs, 'readFileSync'), list = vi.spyOn(fs, 'readdirSync');
    expect(admitTrackPConnected(input(), app).kind).toBe('primary');
    for (const spy of [lstat, realpath, read, list]) {
      expect(spy.mock.calls.some(call => String(call[0]).startsWith(google))).toBe(false);
    }
    expect(list.mock.calls.some(call => String(call[0]) === localAppData)).toBe(false);
    for (const env of [
      {}, { localappdata: localAppData }, { LOCALAPPDATA: localAppData, LocalAppData: localAppData },
      { LOCALAPPDATA: '' }, { LOCALAPPDATA: 'relative' }, { LOCALAPPDATA: path.join(dir, 'missing') },
      { LOCALAPPDATA: localAppData + path.sep + '..' + path.sep + path.basename(localAppData) }
    ]) {
      const fake = mockApp().app;
      refused(() => admitTrackPConnected(input({ env }), fake), 'ENVIRONMENT');
      expect(fake.requestSingleInstanceLock).not.toHaveBeenCalled();
    }
  });

  it('rejects LOCALAPPDATA junction and file', () => {
    const link = path.join(dir, 'LocalAlias');
    fs.symlinkSync(localAppData, link, DIR_LINK);
    const fake = mockApp().app;
    refused(() => admitTrackPConnected(input({ env: { LOCALAPPDATA: link } }), fake), 'ENVIRONMENT');
    refused(() => admitTrackPConnected(input({ env: { LOCALAPPDATA: executable } }), fake), 'ENVIRONMENT');
    expect(fake.requestSingleInstanceLock).not.toHaveBeenCalled();
  });

  it('rejects foreign candidate and run parent before inspecting their requested paths', () => {
    const old = path.join(base, 'native-isolation-runs-v2', id);
    const outside = path.join(dir, id);
    const oldUnpacked = path.join(base, 'candidate-isolation-v2', 'win-unpacked');
    const fake = mockApp().app;
    const stat = vi.spyOn(fs, 'lstatSync'), read = vi.spyOn(fs, 'readFileSync');
    for (const p of [old, outside, path.join(parent, 'aaaaaaaa-bbbb-1ccc-8ddd-eeeeeeeeeeee')]) {
      refused(() => admitTrackPConnected(input({ argv: ['--gf-track-p-root', p, '--gf-connected'] }), fake), 'RUN_ROOT');
      expect(stat.mock.calls.some(call => String(call[0]).startsWith(p))).toBe(false);
      expect(read.mock.calls.some(call => String(call[0]).startsWith(p))).toBe(false);
    }
    refused(() => admitTrackPConnected(input({ resources: path.join(oldUnpacked, 'resources'), executable: path.join(oldUnpacked, 'GemForge.exe') }), fake), 'DEPLOYMENT');
    expect(stat.mock.calls.some(call => String(call[0]).startsWith(oldUnpacked))).toBe(false);
    expect(fake.requestSingleInstanceLock).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === 'win32')('refuses Windows path aliases before claiming', () => {
    const fake = mockApp().app;
    for (const p of [
      root + ':stream', root + '.', root + ' ', root.replaceAll('\\', '/'),
      '\\\\?\\' + root, '\\\\server\\share\\' + id,
      root.replace('native-pragmatic-runs-v1', 'NATIVE-PRAGMATIC-RUNS-V1'),
      root.replace('gf-g2-20261130', 'GF-G2-20261130')
    ]) refused(() => admitTrackPConnected(input({ argv: ['--gf-track-p-root', p, '--gf-connected'] }), fake));
    refused(() => admitTrackPConnected(input({ env: { LOCALAPPDATA: localAppData.replace('SyntheticLocalAppData', 'syntheticlocalappdata') } }), fake));
    expect(fake.requestSingleInstanceLock).not.toHaveBeenCalled();
  });

  it.each([
    { schema: 2 }, { build: 'GF_NATIVE_ISOLATION_DISCONNECTED_V1' }, { mode: 'disconnected' },
    { runId: 'other' }, { root: 'foreign' }, { createdAt: -1 }, { createdAt: 1.5 },
    { createdAt: '12345' }, { extra: 'synthetic-secret' }
  ])('rejects malformed marker %#', patch => {
    writeMarker({ ...marker(), ...patch });
    const fake = mockApp().app;
    refused(() => admitTrackPConnected(input(), fake), 'MARKER');
    expect(fake.requestSingleInstanceLock).not.toHaveBeenCalled();
  });

  it('rejects invalid, duplicate-key and oversized markers without exposing raw content', () => {
    const fake = mockApp().app;
    for (const value of ['synthetic-secret', JSON.stringify(marker()).replace('{', '{"schema":1,'), ' '.repeat(8193)]) {
      fs.writeFileSync(markerPath, value);
      refused(() => admitTrackPConnected(input(), fake), 'MARKER');
    }
    expect(fake.requestSingleInstanceLock).not.toHaveBeenCalled();
    expect(trackPConnectedRefusal(new Error('synthetic-secret'))).toBe(refusal + 'ADMISSION');
  });

  it('rejects a linked marker and a linked deployment archive', () => {
    const fake = mockApp().app;
    fs.linkSync(markerPath, path.join(dir, 'marker-link'));
    refused(() => admitTrackPConnected(input(), fake), 'MARKER');
    fs.unlinkSync(path.join(dir, 'marker-link'));
    fs.linkSync(path.join(resources, 'app.asar'), path.join(dir, 'archive-link'));
    refused(() => admitTrackPConnected(input(), fake), 'DEPLOYMENT');
    expect(fake.requestSingleInstanceLock).not.toHaveBeenCalled();
  });

  it('rejects linked roots and required directories', () => {
    const fake = mockApp().app;
    fs.rmdirSync(path.join(root, 'synthetic-project'));
    fs.symlinkSync(localAppData, path.join(root, 'synthetic-project'), DIR_LINK);
    refused(() => admitTrackPConnected(input(), fake));
    fs.unlinkSync(path.join(root, 'synthetic-project'));
    fs.mkdirSync(path.join(root, 'synthetic-project'));
    fs.renameSync(root, root + '-old');
    fs.symlinkSync(root + '-old', root, DIR_LINK);
    refused(() => admitTrackPConnected(input(), fake), 'RUN_ROOT');
    expect(fake.requestSingleInstanceLock).not.toHaveBeenCalled();
  });

  it.each(['secrets.bin', 'config.json', 'state', 'sessions', 'extension', 'queue.json'])(
    'rejects foreign userData entry %s before any app action and preserves it', name => {
      const foreign = path.join(userData, name);
      fs.writeFileSync(foreign, 'synthetic-secret');
      const fake = mockApp().app;
      refused(() => admitTrackPConnected(input(), fake));
      expect(fake.setName).not.toHaveBeenCalled();
      expect(fake.requestSingleInstanceLock).not.toHaveBeenCalled();
      expect(fs.readFileSync(foreign, 'utf8')).toBe('synthetic-secret');
    }
  );

  it('rejects unknown root/runtime/project/evidence entries before lock', () => {
    const fake = mockApp().app;
    for (const p of [root, path.join(root, 'runtime'), path.join(root, 'synthetic-project'),
      path.join(root, 'evidence'), path.join(root, 'runtime', 'sessionData')]) {
      const foreign = path.join(p, 'foreign');
      fs.writeFileSync(foreign, 'canary');
      refused(() => admitTrackPConnected(input(), fake));
      fs.unlinkSync(foreign);
    }
    expect(fake.requestSingleInstanceLock).not.toHaveBeenCalled();
  });

  it('allows only a canonical regular zero-byte single-link lockfile before claim', () => {
    const lockfile = path.join(userData, 'lockfile');
    const fake = mockApp().app;
    fs.writeFileSync(lockfile, '');
    expect(admitTrackPConnected(input(), fake).kind).toBe('primary');
    fs.writeFileSync(lockfile, 'foreign');
    refused(() => admitTrackPConnected(input(), fake));
    expect(fs.readFileSync(lockfile, 'utf8')).toBe('foreign');
    fs.unlinkSync(lockfile);
    fs.mkdirSync(lockfile);
    refused(() => admitTrackPConnected(input(), fake));
    fs.rmdirSync(lockfile);
    fs.symlinkSync(localAppData, lockfile, DIR_LINK);
    refused(() => admitTrackPConnected(input(), fake));
    fs.unlinkSync(lockfile);
    const source = path.join(dir, 'empty');
    fs.writeFileSync(source, '');
    fs.linkSync(source, lockfile);
    refused(() => admitTrackPConnected(input(), fake));
    fs.unlinkSync(lockfile);
    fs.writeFileSync(path.join(userData, 'LOCKFILE'), '');
    refused(() => admitTrackPConnected(input(), fake));
    expect(fake.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
  });

  it('rejects a ready app or incorrect path and never requests lock', () => {
    const fake = mockApp();
    fake.app.isReady.mockReturnValueOnce(true);
    refused(() => admitTrackPConnected(input(), fake.app), 'CLAIM_READY');
    expect(fake.app.setName).not.toHaveBeenCalled();
    fake.app.getPath.mockReturnValueOnce(dir);
    refused(() => admitTrackPConnected(input(), fake.app), 'CLAIM_PATHS');
    expect(fake.app.requestSingleInstanceLock).not.toHaveBeenCalled();
  });

  it('revalidates all path results after setters, including earlier path reset', () => {
    const fake = mockApp();
    const set = fake.app.setPath.getMockImplementation()!;
    fake.app.setPath.mockImplementation((name, value) => {
      set(name, value);
      if (name === 'temp') fake.values.set('userData', dir);
    });
    refused(() => admitTrackPConnected(input(), fake.app), 'CLAIM_PATHS');
    expect(fake.app.requestSingleInstanceLock).not.toHaveBeenCalled();
  });

  it('revalidates the tree immediately before lock even when adapter mutates during setters', () => {
    const fake = mockApp();
    fake.app.setName.mockImplementation(() => fs.writeFileSync(path.join(userData, 'foreign'), 'canary'));
    refused(() => admitTrackPConnected(input(), fake.app));
    expect(fake.app.requestSingleInstanceLock).not.toHaveBeenCalled();
  });

  it.each(['foreign lock', 'foreign state', 'marker mutation', 'path reset', 'root replaced', 'directory replaced'])(
    'refuses primary when claim introduces %s', change => {
      let fake: ReturnType<typeof mockApp>;
      fake = mockApp(true, () => {
        switch (change) {
          case 'foreign lock': fs.writeFileSync(path.join(userData, 'lockfile'), 'canary'); break;
          case 'foreign state': fs.writeFileSync(path.join(userData, 'secrets.bin'), 'canary'); break;
          case 'marker mutation': writeMarker({ ...marker(), createdAt: 12346 }); break;
          case 'path reset': fake.values.set('userData', dir); break;
          case 'root replaced': fs.renameSync(root, root + '-old'); makeRun(root); break;
          case 'directory replaced': {
            const old = path.join(dir, 'old-userData');
            fs.renameSync(userData, old);
            fs.mkdirSync(userData);
            break;
          }
        }
      });
      refused(() => admitTrackPConnected(input(), fake.app));
      expect(fake.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    }
  );
});

