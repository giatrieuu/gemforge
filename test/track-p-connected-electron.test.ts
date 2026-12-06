import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import { admitTrackPConnectedPreferences, assertTrackPPreferenceStore, type TrackPConnectedAppPaths,
  type TrackPPreferenceStore } from '../src/main/track-p-connected-admission.js';
import { registerTrackPConnectedReadOnlyIpc } from '../src/main/track-p-connected-ipc.js';
import { createTrackPConnectedState } from '../src/main/track-p-connected-state.js';
import { TRACK_P_CONNECTED_BUILD, TRACK_P_CONNECTED_LANE } from '../src/main/track-p-connected-policy.js';
import { decodeTrackPPreferences, defaultTrackPPreferenceValues, encodeTrackPPreferences } from '../src/main/track-p-connected-preferences.js';
import { getTrackPNativeFixturePolicy, trackPNativeDescriptorName, trackPNativeReceiptName } from '../src/main/track-p-connected-native-layout.js';
import { encodeTrackPNativeBootDescriptor, type TrackPNativeBootDescriptor, type TrackPNativeRole,
  type TrackPNativeVariant } from '../src/main/track-p-connected-native-manifest.js';
import { createTrackPNativeTempReceiptSink, decodeTrackPNativeReceipt, type TrackPNativeReceiptPublication } from '../src/main/track-p-connected-native-receipts.js';
import { parseTrackPBootChallenge } from '../src/shared/track-p-connected-ui.js';
import { createTrackPElectronIpcBridge, startTrackPElectronBootAdapter, startTrackPElectronDiscoveryAdapter, startTrackPElectronDiscoveryFromObservationsFixture,
  TRACK_P_CONNECTED_RENDERER_CSP, type TrackPElectronModuleSurface, type TrackPElectronBootHandle,
  type TrackPElectronDiscoveryHandle, type TrackPElectronReceiptContext } from '../src/main/track-p-connected-electron.js';

const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const bootId = '22222222-2222-4222-8222-222222222222';
const pathNames = ['userData', 'sessionData', 'logs', 'crashDumps', 'temp'] as const;
const denied = { ok: false, error: 'TRACK_P_CONNECTED_IPC_REFUSED' };
const prefs = { theme: 'light', appearance: { fontSize: 18 }, dualBrainVerify: true,
  geminiWorkerFirst: true, geminiContextMode: true } as const;
const ack = 'trackP:paintReady', get = 'trackP:preferencesGet', save = 'trackP:preferencesSave';
type MockHandler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
type Handle = TrackPElectronDiscoveryHandle | TrackPElectronBootHandle;
let dir: string, root: string, resources: string, executable: string, localAppData: string;
const handles: Handle[] = [];
const stores: TrackPPreferenceStore[] = [];
const digest = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
function defer<T>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
async function flush(n = 40) { for (let i = 0; i < n; i++) await Promise.resolve(); }
function ev() { return { preventDefault: vi.fn() }; }

beforeEach(async () => {
  dir = fs.realpathSync.native(await makeTempDir('gf-track-p-electron-'));
  const base = path.join(dir, 'outputs', 'gf-g2-20261130');
  const candidate = path.join(base, 'candidate-pragmatic-v1', 'win-unpacked');
  resources = path.join(candidate, 'resources');
  executable = path.join(candidate, 'GemForge.exe');
  root = path.join(base, 'native-pragmatic-runs-v1', id);
  localAppData = path.join(dir, 'SyntheticLocalAppData');
  fs.mkdirSync(resources, { recursive: true });
  fs.mkdirSync(localAppData);
  fs.mkdirSync(path.join(root, 'runtime'), { recursive: true });
  for (const key of pathNames) fs.mkdirSync(path.join(root, 'runtime', key));
  fs.mkdirSync(path.join(root, 'synthetic-project'));
  fs.mkdirSync(path.join(root, 'evidence'));
  fs.writeFileSync(executable, 'fixture EXE');
  fs.writeFileSync(path.join(resources, 'app.asar'), 'fixture ASAR');
  fs.writeFileSync(path.join(root, 'track-p-run.json'), JSON.stringify({
    schema: 1, build: TRACK_P_CONNECTED_BUILD, mode: 'connected', runId: id, root, createdAt: 12345
  }));
});
afterEach(async () => {
  const closings = handles.splice(0).map(h => h.close());
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(5000);
  await Promise.allSettled(closings);
  for (const store of stores.splice(0)) { try { store.close(); } catch {} }
  vi.useRealTimers(); vi.restoreAllMocks();
  await removeTempDir(dir);
});

