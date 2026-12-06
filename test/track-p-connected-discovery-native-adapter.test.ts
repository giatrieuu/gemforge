import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { getTrackPNativeFixturePolicy } from '../src/main/track-p-connected-native-layout.js';
import { TRACK_P_CONNECTED_BUILD, TRACK_P_CONNECTED_LANE } from '../src/main/track-p-connected-policy.js';
import { decodeTrackPNativeReceipt, type TrackPNativeReceiptPublication } from '../src/main/track-p-connected-native-receipts.js';
import type { TrackPDiscoveryNativeOwner } from '../src/main/track-p-connected-discovery-native-admission.js';

const mocked = vi.hoisted(() => ({
  app: { getAppPath: vi.fn<() => string>(), exit: vi.fn<(code: number) => void>() },
  session: Object.freeze({ fixture: 'session' }),
  BrowserWindow: vi.fn(),
  admit: vi.fn<() => unknown>(),
  create: vi.fn<(owner: unknown) => unknown>(),
  take: vi.fn<(owner: unknown) => unknown>(),
  reprove: vi.fn<(owner: unknown) => void>(),
  window: vi.fn<(options: unknown, beforeWindow: () => void) => unknown>()
}));
vi.mock('electron', () => ({
  app: mocked.app, session: mocked.session, BrowserWindow: mocked.BrowserWindow
}));
vi.mock('../src/main/track-p-connected-discovery-native-admission.js', () => ({
  admitTrackPDiscoveryNative: mocked.admit,
  createTrackPDiscoveryNativeReceiptBinding: mocked.create,
  takeTrackPDiscoveryNativeWindowBinding: mocked.take,
  reproveTrackPDiscoveryNativeBeforeWindow: mocked.reprove
}));
vi.mock('../src/main/track-p-connected-discovery-window.js', () => ({
  startTrackPDiscoveryWindow: mocked.window
}));

const archive = 'C:\\Stage\\outputs\\gf-g2-20261130\\candidate-pragmatic-v1\\win-unpacked\\resources\\app.asar';
const bootId = '22222222-2222-4222-8222-222222222222';
const owner = Object.freeze(Object.create(null)) as TrackPDiscoveryNativeOwner;
const receiptContext = Object.freeze({ fixture: 'exact-context' });
const receiptSink = Object.freeze({ publish: vi.fn() });
const binding = Object.freeze({ archivePath: archive, bootId, receiptContext, receiptSink });
const ADMISSION_HOLD = 'TRACK_P_CONNECTED_REFUSED:DISCOVERY_ADMISSION_HOLD';
const LIFECYCLE_HOLD = 'TRACK_P_CONNECTED_REFUSED:DISCOVERY_LIFECYCLE_HOLD';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function windowFixture() {
  const observed = deferred<boolean>(), completion = deferred<'closed' | 'hold'>();
  const handle = Object.freeze({
    observed: observed.promise,
    completion: completion.promise,
    partition: 'track-p-connected-' + bootId,
    close: vi.fn<() => Promise<'closed' | 'hold'>>()
  });
  mocked.window.mockReturnValue(handle);
  return { observed, completion, handle };
}
const loadAdapter = () => import('../src/main/track-p-connected-discovery-native-adapter.js');
const loadEntry = () => import('../src/main/track-p-connected-discovery-entry.js');

beforeEach(() => {
  vi.doUnmock('../src/main/track-p-connected-discovery-native-adapter.js');
  vi.resetModules();
  vi.resetAllMocks();
  mocked.app.getAppPath.mockReturnValue(archive);
  mocked.create.mockReturnValue(binding);
  mocked.take.mockReturnValue(binding);
});
afterEach(() => {
  vi.doUnmock('../src/main/track-p-connected-discovery-native-adapter.js');
  vi.restoreAllMocks();
});

