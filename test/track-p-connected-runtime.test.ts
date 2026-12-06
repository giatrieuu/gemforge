import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import { admitTrackPConnected, admitTrackPConnectedPreferences, assertTrackPPreferenceStore,
  attachTrackPPreferenceAuthority, finishTrackPPreferenceAuthorityClose,
  type TrackPPreferenceOwnerSlot,
  type TrackPConnectedAppPaths, type TrackPConnectedRun, type TrackPPreferenceStore } from '../src/main/track-p-connected-admission.js';
import { createTrackPCommitAuthority } from '../src/main/track-p-connected-commit-authority.js';
import { defaultTrackPPreferenceValues, encodeTrackPPreferences } from '../src/main/track-p-connected-preferences.js';
import { TRACK_P_CONNECTED_BUILD } from '../src/main/track-p-connected-policy.js';
import { startTrackPConnectedFoundation, TRACK_P_FOUNDATION_STARTUP_MS, TRACK_P_FOUNDATION_DRAIN_MS,
  startTrackPConnectedBootFixture, type TrackPConnectedBootFixture, type TrackPConnectedBootFixtureOptions,
  type TrackPFoundation, type TrackPFoundationModules, type TrackPFoundationOptions } from '../src/main/track-p-connected-runtime.js';
import { registerTrackPConnectedReadOnlyIpc, type TrackPConnectedIpcHandler, type TrackPConnectedIpcRegistration } from '../src/main/track-p-connected-ipc.js';
import { createTrackPConnectedState } from '../src/main/track-p-connected-state.js';
import type { TrackPConnectedWindowPolicy } from '../src/main/track-p-connected-window-policy.js';
import type { TrackPWindowLifecycleReceipt } from '../src/main/track-p-connected-window-lifecycle.js';
import { parseTrackPBootChallenge } from '../src/shared/track-p-connected-ui.js';

const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const names = ['userData', 'sessionData', 'logs', 'crashDumps', 'temp'] as const;
const channels = ['state:get', 'projects:list', 'geminiModels:get', 'gemini:enrollmentStatus'];
let dir: string, root: string, resources: string, executable: string, localAppData: string;
const owned: TrackPFoundation[] = [];
const fixtureStores: TrackPPreferenceStore[] = [];
const denied = { ok: false, error: 'TRACK_P_CONNECTED_IPC_REFUSED' } as const;
const code = (s: string) => 'TRACK_P_CONNECTED_FOUNDATION:' + s;

