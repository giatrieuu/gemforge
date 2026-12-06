import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import { observeTrackPDiscoveryLocalFixture as observe, admitTrackPDiscoveryClaimFixture as claim } from '../src/main/track-p-connected-discovery-local.js';
import { encodeTrackPNativeBootDescriptor, type TrackPNativeBootDescriptor, type TrackPNativeRole,
  type TrackPNativeVariant } from '../src/main/track-p-connected-native-manifest.js';
import { getTrackPNativeFixturePolicy, trackPNativeDescriptorName,
  trackPNativeReceiptName } from '../src/main/track-p-connected-native-layout.js';
import { TRACK_P_CONNECTED_BUILD, TRACK_P_CONNECTED_LANE } from '../src/main/track-p-connected-policy.js';

const REFUSED = 'TRACK_P_DISCOVERY_LOCAL_FIXTURE_REFUSED';
const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const boots = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333'] as const;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const exeBytes = Buffer.from('RI-D4a synthetic executable data, not PE');
const asarBytes = Buffer.from('RI-D4a synthetic archive data, not ASAR');
// These prior fixture receipt bytes are deliberately opaque. A local read
// and digest do NOT validate launcher acceptance or prior process/Job exit.
const priorStartup = Buffer.from('synthetic prior startup bytes');
const priorShutdown = Buffer.from('synthetic prior shutdown bytes');
let dir: string;
beforeEach(async () => { dir = fs.realpathSync.native(await makeTempDir('gf-track-p-discovery-local-')); });
afterEach(async () => {
  vi.restoreAllMocks();
  if (dir) await removeTempDir(dir);
});