function mockElectron() {
  const calls: string[] = [];
  function emitter(label: string) {
    const e = new EventEmitter(), on = e.on.bind(e), off = e.off.bind(e);
    return Object.assign(e, {
      on: vi.fn((event: string, listener: (...args: any[]) => void) => { calls.push(label + '.on:' + event); return on(event, listener); }),
      off: vi.fn((event: string, listener: (...args: any[]) => void) => { calls.push(label + '.off:' + event); return off(event, listener); })
    });
  }
  const paths = new Map<string, string>();
  let appReady = false;
  const app = Object.assign(emitter('app'), {
    whenReady: vi.fn(async () => { calls.push('app.whenReady'); appReady = true; }),
    isReady: vi.fn(() => appReady),
    setName: vi.fn(), setPath: vi.fn((key: string, value: string) => { paths.set(key, value); }),
    getPath: vi.fn((key: string) => paths.get(key)!),
    requestSingleInstanceLock: vi.fn(() => true)
  });
  const fences = new Map<string, (...args: any[]) => any>();
  const fence = (name: string) => vi.fn((handler: (...args: any[]) => any) => {
    calls.push('session.' + name); expect(typeof handler).toBe('function'); fences.set(name, handler);
  });
  const session = Object.assign(emitter('session'), {
    isPersistent: vi.fn(() => false), getStoragePath: vi.fn<() => string | null>(() => null),
    webRequest: { onBeforeRequest: fence('beforeRequest'), onHeadersReceived: fence('headersReceived') },
    setPermissionRequestHandler: fence('permissionRequest'), setPermissionCheckHandler: fence('permissionCheck'),
    setDevicePermissionHandler: fence('devicePermission'), setDisplayMediaRequestHandler: fence('displayMedia'),
    setBluetoothPairingHandler: fence('bluetoothPairing'), setCertificateVerifyProc: fence('certificate'),
    setProxy: vi.fn(async (_config: unknown) => { calls.push('session.setProxy'); }),
    closeAllConnections: vi.fn(async () => { calls.push('session.closeAllConnections'); }),
    clearStorageData: vi.fn(async () => { calls.push('session.clearStorageData'); })
  });
  const sessionModule = { fromPartition: vi.fn((_partition: string, _opts: unknown) => { calls.push('session.fromPartition'); return session; }),
    defaultSession: {} as unknown };
  const ipcTarget = () => {
    const handlers = new Map<string, MockHandler>();
    return {
      handlers,
      handle: vi.fn((channel: string, listener: MockHandler) => {
        calls.push('ipc.handle:' + channel);
        if (handlers.has(channel)) throw Error('duplicate');
        handlers.set(channel, listener);
      }),
      removeHandler: vi.fn((channel: string) => { calls.push('ipc.remove:' + channel); handlers.delete(channel); })
    };
  };
  const ipcMain = ipcTarget(), contentsIpc = ipcTarget();
  const rendererIndex = path.join(resources, 'renderer', 'index.html');
  const url = pathToFileURL(rendererIndex).href;
  const frame = { url, parent: null, top: undefined as unknown, detached: false,
    frames: [] as unknown[], processId: 41, routingId: 43, isDestroyed: vi.fn(() => false) };
  frame.top = frame;
  let destroyed = false;
  const contents = Object.assign(emitter('contents'), {
    id: 55, session: session as unknown, mainFrame: frame, ipc: contentsIpc,
    isDestroyed: vi.fn(() => destroyed), setWindowOpenHandler: fence('windowOpen')
  });
  let window: ReturnType<typeof makeWindow> | undefined;
  const constructor = vi.fn();
  function makeWindow() {
    const w = Object.assign(emitter('window'), {
      webContents: contents, isDestroyed: vi.fn(() => destroyed),
      removeMenu: vi.fn(() => { calls.push('window.removeMenu'); }),
      loadFile: vi.fn(async (_file: string) => { calls.push('window.loadFile'); }),
      show: vi.fn(() => { calls.push('window.show'); }),
      destroy: vi.fn(() => {
        calls.push('window.destroy');
        destroyed = true;
        contents.emit('destroyed');
        w.emit('closed');
      })
    });
    return w;
  }
  const pendingWindow = makeWindow();
  function BrowserWindow(options: unknown) {
    constructor(options); calls.push('BrowserWindow');
    window = pendingWindow;
    app.emit('web-contents-created', ev(), contents);
    return window;
  }
  const electron = { app, session: sessionModule, BrowserWindow, ipcMain } as unknown as TrackPElectronModuleSurface;
  const windowInput = { rendererRoot: path.dirname(rendererIndex), rendererIndex, preload: path.join(resources, 'preload', 'index.js'),
    assets: [{ relativePath: 'assets/main.js', resourceType: 'script' as const },
      { relativePath: 'assets/style.css', resourceType: 'stylesheet' as const },
      { relativePath: 'assets/logo.png', resourceType: 'image' as const },
      { relativePath: 'assets/font.woff2', resourceType: 'font' as const }] };
  const emitNavigation = () => {
    contents.emit('frame-created', ev(), { frame });
    contents.emit('did-start-navigation', { ...ev(), url, frame, isSameDocument: false, isMainFrame: true });
    contents.emit('did-frame-navigate', ev(), url, 200, 'OK', true, frame.processId, frame.routingId);
  };
  const load = () => contents.emit('did-finish-load');
  const paint = () => pendingWindow.emit('ready-to-show');
  const rawEvent = Object.assign(Object.create({ get senderFrame() { return frame; } }),
    { sender: contents, type: 'frame', frameId: frame.routingId, processId: frame.processId });
  const invoke = (channel: string, ...args: unknown[]) => (ipcMain.handlers.get(channel) ?? contentsIpc.handlers.get(channel))!(rawEvent, ...args);
  const request = (patch: Record<string, unknown> = {}, headers = false) => {
    const cb = vi.fn();
    fences.get(headers ? 'headersReceived' : 'beforeRequest')!({
      id: 1, webContents: contents, webContentsId: contents.id, frame,
      resourceType: 'mainFrame', url, method: 'GET', ...patch
    }, cb);
    expect(cb).toHaveBeenCalledTimes(1);
    return cb.mock.calls[0]![0];
  };
  return { electron, app, session, sessionModule, fences, contents, frame, pendingWindow, constructor, calls,
    ipcMain, contentsIpc, windowInput, url, emitNavigation, load, paint, rawEvent, invoke, request };
}
function receiptFixture(variant: 'discovery' | 'runtime', role: 'primary' | 'restart' = 'primary') {
  const policy = getTrackPNativeFixturePolicy(variant);
  const paths = { ...Object.fromEntries(pathNames.map(k => [k, path.join(root, 'runtime', k)])), localAppData };
  const pin = { schema: 1, build: TRACK_P_CONNECTED_BUILD, lane: TRACK_P_CONNECTED_LANE, variant,
    policyId: policy.id, policySha256: policy.digest, artifactManifestSha256: digest('fixture artifact manifest'),
    exeSha256: digest(fs.readFileSync(executable)), asarSha256: digest(fs.readFileSync(path.join(resources, 'app.asar'))),
    treeSha256: digest('fixture tree metadata'), fileCount: 2, totalBytes: fs.statSync(executable).size + fs.statSync(path.join(resources, 'app.asar')).size } as const;
  const receiptContext: TrackPElectronReceiptContext = { runId: id, role, pid: 4242, creationFileTime: '133800000001234567',
    artifactPin: pin, paths: paths as TrackPElectronReceiptContext['paths'], now: () => 1764547200000 };
  const published: TrackPNativeReceiptPublication[] = [];
  const publish = vi.fn((p: TrackPNativeReceiptPublication) => {
    expect(decodeTrackPNativeReceipt(p.bytes, p.receipt)).toEqual(p.receipt);
    expect(p.sha256).toBe(digest(p.bytes));
    published.push(p); return true;
  });
  return { receiptContext, published, publish, receiptSink: { publish } };
}
function discovery() {
  const f = mockElectron(), r = receiptFixture('discovery');
  const options = { electron: f.electron, bootId, window: f.windowInput, ...r };
  const base = { electron: options.electron, bootId, window: options.window, receiptContext: r.receiptContext, receiptSink: r.receiptSink };
  const start = (patch: Partial<Parameters<typeof startTrackPElectronDiscoveryAdapter>[0]> = {}) => {
    const h = startTrackPElectronDiscoveryAdapter({ ...base, ...patch }); handles.push(h); return h;
  };
  return { ...f, ...r, start, options: base };
}

/** RI-D3: observations are supplied fixture data, not process or disk proof.
 * The existing mock window and separate temp writer do the only effects. */