function defer<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
async function actualModules(): Promise<TrackPFoundationModules> {
  const state = await import('../src/main/track-p-connected-state.js');
  const ipc = await import('../src/main/track-p-connected-ipc.js');
  return { createState: state.createTrackPConnectedState, registerIpc: ipc.registerTrackPConnectedReadOnlyIpc };
}
function fixture(preferences?: { revision?: number; alternate?: boolean; restart?: boolean }) {
  const paths = new Map<string, string>();
  const app = {
    isReady: vi.fn(() => false), setName: vi.fn(),
    setPath: vi.fn((name: string, value: string) => { paths.set(name, value); }),
    getPath: vi.fn((name: string) => paths.get(name)!),
    requestSingleInstanceLock: vi.fn(() => true)
  } satisfies TrackPConnectedAppPaths;
  const env: NodeJS.ProcessEnv = { LOCALAPPDATA: localAppData, TEMP: dir, TMP: dir, TMPDIR: dir };
  const target = preferences?.alternate ? path.join(path.dirname(root), '11111111-2222-4333-8444-555555555555') : root;
  const markerFile = path.join(target, 'track-p-run.json');
  if (preferences?.alternate) {
    fs.mkdirSync(path.join(target, 'runtime'), { recursive: true });
    for (const name of names) fs.mkdirSync(path.join(target, 'runtime', name));
    fs.mkdirSync(path.join(target, 'synthetic-project'));
    fs.mkdirSync(path.join(target, 'evidence'));
    fs.writeFileSync(markerFile, JSON.stringify({ schema: 1, build: TRACK_P_CONNECTED_BUILD,
      mode: 'connected', runId: path.basename(target), root: target, createdAt: 12345 }));
  }
  const preferenceFile = path.join(target, 'runtime', 'userData', 'track-p-preferences-v1.json');
  const binding = { runId: path.basename(target), createdAt: 12345,
    markerSha256: createHash('sha256').update(fs.readFileSync(markerFile)).digest('hex') };
  if (preferences && !preferences.restart)
    fs.writeFileSync(preferenceFile, encodeTrackPPreferences(binding, preferences.revision ?? 0, defaultTrackPPreferenceValues()), { flag: 'wx' });
  const input = { argv: ['--gf-track-p-root', target, '--gf-connected'], env, resources, executable,
    packaged: true, platform: 'win32' as const };
  const preferenceAdmission = preferences ? admitTrackPConnectedPreferences(input, app) : undefined;
  const admission = preferenceAdmission ?? admitTrackPConnected(input, app);
  if (admission.kind !== 'primary') throw new Error('fixture primary expected');
  const run = admission.run;
  const store = preferenceAdmission?.kind === 'primary' ? preferenceAdmission.store : undefined;
  if (store) fixtureStores.push(store);
  let cwd = dir;
  const environment = {
    readEnv: vi.fn(() => ({ ...env })),
    readCwd: vi.fn(() => cwd),
    setCwd: vi.fn((value: string) => { cwd = value; }),
    setTemp: vi.fn((name: 'TEMP' | 'TMP' | 'TMPDIR', value: string) => { env[name] = value; })
  };
  const rendererIndex = path.join(resources, 'renderer', 'index.html');
  const frame = { url: pathToFileURL(rendererIndex).href };
  const contents = { isDestroyed: vi.fn(() => false), mainFrame: frame };
  const owner = { isDestroyed: vi.fn(() => false), webContents: contents };
  const getOwner = vi.fn(() => owner);
  const event = { sender: contents, senderFrame: frame };
  const handlers = new Map<string, TrackPConnectedIpcHandler>();
  const ipc = {
    handle: vi.fn((channel: string, handler: TrackPConnectedIpcHandler) => {
      if (handlers.has(channel)) throw new Error('duplicate fixture handler');
      handlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => { handlers.delete(channel); })
  };
  const load = vi.fn(actualModules);
  const options = { environment, rendererIndex, getOwner, ipc, load, ...(store ? { preferenceStore: store } : {}) } satisfies TrackPFoundationOptions;
  return { run, env, paths, app, environment, options, load, handlers, ipc, owner, event, store, binding, preferenceFile, input,
    setCwd: (v: string) => { cwd = v; } };
}
function preferenceFixture(options: NonNullable<Parameters<typeof fixture>[0]> = {}) {
  const f = fixture(options);
  if (!f.store) throw new Error('preference fixture expected');
  return { ...f, store: f.store };
}
function attachedFixture(options: NonNullable<Parameters<typeof fixture>[0]> = {}) {
  const f = preferenceFixture(options);
  const slot: TrackPPreferenceOwnerSlot = { owner: f.owner, contents: f.event.sender, frame: f.event.senderFrame,
    indexUrl: f.event.senderFrame.url, epoch: 1, ownerDestroyed: false, contentsDestroyed: false };
  const authority = createTrackPCommitAuthority({ run: f.run, store: f.store, owner: f.owner,
    contents: f.event.sender, indexUrl: slot.indexUrl, runId: f.run.id, bootId: '99999999-8888-4777-8666-555555555555' });
  expect(authority.bindDocument(slot)).toBe(true);
  attachTrackPPreferenceAuthority(f.run, f.store, authority, slot);
  const attachment = { authority, slot };
  return { ...f, slot, authority, attachment, options: { ...f.options, preferenceAuthority: attachment } };
}
function start(run: unknown, options: TrackPFoundationOptions): TrackPFoundation {
  const result = startTrackPConnectedFoundation(run, options);
  owned.push(result);
  return result;
}

beforeEach(async () => {
  dir = fs.realpathSync.native(await makeTempDir('gf-track-p-foundation-'));
  const base = path.join(dir, 'outputs', 'gf-g2-20261130');
  const unpacked = path.join(base, 'candidate-pragmatic-v1', 'win-unpacked');
  resources = path.join(unpacked, 'resources');
  executable = path.join(unpacked, 'GemForge.exe');
  root = path.join(base, 'native-pragmatic-runs-v1', id);
  localAppData = path.join(dir, 'SyntheticLocalAppData');
  fs.mkdirSync(resources, { recursive: true });
  fs.mkdirSync(localAppData);
  fs.mkdirSync(path.join(root, 'runtime'), { recursive: true });
  for (const name of names) fs.mkdirSync(path.join(root, 'runtime', name));
  fs.mkdirSync(path.join(root, 'synthetic-project'));
  fs.mkdirSync(path.join(root, 'evidence'));
  fs.writeFileSync(executable, 'synthetic executable');
  fs.writeFileSync(path.join(resources, 'app.asar'), 'synthetic archive');
  fs.writeFileSync(path.join(root, 'track-p-run.json'), JSON.stringify({
    schema: 1, build: TRACK_P_CONNECTED_BUILD, mode: 'connected', runId: id, root, createdAt: 12345
  }));
});
afterEach(async () => {
  // All explicitly stalled loaders/drains are released by their test; deadlines
  // remain bounded on failure. Never remove a non-fixture run.
  const closings = owned.splice(0).map(item => item.close());
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(TRACK_P_FOUNDATION_DRAIN_MS);
  await Promise.allSettled(closings);
  for (const store of fixtureStores.splice(0)) store.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await removeTempDir(dir);
});

describe('DEC-4b-1 guarded headless runtime', () => {
  it('prepares exact mock paths/environment before loading and exposes only immutable local reads', async () => {
    const f = fixture();
    const actualCwd = process.cwd();
    const actualTemp = [process.env.TEMP, process.env.TMP, process.env.TMPDIR];
    const modules = await actualModules();
    const early: Array<Promise<unknown>> = [];
    const handle = f.ipc.handle.getMockImplementation()!;
    f.ipc.handle.mockImplementation((channel, handler) => {
      handle(channel, handler);
      early.push(handler(f.event)); // startup registration is not admission
    });
    f.load.mockImplementationOnce(async () => {
      expect(f.environment.readCwd()).toBe(f.run.root);
      expect(f.env).toEqual({ LOCALAPPDATA: f.run.localAppData, TEMP: f.run.temp, TMP: f.run.temp, TMPDIR: f.run.temp });
      expect(f.ipc.handle).not.toHaveBeenCalled();
      return modules;
    });
    const shell = start(f.run, f.options);
    const state = await shell.ready;
    expect(f.environment.setCwd).toHaveBeenCalledExactlyOnceWith(f.run.root);
    expect(f.environment.setTemp.mock.calls).toEqual(['TEMP', 'TMP', 'TMPDIR'].map(name => [name, f.run.temp]));
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(f.app.setPath).toHaveBeenCalledTimes(5);
    expect(process.cwd()).toBe(actualCwd);
    expect([process.env.TEMP, process.env.TMP, process.env.TMPDIR]).toEqual(actualTemp);
    expect([...f.handlers.keys()]).toEqual(channels);
    expect(await Promise.all(early)).toEqual(channels.map(() => denied));
    expect(state.config.readOnly).toBe(true);
    expect(state.config.ui).toEqual({ projectLock: true, secretsShield: true });
    expect(Object.values(state.config.capabilities).every(value => value === false)).toBe(true);
    expect(Object.isFrozen(state.config.capabilities)).toBe(true);
    expect(state.projects).toHaveLength(1);
    expect(state.projects[0]?.path).toBe(f.run.project);
    expect(state.connection).toEqual({ state: 'unavailable', port: null });
    expect(state.enrollment.paired).toBe(false);
    const read = f.handlers.get('state:get')!;
    expect(await read(f.event)).toEqual({ ok: true, data: state });
    const pending = read(f.event);
    const closed = shell.close();
    expect(f.handlers.size).toBe(0);
    expect(shell.close()).toBe(closed);
    expect(await pending).toEqual(denied);
    expect(await read(f.event)).toEqual(denied);
    await closed;
    expect(f.ipc.removeHandler.mock.calls).toEqual(channels.map(c => [c]));
    for (const name of names) expect(fs.readdirSync(f.run[name])).toEqual([]);
    expect(fs.readdirSync(f.run.project)).toEqual([]);
    expect(fs.readdirSync(f.run.evidence)).toEqual([]);
  });

  it('rejects fake, cloned, proxy and secondary-like contexts before any adapter access', () => {
    const f = fixture();
    const trap = vi.fn(() => { throw new Error('must not inspect proxy'); });
    for (const invalid of [null, {}, { ...f.run }, new Proxy(f.run, { get: trap }), { kind: 'secondary' }]) {
      expect(() => startTrackPConnectedFoundation(invalid, f.options)).toThrow('TRACK_P_CONNECTED_REFUSED');
    }
    expect(trap).not.toHaveBeenCalled();
    expect(f.environment.readEnv).not.toHaveBeenCalled();
    expect(f.environment.setCwd).not.toHaveBeenCalled();
    expect(f.load).not.toHaveBeenCalled();
    expect(f.ipc.handle).not.toHaveBeenCalled();
  });

  it('consumes each admitted context once, including after shutdown', async () => {
    const f = fixture();
    const shell = start(f.run, f.options);
    expect(() => startTrackPConnectedFoundation(f.run, f.options)).toThrow(code('CONTEXT_REUSED'));
    await shell.ready;
    await shell.close();
    expect(() => startTrackPConnectedFoundation(f.run, f.options)).toThrow(code('CONTEXT_REUSED'));
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(f.load).toHaveBeenCalledTimes(1);
  });

  it.each(['override', 'localAppData', 'tempAlias', 'appPath', 'foreignTree'] as const)(
    'refuses %s before any environment mutation or loader', async kind => {
      const f = fixture();
      if (kind === 'override') f.env.NODE_OPTIONS = 'synthetic-refused';
      if (kind === 'localAppData') f.env.LOCALAPPDATA = f.run.temp;
      if (kind === 'tempAlias') f.env.Temp = f.run.temp;
      if (kind === 'appPath') f.paths.set('logs', f.run.temp);
      if (kind === 'foreignTree') fs.writeFileSync(path.join(f.run.userData, 'foreign'), 'fixture');
      const shell = start(f.run, f.options);
      await expect(shell.ready).rejects.toThrow(code('STARTUP_REFUSED'));
      await shell.close();
      expect(f.environment.setCwd).not.toHaveBeenCalled();
      expect(f.environment.setTemp).not.toHaveBeenCalled();
      expect(f.load).not.toHaveBeenCalled();
      expect(f.ipc.handle).not.toHaveBeenCalled();
    }
  );

  it.each(['cwd', 'temp', 'env'] as const)('refuses failed %s readback before loading', async kind => {
    const f = fixture();
    if (kind === 'cwd') f.environment.setCwd.mockImplementation(() => {});
    if (kind === 'temp') f.environment.setTemp.mockImplementation(() => {});
    if (kind === 'env') f.environment.setTemp.mockImplementation((name, value) => { f.env[name] = value; f.env.CLF_BRIDGE_PORTS = 'synthetic'; });
    const shell = start(f.run, f.options);
    await expect(shell.ready).rejects.toThrow(code('STARTUP_REFUSED'));
    await shell.close();
    expect(f.load).not.toHaveBeenCalled();
    expect(f.ipc.handle).not.toHaveBeenCalled();
  });

  it.each(['cwd', 'temp', 'rootMember', 'marker', 'appPath'] as const)(
    'revalidates %s after the deferred loader before creating state or registering IPC', async kind => {
      const f = fixture();
      const modules = await actualModules();
      const entered = defer<void>(), release = defer<TrackPFoundationModules>();
      const create = vi.fn(modules.createState);
      f.load.mockImplementationOnce(() => { entered.resolve(); return release.promise; });
      const shell = start(f.run, f.options);
      await entered.promise;
      if (kind === 'cwd') f.setCwd(dir);
      if (kind === 'temp') f.env.TMP = dir;
      if (kind === 'rootMember') {
        fs.renameSync(f.run.project, path.join(dir, 'previous-project'));
        fs.mkdirSync(f.run.project);
      }
      if (kind === 'marker') fs.appendFileSync(path.join(root, 'track-p-run.json'), '\n');
      if (kind === 'appPath') f.paths.set('sessionData', f.run.temp);
      release.resolve({ ...modules, createState: create });
      await expect(shell.ready).rejects.toThrow(code('STARTUP_REFUSED'));
      await shell.close();
      expect(create).not.toHaveBeenCalled();
      expect(f.ipc.handle).not.toHaveBeenCalled();
    }
  );

  it('revalidates between state creation and IPC registration', async () => {
    const f = fixture(), modules = await actualModules();
    f.load.mockResolvedValueOnce({ ...modules, createState: (run: TrackPConnectedRun) => {
      const state = modules.createState(run);
      f.env.TEMP = dir;
      return state;
    } });
    const shell = start(f.run, f.options);
    await expect(shell.ready).rejects.toThrow(code('STARTUP_REFUSED'));
    await shell.close();
    expect(f.ipc.handle).not.toHaveBeenCalled();
  });

  it('closes and removes the registered handlers if context changes during registration', async () => {
    const f = fixture(), modules = await actualModules();
    f.load.mockResolvedValueOnce({ ...modules, registerIpc: options => {
      const registration = modules.registerIpc(options);
      f.paths.set('logs', f.run.temp);
      return registration;
    } });
    const shell = start(f.run, f.options);
    await expect(shell.ready).rejects.toThrow(code('STARTUP_REFUSED'));
    await shell.close();
    expect(f.handlers.size).toBe(0);
    expect(f.ipc.removeHandler).toHaveBeenCalledTimes(4);
  });

  it('closes admission when prepared environment drifts after readiness', async () => {
    const f = fixture(), shell = start(f.run, f.options);
    await shell.ready;
    const read = f.handlers.get('state:get')!;
    f.env.TMPDIR = dir;
    expect(await read(f.event)).toEqual(denied);
    expect(f.handlers.size).toBe(0);
    await shell.close();
    expect(await read(f.event)).toEqual(denied);
  });

  it('sanitizes loader failure and never registers state', async () => {
    const f = fixture();
    f.load.mockRejectedValueOnce(new Error('private synthetic detail'));
    const shell = start(f.run, f.options);
    await expect(shell.ready).rejects.toThrow(code('STARTUP_REFUSED'));
    await shell.close();
    expect(f.ipc.handle).not.toHaveBeenCalled();
  });
});

describe('DEC-4b-1 cancellation and bounded cleanup', () => {
  it('cancels before startup begins without consulting any adapter', async () => {
    const f = fixture(), shell = start(f.run, f.options);
    const closing = shell.close();
    await expect(shell.ready).rejects.toThrow(code('STARTUP_CANCELLED'));
    await closing;
    expect(f.environment.readEnv).not.toHaveBeenCalled();
    expect(f.load).not.toHaveBeenCalled();
    expect(f.ipc.handle).not.toHaveBeenCalled();
  });

  it('cancels a deferred load, waits for settlement, and never registers late', async () => {
    const f = fixture(), modules = await actualModules();
    const entered = defer<void>(), release = defer<TrackPFoundationModules>();
    f.load.mockImplementationOnce(() => { entered.resolve(); return release.promise; });
    const shell = start(f.run, f.options);
    await entered.promise;
    const closing = shell.close();
    await expect(shell.ready).rejects.toThrow(code('STARTUP_CANCELLED'));
    release.resolve(modules);
    await closing;
    expect(f.ipc.handle).not.toHaveBeenCalled();
  });

  it('refuses a hung startup and bounded shutdown, even if loader eventually resolves', async () => {
    const f = fixture(), modules = await actualModules();
    vi.useFakeTimers();
    const entered = defer<void>(), release = defer<TrackPFoundationModules>();
    f.load.mockImplementationOnce(() => { entered.resolve(); return release.promise; });
    const shell = start(f.run, f.options);
    await entered.promise;
    await vi.advanceTimersByTimeAsync(TRACK_P_FOUNDATION_STARTUP_MS);
    await expect(shell.ready).rejects.toThrow(code('STARTUP_TIMEOUT'));
    const closing = shell.close();
    await vi.advanceTimersByTimeAsync(TRACK_P_FOUNDATION_DRAIN_MS);
    await expect(closing).rejects.toThrow(code('SHUTDOWN_TIMEOUT'));
    release.resolve(modules);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.ipc.handle).not.toHaveBeenCalled();
    await expect(shell.close()).rejects.toThrow(code('SHUTDOWN_TIMEOUT'));
  });

  it('closes reentrantly during registration and drains exactly once', async () => {
    const f = fixture(), modules = await actualModules();
    let shell!: TrackPFoundation;
    const drained = vi.fn(async () => {});
    const closed = vi.fn();
    let closing: Promise<void> | undefined;
    f.load.mockResolvedValueOnce({ ...modules, registerIpc: options => {
      const actual = modules.registerIpc(options);
      closing = shell.close();
      return { closeAdmission: () => { closed(); actual.closeAdmission(); },
        drain: async () => { await actual.drain(); await drained(); } };
    } });
    shell = start(f.run, f.options);
    await expect(shell.ready).rejects.toThrow(code('STARTUP_CANCELLED'));
    expect(closing).toBe(shell.close());
    await closing;
    expect(closed).toHaveBeenCalledTimes(1);
    expect(drained).toHaveBeenCalledTimes(1);
    expect(f.handlers.size).toBe(0);
  });

  it('reports incomplete cleanup for registration failure, without retry or foreign handler removal', async () => {
    const f = fixture();
    const foreign: TrackPConnectedIpcHandler = async () => denied;
    f.handlers.set('projects:list', foreign);
    const shell = start(f.run, f.options);
    await expect(shell.ready).rejects.toThrow(code('STARTUP_REFUSED'));
    await expect(shell.close()).rejects.toThrow(code('SHUTDOWN_FAILED'));
    expect([...f.handlers.entries()]).toEqual([['projects:list', foreign]]);
    expect(f.ipc.removeHandler.mock.calls).toEqual([['state:get']]);
  });

  it('reports bounded drain timeout without reopening admission or claiming cleanup', async () => {
    const f = fixture(), modules = await actualModules();
    const drain = defer<void>(), entered = defer<void>();
    const closed = vi.fn();
    f.load.mockResolvedValueOnce({ ...modules, registerIpc: options => {
      const actual = modules.registerIpc(options);
      return { closeAdmission: () => { closed(); actual.closeAdmission(); },
        drain: async () => { await actual.drain(); entered.resolve(); await drain.promise; } };
    } });
    const shell = start(f.run, f.options);
    await shell.ready;
    vi.useFakeTimers();
    const read = f.handlers.get('state:get')!, closing = shell.close();
    expect(f.handlers.size).toBe(0);
    expect(await read(f.event)).toEqual(denied);
    await entered.promise;
    await vi.advanceTimersByTimeAsync(TRACK_P_FOUNDATION_DRAIN_MS);
    await expect(closing).rejects.toThrow(code('SHUTDOWN_TIMEOUT'));
    drain.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(shell.close()).toBe(closing);
  });

  it('keeps a retained callback denied if removal fails and reports shutdown failure', async () => {
    const f = fixture(), shell = start(f.run, f.options);
    await shell.ready;
    const read = f.handlers.get('state:get')!;
    const remove = f.ipc.removeHandler.getMockImplementation()!;
    f.ipc.removeHandler.mockImplementation(channel => {
      if (channel === 'state:get') throw new Error('synthetic cleanup failure');
      remove(channel);
    });
    await expect(shell.close()).rejects.toThrow(code('SHUTDOWN_FAILED'));
    expect(await read(f.event)).toEqual(denied);
    expect(f.ipc.removeHandler).toHaveBeenCalledTimes(4);
    await expect(shell.close()).rejects.toThrow(code('SHUTDOWN_FAILED'));
    expect(f.ipc.removeHandler).toHaveBeenCalledTimes(4);
  });
});