function fixture(role: TrackPNativeRole = 'primary', variant: TrackPNativeVariant = 'discovery') {
  const stageBase = path.join(dir, 'outputs', 'gf-g2-20261130');
  const root = path.join(stageBase, 'native-pragmatic-runs-v1', id);
  const candidate = path.join(stageBase, 'candidate-pragmatic-v1', 'win-unpacked');
  const resources = path.join(candidate, 'resources');
  const runtime = path.join(root, 'runtime');
  const paths = {
    stageBase, candidate, resources, executable: path.join(candidate, 'GemForge.exe'), asar: path.join(resources, 'app.asar'),
    root, marker: path.join(root, 'track-p-run.json'), userData: path.join(runtime, 'userData'),
    sessionData: path.join(runtime, 'sessionData'), logs: path.join(runtime, 'logs'),
    crashDumps: path.join(runtime, 'crashDumps'), temp: path.join(runtime, 'temp'),
    project: path.join(root, 'synthetic-project'), evidence: path.join(root, 'evidence'),
    localAppData: path.join(stageBase, 'track-p', 'runtime-integration', 'custody', id, 'localAppData')
  };
  for (const p of [resources, paths.userData, paths.sessionData, paths.logs, paths.crashDumps, paths.temp,
    paths.project, paths.evidence, paths.localAppData]) fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(paths.executable, exeBytes, { flag: 'wx' });
  fs.writeFileSync(paths.asar, asarBytes, { flag: 'wx' });
  const marker = Buffer.from(JSON.stringify({ schema: 1, build: TRACK_P_CONNECTED_BUILD, mode: 'connected',
    runId: id, root, createdAt: 1764547200000 }));
  fs.writeFileSync(paths.marker, marker, { flag: 'wx' });
  const SystemRoot = 'S:\\Windows';
  const env = { SystemRoot, WINDIR: SystemRoot, SystemDrive: 'S:', OS: 'Windows_NT' as const,
    PROCESSOR_ARCHITECTURE: 'AMD64' as const, NUMBER_OF_PROCESSORS: '12', ComSpec: SystemRoot + '\\System32\\cmd.exe',
    PATH: [SystemRoot + '\\System32', SystemRoot, SystemRoot + '\\System32\\Wbem'].join(';'),
    LOCALAPPDATA: paths.localAppData, TEMP: paths.temp, TMP: paths.temp, TMPDIR: paths.temp };
  const policy = getTrackPNativeFixturePolicy(variant);
  const makeDescriptor = (r: TrackPNativeRole): TrackPNativeBootDescriptor => {
    const sequence = ({ primary: 1, secondary: 2, restart: 3 } as const)[r];
    const bootId = boots[sequence - 1]!;
    const preferences = variant === 'runtime' ? { revision: 0, sha256: 'e'.repeat(64), bytes: 100 } : null;
    return { schema: 1, artifactPin: { schema: 1, build: TRACK_P_CONNECTED_BUILD, lane: TRACK_P_CONNECTED_LANE,
        variant, policyId: policy.id, policySha256: policy.digest, artifactManifestSha256: 'a'.repeat(64),
        exeSha256: sha(exeBytes), asarSha256: sha(asarBytes), treeSha256: 'd'.repeat(64),
        fileCount: 2, totalBytes: exeBytes.length + asarBytes.length },
      runId: id, bootId, role: r, sequence, priorBootIds: boots.slice(0, sequence - 1),
      pid: 4240 + sequence, creationFileTime: String(133800000001234560n + BigInt(sequence)),
      marker: { createdAt: 1764547200000, byteLength: marker.length, sha256: sha(marker) },
      preferences, paths, argv: ['--gf-track-p-root', root, '--gf-connected'], cwd: root, env,
      descriptorName: trackPNativeDescriptorName(r), startupReceiptName: r === 'secondary' ? null : trackPNativeReceiptName(bootId, 'startup'),
      shutdownReceiptName: r === 'secondary' ? null : trackPNativeReceiptName(bootId, 'shutdown'),
      previousExit: r === 'restart' ? { bootId: boots[0], shutdownReceiptName: trackPNativeReceiptName(boots[0], 'shutdown'),
        shutdownSha256: sha(priorShutdown), closedLayoutSha256: '2'.repeat(64), exitCode: 0, jobActive: 0,
        ambiguousEffect: false, preferences } : null };
  };
  const descriptorFile = (r: TrackPNativeRole) => path.join(root, trackPNativeDescriptorName(r));
  const putDescriptor = (d: TrackPNativeBootDescriptor) => fs.writeFileSync(descriptorFile(d.role), encodeTrackPNativeBootDescriptor(d));
  const d = makeDescriptor(role);
  putDescriptor(d);
  if (role !== 'primary') {
    putDescriptor(makeDescriptor('primary'));
    fs.writeFileSync(path.join(root, trackPNativeReceiptName(boots[0], 'startup')), priorStartup, { flag: 'wx' });
  }
  if (role === 'secondary') fs.writeFileSync(path.join(paths.userData, 'lockfile'), '', { flag: 'wx' });
  if (role === 'restart') {
    putDescriptor(makeDescriptor('secondary'));
    fs.writeFileSync(path.join(root, trackPNativeReceiptName(boots[0], 'shutdown')), priorShutdown, { flag: 'wx' });
  }
  const launch = { pid: d.pid, platform: 'win32', arch: 'x64', packaged: true, execPath: paths.executable,
    resourcesPath: paths.resources, argv: [paths.executable, ...d.argv], cwd: root, env: { ...env } };
  return { d, paths, marker, launch, putDescriptor, makeDescriptor, descriptorFile };
}

function refused(work: () => unknown) { expect(work).toThrow(REFUSED); }