function boundDiscovery(role: TrackPNativeRole = 'primary', variant: TrackPNativeVariant = 'discovery') {
  const f = mockElectron(), r = receiptFixture(variant);
  const sequence = ({ primary: 1, secondary: 2, restart: 3 } as const)[role];
  const boots = [bootId, '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444'];
  const stageBase = path.dirname(path.dirname(root)), candidate = path.dirname(resources);
  const dBoot = boots[sequence - 1]!;
  const paths = { ...r.receiptContext.paths, stageBase, candidate, resources, executable,
    asar: path.join(resources, 'app.asar'), root, marker: path.join(root, 'track-p-run.json'),
    project: path.join(root, 'synthetic-project'), evidence: path.join(root, 'evidence'),
    localAppData: path.join(stageBase, 'track-p', 'runtime-integration', 'custody', id, 'localAppData') };
  const markerBytes = fs.readFileSync(paths.marker);
  const SystemRoot = 'S:\\Windows';
  const env = { SystemRoot, WINDIR: SystemRoot, SystemDrive: 'S:', OS: 'Windows_NT' as const,
    PROCESSOR_ARCHITECTURE: 'AMD64' as const, NUMBER_OF_PROCESSORS: '12',
    ComSpec: SystemRoot + '\\System32\\cmd.exe',
    PATH: [SystemRoot + '\\System32', SystemRoot, SystemRoot + '\\System32\\Wbem'].join(';'),
    LOCALAPPDATA: paths.localAppData, TEMP: paths.temp, TMP: paths.temp, TMPDIR: paths.temp };
  const preferences = variant === 'runtime' ? { revision: role === 'primary' ? 0 : 1, sha256: 'e'.repeat(64), bytes: 356 } : null;
  const d: TrackPNativeBootDescriptor = {
    schema: 1, artifactPin: r.receiptContext.artifactPin, runId: id, bootId: dBoot,
    role, sequence, priorBootIds: boots.slice(0, sequence - 1), pid: r.receiptContext.pid,
    creationFileTime: r.receiptContext.creationFileTime,
    marker: { createdAt: 12345, byteLength: markerBytes.length, sha256: digest(markerBytes) },
    preferences, paths, argv: ['--gf-track-p-root', root, '--gf-connected'], cwd: root, env,
    descriptorName: trackPNativeDescriptorName(role),
    startupReceiptName: role === 'secondary' ? null : trackPNativeReceiptName(dBoot, 'startup'),
    shutdownReceiptName: role === 'secondary' ? null : trackPNativeReceiptName(dBoot, 'shutdown'),
    previousExit: role === 'restart' ? { bootId, shutdownReceiptName: trackPNativeReceiptName(bootId, 'shutdown'),
      shutdownSha256: '1'.repeat(64), closedLayoutSha256: '2'.repeat(64), exitCode: 0, jobActive: 0, ambiguousEffect: false, preferences } : null
  };
  const observations = { descriptorBytes: encodeTrackPNativeBootDescriptor(d), descriptorName: d.descriptorName,
    pid: d.pid, platform: 'win32', arch: 'x64', packaged: true, execPath: executable, resourcesPath: resources,
    argv: [executable, ...d.argv], cwd: root, env: { ...env }, root, runId: id, markerPath: paths.marker, markerBytes };
  const evidenceDir = path.join(dir, 'evidence');
  fs.mkdirSync(evidenceDir);
  const fileSink = createTrackPNativeTempReceiptSink({ evidenceDir });
  const publish = vi.fn((p: TrackPNativeReceiptPublication) => fileSink.publish(p));
  const options = { electron: f.electron, window: f.windowInput, observations,
    receiptSink: { publish }, now: r.receiptContext.now };
  const start = (patch: Partial<Parameters<typeof startTrackPElectronDiscoveryFromObservationsFixture>[0]> = {}) => {
    const h = startTrackPElectronDiscoveryFromObservationsFixture({ ...options, ...patch }); handles.push(h); return h;
  };
  const files = () => fs.readdirSync(evidenceDir).sort();
  return { ...f, d, observations, evidenceDir, publish, fileSink, files, options, start };
}

function runtime(restart = false, scope: 'ipcMain' | 'webContents' = 'ipcMain') {
  const f = mockElectron(), r = receiptFixture('runtime', restart ? 'restart' : 'primary');
  const env: NodeJS.ProcessEnv = { LOCALAPPDATA: localAppData, TEMP: dir, TMP: dir, TMPDIR: dir };
  let cwd = dir;
  const binding = { runId: id, createdAt: 12345, markerSha256: digest(fs.readFileSync(path.join(root, 'track-p-run.json'))) };
  const preferenceFile = path.join(root, 'runtime', 'userData', 'track-p-preferences-v1.json');
  if (!restart) fs.writeFileSync(preferenceFile, encodeTrackPPreferences(binding, 0, defaultTrackPPreferenceValues()), { flag: 'wx' });
  const admitted = admitTrackPConnectedPreferences({ argv: ['--gf-track-p-root', root, '--gf-connected'],
    env, resources, executable, packaged: true, platform: 'win32' }, f.app satisfies TrackPConnectedAppPaths);
  if (admitted.kind !== 'primary') throw Error('fixture primary expected');
  const { run, store } = admitted; stores.push(store);
  const environment = {
    readEnv: vi.fn(() => ({ ...env })), readCwd: vi.fn(() => cwd),
    setCwd: vi.fn((value: string) => { cwd = value; }),
    setTemp: vi.fn((key: 'TEMP' | 'TMP' | 'TMPDIR', value: string) => { env[key] = value; })
  };
  const readPreferencePin = vi.fn(() => {
    const bytes = fs.readFileSync(preferenceFile);
    const snapshot = decodeTrackPPreferences(bytes, binding);
    return { revision: snapshot.revision, sha256: digest(bytes), bytes: bytes.length };
  });
  const options = { electron: f.electron, run, store, environment, window: f.windowInput,
    load: async () => ({ createState: createTrackPConnectedState, registerIpc: registerTrackPConnectedReadOnlyIpc }),
    receiptContext: r.receiptContext, receiptSink: r.receiptSink, readPreferencePin, ipcScope: scope };
  const start = (patch: Partial<Parameters<typeof startTrackPElectronBootAdapter>[0]> = {}) => {
    const h = startTrackPElectronBootAdapter({ ...options, ...patch }); handles.push(h); return h;
  };
  async function initial(h: TrackPElectronBootHandle) {
    await h.ready; await flush();
    f.emitNavigation();
    expect(await f.invoke('state:get')).toEqual({ ok: true, data: await h.ready });
    const got = await f.invoke(get) as { ok: boolean; data: unknown };
    expect(got.ok).toBe(true);
    const reply = await f.invoke('trackP:bootChallenge') as { ok: boolean; data: unknown };
    const challenge = parseTrackPBootChallenge(reply.data);
    expect(reply.ok).toBe(true); expect(challenge).not.toBeNull();
    return { challenge: challenge!, snapshot: got.data };
  }
  async function complete(h: TrackPElectronBootHandle) {
    const first = await initial(h);
    f.load(); f.paint();
    const reply = await f.invoke(ack, first.challenge);
    expect(reply).toEqual({ ok: true, data: true }); expect(await h.windowReady).toBe(true);
    return first;
  }
  return { ...f, ...r, run, store, environment, env, binding, preferenceFile, readPreferencePin, options, start, initial, complete,
    setCwd: (v: string) => { cwd = v; } };
}
const noClean = (published: TrackPNativeReceiptPublication[]) =>
  expect(published.some(p => p.receipt.kind === 'shutdown' && p.receipt.closeDisposition === 'closed')).toBe(false);
const appHooks = ['second-instance', 'before-quit', 'will-quit', 'window-all-closed', 'web-contents-created'];