describe('U2B synthetic preference foundation ownership', () => {
  const get = 'trackP:preferencesGet';
  const save = 'trackP:preferencesSave';
  const allChannels = [...channels, get, save];
  const changed = () => ({ theme: 'light' as const, appearance: { fontSize: 18 },
    dualBrainVerify: true, geminiWorkerFirst: true, geminiContextMode: true });
  const payload = (expectedRevision = 0) => ({ expectedRevision, preferences: changed() });
  type Fixture = ReturnType<typeof preferenceFixture>;
  const invoke = (f: Fixture, channel: string, ...args: unknown[]) => f.handlers.get(channel)!(f.event, ...args);
  const committed = (f: Fixture, revision: number) => Buffer.from(encodeTrackPPreferences(f.binding, revision,
    revision === 0 ? defaultTrackPPreferenceValues() : changed()));
  const tmp = (f: Fixture) => f.preferenceFile + '.tmp';
  function held(f: Fixture) {
    const app = { ...f.app, requestSingleInstanceLock: vi.fn(() => true) };
    // A new adapter cannot acquire a held root, even if it claims it can lock.
    expect(() => admitTrackPConnectedPreferences(f.input, app)).toThrow('TRACK_P_CONNECTED_REFUSED');
    expect(app.requestSingleInstanceLock).not.toHaveBeenCalled();
  }

  it('owns the exact store, returns canonical snapshots and restores a clean restart without changing effective state', async () => {
    const f = preferenceFixture(), shell = start(f.run, f.options);
    const state = await shell.ready;
    const files = [executable, path.join(resources, 'app.asar'), path.join(root, 'track-p-run.json')];
    const before = files.map(file => fs.readFileSync(file));
    expect([...f.handlers.keys()]).toEqual(allChannels);
    expect(await invoke(f, get)).toEqual({ ok: true, data: { revision: 0, preferences: defaultTrackPPreferenceValues() } });
    const reply = await invoke(f, save, payload());
    expect(reply).toEqual({ ok: true, data: { revision: 1, preferences: changed() } });
    if (!reply.ok) throw new Error('save acknowledgement required');
    expect(Object.isFrozen(reply.data)).toBe(true);
    expect(fs.readFileSync(f.preferenceFile)).toEqual(committed(f, 1));
    expect(fs.readdirSync(f.run.userData)).toEqual([path.basename(f.preferenceFile)]);
    expect(await invoke(f, get)).toEqual(reply);
    expect(await invoke(f, 'state:get')).toEqual({ ok: true, data: state });
    expect(state.config.ui).toEqual({ projectLock: true, secretsShield: true });
    expect(state.config.readOnly).toBe(true);
    expect(Object.values(state.config.capabilities)).toEqual(Array(16).fill(false));
    expect(state.model).toBeNull();
    expect(state.connection).toEqual({ state: 'unavailable', port: null });
    expect(files.map(file => fs.readFileSync(file))).toEqual(before);
    for (const name of names.filter(name => name !== 'userData')) expect(fs.readdirSync(f.run[name])).toEqual([]);
    expect(fs.readdirSync(f.run.project)).toEqual([]);
    expect(fs.readdirSync(f.run.evidence)).toEqual([]);
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    const close = shell.close();
    expect(() => assertTrackPPreferenceStore(f.run, f.store)).toThrow();
    await close;
    const restart = preferenceFixture({ restart: true });
    const next = start(restart.run, restart.options);
    await next.ready;
    expect(await invoke(restart, get)).toEqual(reply);
    expect(restart.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    await next.close();
  });

  it('rejects missing, fabricated, wrong-run and ordinary-context stores without consuming or closing the legitimate pair', async () => {
    const f = preferenceFixture(), other = preferenceFixture({ alternate: true });
    for (const preferenceStore of [undefined, { ...f.store }, other.store]) {
      expect(() => startTrackPConnectedFoundation(f.run, { ...f.options, preferenceStore })).toThrow(code('STARTUP_REFUSED'));
    }
    expect(f.environment.readEnv).not.toHaveBeenCalled();
    expect(f.load).not.toHaveBeenCalled();
    expect(other.store.read().revision).toBe(0);
    expect(f.store.read().revision).toBe(0);
    const shell = start(f.run, f.options);
    expect(() => startTrackPConnectedFoundation(f.run, { ...f.options, preferenceStore: other.store })).toThrow(code('CONTEXT_REUSED'));
    expect(() => startTrackPConnectedFoundation(f.run, f.options)).toThrow(code('CONTEXT_REUSED'));
    await shell.ready;
    expect(await invoke(f, get)).toMatchObject({ ok: true });
    expect(other.store.read().revision).toBe(0);
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    other.store.close();
    expect(() => startTrackPConnectedFoundation(other.run, other.options)).toThrow();
    expect(other.environment.readEnv).not.toHaveBeenCalled();
  });

  it('rejects a store on ordinary admission before effects', () => {
    const f = fixture(), other = preferenceFixture({ alternate: true });
    expect(() => startTrackPConnectedFoundation(f.run, { ...f.options, preferenceStore: other.store })).toThrow(code('STARTUP_REFUSED'));
    expect(f.environment.readEnv).not.toHaveBeenCalled();
    expect(f.load).not.toHaveBeenCalled();
    expect(other.store.read().revision).toBe(0);
  });

  it('rejects accessor store options and a duplicate start from a descriptor callback without closing the first foundation', async () => {
    const f = preferenceFixture();
    const getter = vi.fn(() => f.store);
    const accessor = Object.defineProperty({ ...f.options }, 'preferenceStore', { get: getter });
    expect(() => startTrackPConnectedFoundation(f.run, accessor)).toThrow(code('STARTUP_REFUSED'));
    expect(getter).not.toHaveBeenCalled();
    let first: TrackPFoundation | undefined;
    const proxy = new Proxy(f.options, { getOwnPropertyDescriptor(target, key) {
      if (key === 'preferenceStore' && !first) first = start(f.run, f.options);
      return Reflect.getOwnPropertyDescriptor(target, key);
    } });
    expect(() => startTrackPConnectedFoundation(f.run, proxy)).toThrow(code('CONTEXT_REUSED'));
    expect(first).toBeDefined();
    await first!.ready;
    expect(await invoke(f, get)).toMatchObject({ ok: true });
    expect(f.ipc.handle).toHaveBeenCalledTimes(6);
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
  });

  it('closes the store synchronously before startup cancellation and allows clean fresh fixture restart', async () => {
    const f = preferenceFixture(), shell = start(f.run, f.options);
    const closing = shell.close();
    expect(() => f.store.read()).toThrow();
    expect(shell.close()).toBe(closing);
    await expect(shell.ready).rejects.toThrow(code('STARTUP_CANCELLED'));
    await closing;
    expect(f.environment.readEnv).not.toHaveBeenCalled();
    expect(f.ipc.handle).not.toHaveBeenCalled();
    expect(preferenceFixture({ restart: true }).store.read().revision).toBe(0);
  });

  it('closes the exact store during partial registration rollback before removing owned handlers', async () => {
    const f = preferenceFixture();
    const foreign: TrackPConnectedIpcHandler = async () => denied;
    f.handlers.set(save, foreign);
    const remove = f.ipc.removeHandler.getMockImplementation()!;
    const closedAtRemoval: boolean[] = [];
    f.ipc.removeHandler.mockImplementation(channel => {
      try { assertTrackPPreferenceStore(f.run, f.store); closedAtRemoval.push(false); }
      catch { closedAtRemoval.push(true); }
      remove(channel);
    });
    const shell = start(f.run, f.options);
    await expect(shell.ready).rejects.toThrow(code('STARTUP_REFUSED'));
    await expect(shell.close()).rejects.toThrow(code('SHUTDOWN_FAILED'));
    expect(closedAtRemoval).toEqual(Array(5).fill(true));
    expect([...f.handlers]).toEqual([[save, foreign]]);
    expect(f.ipc.removeHandler.mock.calls).toEqual([...channels, get].map(c => [c]));
    expect(fs.readFileSync(f.preferenceFile)).toEqual(committed(f, 0));
  });

  it('stops installing handlers if a registration adapter synchronously notifies close', async () => {
    const f = preferenceFixture();
    const handle = f.ipc.handle.getMockImplementation()!;
    let shell!: TrackPFoundation;
    let closing: Promise<void> | undefined;
    f.ipc.handle.mockImplementation((channel, listener) => {
      handle(channel, listener);
      closing = shell.close();
    });
    shell = start(f.run, f.options);
    await expect(shell.ready).rejects.toThrow(code('STARTUP_CANCELLED'));
    expect(closing).toBe(shell.close());
    await expect(closing).rejects.toThrow(code('SHUTDOWN_FAILED'));
    expect(f.ipc.handle).toHaveBeenCalledTimes(1);
    expect(f.handlers.size).toBe(0);
    expect(() => f.store.read()).toThrow();
  });

  it('rejects malformed arguments before callbacks and captures one full payload ahead of deferred work', async () => {
    const f = preferenceFixture(), shell = start(f.run, f.options);
    await shell.ready;
    const getter = vi.fn(() => changed());
    const accessor = Object.defineProperty({ expectedRevision: 0 }, 'preferences', { enumerable: true, get: getter });
    f.environment.readEnv.mockClear();
    f.options.getOwner.mockClear();
    expect(await invoke(f, get, undefined)).toEqual(denied);
    for (const bad of [null, {}, accessor, payload(-0), payload(-1), payload(1.5), payload(Number.MAX_SAFE_INTEGER),
      { ...payload(), path: 'foreign' }, { ...payload(), preferences: { ...changed(), readOnly: false } }]) {
      expect(await invoke(f, save, bad)).toEqual(denied);
    }
    expect(await invoke(f, save)).toEqual(denied);
    expect(await invoke(f, save, payload(), undefined)).toEqual(denied);
    expect(getter).not.toHaveBeenCalled();
    expect(f.environment.readEnv).not.toHaveBeenCalled();
    expect(f.options.getOwner).not.toHaveBeenCalled();
    expect(fs.readFileSync(f.preferenceFile)).toEqual(committed(f, 0));
    const supplied = { expectedRevision: 0, preferences: { ...changed(), appearance: { fontSize: 18 } } };
    const pending = invoke(f, save, supplied);
    supplied.preferences.appearance.fontSize = 12;
    supplied.preferences.dualBrainVerify = false;
    expect(await pending).toEqual({ ok: true, data: { revision: 1, preferences: changed() } });
    expect(fs.readFileSync(f.preferenceFile)).toEqual(committed(f, 1));
  });

  it('keeps a maximum revision readable but refuses overflow without creating a temp', async () => {
    const f = preferenceFixture({ revision: Number.MAX_SAFE_INTEGER }), shell = start(f.run, f.options);
    await shell.ready;
    const previous = fs.readFileSync(f.preferenceFile);
    expect(await invoke(f, get)).toMatchObject({ ok: true, data: { revision: Number.MAX_SAFE_INTEGER } });
    expect(await invoke(f, save, payload(Number.MAX_SAFE_INTEGER))).toEqual(denied);
    expect(fs.readFileSync(f.preferenceFile)).toEqual(previous);
    expect(fs.existsSync(tmp(f))).toBe(false);
  });

  it('reserves before owner callbacks and rejects racing and stale saves without an extra commit', async () => {
    const f = preferenceFixture(), shell = start(f.run, f.options);
    await shell.ready;
    const nested: Array<ReturnType<TrackPConnectedIpcHandler>> = [];
    let attempted = false;
    f.options.getOwner.mockImplementation(() => {
      if (!attempted) {
        attempted = true;
        for (const channel of allChannels) nested.push(invoke(f, channel, ...(channel === save ? [payload()] : [])));
      }
      return f.owner;
    });
    const saving = invoke(f, save, payload());
    const racing = invoke(f, save, payload());
    expect(await racing).toEqual(denied);
    expect(await Promise.all(nested)).toEqual(allChannels.map(() => denied));
    expect(await saving).toMatchObject({ ok: true, data: { revision: 1 } });
    expect(await invoke(f, save, payload())).toEqual(denied);
    expect(fs.readFileSync(f.preferenceFile)).toEqual(committed(f, 1));
    expect(fs.existsSync(tmp(f))).toBe(false);
  });

  it('guards every channel against public context revalidation while the real store has a private temp', async () => {
    const f = preferenceFixture(), shell = start(f.run, f.options);
    await shell.ready;
    const flush = fs.fsyncSync;
    const nested: Array<ReturnType<TrackPConnectedIpcHandler>> = [];
    let noCallbacks = false;
    const spy = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      flush(fd);
      const beforeEnv = f.environment.readEnv.mock.calls.length, beforeApp = f.app.getPath.mock.calls.length;
      for (const channel of allChannels) nested.push(invoke(f, channel, ...(channel === save ? [payload()] : [])));
      noCallbacks = beforeEnv === f.environment.readEnv.mock.calls.length && beforeApp === f.app.getPath.mock.calls.length;
    });
    try { expect(await invoke(f, save, payload())).toMatchObject({ ok: true, data: { revision: 1 } }); }
    finally { spy.mockRestore(); }
    expect(noCallbacks).toBe(true);
    expect(await Promise.all(nested)).toEqual(allChannels.map(() => denied));
    expect(fs.readFileSync(f.preferenceFile)).toEqual(committed(f, 1));
    expect(fs.existsSync(tmp(f))).toBe(false);
    expect(await invoke(f, get)).toMatchObject({ ok: true });
  });

  it('distinguishes a foreign request from loss of the captured owner and revokes before any cleanup adapter', async () => {
    const f = preferenceFixture(), shell = start(f.run, f.options);
    await shell.ready;
    const handler = f.handlers.get(save)!;
    expect(await invoke(f, get)).toMatchObject({ ok: true });
    expect(await handler({ sender: {}, senderFrame: f.event.senderFrame }, payload())).toEqual(denied);
    expect(f.handlers.size).toBe(6);
    expect(f.store.read().revision).toBe(0);
    const remove = f.ipc.removeHandler.getMockImplementation()!;
    const closedAtRemoval: boolean[] = [];
    f.ipc.removeHandler.mockImplementation(channel => {
      try { assertTrackPPreferenceStore(f.run, f.store); closedAtRemoval.push(false); }
      catch { closedAtRemoval.push(true); }
      remove(channel);
    });
    f.owner.webContents.mainFrame = { url: f.event.senderFrame.url };
    expect(await handler(f.event, payload())).toEqual(denied);
    expect(closedAtRemoval).toEqual(Array(6).fill(true));
    expect(f.handlers.size).toBe(0);
    await shell.close();
    expect(fs.readFileSync(f.preferenceFile)).toEqual(committed(f, 0));
  });

  it.each(['before', 'after'] as const)('notified frame loss %s rename denies acknowledgement and holds the actual root', async phase => {
    const f = preferenceFixture(), modules = await actualModules();
    let registration!: TrackPConnectedIpcRegistration;
    f.load.mockResolvedValueOnce({ ...modules, registerIpc: options => {
      registration = modules.registerIpc(options);
      return registration;
    } });
    const shell = start(f.run, f.options);
    await shell.ready;
    const handler = f.handlers.get(save)!;
    const flush = fs.fsyncSync, rename = fs.renameSync;
    let signalled = false;
    const notify = () => {
      f.owner.webContents.mainFrame = { url: f.event.senderFrame.url + '#loss' };
      signalled = true;
      if (phase === 'before') void shell.close();
      else registration.closeAdmission();
    };
    const flushSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      flush(fd);
      if (phase === 'before') notify();
    });
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      rename(from, to);
      if (phase === 'after' && from === tmp(f) && to === f.preferenceFile) notify();
    });
    try { expect(await handler(f.event, payload())).toEqual(denied); }
    finally { flushSpy.mockRestore(); renameSpy.mockRestore(); }
    expect(signalled).toBe(true);
    expect(f.handlers.size).toBe(0);
    expect(await handler(f.event, payload())).toEqual(denied);
    await shell.close();
    expect(fs.readFileSync(f.preferenceFile)).toEqual(committed(f, phase === 'before' ? 0 : 1));
    expect(fs.existsSync(tmp(f))).toBe(phase === 'before');
    if (phase === 'before') expect(fs.readFileSync(tmp(f))).toEqual(committed(f, 1));
    held(f);
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
  });

  it('suppresses acknowledgement for silent frame drift during a completed transaction without claiming no write', async () => {
    const f = preferenceFixture(), shell = start(f.run, f.options);
    await shell.ready;
    const flush = fs.fsyncSync;
    const spy = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      flush(fd);
      // No close notification: U2A cannot observe this inside its private commit.
      f.owner.webContents.mainFrame = { url: f.event.senderFrame.url + '#silent' };
    });
    try { expect(await invoke(f, save, payload())).toEqual(denied); }
    finally { spy.mockRestore(); }
    expect(fs.readFileSync(f.preferenceFile)).toEqual(committed(f, 1));
    expect(fs.existsSync(tmp(f))).toBe(false);
    expect(f.handlers.size).toBe(0);
    await shell.close();
  });

  it.each(['before', 'after'] as const)('rejects prepared environment drift at the final owner check %s the actual store call', async phase => {
    const f = preferenceFixture(), shell = start(f.run, f.options);
    await shell.ready;
    expect(await invoke(f, get)).toMatchObject({ ok: true });
    let renamed = false, owners = 0, postOwners = 0, invalidated = false;
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      rename(from, to);
      if (from === tmp(f) && to === f.preferenceFile) renamed = true;
    });
    f.options.getOwner.mockImplementation(() => {
      ++owners;
      if (renamed) ++postOwners;
      if ((phase === 'before' && owners === 4) || (phase === 'after' && postOwners === 2)) {
        invalidated = true;
        if (phase === 'before') f.setCwd(dir);
        else f.env.TEMP = dir;
      }
      return f.owner;
    });
    const handler = f.handlers.get(save)!;
    try { expect(await handler(f.event, payload())).toEqual(denied); }
    finally { spy.mockRestore(); }
    expect(invalidated).toBe(true);
    expect(renamed).toBe(phase === 'after');
    expect(fs.readFileSync(f.preferenceFile)).toEqual(committed(f, phase === 'before' ? 0 : 1));
    expect(fs.existsSync(tmp(f))).toBe(false);
    expect(f.handlers.size).toBe(0);
    expect(() => assertTrackPPreferenceStore(f.run, f.store)).toThrow();
    expect(await handler(f.event, payload())).toEqual(denied);
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    await shell.close();
  });
});