describe.skipIf(process.platform !== 'win32')('RI-D4a test-owned bounded preclaim observations', () => {
  it.each(['primary', 'secondary', 'restart'] as const)('observes exact %s fixture without granting authority', role => {
    const f = fixture(role), read = observe(f.launch);
    expect(read.kind).toBe('local-preclaim-fixture-observation');
    expect(read.match.descriptorClaims).toEqual(f.d);
    expect(read.match.observed.pid).toBe(f.d.pid);
    expect(Object.values(read.limits).every(v => v === false)).toBe(true);
    expect(Object.values(read.match.limitations).every(v => v === false)).toBe(true);
    expect(Object.isFrozen(read)).toBe(true);
    expect(Object.isFrozen(read.match.descriptorClaims.paths)).toBe(true);
    expect(read).not.toHaveProperty('permit');
    expect(read).not.toHaveProperty('app');
    expect(read.recheck(f.launch)).toBeUndefined();
    expect(fs.readdirSync(f.paths.userData)).toEqual(role === 'secondary' ? ['lockfile'] : []);
    expect(fs.readdirSync(f.paths.localAppData)).toEqual([]);
  });

  it('refuses a coherently encoded runtime descriptor', () => { const f = fixture('primary', 'runtime'); refused(() => observe(f.launch)); });
  it('rejects malformed supplied launch before inspecting any target or calling traps', () => {
    const f = fixture(), lstat = vi.spyOn(fs, 'lstatSync'), trap = vi.fn(() => { throw Error('trap'); });
    refused(() => observe({ ...f.launch, env: { ...f.launch.env, APPDATA: 'C:\\Foreign' } }));
    refused(() => observe({ ...f.launch, argv: [...f.launch.argv, '--extra'] }));
    refused(() => observe(new Proxy(f.launch, { ownKeys: trap })));
    refused(() => observe(Object.defineProperty({ ...f.launch }, 'pid', { get: trap })));
    expect(trap).not.toHaveBeenCalled();
    expect(lstat).not.toHaveBeenCalled();
  });
  it('rejects real Electron before inspecting supplied input', () => {
    const trap = vi.fn(() => { throw Error('trap'); }), old = Object.getOwnPropertyDescriptor(process.versions, 'electron');
    Object.defineProperty(process.versions, 'electron', { value: '44.3.0', configurable: true });
    try { refused(() => observe(new Proxy({}, { ownKeys: trap }))); }
    finally { if (old) Object.defineProperty(process.versions, 'electron', old); else Reflect.deleteProperty(process.versions, 'electron'); }
    expect(trap).not.toHaveBeenCalled();
  });

  it('refuses even internally coherent launch outside the named direct temp fixture before target lookup', () => {
    const f = fixture(), outside = path.join(dir, 'nested');
    const replace = (v: string) => v.replace(dir, outside);
    const launch = { ...f.launch, execPath: replace(f.launch.execPath), resourcesPath: replace(f.launch.resourcesPath),
      argv: f.launch.argv.map(replace), cwd: replace(f.launch.cwd),
      env: Object.fromEntries(Object.entries(f.launch.env).map(([k,v]) => [k, replace(v)])) };
    const lstat = vi.spyOn(fs, 'lstatSync'), open = vi.spyOn(fs, 'openSync');
    refused(() => observe(launch));
    expect(lstat).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled();
  });
  it.each(['root', 'runtime', 'userData', 'sessionData', 'logs', 'crashDumps', 'temp', 'project', 'localAppData', 'evidence'] as const)(
    'refuses unknown file in %s before opening it', key => {
      const f = fixture(), where = key === 'runtime' ? path.join(f.paths.root, 'runtime') : f.paths[key];
      const unknown = path.join(where, 'unapproved.bin');
      fs.writeFileSync(unknown, 'opaque', { flag: 'wx' });
      const open = vi.spyOn(fs, 'openSync');
      refused(() => observe(f.launch));
      expect(open.mock.calls.some(([name]) => name === unknown)).toBe(false);
    });

  it.each(['missing', 'noncanonical', 'marker', 'exe', 'asar', 'pid', 'role', 'too-large-descriptor', 'too-large-marker',
    'too-large-exe'] as const)('refuses %s data mismatch or bound', mode => {
      const f = fixture();
      if (mode === 'missing') fs.unlinkSync(f.descriptorFile('primary'));
      if (mode === 'noncanonical') fs.appendFileSync(f.descriptorFile('primary'), '\n');
      if (mode === 'marker') fs.appendFileSync(f.paths.marker, ' ');
      if (mode === 'exe') fs.appendFileSync(f.paths.executable, '!');
      if (mode === 'asar') fs.appendFileSync(f.paths.asar, '!');
      if (mode === 'pid') f.launch.pid += 10;
      if (mode === 'role') fs.writeFileSync(f.descriptorFile('primary'), encodeTrackPNativeBootDescriptor(f.makeDescriptor('secondary')));
      if (mode === 'too-large-descriptor') fs.truncateSync(f.descriptorFile('primary'), 65537);
      if (mode === 'too-large-marker') fs.truncateSync(f.paths.marker, 8193);
      if (mode === 'too-large-exe') fs.truncateSync(f.paths.executable, 1024 * 1024 + 1);
      refused(() => observe(f.launch));
    });

  it.each(['nonzero-lock','missing-lock','prior-boot','prior-artifact','prior-shutdown','wrong-evidence-name'] as const)(
    'refuses incoherent prior/secondary fixture %s', mode => {
      const f = fixture(mode === 'nonzero-lock' || mode === 'missing-lock' ? 'secondary' : 'restart');
      if (mode === 'nonzero-lock') fs.writeFileSync(path.join(f.paths.userData, 'lockfile'), 'x');
      if (mode === 'missing-lock') fs.unlinkSync(path.join(f.paths.userData, 'lockfile'));
      if (mode === 'prior-boot') f.putDescriptor({ ...f.makeDescriptor('primary'),
        bootId: '55555555-5555-4555-8555-555555555555',
        startupReceiptName: trackPNativeReceiptName('55555555-5555-4555-8555-555555555555', 'startup'),
        shutdownReceiptName: trackPNativeReceiptName('55555555-5555-4555-8555-555555555555', 'shutdown') });
      if (mode === 'prior-artifact') { const d = f.makeDescriptor('primary'); f.putDescriptor({ ...d,
        artifactPin: { ...d.artifactPin, treeSha256: '9'.repeat(64) } }); }
      if (mode === 'prior-shutdown') fs.appendFileSync(path.join(f.paths.root, trackPNativeReceiptName(boots[0], 'shutdown')), 'x');
      if (mode === 'wrong-evidence-name') fs.renameSync(path.join(f.paths.root, trackPNativeReceiptName(boots[0], 'startup')),
        path.join(f.paths.root, trackPNativeReceiptName(boots[1], 'startup')));
      refused(() => observe(f.launch));
    });

  it('rejects a junction before visiting its target child', () => {
    const f = fixture(), foreign = path.join(dir, 'junction-target'), child = path.join(foreign, 'child');
    fs.mkdirSync(foreign); fs.writeFileSync(child, 'opaque');
    fs.rmdirSync(f.paths.localAppData);
    fs.symlinkSync(foreign, f.paths.localAppData, 'junction');
    const open = vi.spyOn(fs, 'openSync');
    refused(() => observe(f.launch));
    expect(open.mock.calls.some(([name]) => name === child || name === path.join(f.paths.localAppData, 'child'))).toBe(false);
  });
  it('rejects hardlinked descriptor without reading the link', () => {
    const f = fixture(), link = path.join(dir, 'other-descriptor');
    fs.linkSync(f.descriptorFile('primary'), link);
    const open = vi.spyOn(fs, 'openSync');
    refused(() => observe(f.launch));
    expect(open.mock.calls.some(([name]) => name === f.descriptorFile('primary'))).toBe(false);
  });

  it.each(['launch', 'marker', 'descriptor', 'file-replaced', 'directory-replaced', 'extra'] as const)(
    'recheck refuses %s drift and stays held even after restoration', mode => {
      const f = fixture(), result = observe(f.launch);
      const original = fs.readFileSync(f.descriptorFile('primary'));
      let launch: unknown = f.launch;
      if (mode === 'launch') launch = { ...f.launch, pid: 999 };
      if (mode === 'marker') fs.appendFileSync(f.paths.marker, ' ');
      if (mode === 'descriptor') f.putDescriptor({ ...f.d, creationFileTime: '999' });
      if (mode === 'file-replaced') {
        fs.renameSync(f.paths.executable, path.join(dir, 'original-exe'));
        fs.writeFileSync(f.paths.executable, exeBytes);
      }
      if (mode === 'directory-replaced') {
        fs.renameSync(f.paths.logs, path.join(dir, 'original-logs'));
        fs.mkdirSync(f.paths.logs);
      }
      if (mode === 'extra') fs.writeFileSync(path.join(f.paths.temp, 'unknown'), 'x');
      refused(() => result.recheck(launch));
      if (mode === 'marker') fs.writeFileSync(f.paths.marker, f.marker);
      if (mode === 'descriptor') fs.writeFileSync(f.descriptorFile('primary'), original);
      if (mode === 'extra') fs.unlinkSync(path.join(f.paths.temp, 'unknown'));
      const lstat = vi.spyOn(fs, 'lstatSync');
      refused(() => result.recheck(f.launch));
      expect(lstat).not.toHaveBeenCalled();
    });

  it('rejects a mutation of previously read marker within the first capture', () => {
    const f = fixture(), originalOpen = fs.openSync;
    let touched = false;
    vi.spyOn(fs, 'openSync').mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      if (!touched && args[0] === f.paths.executable) {
        touched = true; fs.appendFileSync(f.paths.marker, 'x');
      }
      return originalOpen(...args);
    });
    refused(() => observe(f.launch));
    expect(touched).toBe(true);
  });

  it('a reentrant recheck permanently invalidates the outer proof', () => {
    const f = fixture(), result = observe(f.launch), original = fs.lstatSync;
    let nested = false;
    // Use a normal mock implementation with the original overload type.
    vi.spyOn(fs, 'lstatSync').mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
      if (!nested) { nested = true; refused(() => result.recheck(f.launch)); }
      return original(...args);
    }) as typeof fs.lstatSync);
    refused(() => result.recheck(f.launch));
    expect(nested).toBe(true);
    vi.restoreAllMocks();
    refused(() => result.recheck(f.launch));
  });
});