describe('RI-D5c actual native adapter under module mocks only', () => {
  it.each(['closed', 'hold'] as const)('uses exact binding, fixed assets and waits for %s terminal completion', async disposition => {
    const { startTrackPDiscoveryNativeAdapter } = await loadAdapter();
    const f = windowFixture(), events: string[] = [];
    mocked.take.mockImplementation(value => {
      expect(value).toBe(owner); events.push('take'); return binding;
    });
    mocked.app.getAppPath.mockImplementation(() => { events.push('archive'); return archive; });
    mocked.reprove.mockImplementation(value => { expect(value).toBe(owner); events.push('reprove'); });
    mocked.window.mockImplementation((_options, _reprove) => { events.push('lifecycle'); return f.handle; });
    let settled = false;
    const done = startTrackPDiscoveryNativeAdapter(owner).then(result => { settled = true; return result; });
    expect(mocked.take).toHaveBeenCalledExactlyOnceWith(owner);
    expect(mocked.create).not.toHaveBeenCalled();
    expect(mocked.window).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['take', 'archive', 'lifecycle']);
    const [options, reprove] = mocked.window.mock.calls[0]!;
    expect(options).toEqual({
      electron: { app: mocked.app, session: mocked.session, BrowserWindow: mocked.BrowserWindow },
      bootId, receiptContext, receiptSink, showWindow: true,
      window: {
        rendererRoot: archive + '\\out\\renderer',
        rendererIndex: archive + '\\out\\renderer\\index.html',
        preload: archive + '\\out\\preload\\index.js',
        assets: [{ relativePath: 'assets/discovery.js', resourceType: 'script' }]
      }
    });
    expect((options as { receiptContext: unknown }).receiptContext).toBe(receiptContext);
    expect((options as { receiptSink: unknown }).receiptSink).toBe(receiptSink);
    expect(Object.getPrototypeOf((options as { electron: object }).electron)).toBe(Object.prototype);
    // Shared lifecycle invokes this same closure before session, window and load.
    for (let i = 0; i < 3; i++) reprove();
    expect(mocked.reprove.mock.calls).toEqual([[owner], [owner], [owner]]);
    expect(events.slice(3)).toEqual([
      'archive', 'reprove', 'archive', 'archive', 'reprove', 'archive', 'archive', 'reprove', 'archive'
    ]);
    f.observed.resolve(true);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(f.handle.close).not.toHaveBeenCalled();
    expect(mocked.app.exit).not.toHaveBeenCalled();
    f.completion.resolve(disposition);
    expect(await done).toBe(disposition);
    expect(f.handle.close).not.toHaveBeenCalled();
    expect(mocked.app.exit).not.toHaveBeenCalled();
  });

  it('refuses a foreign, repeated or unavailable owner binding before archive/window access', async () => {
    const { startTrackPDiscoveryNativeAdapter } = await loadAdapter();
    const failure = new Error('private owner refusal');
    mocked.take.mockImplementation(() => { throw failure; });
    expect(await startTrackPDiscoveryNativeAdapter(owner)).toBe('hold');
    expect(mocked.take).toHaveBeenCalledExactlyOnceWith(owner);
    expect(mocked.app.getAppPath).not.toHaveBeenCalled();
    expect(mocked.window).not.toHaveBeenCalled();
    expect(mocked.create).not.toHaveBeenCalled();
  });

  it('refuses archive mismatch before starting any lifecycle', async () => {
    const { startTrackPDiscoveryNativeAdapter } = await loadAdapter();
    mocked.app.getAppPath.mockReturnValue(archive.toLowerCase());
    expect(await startTrackPDiscoveryNativeAdapter(owner)).toBe('hold');
    expect(mocked.take).toHaveBeenCalledExactlyOnceWith(owner);
    expect(mocked.window).not.toHaveBeenCalled();
    expect(mocked.reprove).not.toHaveBeenCalled();
  });

  it.each(['before', 'after', 'owner'] as const)('fails closed when %s reproof refuses', async mode => {
    const { startTrackPDiscoveryNativeAdapter } = await loadAdapter();
    const f = windowFixture();
    let attempted = false;
    if (mode === 'before') mocked.app.getAppPath.mockReturnValueOnce(archive).mockReturnValueOnce('foreign');
    if (mode === 'after') mocked.app.getAppPath.mockReturnValueOnce(archive).mockReturnValueOnce(archive).mockReturnValueOnce('foreign');
    if (mode === 'owner') mocked.reprove.mockImplementation(() => { throw Error('stale exact owner'); });
    mocked.window.mockImplementation((_options, reprove) => {
      attempted = true;
      reprove();
      return f.handle;
    });
    expect(await startTrackPDiscoveryNativeAdapter(owner)).toBe('hold');
    expect(attempted).toBe(true);
    expect(mocked.reprove).toHaveBeenCalledTimes(mode === 'before' ? 0 : 1);
    expect(f.handle.close).not.toHaveBeenCalled();
    expect(mocked.app.exit).not.toHaveBeenCalled();
  });

  it('returns HOLD on a synchronous lifecycle throw without retry', async () => {
    const { startTrackPDiscoveryNativeAdapter } = await loadAdapter();
    mocked.window.mockImplementation(() => { throw Error('uncertain lifecycle effect'); });
    expect(await startTrackPDiscoveryNativeAdapter(owner)).toBe('hold');
    expect(mocked.window).toHaveBeenCalledTimes(1);
    expect(mocked.take).toHaveBeenCalledTimes(1);
    expect(mocked.app.exit).not.toHaveBeenCalled();
  });

  it('returns HOLD on terminal rejection without invoking close or exit', async () => {
    const { startTrackPDiscoveryNativeAdapter } = await loadAdapter();
    const f = windowFixture();
    const result = startTrackPDiscoveryNativeAdapter(owner);
    f.completion.reject(Error('uncertain terminal effect'));
    expect(await result).toBe('hold');
    expect(mocked.window).toHaveBeenCalledTimes(1);
    expect(f.handle.close).not.toHaveBeenCalled();
    expect(mocked.app.exit).not.toHaveBeenCalled();
  });
});