describe('RI-2 attached synthetic authority and private CAS integration', () => {
  const get = 'trackP:preferencesGet', save = 'trackP:preferencesSave';
  const allChannels = [...channels, get, save];
  const values = () => ({ theme: 'light' as const, appearance: { fontSize: 18 },
    dualBrainVerify: true, geminiWorkerFirst: true, geminiContextMode: true });
  const payload = () => ({ expectedRevision: 0, preferences: values() });
  type F = ReturnType<typeof attachedFixture>;
  const invoke = (f: F, channel: string, ...args: unknown[]) => f.handlers.get(channel)!(f.event, ...args);
  const bytes = (f: F, revision: number) => Buffer.from(encodeTrackPPreferences(f.binding, revision,
    revision === 0 ? defaultTrackPPreferenceValues() : values()));
  function held(f: F) {
    const app = { ...f.app, requestSingleInstanceLock: vi.fn(() => true) };
    expect(() => admitTrackPConnectedPreferences(f.input, app)).toThrow('TRACK_P_CONNECTED_REFUSED');
    expect(app.requestSingleInstanceLock).not.toHaveBeenCalled();
  }
  function noFinish(f: F) {
    expect(() => finishTrackPPreferenceAuthorityClose(f.run, f.store, f.authority, f.slot)).toThrow();
    held(f);
  }
  it('rejects absent, fabricated, accessor, wrong-slot and wrong-URL attachment without taking over the exact store', async () => {
    const f = attachedFixture();
    const getter = vi.fn(() => f.attachment);
    const accessor = Object.defineProperty({ ...f.options }, 'preferenceAuthority', { get: getter });
    for (const bad of [
      { ...f.options, preferenceAuthority: undefined },
      { ...f.options, preferenceAuthority: { ...f.attachment, slot: { ...f.slot } } },
      { ...f.options, preferenceAuthority: { ...f.attachment, authority: { ...f.authority } } },
      { ...f.options, preferenceAuthority: { ...f.attachment, extra: true } },
      { ...f.options, rendererIndex: path.join(resources, 'other', 'index.html') },
      accessor
    ]) expect(() => startTrackPConnectedFoundation(f.run, bad as TrackPFoundationOptions)).toThrow(code('STARTUP_REFUSED'));
    expect(getter).not.toHaveBeenCalled();
    expect(f.environment.readEnv).not.toHaveBeenCalled();
    expect(f.load).not.toHaveBeenCalled();
    expect(f.authority.snapshot()).toEqual({ phase: 'open', epoch: 1, busy: false, abandonedLease: false });
    const shell = start(f.run, f.options);
    await shell.ready;
    await shell.close();
  });
  it('uses one exact lease, captures five values, preserves locks/canaries and releases only after owned cleanup for a fresh attached restart', async () => {
    const f = attachedFixture(), shell = start(f.run, f.options);
    const state = await shell.ready;
    const files = [executable, path.join(resources, 'app.asar'), path.join(root, 'track-p-run.json')];
    const canaries = files.map(file => fs.readFileSync(file));
    expect([...f.handlers.keys()]).toEqual(allChannels);
    expect(() => f.store.read()).toThrow();
    expect(() => f.store.save(0, values())).toThrow();
    expect(await invoke(f, get)).toEqual({ ok: true, data: { revision: 0, preferences: defaultTrackPPreferenceValues() } });
    const foreign = { sender: {}, senderFrame: f.event.senderFrame };
    expect(await f.handlers.get(save)!(foreign, payload())).toEqual(denied);
    const external = f.authority.reserve(f.slot, { kind: 'read' }, f.event)!;
    expect(external).not.toBeNull();
    const beforeEnv = f.environment.readEnv.mock.calls.length;
    for (const channel of allChannels)
      expect(await invoke(f, channel, ...(channel === save ? [payload()] : []))).toEqual(denied);
    expect(f.environment.readEnv.mock.calls.length).toBe(beforeEnv);
    expect(f.authority.release(external)).toBe(true);
    const supplied = payload();
    const pending = invoke(f, save, supplied);
    expect(f.authority.snapshot().busy).toBe(true);
    const racing = invoke(f, save, payload());
    supplied.preferences.appearance.fontSize = 12;
    supplied.preferences.dualBrainVerify = false;
    expect(await racing).toEqual(denied);
    const reply = await pending;
    expect(reply).toEqual({ ok: true, data: { revision: 1, preferences: values() } });
    expect(await invoke(f, get)).toEqual(reply);
    expect(await invoke(f, 'state:get')).toEqual({ ok: true, data: state });
    expect(state.config.readOnly).toBe(true);
    expect(state.config.ui).toEqual({ projectLock: true, secretsShield: true });
    expect(Object.values(state.config.capabilities)).toEqual(Array(16).fill(false));
    expect(state.model).toBeNull();
    expect(fs.readFileSync(f.preferenceFile)).toEqual(bytes(f, 1));
    expect(fs.readdirSync(f.run.userData)).toEqual([path.basename(f.preferenceFile)]);
    expect(files.map(file => fs.readFileSync(file))).toEqual(canaries);
    for (const name of names.filter(name => name !== 'userData')) expect(fs.readdirSync(f.run[name])).toEqual([]);
    expect(fs.readdirSync(f.run.project)).toEqual([]);
    expect(fs.readdirSync(f.run.evidence)).toEqual([]);
    const remove = f.ipc.removeHandler.getMockImplementation()!;
    const observed: boolean[] = [];
    f.ipc.removeHandler.mockImplementation(channel => {
      observed.push(f.authority.snapshot().phase === 'revoked');
      held(f);
      remove(channel);
    });
    const closing = shell.close();
    expect(shell.close()).toBe(closing);
    held(f);
    await closing;
    expect(observed).toEqual(Array(6).fill(true));
    expect(f.authority.snapshot()).toEqual({ phase: 'revoked', epoch: 1, busy: false, abandonedLease: false });
    const restart = attachedFixture({ restart: true }), next = start(restart.run, restart.options);
    await next.ready;
    expect(await invoke(restart, get)).toEqual(reply);
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(restart.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    await next.close();
  });
  it.each(['owner', 'contents', 'frame', 'epoch', 'url', 'destroyed'] as const)(
    'holds before rename on main-published %s drift while private temp is owned', async kind => {
      const f = attachedFixture(), shell = start(f.run, f.options);
      await shell.ready;
      const handler = f.handlers.get(save)!;
      const flush = fs.fsyncSync;
      const rename = vi.spyOn(fs, 'renameSync');
      const spy = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
        flush(fd);
        switch (kind) {
          case 'owner': f.slot.owner = {}; break;
          case 'contents': f.slot.contents = {}; break;
          case 'frame': f.slot.frame = {}; break;
          case 'epoch': f.slot.epoch = 2; break;
          case 'url': f.slot.indexUrl += '#drift'; break;
          case 'destroyed': f.slot.ownerDestroyed = true; break;
        }
      });
      try { expect(await handler(f.event, payload())).toEqual(denied); expect(rename).not.toHaveBeenCalled(); }
      finally { spy.mockRestore(); rename.mockRestore(); }
      expect(fs.readFileSync(f.preferenceFile)).toEqual(bytes(f, 0));
      expect(fs.readFileSync(f.preferenceFile + '.tmp')).toEqual(bytes(f, 1));
      expect(f.authority.snapshot()).toMatchObject({ phase: 'revoked', abandonedLease: true });
      expect(await handler(f.event, payload())).toEqual(denied);
      expect(f.handlers.size).toBe(0);
      await expect(shell.close()).rejects.toThrow(code('SHUTDOWN_FAILED'));
      noFinish(f);
      expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    });
  it.each(['before', 'after'] as const)('notified close %s rename never acknowledges or allows a second claim', async phase => {
    const f = attachedFixture(), shell = start(f.run, f.options);
    await shell.ready;
    const handler = f.handlers.get(save)!;
    const flush = fs.fsyncSync, rename = fs.renameSync;
    const a = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      flush(fd);
      if (phase === 'before') void shell.close();
    });
    const b = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      rename(from, to);
      if (phase === 'after' && from === f.preferenceFile + '.tmp') void shell.close();
    });
    try { expect(await handler(f.event, payload())).toEqual(denied); }
    finally { a.mockRestore(); b.mockRestore(); }
    expect(fs.readFileSync(f.preferenceFile)).toEqual(bytes(f, phase === 'before' ? 0 : 1));
    expect(fs.existsSync(f.preferenceFile + '.tmp')).toBe(phase === 'before');
    if (phase === 'before') expect(fs.readFileSync(f.preferenceFile + '.tmp')).toEqual(bytes(f, 1));
    expect(f.authority.snapshot()).toMatchObject({ phase: 'revoked', abandonedLease: true });
    await expect(shell.close()).rejects.toThrow(code('SHUTDOWN_FAILED'));
    expect(await handler(f.event, payload())).toEqual(denied);
    noFinish(f);
  });
  it('revokes a queued reserved lease synchronously before private CAS can start', async () => {
    const f = attachedFixture(), shell = start(f.run, f.options);
    await shell.ready;
    const handler = f.handlers.get(save)!;
    const pending = handler(f.event, payload());
    expect(f.authority.snapshot()).toMatchObject({ phase: 'open', busy: true });
    const closing = shell.close();
    expect(f.authority.snapshot()).toMatchObject({ phase: 'revoked', abandonedLease: true });
    expect(await pending).toEqual(denied);
    await expect(closing).rejects.toThrow(code('SHUTDOWN_FAILED'));
    expect(fs.readFileSync(f.preferenceFile)).toEqual(bytes(f, 0));
    expect(fs.existsSync(f.preferenceFile + '.tmp')).toBe(false);
    noFinish(f);
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
  });
  it('blocks reentry across all six channels during the actual private CAS and denies a stale save terminally', async () => {
    const f = attachedFixture(), shell = start(f.run, f.options);
    await shell.ready;
    const flush = fs.fsyncSync;
    const nested: Array<ReturnType<TrackPConnectedIpcHandler>> = [];
    const spy = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      flush(fd);
      const beforeEnv = f.environment.readEnv.mock.calls.length, beforePaths = f.app.getPath.mock.calls.length;
      for (const channel of allChannels) nested.push(invoke(f, channel, ...(channel === save ? [payload()] : [])));
      expect(f.environment.readEnv.mock.calls.length).toBe(beforeEnv);
      expect(f.app.getPath.mock.calls.length).toBe(beforePaths);
    });
    const handler = f.handlers.get(save)!;
    try { expect(await handler(f.event, payload())).toMatchObject({ ok: true, data: { revision: 1 } }); }
    finally { spy.mockRestore(); }
    expect(await Promise.all(nested)).toEqual(allChannels.map(() => denied));
    expect(await handler(f.event, payload())).toEqual(denied);
    expect(fs.readFileSync(f.preferenceFile)).toEqual(bytes(f, 1));
    expect(fs.existsSync(f.preferenceFile + '.tmp')).toBe(false);
    expect(f.authority.snapshot()).toMatchObject({ phase: 'revoked', abandonedLease: true });
    await expect(shell.close()).rejects.toThrow(code('SHUTDOWN_FAILED'));
    noFinish(f);
  });
  it('does not release a clean idle reservation after owned handler removal fails', async () => {
    const f = attachedFixture(), shell = start(f.run, f.options);
    await shell.ready;
    const saved = f.handlers.get(save)!;
    const remove = f.ipc.removeHandler.getMockImplementation()!;
    f.ipc.removeHandler.mockImplementation(channel => {
      held(f);
      if (channel === save) throw new Error('mock cleanup fault');
      remove(channel);
    });
    await expect(shell.close()).rejects.toThrow(code('SHUTDOWN_FAILED'));
    expect(await saved(f.event, payload())).toEqual(denied);
    noFinish(f);
    expect(fs.readFileSync(f.preferenceFile)).toEqual(bytes(f, 0));
  });
  it.each(['idle', 'remove', 'drain'] as const)('holds on valid marker-bound committed bytes changed during %s instead of accepting a new baseline', async phase => {
    const f = attachedFixture(), modules = await actualModules();
    const altered = Buffer.from(encodeTrackPPreferences(f.binding, 7, values()));
    if (phase === 'drain') f.load.mockResolvedValueOnce({ ...modules, registerIpc: options => {
      const actual = modules.registerIpc(options);
      return { closeAdmission: actual.closeAdmission, drain: async () => {
        await actual.drain();
        fs.writeFileSync(f.preferenceFile, altered);
      } };
    } });
    const shell = start(f.run, f.options);
    await shell.ready;
    const old = fs.statSync(f.preferenceFile);
    if (phase === 'idle') fs.writeFileSync(f.preferenceFile, altered);
    if (phase === 'remove') {
      const remove = f.ipc.removeHandler.getMockImplementation()!;
      f.ipc.removeHandler.mockImplementation(channel => {
        expect(f.authority.snapshot().phase).toBe('revoked');
        held(f);
        if (channel === 'state:get') fs.writeFileSync(f.preferenceFile, altered);
        remove(channel);
      });
    }
    await expect(shell.close()).rejects.toThrow(code('SHUTDOWN_FAILED'));
    expect(fs.readFileSync(f.preferenceFile)).toEqual(altered);
    const changed = fs.statSync(f.preferenceFile);
    expect([changed.dev, changed.ino]).toEqual([old.dev, old.ino]);
    expect(fs.existsSync(f.preferenceFile + '.tmp')).toBe(false);
    expect(f.handlers.size).toBe(0);
    noFinish(f);
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
  });
  it('never finalizes a root after a late synthetic drain completion', async () => {
    vi.useFakeTimers();
    const f = attachedFixture(), modules = await actualModules();
    const drain = defer<void>();
    f.load.mockResolvedValueOnce({ ...modules, registerIpc: options => {
      const actual = modules.registerIpc(options);
      return { closeAdmission: actual.closeAdmission, drain: async () => { await actual.drain(); await drain.promise; } };
    } });
    const shell = start(f.run, f.options);
    await shell.ready;
    const closing = shell.close();
    held(f);
    await vi.advanceTimersByTimeAsync(TRACK_P_FOUNDATION_DRAIN_MS);
    await expect(closing).rejects.toThrow(code('SHUTDOWN_TIMEOUT'));
    drain.resolve();
    await vi.advanceTimersByTimeAsync(0);
    noFinish(f);
    expect(shell.close()).toBe(closing);
  });
});