describe.skipIf(process.platform !== 'win32')('RI-D4b bounded role-correct mock claim transaction', () => {
  const appName = 'GemForge Track P Connected';
  const keys = ['userData', 'sessionData', 'logs', 'crashDumps', 'temp'] as const;
  function claimFixture(role: TrackPNativeRole = 'primary', variant: TrackPNativeVariant = 'discovery') {
    const f = fixture(role, variant);
    const lock = path.join(f.paths.userData, 'lockfile');
    const events: string[] = [];
    // Exact fixture-owned data; mock methods observe and mutate this same
    // slot. It is NOT an Electron app state or a native permit.
    const appState: { ready: boolean; name: string | null } & Record<typeof keys[number], string | null> =
      { ready: false, name: null, userData: null, sessionData: null, logs: null, crashDumps: null, temp: null };
    const slots = {
      set(key: string, value: string) { appState[key as typeof keys[number]] = value; },
      get(key: string) { return appState[key as typeof keys[number]]; }
    };
    const app = {
      isReady: vi.fn(() => { events.push('ready'); return appState.ready; }),
      setName: vi.fn((value: string) => { events.push('setName'); appState.name = value; }),
      getName: vi.fn(() => { events.push('getName'); return appState.name; }),
      setPath: vi.fn((key: string, value: string) => { events.push('set:' + key); slots.set(key, value); }),
      getPath: vi.fn((key: string) => { events.push('get:' + key); return slots.get(key); }),
      requestSingleInstanceLock: vi.fn((_data: unknown) => {
        events.push('claim');
        if (role === 'secondary') return false;
        fs.writeFileSync(lock, '', { flag: 'wx' });
        return true;
      })
    };
    const readLaunch = vi.fn(() => f.launch);
    const options = { launch: f.launch, app, appState, readLaunch };
    return { ...f, app, appState, lock, events, slots, readLaunch, options,
      setReady: (v: boolean) => { appState.ready = v; }, setName: (v: string) => { appState.name = v; },
      admit: () => claim(options) };
  }
  function noEffects(f: ReturnType<typeof claimFixture>) {
    expect(f.app.setName).not.toHaveBeenCalled();
    expect(f.app.setPath).not.toHaveBeenCalled();
    expect(f.app.requestSingleInstanceLock).not.toHaveBeenCalled();
  }
  it.each(['primary', 'secondary', 'restart'] as const)('models exact %s path/claim phase without any native authority', role => {
    const f = claimFixture(role);
    const before = role === 'secondary' ? fs.lstatSync(f.lock, { bigint: true }) : undefined;
    const evidence = fs.readdirSync(f.paths.evidence);
    const observed = f.admit();
    expect(observed.kind).toBe('local-postclaim-fixture-observation');
    expect(observed.role).toBe(role);
    expect(observed.claimResult).toBe(role !== 'secondary');
    expect(observed.match.descriptorClaims).toEqual(f.d);
    expect(Object.values(observed.limits).every(v => v === false)).toBe(true);
    expect(Object.values(observed.match.limitations).every(v => v === false)).toBe(true);
    expect(Object.isFrozen(observed)).toBe(true);
    expect(Object.isFrozen(observed.match.descriptorClaims.paths)).toBe(true);
    expect(observed).not.toHaveProperty('permit'); expect(observed).not.toHaveProperty('app');
    expect(observed).not.toHaveProperty('recheck');
    expect(f.app.setName).toHaveBeenCalledExactlyOnceWith(appName);
    expect(f.app.setPath.mock.calls).toEqual(keys.map(k => [k, f.paths[k]]));
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledExactlyOnceWith({
      build: TRACK_P_CONNECTED_BUILD, lane: TRACK_P_CONNECTED_LANE, runId: id
    });
    expect(Object.isFrozen(f.app.requestSingleInstanceLock.mock.calls[0]![0])).toBe(true);
    const index = f.events.indexOf('claim');
    expect(f.events.slice(0, index).filter(x => x.startsWith('set:'))).toEqual(keys.map(k => 'set:' + k));
    for (const k of keys) {
      expect(f.events.slice(0, index)).toContain('get:' + k);
      expect(f.events.slice(index + 1)).toContain('get:' + k);
    }
    expect(fs.readdirSync(f.paths.userData)).toEqual(['lockfile']);
    expect(fs.readFileSync(f.lock)).toHaveLength(0);
    expect(fs.readdirSync(f.paths.evidence)).toEqual(evidence);
    expect(fs.readdirSync(f.paths.localAppData)).toEqual([]);
    if (before) {
      const after = fs.lstatSync(f.lock, { bigint: true });
      expect([after.dev, after.ino, after.size, after.mtimeNs, after.ctimeNs])
        .toEqual([before.dev, before.ino, before.size, before.mtimeNs, before.ctimeNs]);
    }
    // Never re-claim the same fixture, even if the synthetic lock is removed.
    const count = f.events.length;
    if (role !== 'secondary') fs.unlinkSync(f.lock);
    refused(f.admit); expect(f.events).toHaveLength(count);
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
  });

  it.each(['runtime', 'bad-plan', 'already-ready', 'stale-launch', 'missing-descriptor'] as const)(
    'refuses %s before mutating app methods', mode => {
      const f = claimFixture('primary', mode === 'runtime' ? 'runtime' : 'discovery');
      if (mode === 'bad-plan') f.options.launch = { ...f.launch, pid: 0 };
      if (mode === 'already-ready') f.setReady(true);
      if (mode === 'stale-launch') f.readLaunch.mockReturnValue({ ...f.launch, pid: 42 });
      if (mode === 'missing-descriptor') fs.unlinkSync(f.descriptorFile('primary'));
      refused(f.admit); noEffects(f);
    });
  it('refuses malformed own data, extra effect APIs and traps without invocation', () => {
    const f = claimFixture(), trap = vi.fn(() => { throw Error('trap'); });
    const revoked = Proxy.revocable(f.app, {}); revoked.revoke();
    for (const v of [
      new Proxy(f.options, { ownKeys: trap }), Object.defineProperty({ ...f.options }, 'app', { get: trap }),
      { ...f.options, permit: {} }, { ...f.options, app: new Proxy(f.app, { ownKeys: trap }) },
      { ...f.options, app: revoked.proxy }, { ...f.options, app: Object.create(f.app) },
      { ...f.options, app: { ...f.app, releaseSingleInstanceLock: trap } },
      { ...f.options, app: Object.defineProperty({ ...f.app }, 'setPath', { get: trap }) },
      { ...f.options, app: { ...f.app, getPath: new Proxy(f.app.getPath, { apply: trap }) } },
      { ...f.options, appState: new Proxy(f.appState, { ownKeys: trap }) },
      { ...f.options, appState: Object.defineProperty({ ...f.appState }, 'ready', { get: trap }) },
      { ...f.options, appState: { ...f.appState, ready: 0 } },
      { ...f.options, appState: { ...f.appState, userData: {} } },
      { ...f.options, appState: { ...f.appState, [Symbol('extra')]: true } },
      { ...f.options, readLaunch: new Proxy(f.readLaunch, { apply: trap }) }
    ]) refused(() => claim(v));
    noEffects(f); expect(trap).not.toHaveBeenCalled(); expect(f.readLaunch).not.toHaveBeenCalled();
  });
  it('refuses under Electron before supplied access', () => {
    const trap = vi.fn(() => { throw Error('trap'); });
    const old = Object.getOwnPropertyDescriptor(process.versions, 'electron');
    Object.defineProperty(process.versions, 'electron', { value: '44.3.0', configurable: true });
    try { refused(() => claim(new Proxy({}, { ownKeys: trap }))); }
    finally { if (old) Object.defineProperty(process.versions, 'electron', old); else Reflect.deleteProperty(process.versions, 'electron'); }
    expect(trap).not.toHaveBeenCalled();
  });

  it.each(['name', 'setter-throw', 'setter-return', 'path-readback', 'earlier-path', 'method-drift', 'ready-drift',
    'launch-drift', 'marker-drift', 'unknown-file', 'lock-before-claim'] as const)(
    'stops before lock on %s and never retries', mode => {
      const f = claimFixture();
      const original = f.app.setPath.getMockImplementation()!;
      if (mode === 'name') f.app.getName.mockReturnValue('foreign');
      if (mode === 'path-readback') f.app.getPath.mockReturnValue('foreign');
      f.app.setPath.mockImplementation((k, v) => {
        original(k, v);
        if (mode === 'setter-throw') throw Error('ambiguous setter effect');
        if (mode === 'setter-return') return false as never;
        if (mode === 'earlier-path' && k === 'sessionData') f.slots.set('userData', 'foreign');
        if (mode === 'method-drift') f.app.getName = vi.fn(() => appName);
        if (mode === 'ready-drift') f.setReady(true);
        if (mode === 'launch-drift') f.readLaunch.mockReturnValue({ ...f.launch, pid: 42 });
        if (mode === 'marker-drift') fs.appendFileSync(f.paths.marker, 'x');
        if (mode === 'unknown-file') fs.writeFileSync(path.join(f.paths.temp, 'unexpected'), 'x');
        if (mode === 'lock-before-claim') fs.writeFileSync(f.lock, '', { flag: 'wx' });
      });
      refused(f.admit);
      expect(f.app.requestSingleInstanceLock).not.toHaveBeenCalled();
      const count = f.events.length, setters = f.app.setPath.mock.calls.length;
      f.setReady(false); f.readLaunch.mockReturnValue(f.launch); f.slots.set('userData', f.paths.userData);
      refused(f.admit); expect(f.events).toHaveLength(count); expect(f.app.setPath).toHaveBeenCalledTimes(setters);
    });

  it.each(['false-primary', 'false-restart', 'true-secondary', 'truthy', 'promise', 'missing-lock', 'nonzero-lock',
    'linked-lock', 'replaced-secondary', 'postclaim-marker', 'postclaim-path', 'postclaim-ready',
    'postclaim-launch', 'throw-after-write'] as const)(
    'holds %s without retry, cleanup or further claim', mode => {
      const role = mode === 'true-secondary' || mode === 'replaced-secondary' ? 'secondary' :
        mode === 'false-restart' ? 'restart' : 'primary';
      const f = claimFixture(role), normal = f.app.requestSingleInstanceLock.getMockImplementation()!;
      f.app.requestSingleInstanceLock.mockImplementation(data => {
        if (mode === 'false-primary' || mode === 'false-restart') return false;
        if (mode === 'true-secondary') return true;
        if (mode === 'truthy') return 1 as never;
        if (mode === 'promise') return Promise.resolve(true) as never;
        if (mode === 'missing-lock') return true;
        if (mode === 'nonzero-lock') { fs.writeFileSync(f.lock, 'x'); return true; }
        if (mode === 'linked-lock') {
          const target = path.join(dir, 'other-lock'); fs.writeFileSync(target, ''); fs.linkSync(target, f.lock); return true;
        }
        if (mode === 'replaced-secondary') {
          fs.renameSync(f.lock, path.join(dir, 'retained-lock')); fs.writeFileSync(f.lock, '', { flag: 'wx' }); return false;
        }
        const result = normal(data);
        if (mode === 'postclaim-marker') fs.appendFileSync(f.paths.marker, 'x');
        if (mode === 'postclaim-path') f.slots.set('userData', 'foreign');
        if (mode === 'postclaim-ready') f.setReady(true);
        if (mode === 'postclaim-launch') f.readLaunch.mockReturnValue({ ...f.launch, pid: 42 });
        if (mode === 'throw-after-write') throw Error('uncertain claim');
        return result;
      });
      refused(f.admit); expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
      const hadLock = fs.existsSync(f.lock), events = f.events.length;
      refused(f.admit);
      expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
      expect(f.events).toHaveLength(events);
      expect(fs.existsSync(f.lock)).toBe(hadLock);
      if (mode === 'throw-after-write') expect(fs.readFileSync(f.lock)).toHaveLength(0);
    });

  it('fresh launch observer cannot mutate layout immediately before a setter or claim', () => {
    const f = claimFixture();
    const get = f.app.getPath.getMockImplementation()!;
    let armed = false;
    f.app.getPath.mockImplementation(key => {
      const v = get(key);
      if (key === 'userData') armed = true;
      return v;
    });
    f.readLaunch.mockImplementation(() => {
      if (armed) { armed = false; fs.appendFileSync(f.paths.marker, 'x'); }
      return f.launch;
    });
    refused(f.admit);
    expect(f.app.setPath).toHaveBeenCalledTimes(1);
    expect(f.app.requestSingleInstanceLock).not.toHaveBeenCalled();
  });

  it.each(['pre-ready', 'pre-path', 'pre-name', 'post-ready', 'post-path', 'post-name'] as const)(
    'rejects persistent %s drift in fresh observer after the final readiness readback', mode => {
      const f = claimFixture(), ready = f.app.isReady.getMockImplementation()!;
      const post = mode.startsWith('post-');
      let armed = false, changed = false;
      f.app.isReady.mockImplementation(() => {
        const value = ready();
        // The full preclaim path sweep reads temp a second time; the
        // postclaim sweep reads it again. Arm only at the following ready
        // check, not at the earlier per-setter checks.
        if (f.app.getPath.mock.calls.filter(([key]) => key === 'temp').length >= (post ? 3 : 2) &&
            (f.app.requestSingleInstanceLock.mock.calls.length > 0) === post) armed = true;
        return value;
      });
      f.readLaunch.mockImplementation(() => {
        if (armed && !changed) {
          changed = true;
          if (mode.endsWith('ready')) f.appState.ready = true;
          if (mode.endsWith('path')) f.appState.userData = 'foreign';
          if (mode.endsWith('name')) f.appState.name = 'foreign';
        }
        return f.launch;
      });
      refused(f.admit);
      expect(changed).toBe(true);
      expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(post ? 1 : 0);
      refused(f.admit);
      expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(post ? 1 : 0);
    });

  it('rejects persistent path drift by a final ready getter without further claim', () => {
    const f = claimFixture(), ready = f.app.isReady.getMockImplementation()!;
    f.app.isReady.mockImplementation(() => {
      const result = ready();
      if (f.app.requestSingleInstanceLock.mock.calls.length) f.appState.userData = 'foreign';
      return result;
    });
    refused(f.admit);
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(f.lock)).toBe(true);
    refused(f.admit); expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
  });

  it('does not allow a reserved fixture state to be reused by another app and root', async () => {
    const f = claimFixture(), originalDir = dir;
    f.setReady(true); refused(f.admit); f.setReady(false);
    const secondDir = fs.realpathSync.native(await makeTempDir('gf-track-p-discovery-local-'));
    try {
      dir = secondDir;
      const other = claimFixture();
      refused(() => claim({ ...other.options, appState: f.appState }));
      noEffects(other);
    } finally {
      dir = originalDir;
      await removeTempDir(secondDir);
    }
  });

  it.each(['reader','setter','claim'] as const)('nested same-root %s attempt invalidates outer even if refusal is caught', phase => {
    const f = claimFixture();
    const nested = { ...f.options, app: { ...f.app } };
    let didReenter = false;
    const reenter = () => {
      if (didReenter) return;
      didReenter = true;
      refused(() => claim(nested));
    };
    if (phase === 'reader') f.readLaunch.mockImplementation(() => { reenter(); return f.launch; });
    if (phase === 'setter') {
      const old = f.app.setName.getMockImplementation()!;
      f.app.setName.mockImplementation(v => { old(v); reenter(); });
    }
    if (phase === 'claim') {
      const old = f.app.requestSingleInstanceLock.getMockImplementation()!;
      f.app.requestSingleInstanceLock.mockImplementation(v => { const r = old(v); reenter(); return r; });
    }
    refused(f.admit);
    expect(didReenter).toBe(true);
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(phase === 'claim' ? 1 : 0);
    refused(f.admit); expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(phase === 'claim' ? 1 : 0);
  });
  it('rejects a fresh app with the same reserved root, even after preclaim failure', () => {
    const f = claimFixture(); f.setReady(true); refused(f.admit);
    const replacement = { ...f.app, isReady: vi.fn(() => false), setName: vi.fn(), setPath: vi.fn(),
      requestSingleInstanceLock: vi.fn(() => true) };
    refused(() => claim({ ...f.options, app: replacement }));
    expect(replacement.setName).not.toHaveBeenCalled(); expect(replacement.setPath).not.toHaveBeenCalled();
    expect(replacement.requestSingleInstanceLock).not.toHaveBeenCalled();
  });
});
