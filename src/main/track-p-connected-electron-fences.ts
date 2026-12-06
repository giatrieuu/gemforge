/** Shared RI-6 application-level fences. Internal, non-authorizing. */
import type * as Electron from 'electron';
import { validateTrackPNativeArtifactPin, type TrackPNativeArtifactPin } from './track-p-connected-native-manifest.js';
import type { TrackPNativeReceiptPaths } from './track-p-connected-native-receipts.js';
import { createTrackPConnectedWindowPolicy, type TrackPConnectedWindowPolicy, type TrackPConnectedWindowPolicyInput } from './track-p-connected-window-policy.js';
import { pathToFileURL } from 'node:url';
import { types } from 'node:util';

export const TRACK_P_CONNECTED_RENDERER_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self'; font-src 'self'; connect-src 'none'; form-action 'none'; base-uri 'none'; " +
  "frame-src 'none'; worker-src 'none'; object-src 'none'";
export const REFUSED = 'TRACK_P_CONNECTED_ELECTRON_REFUSED';
export const pathKeys = ['userData', 'sessionData', 'logs', 'crashDumps', 'temp', 'localAppData'] as const;
export const uuid = (v: unknown): v is string => typeof v === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
export function refuse(): never { throw new Error(REFUSED); }
export function identity(v: unknown): v is object {
  return typeof v === 'object' && v !== null && !types.isProxy(v) && !Array.isArray(v);
}
export function fields<K extends string, O extends string = never>(v: unknown, keys: readonly K[], optional: readonly O[] = []):
    Record<K, unknown> & Partial<Record<O, unknown>> {
  if (!identity(v)) refuse();
  const proto = Object.getPrototypeOf(v);
  if (proto !== null && proto !== Object.prototype) refuse();
  const allowed = new Set<PropertyKey>([...keys, ...optional]);
  if (Reflect.ownKeys(v).some(k => !allowed.has(k))) refuse();
  const out = Object.create(null);
  for (const key of [...keys, ...optional]) {
    const d = Object.getOwnPropertyDescriptor(v, key);
    if (!d && optional.includes(key as O)) continue;
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) refuse();
    out[key] = d.value;
  }
  return out;
}
export function method(v: unknown): v is (...args: never[]) => unknown {
  return typeof v === 'function' && !types.isProxy(v);
}
export function integer(v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && !Object.is(v, -0) && v >= min && v <= max;
}
export function timestamp(now: () => number): number {
  const t = now();
  if (!integer(t, 1)) refuse();
  return t;
}
export function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (e: Error) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
export interface TrackPElectronSessionSurface {
  readonly webRequest: Pick<Electron.WebRequest, 'onBeforeRequest' | 'onHeadersReceived'>;
  isPersistent(): boolean;
  getStoragePath(): string | null;
  setPermissionRequestHandler: Electron.Session['setPermissionRequestHandler'];
  setPermissionCheckHandler: Electron.Session['setPermissionCheckHandler'];
  setDevicePermissionHandler: Electron.Session['setDevicePermissionHandler'];
  setDisplayMediaRequestHandler: Electron.Session['setDisplayMediaRequestHandler'];
  setBluetoothPairingHandler: Electron.Session['setBluetoothPairingHandler'];
  setCertificateVerifyProc: Electron.Session['setCertificateVerifyProc'];
  setProxy: Electron.Session['setProxy'];
  clearStorageData: Electron.Session['clearStorageData'];
  closeAllConnections: Electron.Session['closeAllConnections'];
  on: Electron.Session['on'];
  off: Electron.Session['off'];
}
export type Window = Pick<Electron.BrowserWindow, 'webContents' | 'loadFile' | 'show' | 'destroy' | 'isDestroyed' | 'removeMenu' | 'on' | 'off'>;
export interface TrackPElectronReceiptContext {
  readonly runId: string;
  readonly role: 'primary' | 'restart';
  readonly pid: number;
  readonly creationFileTime: string;
  readonly artifactPin: TrackPNativeArtifactPin;
  readonly paths: TrackPNativeReceiptPaths;
  readonly now?: () => number;
}
export type WindowInput = Omit<TrackPConnectedWindowPolicyInput, 'session'>;
export function captureWindow(v: unknown): WindowInput {
  const w = fields(v, ['rendererRoot', 'rendererIndex', 'preload', 'assets']);
  if (!Array.isArray(w.assets) || types.isProxy(w.assets) || Object.getPrototypeOf(w.assets) !== Array.prototype ||
      w.assets.length > 256 || Reflect.ownKeys(w.assets).length !== w.assets.length + 1) refuse();
  const assets = [];
  for (let i = 0; i < w.assets.length; i++) {
    const d = Object.getOwnPropertyDescriptor(w.assets, String(i));
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) refuse();
    assets.push(Object.freeze(fields(d.value, ['relativePath', 'resourceType'])));
  }
  const captured = Object.freeze({ ...w, assets: Object.freeze(assets) }) as unknown as WindowInput;
  const p = createTrackPConnectedWindowPolicy({ ...captured, session: {} });
  if (pathToFileURL(captured.rendererIndex).href !== p.indexUrl) refuse();
  return captured;
}
export function captureContext(v: unknown, variant: 'runtime' | 'discovery') {
  const c = fields(v, ['runId', 'role', 'pid', 'creationFileTime', 'artifactPin', 'paths'], ['now']);
  if (!uuid(c.runId) || (c.role !== 'primary' && c.role !== 'restart') || !integer(c.pid, 1, 4294967295) ||
      typeof c.creationFileTime !== 'string' || !/^[1-9][0-9]{0,19}$/.test(c.creationFileTime) ||
      BigInt(c.creationFileTime) > 18446744073709551615n || (c.now !== undefined && !method(c.now))) refuse();
  const pin = validateTrackPNativeArtifactPin(c.artifactPin, c.artifactPin);
  if (pin.variant !== variant) refuse();
  const raw = fields(c.paths, pathKeys);
  for (const key of pathKeys) {
    const p = raw[key];
    if (typeof p !== 'string' || p.length > 4096 || !/^[A-Z]:\\/.test(p) ||
        /[\x00-\x1f\x7f-\x9f\uD800-\uDFFF<>"/|?*%#~\p{Cf}]/u.test(p) || p.normalize('NFC') !== p ||
        p.slice(3).split('\\').length > 64 ||
        p.slice(3).split('\\').some(s => !s || s.length > 255 || s === '.' || s === '..' || /[:]/.test(s) ||
          /^\s|[.\s]$/.test(s) || /^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])$/i.test(s.split('.')[0]!.trimEnd()))) refuse();
  }
  const paths = Object.freeze({ ...raw }) as TrackPNativeReceiptPaths;
  const runtime = paths.userData.slice(0, -'userData'.length);
  if (!runtime.endsWith('\\outputs\\gf-g2-20261130\\native-pragmatic-runs-v1\\' + c.runId + '\\runtime\\') ||
      pathKeys.slice(0, 5).some(k => paths[k] !== runtime + k)) refuse();
  const rt = runtime.slice(0, -'runtime\\'.length - 1).toUpperCase(), local = paths.localAppData.toUpperCase();
  if (local === rt || local.startsWith(rt + '\\') || rt.startsWith(local + '\\')) refuse();
  return Object.freeze({ runId: c.runId, role: c.role, pid: c.pid, creationFileTime: c.creationFileTime,
    artifactPin: pin, paths, now: (c.now ?? Date.now) as () => number });
}
export const locks = Object.freeze({ projectLock: true, secretsShield: true, readOnly: true });
export const capabilities = Object.freeze({ pairing: false, modelModeObservation: false, send: false, draftSubmission: false,
  queue: false, replay: false, toolDispatch: false, workers: false, osFallback: false, goal: false, automation: false,
  provider: false, plugins: false, controlApi: false, tunnel: false, updates: false });