/** RI-5 uses real admission, store, controller, policy and IPC with fixed
 * test-owned mock window/session adapters. No Electron window is constructed. */
function bootFixture(options: NonNullable<Parameters<typeof fixture>[0]> = {}) {
  const f = preferenceFixture(options);
  const session = Object.freeze({});
  const contents = Object.assign(f.event.sender, { session });
  const owner = f.owner;
  const rendererIndex = f.options.rendererIndex;
  const rendererRoot = path.dirname(rendererIndex);
  const receipts: TrackPWindowLifecycleReceipt[] = [];
  let shell!: TrackPConnectedBootFixture;
  const whenReady = vi.fn(async () => {});
  const loadWindow = vi.fn(async (_url: string, _options: TrackPConnectedWindowPolicy['windowOptions']) => {});
  const show = vi.fn((_owner: object) => true);
  const writeReceipt = vi.fn((receipt: TrackPWindowLifecycleReceipt) => { receipts.push(receipt); return true; });
  const destroy = vi.fn((_owner: object): void | Promise<void> => { shell.windowClosed(owner, contents); });
  const bootOptions: TrackPConnectedBootFixtureOptions = {
    preferenceStore: f.store, environment: f.environment, ipc: f.ipc, owner, contents,
    window: { rendererRoot, rendererIndex, preload: path.join(path.dirname(rendererRoot), 'preload', 'index.js'),
      session, assets: [{ relativePath: 'assets/index.js', resourceType: 'script' }] },
    whenReady, load: f.load, loadWindow, show, writeReceipt, destroy
  };
  const observation = () => ({ owner, contents, frame: f.event.senderFrame, indexUrl: f.event.senderFrame.url,
    epoch: 1, ownerDestroyed: false, contentsDestroyed: false });
  const navigation = () => ({ owner, contents, url: f.event.senderFrame.url, isMainFrame: true });
  const startBoot = (overrides: Partial<TrackPConnectedBootFixtureOptions> = {}) => {
    shell = startTrackPConnectedBootFixture(f.run, { ...bootOptions, ...overrides });
    owned.push(shell);
    return shell;
  };
  const invoke = (channel: string, ...args: unknown[]) => f.handlers.get(channel)!(f.event, ...args);
  const document = async () => {
    await shell.ready;
    expect(shell.navigationStarted(navigation())).toBe(true);
    expect(shell.documentCommitted(observation())).toBe(true);
    expect([...f.handlers.keys()]).toEqual([...channels, 'trackP:preferencesGet', 'trackP:preferencesSave',
      'trackP:bootChallenge', 'trackP:paintReady']);
  };
  const initial = async () => {
    const state = await shell.ready;
    expect(await invoke('state:get')).toEqual({ ok: true, data: state });
    const prefs = await invoke('trackP:preferencesGet');
    expect(prefs.ok).toBe(true);
    const reply = await invoke('trackP:bootChallenge');
    expect(reply.ok).toBe(true);
    const challenge = reply.ok ? parseTrackPBootChallenge(reply.data) : null;
    expect(challenge).not.toBeNull();
    expect(challenge?.runId).toBe(f.run.id);
    return { challenge: challenge!, prefs };
  };
  const complete = async () => {
    await document();
    const { challenge, prefs } = await initial();
    expect(shell.loadCompleted(observation())).toBe(true);
    expect(shell.paintObserved(observation())).toBe(true);
    expect(await invoke('trackP:paintReady', challenge)).toEqual({ ok: true, data: true });
    expect(await shell.windowReady).toBe(true);
    return { challenge, prefs };
  };
  return { ...f, owner, contents, session, bootOptions, startBoot, observation, navigation, document, initial,
    complete, invoke, whenReady, loadWindow, show, writeReceipt, destroy, receipts };
}