describe('RI6 injected Electron-shaped adapter only', () => {
  it('projects an Electron-shaped invoke event to exactly two data keys and denies foreign channels/traps', async () => {
    const f = mockElectron();
    const gate = vi.fn(() => true);
    const bridge = createTrackPElectronIpcBridge(f.electron.ipcMain, gate);
    const listener = vi.fn(async event => ({ ok: true as const, data: event }));
    expect(Object.keys(bridge).sort()).toEqual(['handle', 'removeHandler']);
    expect(() => bridge.handle('foreign', listener)).toThrow();
    bridge.handle('state:get', listener);
    const retained = f.ipcMain.handlers.get('state:get')!;
    expect(await retained(f.rawEvent)).toEqual({ ok: true, data: { sender: f.contents, senderFrame: f.frame } });
    expect(Object.keys(listener.mock.calls[0]![0])).toEqual(['sender', 'senderFrame']);
    expect(Object.isFrozen(listener.mock.calls[0]![0])).toBe(true);
    const trap = vi.fn(() => { throw Error('fixture private'); });
    expect(await retained(new Proxy(f.rawEvent, { get: trap }))).toEqual(denied);
    expect(trap).not.toHaveBeenCalled();
    expect(await retained(Object.defineProperty({ sender: f.contents }, 'senderFrame', { get: trap }))).toEqual(denied);
    expect(listener).toHaveBeenCalledTimes(1);
    gate.mockReturnValue(false);
    expect(await retained(f.rawEvent)).toEqual(denied);
    gate.mockReturnValue(true);
    bridge.removeHandler('state:get');
    expect(await retained(f.rawEvent)).toEqual(denied);
    expect(() => bridge.removeHandler('foreign')).toThrow();
  });

  it('discovery installs exact fences before window/load, observes only, and publishes after cleanup', async () => {
    const f = discovery(), h = f.start();
    await flush();
    expect(h.partition).toBe('track-p-connected-' + bootId);
    expect(f.sessionModule.fromPartition).toHaveBeenCalledExactlyOnceWith(h.partition, { cache: false });
    expect(f.constructor).toHaveBeenCalledTimes(1);
    const opts = f.constructor.mock.calls[0]![0];
    expect(opts).toMatchObject({ show: false, paintWhenInitiallyHidden: true, webPreferences: {
      sandbox: true, contextIsolation: true, webSecurity: true, nodeIntegration: false, nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false, webviewTag: false, devTools: false, allowRunningInsecureContent: false,
      navigateOnDragDrop: false, plugins: false, safeDialogs: true, disableDialogs: true, spellcheck: false,
      enableWebSQL: false, experimentalFeatures: false, session: f.session, preload: f.windowInput.preload } });
    for (const name of ['beforeRequest','headersReceived','permissionRequest','permissionCheck','devicePermission',
      'displayMedia','bluetoothPairing','certificate','setProxy']) {
      expect(f.calls.indexOf('session.' + name)).toBeGreaterThan(-1);
      expect(f.calls.indexOf('session.' + name)).toBeLessThan(f.calls.indexOf('BrowserWindow'));
    }
    expect(f.calls.filter(s => s.startsWith('session.on:')).length).toBe(6);
    expect(f.calls.filter(s => s.startsWith('session.on:')).every(s => f.calls.indexOf(s) < f.calls.indexOf('BrowserWindow'))).toBe(true);
    expect(f.calls.filter(s => s.startsWith('contents.on:') || s.startsWith('window.on:'))
      .every(s => f.calls.indexOf(s) < f.calls.indexOf('window.loadFile'))).toBe(true);
    expect(f.pendingWindow.loadFile).toHaveBeenCalledExactlyOnceWith(f.windowInput.rendererIndex);
    f.app.emit('second-instance', ev());
    expect(f.constructor).toHaveBeenCalledTimes(1);
    f.emitNavigation(); f.paint(); expect(f.published).toHaveLength(0);
    f.load();
    expect(await h.observed).toBe(true);
    expect(f.published[0]!.receipt).toMatchObject({ kind: 'startup', variant: 'discovery', bootId,
      startupOutcome: 'observed', bootReadyAuthority: false, preferences: null });
    expect(f.pendingWindow.show).not.toHaveBeenCalled();
    expect(f.app.requestSingleInstanceLock).not.toHaveBeenCalled();
    expect(f.ipcMain.handle).not.toHaveBeenCalled(); expect(f.contentsIpc.handle).not.toHaveBeenCalled();
    const close = h.close(); expect(h.close()).toBe(close);
    expect(await close).toBe('closed');
    expect(f.published[1]!.receipt).toMatchObject({ kind: 'shutdown', closeDisposition: 'closed',
      ownedCleanupVerified: true, preferences: null });
    expect(f.pendingWindow.destroy).toHaveBeenCalledTimes(1);
    expect(f.session.closeAllConnections).toHaveBeenCalledTimes(1); expect(f.session.clearStorageData).toHaveBeenCalledTimes(1);
    expect(appHooks.every(name => f.app.listenerCount(name) === 0)).toBe(true);
    expect(f.session.off).not.toHaveBeenCalled();
    expect(f.request()).toEqual({ cancel: true });
    expect(f.fences.get('permissionCheck')!()).toBe(false);
  });

  it.each(['ipcMain', 'webContents'] as const)('uses genuine legacy boot/IPC/store through %s, actual pinned bytes and fresh restart', async scope => {
    const f = runtime(false, scope), h = f.start();
    const first = await f.initial(h);
    expect(first.snapshot).toEqual({ revision: 0, preferences: defaultTrackPPreferenceValues() });
    const initialPin = f.readPreferencePin();
    expect(f.published).toHaveLength(0);
    const order: string[] = [];
    void h.windowReady.then(v => order.push('ready:' + v));
    const answer = f.invoke(ack, first.challenge);
    void answer.then(v => order.push('ack:' + (v as { ok: boolean }).ok));
    await flush();
    expect(f.published).toHaveLength(0);
    expect(await f.invoke(save, { expectedRevision: 0, preferences: prefs })).toEqual(denied);
    f.paint(); f.load();
    expect(await answer).toEqual({ ok: true, data: true });
    expect(await h.windowReady).toBe(true);
    expect(order).toEqual(['ready:true', 'ack:true']);
    expect(f.pendingWindow.show).toHaveBeenCalledTimes(1);
    expect(f.published[0]!.receipt).toMatchObject({ kind: 'startup', bootId: first.challenge.bootId,
      variant: 'runtime', startupOutcome: 'ready', bootReadyAuthority: true, preferences: initialPin, paths: f.receiptContext.paths });
    expect(await f.invoke(save, { expectedRevision: 0, preferences: prefs })).toEqual({ ok: true, data: { revision: 1, preferences: prefs } });
    const bytes = Buffer.from(encodeTrackPPreferences(f.binding, 1, prefs));
    expect(fs.readFileSync(f.preferenceFile)).toEqual(bytes);
    const pin = f.readPreferencePin();
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    const retained = (scope === 'ipcMain' ? f.ipcMain : f.contentsIpc).handlers.get(save)!;
    const publish = f.publish.getMockImplementation()!;
    f.publish.mockImplementation(p => {
      if (p.receipt.kind === 'shutdown') {
        // Actual final admission proof has released the root, and every
        // mock cleanup predicate happened BEFORE terminal publication.
        expect(() => assertTrackPPreferenceStore(f.run, f.store)).toThrow();
        expect(f.pendingWindow.destroy).toHaveBeenCalledTimes(1);
        expect(f.session.clearStorageData).toHaveBeenCalledTimes(1);
        expect(appHooks.every(name => f.app.listenerCount(name) === 0)).toBe(true);
      }
      return publish(p);
    });
    expect(await h.close()).toBe('closed');
    expect(f.published[1]!.receipt).toMatchObject({ kind: 'shutdown', closeDisposition: 'closed',
      preferences: pin, ownedCleanupVerified: true });
    expect(f.ipcMain.handlers.size + f.contentsIpc.handlers.size).toBe(0);
    expect(await retained(f.rawEvent, { expectedRevision: 1, preferences: prefs })).toEqual(denied);
    expect(fs.readdirSync(f.run.evidence)).toEqual([]);
    const fresh = runtime(true, scope), restarted = fresh.start();
    const second = await fresh.complete(restarted);
    expect(second.challenge.bootId).not.toBe(first.challenge.bootId);
    expect(second.snapshot).toEqual({ revision: 1, preferences: prefs });
    expect(fs.readFileSync(f.preferenceFile)).toEqual(bytes);
    expect(await restarted.close()).toBe('closed');
  });

  it.each(['load-first', 'paint-first', 'ack-first'] as const)('waits for independent RI5 loadFile, load event, paint and ACK (%s)', async order => {
    const f = runtime(), loading = defer<void>();
    f.pendingWindow.loadFile.mockImplementation(() => loading.promise);
    const h = f.start(), { challenge } = await f.initial(h);
    let result: Promise<unknown> | undefined;
    if (order === 'load-first') { f.load(); result = f.invoke(ack, challenge); }
    if (order === 'paint-first') { f.paint(); result = f.invoke(ack, challenge); }
    if (order === 'ack-first') result = f.invoke(ack, challenge);
    await flush();
    expect(f.pendingWindow.show).not.toHaveBeenCalled(); expect(f.published).toHaveLength(0);
    if (order !== 'load-first') f.load();
    if (order !== 'paint-first') f.paint();
    await flush();
    expect(f.published).toHaveLength(0);
    loading.resolve();
    expect(await result).toEqual({ ok: true, data: true }); expect(await h.windowReady).toBe(true);
    expect(f.pendingWindow.show).toHaveBeenCalledTimes(1);
    expect(await h.close()).toBe('closed');
  });

  it.each(['CWD','TEMP'] as const)('never publishes terminal clean after final private %s proof rejects following shutdown candidate', async drift => {
    const f = runtime(), h = f.start();
    await f.complete(h);
    const bytes = fs.readFileSync(f.preferenceFile);
    const read = f.readPreferencePin.getMockImplementation()!, getPath = f.app.getPath.getMockImplementation()!;
    let injected = false;
    f.readPreferencePin.mockImplementationOnce(() => {
      const pin = read();
      f.app.getPath.mockImplementationOnce(name => {
        injected = true;
        if (drift === 'CWD') f.setCwd(dir); else f.env.TEMP = dir;
        return getPath(name);
      });
      return pin;
    });
    expect(await h.close()).toBe('hold');
    expect(injected).toBe(true);
    noClean(f.published);
    expect(fs.readFileSync(f.preferenceFile)).toEqual(bytes);
    expect(() => runtime(true)).toThrow();
  });

  it('returns HOLD on terminal sink failure after actual release, without retry or false held-root claim', async () => {
    const f = runtime(), h = f.start(); await f.complete(h);
    f.publish.mockImplementationOnce(p => { expect(p.receipt.kind).toBe('shutdown'); return false; });
    expect(await h.close()).toBe('hold');
    expect(f.publish).toHaveBeenCalledTimes(2);
    noClean(f.published);
    const fresh = runtime(true), restarted = fresh.start();
    await fresh.complete(restarted);
    expect(await restarted.close()).toBe('closed');
  });

  it('publishes the exact staged runtime shutdown without another clock callback after release', async () => {
    const f = runtime(), initial = 1764547200000;
    const now = vi.fn<() => number>().mockReturnValueOnce(initial).mockReturnValueOnce(initial + 1)
      .mockReturnValueOnce(initial + 2).mockReturnValueOnce(initial + 3)
      .mockImplementation(() => { throw Error('late observation'); });
    const h = f.start({ receiptContext: { ...f.receiptContext, now } });
    await f.complete(h);
    expect(await h.close()).toBe('closed');
    expect(now).toHaveBeenCalledTimes(4);
    expect(f.published[1]!.receipt).toMatchObject({ kind: 'shutdown', closeDisposition: 'closed',
      timestamps: { startedAt: initial, closingAt: initial + 2, emittedAt: initial + 3 } });
  });

  it('denies reentrant requests at startup publication before event getters or preference CAS', async () => {
    const f = runtime(), h = f.start(), { challenge } = await f.initial(h);
    const original = f.publish.getMockImplementation()!;
    const trap = vi.fn(() => { throw Error('unexpected descriptor read'); });
    const event = Object.defineProperty({}, 'sender', { get: trap });
    let nested: Promise<unknown>[] = [];
    const bytes = fs.readFileSync(f.preferenceFile);
    const payload = { expectedRevision: 0, preferences: prefs };
    f.publish.mockImplementationOnce(p => {
      expect(p.receipt.kind).toBe('startup');
      nested = [
        f.invoke(save, payload),
        f.ipcMain.handlers.get(save)!(event, payload),
        f.ipcMain.handlers.get('state:get')!(event),
        f.ipcMain.handlers.get('projects:list')!(event)
      ];
      return original(p);
    });
    f.load(); f.paint();
    expect(await f.invoke(ack, challenge)).toEqual({ ok: true, data: true });
    expect(await h.windowReady).toBe(true);
    expect(await Promise.all(nested)).toEqual(Array(4).fill(denied));
    expect(trap).not.toHaveBeenCalled();
    expect(fs.readFileSync(f.preferenceFile)).toEqual(bytes);
    expect(await f.invoke(save, payload)).toEqual({ ok: true, data: { revision: 1, preferences: prefs } });
    expect(fs.readFileSync(f.preferenceFile)).toEqual(Buffer.from(encodeTrackPPreferences(f.binding, 1, prefs)));
    expect(await h.close()).toBe('closed');
  });

  it.each(['runtime', 'discovery'] as const)('rejects reentrant invalidation from the final %s receipt clock before clean emission', async variant => {
    const f = variant === 'runtime' ? runtime() : discovery();
    const initial = 1764547200000;
    const now = vi.fn<() => number>().mockReturnValue(initial)
      .mockReturnValueOnce(initial).mockReturnValueOnce(initial + 1).mockReturnValueOnce(initial + 2)
      .mockImplementationOnce(() => { f.contents.emit('unresponsive'); return initial + 3; });
    if (variant === 'runtime') {
      const rf = f as ReturnType<typeof runtime>, h = rf.start({ receiptContext: { ...rf.receiptContext, now } });
      await rf.complete(h);
      expect(await h.close()).toBe('hold');
      expect(() => runtime(true)).toThrow();
    } else {
      const df = f as ReturnType<typeof discovery>, h = df.start({ receiptContext: { ...df.receiptContext, now } });
      await flush(); df.emitNavigation(); df.load(); df.paint(); expect(await h.observed).toBe(true);
      expect(await h.close()).toBe('hold');
    }
    noClean(f.published);
  });

  it('leaves exact original store custody intact on pretransfer startup failure and denies late startup', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout','clearTimeout','performance'] });
    const f = runtime(), pending = defer<void>(), ready = f.app.whenReady.getMockImplementation()!;
    f.app.whenReady.mockImplementation(async () => { await pending.promise; await ready(); });
    const h = f.start();
    await vi.advanceTimersByTimeAsync(15000);
    expect(await h.windowReady).toBe(false);
    await expect(h.ready).rejects.toThrow();
    expect(await h.close()).toBe('hold');
    expect(f.store.read()).toEqual({ revision: 0, preferences: defaultTrackPPreferenceValues() });
    expect(() => runtime(true)).toThrow();
    pending.resolve(); await flush();
    expect(f.constructor).not.toHaveBeenCalled();
    expect(f.sessionModule.fromPartition).not.toHaveBeenCalled();
    expect(f.ipcMain.handle).not.toHaveBeenCalled();
    expect(f.readPreferencePin).not.toHaveBeenCalled();
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(f.published).toHaveLength(0);
    // The original owner, rather than this never-transferred adapter, may
    // release its still-unattached store.
    f.store.close();
    const fresh = runtime(true);
    expect(fresh.store.read().revision).toBe(0);
  });

  it('rejects invalid discovery receipt stage base and root-overlapping LOCALAPPDATA before any mock effect', () => {
    const f = discovery(), paths = f.receiptContext.paths;
    const wrongStage = Object.fromEntries(Object.entries(paths).map(([k, value]) =>
      [k, value.replace('gf-g2-20261130', 'gf-g2-unrelated')])) as typeof paths;
    for (const invalid of [wrongStage, { ...paths, localAppData: root }, { ...paths, localAppData: path.join(root, 'foreign') }]) {
      expect(() => f.start({ receiptContext: { ...f.receiptContext, paths: invalid } })).toThrow();
    }
    expect(f.app.whenReady).not.toHaveBeenCalled();
    expect(f.sessionModule.fromPartition).not.toHaveBeenCalled();
    expect(f.constructor).not.toHaveBeenCalled();
  });

  it.each(['request-hook', 'contents-hook'] as const)('does not register a callback returned by a getter that closed at %s', async seam => {
    const f = discovery();
    let h!: TrackPElectronDiscoveryHandle;
    const subject = seam === 'request-hook' ? f.session.webRequest : f.contents;
    const key = seam === 'request-hook' ? 'onBeforeRequest' : 'on';
    const original = Reflect.get(subject, key);
    const getter = vi.fn(() => { void h.close(); return original; });
    Object.defineProperty(subject, key, { configurable: true, get: getter });
    h = f.start();
    expect(await h.observed).toBe(false);
    expect(await h.close()).toBe('hold');
    expect(getter).toHaveBeenCalledTimes(1);
    expect(original).not.toHaveBeenCalled();
    expect(f.pendingWindow.loadFile).not.toHaveBeenCalled();
    if (seam === 'request-hook') expect(f.constructor).not.toHaveBeenCalled();
    noClean(f.published);
  });

  it.each(['startup-sink','startup-pin','shutdown-pin','session-cleanup','app-cleanup'] as const)(
    'retains HOLD without terminal clean on %s failure', async fault => {
      const f = runtime(), h = f.start();
      if (fault === 'startup-sink') f.publish.mockReturnValueOnce(false);
      if (fault === 'startup-pin') f.readPreferencePin.mockImplementationOnce(() => { throw Error('fixture'); });
      if (fault === 'startup-sink' || fault === 'startup-pin') {
        const first = await f.initial(h); f.load(); f.paint();
        expect(await f.invoke(ack, first.challenge)).toEqual(denied);
        expect(await h.windowReady).toBe(false);
      } else {
        await f.complete(h);
        if (fault === 'shutdown-pin') f.readPreferencePin.mockImplementationOnce(() => { throw Error('fixture'); });
        if (fault === 'session-cleanup') f.session.clearStorageData.mockRejectedValueOnce(Error('fixture'));
        if (fault === 'app-cleanup') f.app.off.mockImplementationOnce(() => { throw Error('fixture'); });
      }
      expect(await h.close()).toBe('hold');
      noClean(f.published);
      expect(() => runtime(true)).toThrow();
    });

  it('rejects forged runtime context/paths or nonfixture platform before any Electron-shaped effect', () => {
    const f = runtime();
    expect(() => f.start({ run: { ...f.run } })).toThrow();
    expect(() => f.start({ receiptContext: { ...f.receiptContext, paths: { ...f.receiptContext.paths, localAppData: root } } })).toThrow();
    const trap = vi.fn(() => { throw Error('fixture'); });
    expect(() => f.start({ environment: new Proxy(f.environment, { ownKeys: trap }) })).toThrow();
    const old = Object.getOwnPropertyDescriptor(process.versions, 'electron');
    Object.defineProperty(process.versions, 'electron', { value: '44.3.0', configurable: true });
    try {
      expect(() => startTrackPElectronBootAdapter(new Proxy(f.options, { ownKeys: trap }))).toThrow();
      expect(() => startTrackPElectronDiscoveryAdapter(new Proxy({}, { ownKeys: trap }) as never)).toThrow();
    } finally {
      if (old) Object.defineProperty(process.versions, 'electron', old);
      else Reflect.deleteProperty(process.versions, 'electron');
    }
    expect(trap).not.toHaveBeenCalled(); expect(f.app.whenReady).not.toHaveBeenCalled();
    expect(f.readPreferencePin).not.toHaveBeenCalled();
  });

  it.each(['default','persistent','storage'] as const)('rejects %s session before creating a window', async mode => {
    const f = discovery();
    if (mode === 'default') f.sessionModule.defaultSession = f.session;
    if (mode === 'persistent') f.session.isPersistent.mockReturnValue(true);
    if (mode === 'storage') f.session.getStoragePath.mockReturnValue(root);
    const h = f.start();
    expect(await h.observed).toBe(false);
    expect(await h.close()).toBe('hold');
    expect(f.constructor).not.toHaveBeenCalled();
    expect(f.fences.size).toBe(0);
  });

  it('allows only one owned initial request, exact listed assets and canonical headers', async () => {
    const f = discovery(), h = f.start(); await flush();
    const assetUrl = (name: string) => pathToFileURL(path.join(f.windowInput.rendererRoot, 'assets', name)).href;
    for (const bad of [{ method: 'POST' }, { url: 'https://example.invalid' }, { url: 'data:text/html,x' },
      { url: f.url + '#x' }, { url: f.url + '?x' }, { webContents: {} }, { webContentsId: 999 },
      { frame: { parent: {} } }, { resourceType: 'subFrame' }, { url: 'blob:https://example.invalid/x' }])
      expect(f.request(bad)).toEqual({ cancel: true });
    expect(f.request({ frame: null })).toEqual({ cancel: false });
    f.emitNavigation();
    for (const [resourceType, file] of [['script','main.js'], ['stylesheet','style.css'], ['image','logo.png'], ['font','font.woff2']] as const) {
      expect(f.request({ resourceType, url: assetUrl(file), id: 2 })).toEqual({ cancel: false });
      expect(f.request({ resourceType, url: assetUrl(file) + '?x', id: 2 })).toEqual({ cancel: true });
      expect(f.request({ resourceType, url: assetUrl(file), id: 2, frame: { ...f.frame } })).toEqual({ cancel: true });
    }
    expect(f.request({ responseHeaders: { 'content-security-policy': ['default-src *'], 'CONTENT-SECURITY-POLICY-REPORT-ONLY': ['x'],
      'X-content-type-options': ['bad'], 'X-Fixture': ['ok'] } }, true)).toEqual({
      responseHeaders: { 'Content-Security-Policy': [TRACK_P_CONNECTED_RENDERER_CSP], 'X-Content-Type-Options': ['nosniff'], 'X-Fixture': ['ok'] }
    });
    expect(f.request({ resourceType: 'xhr', url: 'http://127.0.0.1:34765/' }, true)).toEqual({ cancel: true });
    expect(f.request()).toEqual({ cancel: true }); // second initial main frame
    expect(await h.observed).toBe(false); expect(await h.close()).toBe('hold');
  });

  it('all session permission/device/chooser/cert fences deny and remain installed after close', async () => {
    const f = discovery(), h = f.start(); await flush();
    const expectCallback = (name: string, expected: unknown[], prefix: unknown[]) => {
      const cb = vi.fn(); f.fences.get(name)!(...prefix, cb); expect(cb.mock.calls).toEqual([expected]);
    };
    expectCallback('permissionRequest', [false], [{}, 'media']);
    expect(f.fences.get('permissionCheck')!()).toBe(false); expect(f.fences.get('devicePermission')!()).toBe(false);
    expectCallback('displayMedia', [{}], [{}]); expectCallback('bluetoothPairing', [{ confirmed: false }], [{}]);
    expectCallback('certificate', [-2], [{}]);
    expect(() => f.fences.get('displayMedia')!({}, () => { throw Error('destroyed fixture frame'); })).not.toThrow();
    const download = ev(), item = { cancel: vi.fn() };
    f.session.emit('will-download', download, item);
    expect(download.preventDefault).toHaveBeenCalledTimes(1); expect(item.cancel).toHaveBeenCalledTimes(1);
    for (const [name, expected, extra] of [['select-usb-device', [], []], ['select-hid-device', [], []],
      ['select-serial-port', [''], [{}]], ['select-webauthn-account', [], []], ['file-system-access-restricted', ['deny'], []]] as const) {
      const event = ev(), cb = vi.fn(); f.session.emit(name, event, {}, ...extra, cb);
      expect(event.preventDefault).toHaveBeenCalledTimes(1); expect(cb.mock.calls).toEqual([expected]);
    }
    expect(f.fences.get('windowOpen')!({})).toEqual({ action: 'deny' });
    const bluetooth = ev(), bc = vi.fn(); f.contents.emit('select-bluetooth-device', bluetooth, [], bc);
    expect(bluetooth.preventDefault).toHaveBeenCalledTimes(1); expect(bc).toHaveBeenCalledExactlyOnceWith('');
    const cert = ev(), cc = vi.fn(); f.contents.emit('select-client-certificate', cert, '', [], cc);
    expect(cert.preventDefault).toHaveBeenCalledTimes(1); expect(cc).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(await h.close()).toBe('hold');
    expect(f.session.webRequest.onBeforeRequest).toHaveBeenCalledTimes(1);
    expect(f.session.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
    expect(f.session.setCertificateVerifyProc).toHaveBeenCalledTimes(1);
    expect(f.request()).toEqual({ cancel: true });
  });

  it.each(['will-navigate','will-frame-navigate','will-redirect','did-redirect-navigation','did-navigate-in-page',
    'will-attach-webview','did-fail-load','did-fail-provisional-load','preload-error','render-process-gone','unresponsive','destroyed',
    'second-navigation','same-document','wrong-navigation','subframe','second-commit','wrong-process','wrong-routing',
    'detached','child-frame','duplicate-frame','foreign-contents','unexpected-child','login','certificate-error',
    'before-quit','will-quit'] as const)('revokes on %s event and never publishes clean', async fault => {
    const f = discovery(), h = f.start(); await flush();
    const nav = { ...ev(), url: f.url, frame: f.frame, isSameDocument: false, isMainFrame: true };
    const commit = () => f.contents.emit('did-frame-navigate', ev(), f.url, 200, 'OK', true, f.frame.processId, f.frame.routingId);
    const event = ev(), cb = vi.fn(), child = { destroy: vi.fn() };
    switch (fault) {
      case 'second-navigation': f.contents.emit('did-start-navigation', nav); f.contents.emit('did-start-navigation', nav); break;
      case 'same-document': f.contents.emit('did-start-navigation', { ...nav, isSameDocument: true }); break;
      case 'wrong-navigation': f.contents.emit('did-start-navigation', { ...nav, url: f.url + '#bad' }); break;
      case 'subframe': f.contents.emit('frame-created', ev(), { frame: { parent: f.frame } }); break;
      case 'duplicate-frame': f.contents.emit('frame-created', ev(), { frame: f.frame }); f.contents.emit('frame-created', ev(), { frame: f.frame }); break;
      case 'second-commit': f.emitNavigation(); commit(); break;
      case 'wrong-process': case 'wrong-routing':
        f.contents.emit('did-start-navigation', nav);
        f.contents.emit('did-frame-navigate', ev(), f.url, 200, '', true,
          fault === 'wrong-process' ? 999 : f.frame.processId, fault === 'wrong-routing' ? 999 : f.frame.routingId); break;
      case 'detached': case 'child-frame':
        f.contents.emit('did-start-navigation', nav);
        if (fault === 'detached') f.frame.detached = true; else f.frame.frames.push({});
        commit(); break;
      case 'foreign-contents': {
        const foreign = { setWindowOpenHandler: vi.fn() };
        f.app.emit('web-contents-created', event, foreign);
        expect(foreign.setWindowOpenHandler).toHaveBeenCalledTimes(1); break;
      }
      case 'unexpected-child': {
        const trap = vi.fn(() => { throw Error('foreign child'); });
        Object.defineProperty(child, 'destroy', { get: trap });
        f.contents.emit('did-create-window', child);
        expect(trap).not.toHaveBeenCalled();
        break;
      }
      case 'login': f.contents.emit('login', event, {}, {}, cb); expect(cb).toHaveBeenCalledExactlyOnceWith(); break;
      case 'certificate-error': f.contents.emit('certificate-error', event, '', '', {}, cb); expect(cb).toHaveBeenCalledExactlyOnceWith(false); break;
      case 'before-quit': case 'will-quit': f.app.emit(fault, event); expect(event.preventDefault).toHaveBeenCalledTimes(1); break;
      default: f.contents.emit(fault, event);
    }
    expect(await h.observed).toBe(false); expect(await h.close()).toBe('hold'); noClean(f.published);
  });

  it.each(['constructor','session-mismatch','show','startup-sink'] as const)('fails closed on %s and cleans owned hooks', async fault => {
    const f = discovery();
    if (fault === 'constructor') f.constructor.mockImplementationOnce(() => { throw Error('fixture'); });
    if (fault === 'session-mismatch') f.contents.session = {};
    if (fault === 'show') f.pendingWindow.show.mockImplementationOnce(() => { throw Error('fixture'); });
    if (fault === 'startup-sink') f.publish.mockImplementationOnce(() => { throw Error('fixture'); });
    const h = f.start({ showWindow: true }); await flush();
    if (fault === 'show' || fault === 'startup-sink') { f.emitNavigation(); f.load(); f.paint(); }
    expect(await h.observed).toBe(false); expect(await h.close()).toBe('hold');
    noClean(f.published);
    expect(appHooks.every(name => f.app.listenerCount(name) === 0)).toBe(true);
  });

  it.each(['app-ready','load-file','missing-paint'] as const)('bounds startup across %s and suppresses late effects', async fault => {
    vi.useFakeTimers({ toFake: ['setTimeout','clearTimeout','performance'] });
    const f = discovery(), pending = defer<void>(), ready = f.app.whenReady.getMockImplementation()!;
    if (fault === 'app-ready') f.app.whenReady.mockImplementation(async () => { await pending.promise; await ready(); });
    if (fault === 'load-file') f.pendingWindow.loadFile.mockImplementation(() => pending.promise);
    const h = f.start(); await flush();
    if (fault !== 'app-ready') { f.emitNavigation(); f.load(); if (fault === 'load-file') f.paint(); }
    await vi.advanceTimersByTimeAsync(15000);
    expect(await h.observed).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await h.close()).toBe('hold');
    pending.resolve(); await flush();
    expect(f.published.some(p => p.receipt.kind === 'startup')).toBe(false);
    noClean(f.published);
    if (fault === 'app-ready') expect(f.constructor).not.toHaveBeenCalled();
  });

  it.each(['missing-closed','hung-cleanup'] as const)('bounds shutdown across %s and ignores late observation', async fault => {
    vi.useFakeTimers({ toFake: ['setTimeout','clearTimeout','performance'] });
    const f = discovery(), h = f.start(); await flush(); f.emitNavigation(); f.load(); f.paint();
    expect(await h.observed).toBe(true);
    const pending = defer<void>();
    if (fault === 'missing-closed') f.pendingWindow.destroy.mockImplementationOnce(() => {});
    else f.session.clearStorageData.mockImplementationOnce(() => pending.promise);
    const close = h.close();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await close).toBe('hold');
    const count = f.published.length;
    pending.resolve(); f.pendingWindow.emit('closed'); await flush();
    expect(f.published).toHaveLength(count); noClean(f.published);
  });
});