export const limitations = Object.freeze({ appLevelOnly: true, osContainmentProof: false, externalCustodyProof: false,
  pixelVerificationProof: false, crashAtomicPublication: false, networkActive: false });
export const sessions = new WeakSet<object>(), windows = new WeakSet<object>(), webContents = new WeakSet<object>();

type FenceState = {
  requestId: number | undefined; createdContents: Electron.WebContents | undefined;
  closedSeen: boolean; closeListenerInstalled: boolean; initialFrame: boolean; navigated: boolean;
  frame: Electron.WebFrameMain | undefined; frameProcess: number | undefined; frameRouting: number | undefined;
  committed: boolean; loadSeen: boolean; paintSeen: boolean;
  readonly initialLoad: boolean; readonly contents: Electron.WebContents | undefined;
  readonly policy: TrackPConnectedWindowPolicy | undefined;
  readonly phase: 'starting' | 'live' | 'closing' | 'terminal';
  readonly creating: boolean; readonly destroyRequested: boolean;
};
interface FenceHooks<O> {
  app: Pick<Electron.App, 'on' | 'off'>; appCleanups: Array<() => void>;
  live(): boolean; closingLive(): boolean; guard(): void; invalidate(): void;
  step<T>(work: () => T): T;
  liveMethod<T extends (...args: never[]) => unknown>(owner: object, get: () => T): T;
  event(work: () => void): void; ownerLive(): void; topFrame(frame: Electron.WebFrameMain): void;
  observation(): O;
  onNavigation(w: Window, wc: Electron.WebContents, url: string): void;
  onCommit(): void; onLoad(obs: O): void; onPaint(obs: O): void;
  onClosed(w: Window, wc: Electron.WebContents): void; signalClosed(): void; onClose(): void;
}
export function createTrackPElectronFences<O>(state: FenceState, h: FenceHooks<O>) {
  const { app, appCleanups, live, closingLive, guard, invalidate, step, liveMethod, event, ownerLive, topFrame, observation } = h;
  function installSession(s: TrackPElectronSessionSurface): void {
    type Request = Pick<Electron.OnBeforeRequestListenerDetails, 'webContents' | 'webContentsId' | 'frame' | 'resourceType' | 'method' | 'url' | 'id'>;
    function allow(d: Request, headers: boolean): boolean {
      if (!live() || !state.initialLoad || !state.contents || !state.policy || !identity(d)) return false;
      if (step(() => d.webContents) !== state.contents) return false;
      ownerLive();
      const id = step(() => d.webContentsId);
      if (id !== undefined && id !== step(() => state.contents!.id)) return false;
      const resourceType = step(() => d.resourceType), f = step(() => d.frame);
      const method = step(() => d.method), url = step(() => d.url), rid = step(() => d.id);
      if (resourceType === 'mainFrame') {
        if ((!headers && state.requestId !== undefined) || (headers && (state.requestId === undefined || rid !== state.requestId))) {
          if (!headers) invalidate();
          return false;
        }
        if (!integer(rid) || (f != null && (f !== step(() => state.contents!.mainFrame) || step(() => f.parent) !== null))) return false;
      } else {
        if (!state.frame || f !== state.frame) return false;
        observation();
      }
      const ok = state.policy.matchesRequest({ url, method, resourceType, isMainFrame: true }) && live();
      if (ok && resourceType === 'mainFrame' && !headers) state.requestId = rid;
      return ok;
    }
    const requests = step(() => s.webRequest);
    if (!identity(requests)) refuse();
    liveMethod(requests, () => requests.onBeforeRequest)((details, callback) => {
      let allowed = false;
      try { allowed = allow(details, false); } catch { invalidate(); }
      try { callback({ cancel: !allowed || !live() }); } catch { invalidate(); }
    });
    liveMethod(requests, () => requests.onHeadersReceived)((details, callback) => {
      let response: Electron.HeadersReceivedResponse = { cancel: true };
      try {
        if (allow(details, true)) {
          const headers: Record<string, string[]> = Object.create(null);
          const raw = step(() => details.responseHeaders) ?? {};
          if (!identity(raw) || (Object.getPrototypeOf(raw) !== Object.prototype && Object.getPrototypeOf(raw) !== null)) refuse();
          for (const key of Reflect.ownKeys(raw)) {
            if (typeof key !== 'string') refuse();
            const d = Object.getOwnPropertyDescriptor(raw, key);
            if (!d?.enumerable || !Object.hasOwn(d, 'value')) refuse();
            const value: unknown = d.value;
            if (!['content-security-policy', 'content-security-policy-report-only', 'x-content-type-options'].includes(key.toLowerCase()))
              if (typeof value === 'string') headers[key] = [value];
              else {
                if (!Array.isArray(value) || types.isProxy(value) || Reflect.ownKeys(value).length !== value.length + 1) refuse();
                const captured: string[] = [];
                for (let i = 0; i < value.length; i++) {
                  const row = Object.getOwnPropertyDescriptor(value, String(i));
                  if (!row?.enumerable || !Object.hasOwn(row, 'value') || typeof row.value !== 'string') refuse();
                  captured.push(row.value);
                }
                headers[key] = captured;
              }
          }
          headers['Content-Security-Policy'] = [TRACK_P_CONNECTED_RENDERER_CSP];
          headers['X-Content-Type-Options'] = ['nosniff'];
          guard(); response = { responseHeaders: headers };
        }
      } catch { invalidate(); }
      try { callback(response); } catch { invalidate(); }
    });
    const safe = (fn: () => void) => { try { fn(); } catch { /* denial only */ } };
    liveMethod(s, () => s.setPermissionRequestHandler)((_wc, _permission, cb) => safe(() => cb(false)));
    liveMethod(s, () => s.setPermissionCheckHandler)(() => false);
    liveMethod(s, () => s.setDevicePermissionHandler)(() => false);
    liveMethod(s, () => s.setDisplayMediaRequestHandler)((_req, cb) => safe(() => cb({})));
    liveMethod(s, () => s.setBluetoothPairingHandler)((_details, cb) => safe(() => cb({ confirmed: false })));
    liveMethod(s, () => s.setCertificateVerifyProc)((_req, cb) => safe(() => cb(-2)));
    const on = liveMethod(s, () => s.on);
    on('will-download', (ev, item) => { safe(() => ev.preventDefault()); safe(() => item.cancel()); });
    on('select-usb-device', (ev, _details, cb) => { safe(() => ev.preventDefault()); safe(() => cb()); });
    on('select-hid-device', (ev, _details, cb) => { safe(() => ev.preventDefault()); safe(() => cb()); });
    on('select-serial-port', (ev, _ports, _wc, cb) => { safe(() => ev.preventDefault()); safe(() => cb('')); });
    on('select-webauthn-account', (ev, _details, cb) => { safe(() => ev.preventDefault()); safe(() => cb()); });
    on('file-system-access-restricted', (ev, _details, cb) => { safe(() => ev.preventDefault()); safe(() => cb('deny')); });
  }
  function installApp(): void {
    const second = () => {};
    const beforeQuit = (ev: Electron.Event) => { if (state.phase !== 'terminal') { ev.preventDefault(); invalidate(); } };
    const willQuit = beforeQuit;
    const allClosed = () => {};
    const created = (_ev: Electron.Event, wc: Electron.WebContents) => event(() => {
      if (state.creating && !state.createdContents && identity(wc)) { state.createdContents = wc; return; }
      if (wc !== state.contents) {
        if (identity(wc)) liveMethod(wc, () => wc.setWindowOpenHandler)(() => ({ action: 'deny' }));
        refuse();
      }
      // A duplicate creation observation is not a second initial window.
      refuse();
    });
    const on = liveMethod(app, () => app.on);
    const off = step(() => app.off);
    if (!method(off)) refuse();
    function add(register: () => void, remove: () => void) {
      guard(); appCleanups.push(remove); register(); guard();
    }
    add(() => on('second-instance', second), () => Reflect.apply(off, app, ['second-instance', second]));
    add(() => on('before-quit', beforeQuit), () => Reflect.apply(off, app, ['before-quit', beforeQuit]));
    add(() => on('will-quit', willQuit), () => Reflect.apply(off, app, ['will-quit', willQuit]));
    add(() => on('window-all-closed', allClosed), () => Reflect.apply(off, app, ['window-all-closed', allClosed]));
    add(() => on('web-contents-created', created), () => Reflect.apply(off, app, ['web-contents-created', created]));
  }
  function installCloseListener(w: Window, wc: Electron.WebContents): void {
    liveMethod(w, () => w.on)('closed', () => {
      if (state.phase === 'terminal') return;
      if (!state.destroyRequested || !closingLive() || state.closedSeen) { invalidate(); return; }
      state.closedSeen = true;
      h.onClosed(w, wc);
      h.signalClosed();
    });
    state.closeListenerInstalled = true;
  }
  function installWindow(w: Window, wc: Electron.WebContents): void {
    const prevent = (ev: Electron.Event) => { try { ev.preventDefault(); } catch { /* keep refusal */ } };
    const preventLoss = (ev: Electron.Event) => { prevent(ev); invalidate(); };
    const loss = () => invalidate();
    liveMethod(wc, () => wc.setWindowOpenHandler)(() => ({ action: 'deny' }));
    const on = liveMethod(wc, () => wc.on), windowOn = liveMethod(w, () => w.on);
    on('will-navigate', preventLoss);
    on('will-frame-navigate', preventLoss);
    on('will-redirect', preventLoss);
    on('did-redirect-navigation', loss);
    on('did-navigate-in-page', loss);
    on('will-attach-webview', preventLoss);
    on('will-prevent-unload', prevent);
    // The denied popup is not a second owned window. Do not adopt or
    // destroy an arbitrary child object delivered by the mock event.
    on('did-create-window', loss);
    on('login', (ev, _d, _a, cb) => { prevent(ev); try { cb(); } finally { invalidate(); } });
    on('certificate-error', (ev, _u, _e, _c, cb) => { prevent(ev); try { cb(false); } finally { invalidate(); } });
    on('select-bluetooth-device', (ev, _devices, cb) => { prevent(ev); try { cb(''); } catch {} });
    on('select-client-certificate', (ev, _u, _list, cb) => { prevent(ev); try { cb(undefined as never); } catch {} });
    on('did-fail-load', loss);
    on('did-fail-provisional-load', loss);
    on('preload-error', loss);
    on('render-process-gone', loss);
    on('unresponsive', loss);
    on('destroyed', () => { if (!state.destroyRequested || !closingLive()) invalidate(); });
    on('frame-created', (_ev, details) => event(() => {
      if (state.initialFrame || state.committed) refuse();
      const f = step(() => details.frame);
      if (!identity(f) || f !== step(() => wc.mainFrame) || step(() => f.parent) !== null) refuse();
      state.initialFrame = true;
    }));
    on('did-start-navigation', details => event(() => {
      if (!state.initialLoad || state.navigated || step(() => details.isSameDocument) !== false ||
          step(() => details.isMainFrame) !== true || step(() => details.url) !== state.policy!.indexUrl) refuse();
      const f = step(() => details.frame);
      if (f != null && (f !== step(() => wc.mainFrame) || step(() => f.parent) !== null)) refuse();
      ownerLive();
      state.navigated = true;
      h.onNavigation(w, wc, state.policy!.indexUrl);
    }));
    on('did-frame-navigate', (_ev, url, _code, _text, main, proc, routing) => event(() => {
      if (!state.navigated || state.committed || main !== true || url !== state.policy!.indexUrl ||
          !integer(proc, 1) || !integer(routing, 1)) refuse();
      ownerLive();
      const f = step(() => wc.mainFrame);
      if (!f) refuse();
      topFrame(f);
      if (step(() => f.url) !== url || step(() => f.processId) !== proc || step(() => f.routingId) !== routing) refuse();
      state.frame = f; state.frameProcess = proc; state.frameRouting = routing; state.committed = true;
      h.onCommit();
    }));
    on('did-finish-load', () => event(() => {
      if (!state.committed || state.loadSeen) refuse();
      const obs = observation(); state.loadSeen = true;
      h.onLoad(obs);
    }));
    windowOn('ready-to-show', () => event(() => {
      if (!state.committed || state.paintSeen) refuse();
      const obs = observation(); state.paintSeen = true;
      h.onPaint(obs);
    }));
    windowOn('page-title-updated', prevent);
    windowOn('unresponsive', loss);
    windowOn('close', ev => {
      if (state.phase !== 'terminal') { prevent(ev); h.onClose(); }
    });
  }
  return { installSession, installApp, installCloseListener, installWindow };
}