describe('RI-5 genuine synthetic boot composition', () => {
  const prefGet = 'trackP:preferencesGet', prefSave = 'trackP:preferencesSave';
  const challengeChannel = 'trackP:bootChallenge', ackChannel = 'trackP:paintReady';
  const prefs = { theme: 'light', appearance: { fontSize: 18 }, dualBrainVerify: true,
    geminiWorkerFirst: true, geminiContextMode: true } as const;
  const saveRequest = { expectedRevision: 0, preferences: prefs };
  function heldRoot(f: ReturnType<typeof bootFixture>) {
    expect(() => f.store.read()).toThrow();
    expect(() => preferenceFixture({ restart: true })).toThrow('TRACK_P_CONNECTED_REFUSED');
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
  }

  it('reserves the exact store before any boot adapter and rejects legacy/missing preference paths', async () => {
    const f = bootFixture();
    const initialBytes = fs.readFileSync(f.preferenceFile);
    const oldState = createTrackPConnectedState(f.run);
    const oldHandlers = new Map<string, TrackPConnectedIpcHandler>();
    const old = registerTrackPConnectedReadOnlyIpc({
      ipc: { handle: (channel, handler) => { oldHandlers.set(channel, handler); },
        removeHandler: channel => { oldHandlers.delete(channel); } },
      getOwner: () => f.owner, rendererIndex: f.options.rendererIndex, state: oldState, isAdmitting: () => true
    });
    const stale = oldHandlers.get('state:get')!;
    expect(await stale(f.event)).toEqual({ ok: true, data: oldState });
    const gate = defer<void>();
    f.whenReady.mockImplementation(() => gate.promise);
    const shell = f.startBoot();
    expect(() => f.store.read()).toThrow();
    expect(() => f.store.save(0, prefs)).toThrow();
    expect(() => startTrackPConnectedFoundation(f.run, f.options)).toThrow();
    expect(() => registerTrackPConnectedReadOnlyIpc({ ...f.options, state: oldState, isAdmitting: () => true })).toThrow();
    expect(await stale(f.event)).toEqual(denied);
    expect(f.ipc.handle).not.toHaveBeenCalled();
    const close = shell.close();
    gate.resolve();
    await expect(close).rejects.toThrow();
    expect(await shell.windowReady).toBe(false);
    expect(await stale(f.event)).toEqual(denied);
    old.closeAdmission(); await old.drain();
    expect(fs.readFileSync(f.preferenceFile)).toEqual(initialBytes);
    expect(fs.existsSync(f.preferenceFile + '.tmp')).toBe(false);
    heldRoot(f);
  });

  it.each([
    ['load', 'paint', 'ack'], ['load', 'ack', 'paint'], ['paint', 'load', 'ack'],
    ['paint', 'ack', 'load'], ['ack', 'load', 'paint'], ['ack', 'paint', 'load']
  ] as const)('requires independent load/paint/ACK facts (%s %s %s)', async (...steps) => {
    const f = bootFixture(), shell = f.startBoot();
    await f.document();
    expect(f.loadWindow).toHaveBeenCalledExactlyOnceWith(f.observation().indexUrl, expect.objectContaining({
      show: false, paintWhenInitiallyHidden: true,
      webPreferences: expect.objectContaining({ session: f.session, sandbox: true, contextIsolation: true,
        webSecurity: true, nodeIntegration: false, nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false, webviewTag: false, devTools: false })
    }));
    for (const channel of [prefGet, challengeChannel, 'projects:list', 'geminiModels:get', 'gemini:enrollmentStatus'])
      expect(await f.invoke(channel)).toEqual(denied);
    expect(await f.invoke(prefSave, saveRequest)).toEqual(denied);
    expect(await f.invoke(ackChannel, {})).toEqual(denied);
    const { challenge } = await f.initial();
    expect(await f.invoke(challengeChannel)).toEqual(denied);
    expect(await f.invoke(prefSave, saveRequest)).toEqual(denied);
    let ack: Promise<unknown> | undefined;
    let ackSettled = false;
    const readyOrder: string[] = [];
    void shell.windowReady.then(value => { readyOrder.push('windowReady:' + value); });
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (step === 'load') expect(shell.loadCompleted(f.observation())).toBe(true);
      if (step === 'paint') expect(shell.paintObserved(f.observation())).toBe(true);
      if (step === 'ack') {
        ack = f.invoke(ackChannel, challenge);
        void ack.then(reply => { ackSettled = true; readyOrder.push('ack:' + (reply as { ok: boolean }).ok); });
        await Promise.resolve();
        if (i !== 2) {
          expect(await f.invoke(prefSave, saveRequest)).toEqual(denied);
          expect(await f.invoke(ackChannel, challenge)).toEqual(denied);
          expect(ackSettled).toBe(false);
        }
      }
      if (i !== 2) { expect(f.show).not.toHaveBeenCalled(); expect(f.receipts).toEqual([]); }
    }
    expect(await ack).toEqual({ ok: true, data: true });
    expect(await shell.windowReady).toBe(true);
    expect(readyOrder).toEqual(['windowReady:true', 'ack:true']);
    expect(f.show).toHaveBeenCalledExactlyOnceWith(f.owner);
    expect(f.receipts).toEqual([{ runId: f.run.id, bootId: challenge.bootId, epoch: 1,
      synthetic: true, disposition: 'candidate', phase: 'startup', startupPredicatesObserved: true }]);
    expect(await f.invoke(ackChannel, challenge)).toEqual(denied);
    expect(await f.invoke('projects:list')).toMatchObject({ ok: true });
    const close = shell.close();
    expect(shell.close()).toBe(close);
    await close;
    expect(f.receipts[1]).toEqual({ runId: f.run.id, bootId: challenge.bootId, epoch: 1, synthetic: true,
      disposition: 'candidate', phase: 'shutdown', startupCompleted: true, cleanupPredicatesObserved: true });
    expect(f.handlers.size).toBe(0);
  });

  it('commits all five inert Settings values once and restarts from exact bytes only after healthy drain', async () => {
    const f = bootFixture(), shell = f.startBoot();
    const { challenge } = await f.complete();
    const staleSave = f.handlers.get(prefSave)!, staleAck = f.handlers.get(ackChannel)!;
    expect(await f.invoke(prefSave, saveRequest)).toEqual({ ok: true, data: { revision: 1, preferences: prefs } });
    const bytes = Buffer.from(encodeTrackPPreferences(f.binding, 1, prefs));
    expect(fs.readFileSync(f.preferenceFile)).toEqual(bytes);
    expect(fs.existsSync(f.preferenceFile + '.tmp')).toBe(false);
    await shell.close();
    const restarted = bootFixture({ restart: true }), second = restarted.startBoot();
    const proof = await restarted.complete();
    expect(proof.challenge.bootId).not.toBe(challenge.bootId);
    expect(proof.prefs).toEqual({ ok: true, data: { revision: 1, preferences: prefs } });
    expect(await staleSave(f.event, saveRequest)).toEqual(denied);
    expect(await staleAck(f.event, challenge)).toEqual(denied);
    expect(shell.invalidate(f.owner, f.contents)).toBe(true);
    expect(await restarted.invoke(prefGet)).toEqual({ ok: true, data: { revision: 1, preferences: prefs } });
    expect(fs.readFileSync(f.preferenceFile)).toEqual(bytes);
    expect(fs.readdirSync(restarted.run.evidence)).toEqual([]);
    expect(Object.values((await second.ready).config.capabilities)).toEqual(Array(16).fill(false));
    await second.close();
  });

  it('never resurrects an unprobed preboot no-preference handler or projection after clean release', async () => {
    const f = bootFixture();
    const oldState = createTrackPConnectedState(f.run);
    const oldHandlers = new Map<string, TrackPConnectedIpcHandler>();
    const oldOptions = {
      ipc: { handle: (channel: string, handler: TrackPConnectedIpcHandler) => { oldHandlers.set(channel, handler); },
        removeHandler: (channel: string) => { oldHandlers.delete(channel); } },
      getOwner: () => f.owner, rendererIndex: f.options.rendererIndex, state: oldState, isAdmitting: () => true
    };
    const old = registerTrackPConnectedReadOnlyIpc(oldOptions);
    const stale = oldHandlers.get('state:get')!;
    try {
      expect(await stale(f.event)).toEqual({ ok: true, data: oldState });
      const shell = f.startBoot();
      await f.complete();
      // Do not probe the old registration during the reservation: denial
      // must not depend on a stale sender having already attempted access.
      await shell.close();
      expect(await stale(f.event)).toEqual(denied);
      expect(() => registerTrackPConnectedReadOnlyIpc(oldOptions)).toThrow();
      const fresh = bootFixture({ restart: true });
      const restarted = fresh.startBoot();
      await fresh.complete();
      expect(await stale(f.event)).toEqual(denied);
      expect(() => registerTrackPConnectedReadOnlyIpc(oldOptions)).toThrow();
      await restarted.close();
    } finally { old.closeAdmission(); await old.drain(); }
  });

  it.each(['session', 'frame', 'epoch', 'url', 'duplicate'] as const)(
    'does not adopt an owned document with %s drift', async kind => {
      const f = bootFixture(), shell = f.startBoot();
      await shell.ready;
      expect(shell.navigationStarted(f.navigation())).toBe(true);
      expect(shell.documentCommitted({ ...f.observation(), owner: {}, contents: {} })).toBe(false);
      if (kind === 'duplicate') expect(shell.documentCommitted(f.observation())).toBe(true);
      const observation = f.observation();
      if (kind === 'session') f.contents.session = {};
      if (kind === 'frame') f.contents.mainFrame = { url: observation.indexUrl };
      if (kind === 'epoch') observation.epoch = 2;
      if (kind === 'url') observation.indexUrl += '#alias';
      expect(shell.documentCommitted(observation)).toBe(false);
      await expect(shell.close()).rejects.toThrow();
      expect(await shell.windowReady).toBe(false);
      expect(f.show).not.toHaveBeenCalled();
      expect(f.receipts).toEqual([]);
      heldRoot(f);
    }
  );

  it.each(['whenReady', 'modules', 'load'] as const)('holds on rejected %s without false readiness', async kind => {
    const f = bootFixture();
    if (kind === 'whenReady') f.whenReady.mockRejectedValueOnce(new Error('private detail'));
    if (kind === 'modules') f.load.mockRejectedValueOnce(new Error('private detail'));
    if (kind === 'load') f.loadWindow.mockRejectedValueOnce(new Error('private detail'));
    const shell = f.startBoot();
    expect(await shell.windowReady).toBe(false);
    await expect(shell.close()).rejects.toThrow();
    expect(f.show).not.toHaveBeenCalled();
    expect(f.receipts).toEqual([]);
    expect(f.ipc.handle).not.toHaveBeenCalled();
    heldRoot(f);
  });

  it('does not acknowledge a hung load even after the modeled load event, paint and renderer ACK', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const f = bootFixture(), pending = defer<void>();
    f.loadWindow.mockImplementation(() => pending.promise);
    const shell = f.startBoot();
    await f.document();
    const { challenge } = await f.initial();
    expect(shell.loadCompleted(f.observation())).toBe(true);
    expect(shell.paintObserved(f.observation())).toBe(true);
    const ack = f.invoke(ackChannel, challenge);
    let settled = false; void ack.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(f.show).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(TRACK_P_FOUNDATION_STARTUP_MS);
    expect(await ack).toEqual(denied);
    expect(await shell.windowReady).toBe(false);
    const close = shell.close();
    await vi.advanceTimersByTimeAsync(TRACK_P_FOUNDATION_DRAIN_MS);
    await expect(close).rejects.toThrow(code('SHUTDOWN_TIMEOUT'));
    pending.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.show).not.toHaveBeenCalled();
    expect(f.receipts).toEqual([]);
    heldRoot(f);
  });

  it('bounds a hung pre-document whenReady, without late load/registration or root release', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const f = bootFixture(), pending = defer<void>();
    f.whenReady.mockImplementation(() => pending.promise);
    const shell = f.startBoot();
    await vi.advanceTimersByTimeAsync(TRACK_P_FOUNDATION_STARTUP_MS);
    expect(await shell.windowReady).toBe(false);
    await expect(shell.ready).rejects.toThrow();
    const close = shell.close();
    await vi.advanceTimersByTimeAsync(TRACK_P_FOUNDATION_DRAIN_MS);
    await expect(close).rejects.toThrow(code('SHUTDOWN_TIMEOUT'));
    pending.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(f.load).not.toHaveBeenCalled();
    expect(f.loadWindow).not.toHaveBeenCalled();
    expect(f.ipc.handle).not.toHaveBeenCalled();
    heldRoot(f);
  });

  it('settles an accepted ACK on timeout without waiting circularly for its own drain', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const f = bootFixture(), shell = f.startBoot();
    await f.document();
    const { challenge } = await f.initial();
    expect(shell.loadCompleted(f.observation())).toBe(true);
    const ack = f.invoke(ackChannel, challenge);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(TRACK_P_FOUNDATION_STARTUP_MS);
    expect(await ack).toEqual(denied);
    expect(await shell.windowReady).toBe(false);
    await expect(shell.close()).rejects.toThrow(code('SHUTDOWN_FAILED'));
    expect(shell.paintObserved(f.observation())).toBe(false);
    expect(f.show).not.toHaveBeenCalled();
    heldRoot(f);
  });

  it('revokes before cleanup on an owned invalidation during registration', async () => {
    const f = bootFixture(), shell = f.startBoot();
    await shell.ready;
    expect(shell.navigationStarted(f.navigation())).toBe(true);
    const original = f.ipc.handle.getMockImplementation()!;
    f.ipc.handle.mockImplementation((channel, handler) => {
      original(channel, handler);
      if (channel === 'state:get') expect(shell.invalidate(f.owner, f.contents)).toBe(true);
    });
    expect(shell.documentCommitted(f.observation())).toBe(false);
    await expect(shell.close()).rejects.toThrow();
    expect(await shell.windowReady).toBe(false);
    expect(f.handlers.size).toBe(0);
    expect(f.ipc.handle).toHaveBeenCalledTimes(1);
    heldRoot(f);
  });

  it.each(['CWD', 'TEMP', 'session'] as const)('stops registration immediately on %s drift', async kind => {
    const f = bootFixture(), shell = f.startBoot();
    await shell.ready;
    expect(shell.navigationStarted(f.navigation())).toBe(true);
    const handle = f.ipc.handle.getMockImplementation()!;
    f.ipc.handle.mockImplementation((channel, handler) => {
      handle(channel, handler);
      if (kind === 'CWD') f.setCwd(dir);
      if (kind === 'TEMP') f.env.TEMP = dir;
      if (kind === 'session') f.contents.session = {};
    });
    expect(shell.documentCommitted(f.observation())).toBe(false);
    await expect(shell.close()).rejects.toThrow();
    expect(f.ipc.handle).toHaveBeenCalledTimes(1);
    expect(f.handlers.size).toBe(0);
    expect(await shell.windowReady).toBe(false);
    heldRoot(f);
  });

  it('does not invoke the next owner adapter after a notified invalidation', async () => {
    const f = bootFixture(), shell = f.startBoot();
    await shell.ready;
    f.contents.isDestroyed.mockClear();
    f.owner.isDestroyed.mockImplementationOnce(() => {
      shell.invalidate(f.owner, f.contents);
      return false;
    });
    expect(shell.navigationStarted(f.navigation())).toBe(false);
    expect(f.contents.isDestroyed).not.toHaveBeenCalled();
    await expect(shell.close()).rejects.toThrow();
    heldRoot(f);
  });

  it.each(['remove-CWD', 'destroy-TEMP', 'receipt-TMPDIR'] as const)(
    'retains HOLD for prepared environment drift during %s cleanup', async kind => {
      const f = bootFixture(), shell = f.startBoot();
      await f.complete();
      if (kind === 'remove-CWD') {
        const remove = f.ipc.removeHandler.getMockImplementation()!;
        f.ipc.removeHandler.mockImplementationOnce(channel => { remove(channel); f.setCwd(dir); });
      }
      if (kind === 'destroy-TEMP') {
        const destroy = f.destroy.getMockImplementation()!;
        f.destroy.mockImplementationOnce(owner => { f.env.TEMP = dir; return destroy(owner); });
      }
      if (kind === 'receipt-TMPDIR') f.writeReceipt.mockImplementationOnce(receipt => {
        f.receipts.push(receipt); f.env.TMPDIR = dir; return true;
      });
      await expect(shell.close()).rejects.toThrow();
      heldRoot(f);
    });

  it.each(['CWD', 'TEMP'] as const)(
    'retains HOLD on %s drift during the final private closed-context path proof', async kind => {
      const f = bootFixture(), shell = f.startBoot();
      await f.complete();
      let injected = false;
      const getPath = f.app.getPath.getMockImplementation()!;
      f.writeReceipt.mockImplementationOnce(receipt => {
        f.receipts.push(receipt);
        // The runtime has not yet entered final finish. The next app-path
        // observation belongs to the private second closed-context proof.
        f.app.getPath.mockImplementationOnce(name => {
          injected = true;
          if (kind === 'CWD') f.setCwd(dir);
          else f.env.TEMP = dir;
          return getPath(name);
        });
        return true;
      });
      const outcome = await shell.close().then(() => 'closed', () => 'hold');
      expect(injected).toBe(true);
      expect(outcome).toBe('hold');
      heldRoot(f);
    });

  it.each(['TMP', 'TMPDIR', 'extra environment key'] as const)(
    'retains HOLD on %s drift during the final private closed-context path proof', async kind => {
      const f = bootFixture(), shell = f.startBoot();
      await f.complete();
      const getPath = f.app.getPath.getMockImplementation()!;
      let injected = false;
      f.writeReceipt.mockImplementationOnce(receipt => {
        f.receipts.push(receipt);
        f.app.getPath.mockImplementationOnce(name => {
          injected = true;
          if (kind === 'extra environment key') f.env.EXTRA_FIXTURE_KEY = 'drift';
          else f.env[kind] = dir;
          return getPath(name);
        });
        return true;
      });
      await expect(shell.close()).rejects.toThrow();
      expect(injected).toBe(true);
      heldRoot(f);
    });

  it('does not repin a changed initial environment between reservation and preparation', async () => {
    const f = bootFixture();
    const readEnv = f.environment.readEnv.getMockImplementation()!;
    let first = true;
    f.environment.readEnv.mockImplementation(() => {
      const snapshot = readEnv();
      if (first) {
        first = false;
        f.env.EXTRA_FIXTURE_KEY = 'drift-after-initial-observation';
      }
      return snapshot;
    });
    const shell = f.startBoot();
    expect(await shell.windowReady).toBe(false);
    await expect(shell.close()).rejects.toThrow();
    expect(f.environment.setCwd).not.toHaveBeenCalled();
    expect(f.environment.setTemp).not.toHaveBeenCalled();
    expect(f.ipc.handle).not.toHaveBeenCalled();
    heldRoot(f);
  });

  it('retains the captured read methods even if the input adapter object is later replaced', async () => {
    const f = bootFixture(), shell = f.startBoot();
    const replacementEnv = vi.fn(() => ({ ...f.env, EXTRA_FIXTURE_KEY: 'forged' }));
    const replacementCwd = vi.fn(() => dir);
    // Replace the original public adapter's properties; the runtime and
    // reservation must both retain the original exact captured functions.
    Object.assign(f.environment, { readEnv: replacementEnv, readCwd: replacementCwd });
    await f.complete();
    await shell.close();
    expect(replacementEnv).not.toHaveBeenCalled();
    expect(replacementCwd).not.toHaveBeenCalled();
    const fresh = bootFixture({ restart: true }), restarted = fresh.startBoot();
    await fresh.complete();
    await restarted.close();
  });

  it('uses the same receiver-free observations at reservation, runtime and final closed proof', async () => {
    const f = bootFixture();
    const originalEnv = f.environment.readEnv.getMockImplementation()!;
    const originalCwd = f.environment.readCwd.getMockImplementation()!;
    const receivers: unknown[] = [];
    f.environment.readEnv.mockImplementation(function (this: unknown) {
      receivers.push(this); return originalEnv();
    });
    f.environment.readCwd.mockImplementation(function (this: unknown) {
      receivers.push(this); return originalCwd();
    });
    const shell = f.startBoot();
    await f.complete();
    await shell.close();
    expect(receivers.length).toBeGreaterThan(2);
    expect(receivers.every(receiver => receiver === undefined)).toBe(true);
  });

  it('includes synchronous reservation observation in the outer startup deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const f = bootFixture(), pending = defer<void>();
    const originalEnv = f.environment.readEnv.getMockImplementation()!;
    f.environment.readEnv.mockImplementationOnce(() => {
      vi.advanceTimersByTime(1000);
      return originalEnv();
    });
    f.whenReady.mockImplementation(() => pending.promise);
    const shell = f.startBoot();
    await vi.advanceTimersByTimeAsync(TRACK_P_FOUNDATION_STARTUP_MS - 1000);
    expect(await shell.windowReady).toBe(false);
    await expect(shell.ready).rejects.toThrow();
    const close = shell.close();
    await vi.advanceTimersByTimeAsync(TRACK_P_FOUNDATION_DRAIN_MS);
    await expect(close).rejects.toThrow(code('SHUTDOWN_TIMEOUT'));
    pending.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.loadWindow).not.toHaveBeenCalled();
    expect(f.ipc.handle).not.toHaveBeenCalled();
    heldRoot(f);
  });

  it.each(['outer', 'reservation'] as const)('does not release an unattached root on a nonfinite %s preflight clock', phase => {
    const f = bootFixture();
    const clock = vi.spyOn(performance, 'now');
    if (phase === 'outer') clock.mockReturnValueOnce(NaN);
    else clock.mockReturnValueOnce(1000).mockReturnValueOnce(NaN);
    try {
      expect(() => f.startBoot()).toThrow(code('STARTUP_REFUSED'));
      expect(f.environment.readEnv).not.toHaveBeenCalled();
      expect(f.environment.setCwd).not.toHaveBeenCalled();
      expect(f.ipc.handle).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); }
    expect(f.store.read()).toEqual({ revision: 0, preferences: defaultTrackPPreferenceValues() });
    expect(() => preferenceFixture({ restart: true })).toThrow('TRACK_P_CONNECTED_REFUSED');
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
  });

  it('holds an already prepared reservation when the outer deadline expires before lifecycle creation', () => {
    const f = bootFixture();
    let now = 1000, first = true;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => {
      if (first) { first = false; return 0; }
      return now;
    });
    const originalEnv = f.environment.readEnv.getMockImplementation()!;
    f.environment.readEnv.mockImplementationOnce(() => {
      now = TRACK_P_FOUNDATION_STARTUP_MS;
      return originalEnv();
    });
    try {
      expect(() => f.startBoot()).toThrow(code('STARTUP_REFUSED'));
      expect(f.environment.readEnv).toHaveBeenCalledTimes(1);
      expect(f.environment.setCwd).not.toHaveBeenCalled();
      expect(f.ipc.handle).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); }
    heldRoot(f);
  });

  it('retains HOLD when explicit close precedes the ready-confirmed IPC acknowledgement', async () => {
    const f = bootFixture(), shell = f.startBoot();
    await f.document();
    const { challenge } = await f.initial();
    shell.loadCompleted(f.observation());
    const ack = f.invoke(ackChannel, challenge);
    await Promise.resolve();
    const close = shell.close();
    expect(await ack).toEqual(denied);
    expect(await shell.windowReady).toBe(false);
    await expect(close).rejects.toThrow();
    heldRoot(f);
  });

  it('stops the graceful owner proof immediately after direct store revocation', async () => {
    const f = bootFixture(), shell = f.startBoot();
    await f.complete();
    f.contents.isDestroyed.mockClear();
    let invoked = false;
    f.owner.isDestroyed.mockImplementationOnce(() => {
      invoked = true;
      f.store.close();
      return false;
    });
    await expect(shell.close()).rejects.toThrow(code('SHUTDOWN_FAILED'));
    expect(invoked).toBe(true);
    expect(f.contents.isDestroyed).not.toHaveBeenCalled();
    heldRoot(f);
  });

  it('never invokes destroy beyond the earlier outer close deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const f = bootFixture(), shell = f.startBoot();
    await f.complete();
    const originalGetPath = f.app.getPath.getMockImplementation()!;
    let advanced = false;
    f.app.getPath.mockImplementationOnce(name => {
      advanced = true;
      // Move the genuine RI-1 close's own deadline beyond the runtime's.
      vi.advanceTimersByTime(20);
      return originalGetPath(name);
    });
    const close = shell.close();
    expect(advanced).toBe(true);
    // Withhold asynchronous drain continuations until the earlier runtime
    // timer has fired, but before the later RI-1 deadline has elapsed.
    vi.advanceTimersByTime(TRACK_P_FOUNDATION_DRAIN_MS - 15);
    await expect(close).rejects.toThrow(code('SHUTDOWN_TIMEOUT'));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.destroy).not.toHaveBeenCalled();
    expect(f.receipts.filter(r => r.phase === 'shutdown')).toEqual([]);
    heldRoot(f);
  });

  it.each(['show', 'startupReceipt', 'shutdownReceipt', 'remove', 'destroy', 'changedPin'] as const)(
    'retains sticky HOLD on %s uncertainty', async kind => {
      const f = bootFixture(), shell = f.startBoot();
      if (kind === 'show') f.show.mockImplementationOnce(() => { shell.invalidate(f.owner, f.contents); return true; });
      if (kind === 'startupReceipt') f.writeReceipt.mockImplementationOnce(receipt => { f.receipts.push(receipt); return false; });
      if (kind === 'show' || kind === 'startupReceipt') {
        await f.document();
        const { challenge } = await f.initial();
        shell.loadCompleted(f.observation()); shell.paintObserved(f.observation());
        expect(await f.invoke(ackChannel, challenge)).toEqual(denied);
        expect(await shell.windowReady).toBe(false);
      } else {
        await f.complete();
        if (kind === 'shutdownReceipt') f.writeReceipt.mockImplementationOnce(receipt => { f.receipts.push(receipt); return false; });
        if (kind === 'remove') f.ipc.removeHandler.mockImplementationOnce(() => { throw new Error('fixture remove uncertainty'); });
        if (kind === 'destroy') f.destroy.mockImplementationOnce(() => { throw new Error('fixture destroy uncertainty'); });
        if (kind === 'changedPin') {
          const remove = f.ipc.removeHandler.getMockImplementation()!;
          f.ipc.removeHandler.mockImplementationOnce(channel => {
            fs.writeFileSync(f.preferenceFile, encodeTrackPPreferences(f.binding, 7, prefs));
            remove(channel);
          });
        }
      }
      await expect(shell.close()).rejects.toThrow();
      heldRoot(f);
      expect(fs.existsSync(f.preferenceFile + '.tmp')).toBe(false);
    }
  );

  it('requires an exact windowClosed event within the shared drain deadline, not a resolved destroy', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const f = bootFixture(), shell = f.startBoot();
    await f.complete();
    f.destroy.mockImplementationOnce(() => undefined);
    const close = shell.close();
    expect(shell.windowClosed({}, {})).toBe(false);
    await vi.advanceTimersByTimeAsync(TRACK_P_FOUNDATION_DRAIN_MS);
    await expect(close).rejects.toThrow(code('SHUTDOWN_TIMEOUT'));
    shell.windowClosed(f.owner, f.contents);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.receipts.filter(r => r.phase === 'shutdown')).toEqual([]);
    heldRoot(f);
  });
});