describe('RI-D5c actual selected entry under module mocks only', () => {
  function deferModule(start: (value: unknown) => unknown) {
    const loaded = vi.fn();
    vi.doMock('../src/main/track-p-connected-discovery-native-adapter.js', () => {
      loaded();
      return { startTrackPDiscoveryNativeAdapter: start };
    });
    return loaded;
  }

  it('exits exact secondary 0 without binding, deferred module or window', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const start = vi.fn(), loaded = deferModule(start);
    mocked.admit.mockReturnValue({ kind: 'secondary' });
    await loadEntry();
    expect(mocked.admit).toHaveBeenCalledTimes(1);
    expect(mocked.app.exit.mock.calls).toEqual([[0]]);
    expect(mocked.create).not.toHaveBeenCalled();
    expect(loaded).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(mocked.window).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it.each(['admission', 'binding'] as const)('refuses %s before deferred import with fixed diagnostic', async mode => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const start = vi.fn(), loaded = deferModule(start);
    mocked.admit.mockReturnValue({ kind: 'primary', owner });
    if (mode === 'admission') mocked.admit.mockImplementation(() => { throw Error('private admission details'); });
    else mocked.create.mockImplementation(() => { throw Error('private binding details'); });
    await loadEntry();
    expect(mocked.admit).toHaveBeenCalledTimes(1);
    expect(mocked.create).toHaveBeenCalledTimes(mode === 'admission' ? 0 : 1);
    expect(loaded).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(mocked.app.exit.mock.calls).toEqual([[1]]);
    expect(error.mock.calls).toEqual([[ADMISSION_HOLD]]);
    expect(error.mock.invocationCallOrder[0]!).toBeLessThan(mocked.app.exit.mock.invocationCallOrder[0]!);
  });

  it.each([
    ['primary', 'closed', 0], ['primary', 'hold', 1],
    ['restart', 'closed', 0], ['restart', 'hold', 1]
  ] as const)('binds %s synchronously, then waits for %s terminal before exit%d', async (role, disposition, code) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const terminal = deferred<'closed' | 'hold'>(), events: string[] = [];
    mocked.admit.mockImplementation(() => { events.push('admit'); return { kind: role, owner }; });
    mocked.create.mockImplementation(value => { expect(value).toBe(owner); events.push('bind'); return binding; });
    const start = vi.fn((value: unknown) => { expect(value).toBe(owner); events.push('adapter'); return terminal.promise; });
    vi.doMock('../src/main/track-p-connected-discovery-native-adapter.js', () => {
      events.push('import');
      return { startTrackPDiscoveryNativeAdapter: start };
    });
    await loadEntry();
    await vi.waitFor(() => expect(start).toHaveBeenCalledExactlyOnceWith(owner));
    expect(events).toEqual(['admit', 'bind', 'import', 'adapter']);
    expect(mocked.create).toHaveBeenCalledExactlyOnceWith(owner);
    expect(mocked.app.exit).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    terminal.resolve(disposition);
    await vi.waitFor(() => expect(mocked.app.exit.mock.calls).toEqual([[code]]));
    expect(error.mock.calls).toEqual(code === 0 ? [] : [[LIFECYCLE_HOLD]]);
    expect(mocked.admit).toHaveBeenCalledTimes(1);
    expect(mocked.create).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('exits1 on deferred import failure without exposing raw errors or retrying', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const loaded = vi.fn();
    mocked.admit.mockReturnValue({ kind: 'primary', owner });
    vi.doMock('../src/main/track-p-connected-discovery-native-adapter.js', () => {
      loaded();
      throw Error('private import failure');
    });
    await loadEntry();
    await vi.waitFor(() => expect(mocked.app.exit.mock.calls).toEqual([[1]]));
    expect(loaded).toHaveBeenCalledTimes(1);
    expect(mocked.create).toHaveBeenCalledExactlyOnceWith(owner);
    expect(mocked.create.mock.invocationCallOrder[0]!).toBeLessThan(loaded.mock.invocationCallOrder[0]!);
    expect(error.mock.calls).toEqual([[LIFECYCLE_HOLD]]);
  });

  it.each(['throw', 'reject', 'unexpected'] as const)('exits1 for adapter %s, not raw diagnostic or normal fallback', async mode => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocked.admit.mockReturnValue({ kind: 'restart', owner });
    const start = vi.fn((_value: unknown) => {
      if (mode === 'throw') throw Error('private adapter throw');
      return mode === 'reject' ? Promise.reject(Error('private adapter rejection')) : Promise.resolve(true);
    });
    const loaded = deferModule(start);
    await loadEntry();
    await vi.waitFor(() => expect(mocked.app.exit.mock.calls).toEqual([[1]]));
    expect(loaded).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledExactlyOnceWith(owner);
    expect(error.mock.calls).toEqual([[LIFECYCLE_HOLD]]);
  });

  it('still exits once if refusal logger throws', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => { throw Error('private logger failure'); });
    const start = vi.fn(), loaded = deferModule(start);
    mocked.admit.mockImplementation(() => { throw Error('private admission failure'); });
    await loadEntry();
    expect(error.mock.calls).toEqual([[ADMISSION_HOLD]]);
    expect(mocked.app.exit.mock.calls).toEqual([[1]]);
    expect(mocked.create).not.toHaveBeenCalled();
    expect(loaded).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });
});