describe('RI-D3 observation-bound discovery adapter (mock only)', () => {
  it.each(['primary', 'restart'] as const)('binds %s identity and writes only two exact temp receipts', async role => {
    const f = boundDiscovery(role), h = f.start({ showWindow: true });
    // The adapter must use its captured descriptor, not later caller data.
    f.observations.descriptorBytes.fill(0); f.observations.markerBytes.fill(0);
    f.observations.argv[0] = 'foreign'; f.observations.env.TEMP = 'foreign';
    await flush();
    expect(h.partition).toBe('track-p-connected-' + f.d.bootId);
    expect(f.files()).toEqual([]);
    f.emitNavigation(); f.paint();
    expect(f.publish).not.toHaveBeenCalled();
    f.load(); expect(await h.observed).toBe(true);
    expect(f.publish).toHaveBeenCalledTimes(1);
    expect(f.pendingWindow.show).toHaveBeenCalledTimes(1);
    expect(f.app.requestSingleInstanceLock).not.toHaveBeenCalled();
    expect(f.app.setPath).not.toHaveBeenCalled();
    expect(f.ipcMain.handle).not.toHaveBeenCalled(); expect(f.contentsIpc.handle).not.toHaveBeenCalled();
    expect(await h.close()).toBe('closed'); expect(f.publish).toHaveBeenCalledTimes(2);
    expect(f.pendingWindow.destroy).toHaveBeenCalledTimes(1);
    expect(f.session.clearStorageData).toHaveBeenCalledTimes(1);
    expect(f.files()).toEqual([f.d.startupReceiptName!, f.d.shutdownReceiptName!].map(n => path.basename(n)).sort());
    for (const [p] of f.publish.mock.calls) {
      const bytes = fs.readFileSync(path.join(f.evidenceDir, path.basename(p.receiptName)));
      expect(digest(bytes)).toBe(p.sha256); expect(bytes).toEqual(Buffer.from(p.bytes));
      expect(decodeTrackPNativeReceipt(bytes, p.receipt)).toMatchObject({
        variant: 'discovery', role, runId: f.d.runId, bootId: f.d.bootId, pid: f.d.pid,
        sequence: f.d.sequence, creationFileTime: f.d.creationFileTime, artifactPin: f.d.artifactPin,
        preferences: null, limitations: { externalCustodyProof: false, osContainmentProof: false, pixelVerificationProof: false }
      });
    }
    expect(f.publish.mock.calls[0]![0].receipt).toMatchObject({ kind: 'startup', bootReadyAuthority: false });
    expect(f.publish.mock.calls[1]![0].receipt).toMatchObject({ kind: 'shutdown', closeDisposition: 'closed', ownedCleanupVerified: true });
    expect(fs.readdirSync(f.d.paths.evidence)).toEqual([]);
    expect(fs.existsSync(path.join(f.d.paths.userData, 'track-p-preferences-v1.json'))).toBe(false);
    expect(fs.existsSync(f.d.paths.localAppData)).toBe(false);
  });

  it.each(['secondary','runtime','bad-pid','forged','context','boot','getter','electron'] as const)(
    'refuses %s before Electron or publication effects', mode => {
      const f = boundDiscovery(mode === 'secondary' ? 'secondary' : 'primary', mode === 'runtime' ? 'runtime' : 'discovery');
      const trap = vi.fn(() => { throw Error('fixture'); });
      let options: unknown = { ...f.options };
      if (mode === 'bad-pid') options = { ...f.options, observations: { ...f.observations, pid: 1 } };
      if (mode === 'forged') options = { ...f.options, observations: { kind: 'local-observation-match', descriptorClaims: f.d } };
      if (mode === 'context') options = { ...f.options, receiptContext: { runId: f.d.runId } };
      if (mode === 'boot') options = { ...f.options, bootId: f.d.bootId };
      if (mode === 'getter') options = Object.defineProperty({ ...f.options }, 'observations', { get: trap });
      const old = Object.getOwnPropertyDescriptor(process.versions, 'electron');
      if (mode === 'electron') {
        Object.defineProperty(process.versions, 'electron', { value: '44.3.0', configurable: true });
        options = new Proxy(f.options, { ownKeys: trap });
      }
      try { expect(() => startTrackPElectronDiscoveryFromObservationsFixture(options as never)).toThrow(); }
      finally {
        if (mode === 'electron') {
          if (old) Object.defineProperty(process.versions, 'electron', old); else Reflect.deleteProperty(process.versions, 'electron');
        }
      }
      expect(trap).not.toHaveBeenCalled(); expect(f.app.whenReady).not.toHaveBeenCalled();
      expect(f.sessionModule.fromPartition).not.toHaveBeenCalled(); expect(f.constructor).not.toHaveBeenCalled();
      expect(f.publish).not.toHaveBeenCalled(); expect(f.files()).toEqual([]);
    });

  it('publishes a single incomplete HOLD when closed before startup', async () => {
    const f = boundDiscovery(), h = f.start();
    await flush();
    expect(await h.close()).toBe('hold'); expect(await h.observed).toBe(false);
    expect(f.publish).toHaveBeenCalledTimes(1);
    expect(f.publish.mock.calls[0]![0].receipt).toMatchObject({ kind: 'shutdown', closeDisposition: 'hold',
      startupCompleted: false, ownedCleanupVerified: false });
    expect(f.files()).toEqual([path.basename(f.d.shutdownReceiptName!)]);
    f.emitNavigation(); f.paint(); f.load(); await flush();
    expect(f.publish).toHaveBeenCalledTimes(1);
  });

  it.each(['false-after-write','reentrant-close','mutate-after-write'] as const)(
    'keeps startup ambiguous on %s and emits only incomplete HOLD after it', async mode => {
      const f = boundDiscovery();
      let h: TrackPElectronDiscoveryHandle;
      f.publish.mockImplementationOnce(p => {
        expect(f.fileSink.publish(p)).toBe(true);
        if (mode === 'false-after-write') return false;
        if (mode === 'reentrant-close') void h.close();
        if (mode === 'mutate-after-write') p.bytes[0] = p.bytes[0]! ^ 1;
        return true;
      });
      h = f.start(); await flush(); f.emitNavigation(); f.load(); f.paint();
      expect(await h.observed).toBe(false); expect(await h.close()).toBe('hold');
      expect(f.publish).toHaveBeenCalledTimes(2);
      expect(f.publish.mock.calls[1]![0].receipt).toMatchObject({ kind: 'shutdown', closeDisposition: 'hold',
        startupCompleted: false, ownedCleanupVerified: false });
      // Startup bytes can exist even though the observation is held.
      expect(f.files()).toEqual([f.d.startupReceiptName!, f.d.shutdownReceiptName!].map(n => path.basename(n)).sort());
    });

  it('does not retry or claim absence if terminal sink wrote then failed', async () => {
    const f = boundDiscovery(), h = f.start(); await flush();
    f.emitNavigation(); f.load(); f.paint(); expect(await h.observed).toBe(true);
    f.publish.mockImplementationOnce(p => { expect(f.fileSink.publish(p)).toBe(true); return false; });
    expect(await h.close()).toBe('hold'); expect(await h.close()).toBe('hold');
    expect(f.publish).toHaveBeenCalledTimes(2);
    expect(f.files()).toEqual([f.d.startupReceiptName!, f.d.shutdownReceiptName!].map(n => path.basename(n)).sort());
  });

  it('never emits a late terminal after hung cleanup exceeds existing drain bound', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout','clearTimeout','performance'] });
    const f = boundDiscovery(), h = f.start(); await flush();
    f.emitNavigation(); f.load(); f.paint(); expect(await h.observed).toBe(true);
    const pending = defer<void>(); f.session.clearStorageData.mockImplementationOnce(() => pending.promise);
    const close = h.close(); await vi.advanceTimersByTimeAsync(5000);
    expect(await close).toBe('hold'); expect(f.publish).toHaveBeenCalledTimes(1);
    pending.resolve(); await flush();
    expect(f.publish).toHaveBeenCalledTimes(1); expect(f.files()).toEqual([path.basename(f.d.startupReceiptName!)]);
  });
});