describe('RI-D5c actual shared Discovery lifecycle with native module mocks', () => {
  // Only Electron and the native owner boundary are mocked here; the actual
  // adapter, shared lifecycle, fences, window policy and receipt codec run.
  afterEach(() => {
    vi.doMock('electron', () => ({
      app: mocked.app, session: mocked.session, BrowserWindow: mocked.BrowserWindow
    }));
  });

  async function actualFixture(refuseAt?: 1 | 2 | 3) {
    const { startTrackPDiscoveryWindow } = await vi.importActual<typeof import('../src/main/track-p-connected-discovery-window.js')>(
      '../src/main/track-p-connected-discovery-window.js');
    const events: string[] = [], published: TrackPNativeReceiptPublication[] = [];
    const policy = getTrackPNativeFixturePolicy('discovery');
    const runId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const stage = 'C:\\Stage\\outputs\\gf-g2-20261130';
    const runtime = stage + '\\native-pragmatic-runs-v1\\' + runId + '\\runtime';
    const context = Object.freeze({ runId, role: 'primary', pid: 4242, creationFileTime: '133800000001234567',
      artifactPin: { schema: 1, build: TRACK_P_CONNECTED_BUILD, lane: TRACK_P_CONNECTED_LANE,
        variant: 'discovery', policyId: policy.id, policySha256: policy.digest,
        artifactManifestSha256: 'a'.repeat(64), exeSha256: 'b'.repeat(64), asarSha256: 'c'.repeat(64),
        treeSha256: 'd'.repeat(64), fileCount: 2, totalBytes: 32 },
      paths: { userData: runtime + '\\userData', sessionData: runtime + '\\sessionData', logs: runtime + '\\logs',
        crashDumps: runtime + '\\crashDumps', temp: runtime + '\\temp',
        localAppData: stage + '\\track-p\\runtime-integration\\custody\\' + runId + '\\localAppData' },
      now: () => 1764547200000 });
    const publish = vi.fn((p: TrackPNativeReceiptPublication) => {
      expect(decodeTrackPNativeReceipt(p.bytes, p.receipt)).toEqual(p.receipt);
      published.push(p);
      events.push(p.receipt.kind === 'startup' ? 'startup' : p.receipt.closeDisposition);
      return true;
    });
    mocked.take.mockReturnValue(Object.freeze({ archivePath: archive, bootId, receiptContext: context,
      receiptSink: { publish } }));
    let boundary = 0, ready = false, destroyed = false;
    mocked.reprove.mockImplementation(value => {
      expect(value).toBe(owner);
      events.push('reprove-' + ++boundary);
      if (boundary === refuseAt) throw Error('synthetic owner reproof refusal');
    });
    const app = Object.assign(new EventEmitter(), {
      getAppPath: mocked.app.getAppPath, exit: mocked.app.exit,
      whenReady: async () => { events.push('ready'); ready = true; }, isReady: () => ready
    });
    const fences = new Map<string, (...args: any[]) => unknown>();
    const fence = (name: string) => (listener: (...args: any[]) => unknown) => { fences.set(name, listener); };
    const session = Object.assign(new EventEmitter(), {
      isPersistent: () => false, getStoragePath: () => null,
      webRequest: { onBeforeRequest: fence('request'), onHeadersReceived: fence('headers') },
      setPermissionRequestHandler: fence('permissionRequest'), setPermissionCheckHandler: fence('permissionCheck'),
      setDevicePermissionHandler: fence('device'), setDisplayMediaRequestHandler: fence('display'),
      setBluetoothPairingHandler: fence('bluetooth'), setCertificateVerifyProc: fence('certificate'),
      setProxy: vi.fn(async () => { events.push('proxy'); }),
      closeAllConnections: vi.fn(async () => { events.push('connections'); }),
      clearStorageData: vi.fn(async () => { events.push('storage'); })
    });
    const sessionModule = { defaultSession: {}, fromPartition: vi.fn(() => { events.push('session'); return session; }) };
    const url = 'file:///C:/Stage/outputs/gf-g2-20261130/candidate-pragmatic-v1/win-unpacked/resources/app.asar/out/renderer/index.html';
    const frame = { url, parent: null, top: undefined as unknown, detached: false, frames: [],
      processId: 41, routingId: 43, isDestroyed: () => false };
    frame.top = frame;
    const contents = Object.assign(new EventEmitter(), {
      id: 55, session, mainFrame: frame, isDestroyed: () => destroyed, setWindowOpenHandler: fence('windowOpen')
    });
    const event = { preventDefault: vi.fn() };
    const window = Object.assign(new EventEmitter(), {
      webContents: contents, isDestroyed: () => destroyed,
      removeMenu: vi.fn(() => { events.push('menu'); }), show: vi.fn(() => { events.push('show'); }),
      loadFile: vi.fn(async (_path: string) => {
        events.push('load');
        expect(fences.get('windowOpen')!()).toEqual({ action: 'deny' });
        const respond = vi.fn();
        fences.get('request')!({ id: 1, webContents: contents, webContentsId: 55, frame,
          resourceType: 'mainFrame', url, method: 'GET' }, respond);
        expect(respond).toHaveBeenCalledExactlyOnceWith({ cancel: false });
        contents.emit('frame-created', event, { frame });
        contents.emit('did-start-navigation', { ...event, url, frame, isSameDocument: false, isMainFrame: true });
        contents.emit('did-frame-navigate', event, url, 200, 'OK', true, frame.processId, frame.routingId);
        contents.emit('did-finish-load');
        window.emit('ready-to-show');
      }),
      destroy: vi.fn(() => {
        events.push('destroy'); destroyed = true;
        contents.emit('destroyed'); window.emit('closed');
      })
    });
    const constructed = vi.fn();
    function BrowserWindow(options: unknown) {
      events.push('window'); constructed(options);
      expect(fences.size).toBe(8);
      expect(session.listenerCount('will-download')).toBe(1);
      app.emit('web-contents-created', event, contents);
      return window;
    }
    vi.doMock('electron', () => ({ app, session: sessionModule, BrowserWindow }));
    mocked.window.mockImplementation(startTrackPDiscoveryWindow);
    const { startTrackPDiscoveryNativeAdapter } = await loadAdapter();
    const done = startTrackPDiscoveryNativeAdapter(owner);
    const handle = mocked.window.mock.results[0]?.value as ReturnType<typeof startTrackPDiscoveryWindow>;
    expect(handle).toBeDefined();
    return { done, handle, events, published, publish, app, session, sessionModule, window, constructed, fences };
  }

  it('reproves before session, window and load, and resolves clean only after owned drain', async () => {
    const f = await actualFixture();
    expect(await f.handle.observed).toBe(true);
    expect(f.events).toEqual(['ready', 'reprove-1', 'session', 'proxy', 'reprove-2', 'window',
      'menu', 'reprove-3', 'load', 'show', 'startup']);
    expect(f.sessionModule.fromPartition).toHaveBeenCalledExactlyOnceWith('track-p-connected-' + bootId, { cache: false });
    expect(f.session.setProxy).toHaveBeenCalledExactlyOnceWith({ mode: 'direct' });
    expect(f.window.loadFile).toHaveBeenCalledExactlyOnceWith(archive + '\\out\\renderer\\index.html');
    expect(f.published[0]?.receipt).toMatchObject({ kind: 'startup', startupOutcome: 'observed', bootReadyAuthority: false });
    expect(f.window.destroy).not.toHaveBeenCalled();
    let settled = false;
    void f.done.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    const close = { preventDefault: vi.fn() };
    f.window.emit('close', close);
    expect(close.preventDefault).toHaveBeenCalledTimes(1);
    expect(await f.done).toBe('closed');
    expect(await f.handle.completion).toBe('closed');
    expect(f.events.slice(-4)).toEqual(['destroy', 'connections', 'storage', 'closed']);
    expect(f.published[1]?.receipt).toMatchObject({ kind: 'shutdown', closeDisposition: 'closed',
      startupCompleted: true, ownedCleanupVerified: true, limitations: { externalCustodyProof: false } });
    expect(f.app.eventNames()).toEqual([]);
    expect(mocked.app.exit).not.toHaveBeenCalled();
  });

  it.each([
    [1, ['ready', 'reprove-1', 'hold'], 0, 0],
    [2, ['ready', 'reprove-1', 'session', 'proxy', 'reprove-2', 'connections', 'storage', 'hold'], 1, 0],
    [3, ['ready', 'reprove-1', 'session', 'proxy', 'reprove-2', 'window', 'menu', 'reprove-3',
      'destroy', 'connections', 'storage', 'hold'], 1, 1]
  ] as const)('refuses at boundary %i before its effect and drains only acquired owners', async (at, events, sessions, windows) => {
    const f = await actualFixture(at);
    expect(await f.handle.observed).toBe(false);
    expect(await f.done).toBe('hold');
    expect(await f.handle.completion).toBe('hold');
    expect(await f.handle.close()).toBe('hold');
    expect(f.events).toEqual(events);
    expect(mocked.reprove).toHaveBeenCalledTimes(at);
    expect(f.sessionModule.fromPartition).toHaveBeenCalledTimes(sessions);
    expect(f.constructed).toHaveBeenCalledTimes(windows);
    expect(f.window.loadFile).not.toHaveBeenCalled();
    expect(f.window.show).not.toHaveBeenCalled();
    expect(f.window.destroy).toHaveBeenCalledTimes(windows);
    expect(f.session.closeAllConnections).toHaveBeenCalledTimes(sessions);
    expect(f.session.clearStorageData).toHaveBeenCalledTimes(sessions);
    expect(f.app.eventNames()).toEqual([]);
    expect(f.publish).toHaveBeenCalledTimes(1);
    expect(f.published[0]?.receipt).toMatchObject({ kind: 'shutdown', closeDisposition: 'hold',
      startupCompleted: false, windowObserved: false, paintReady: false, ownedCleanupVerified: false });
    expect(mocked.app.exit).not.toHaveBeenCalled();
  });
});
