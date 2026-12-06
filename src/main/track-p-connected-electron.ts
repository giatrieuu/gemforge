/** RI-6/D5c injected runtime and Discovery fixture wrappers only.
 * The native Discovery entry has no edge to this runtime/IPC module. */
import type * as Electron from 'electron';
import { assertTrackPConnectedContext, assertTrackPPreferenceStore, assertTrackPPreferenceBootMode,
  assertTrackPPreferenceAuthority, type TrackPPreferenceRun, type TrackPPreferenceStore } from './track-p-connected-admission.js';
import type { TrackPConnectedIpcHandler, TrackPConnectedIpcOptions } from './track-p-connected-ipc.js';
import type { TrackPNativePreferencePin } from './track-p-connected-native-manifest.js';
import { buildTrackPNativeReceiptPublication, type TrackPNativeReceiptSink, type TrackPNativeReceiptPublication } from './track-p-connected-native-receipts.js';
import { createTrackPDiscoveryReceiptFixtureBinding } from './track-p-connected-discovery-receipts.js';
import { startTrackPConnectedBootFixture, type TrackPConnectedBootFixture, type TrackPFoundationEnvironment,
  type TrackPFoundationModules } from './track-p-connected-runtime.js';
import { TRACK_P_WINDOW_STARTUP_MS, TRACK_P_WINDOW_DRAIN_MS,
  type TrackPWindowLifecycleReceipt } from './track-p-connected-window-lifecycle.js';
import { createTrackPConnectedWindowPolicy, type TrackPConnectedWindowPolicy } from './track-p-connected-window-policy.js';
import { randomUUID } from 'node:crypto';
import { types } from 'node:util';

import { TRACK_P_CONNECTED_RENDERER_CSP as CSP, REFUSED, pathKeys, uuid, refuse, identity, fields, method,
  integer, timestamp, deferred, captureWindow, captureContext, locks, capabilities, limitations, sessions, windows, webContents,
  createTrackPElectronFences, type Window, type WindowInput, type TrackPElectronSessionSurface as SharedSessionSurface,
  type TrackPElectronReceiptContext as SharedReceiptContext } from './track-p-connected-electron-fences.js';
import { startTrackPDiscoveryWindow } from './track-p-connected-discovery-window.js';
export const TRACK_P_CONNECTED_RENDERER_CSP = CSP;
const IPC_REFUSED = 'TRACK_P_CONNECTED_IPC_REFUSED';
const deny = () => ({ ok: false, error: IPC_REFUSED } as const);
const channels = new Set(['state:get', 'projects:list', 'geminiModels:get', 'gemini:enrollmentStatus',
  'trackP:preferencesGet', 'trackP:preferencesSave', 'trackP:bootChallenge', 'trackP:paintReady']);
function mockOnly(): void { if (process.versions.electron !== undefined) refuse(); }
export type TrackPElectronSessionSurface = SharedSessionSurface;
export type TrackPElectronReceiptContext = SharedReceiptContext;
export interface TrackPElectronModuleSurface {
  readonly app: Pick<Electron.App, 'whenReady' | 'isReady' | 'on' | 'off'>;
  readonly session: Readonly<{
    fromPartition(partition: string, options?: Electron.FromPartitionOptions): TrackPElectronSessionSurface;
    readonly defaultSession: unknown;
  }>;
  readonly BrowserWindow: new (options?: Electron.BrowserWindowConstructorOptions) => Window;
  readonly ipcMain: Pick<Electron.IpcMain, 'handle' | 'removeHandler'>;
}
// Instantiating this assertion at type level catches actual API drift.
const electronSurfaceParity: typeof import('electron') extends TrackPElectronModuleSurface ? true : never = true;
void electronSurfaceParity;
export interface TrackPElectronDiscoveryOptions {
  readonly electron: TrackPElectronModuleSurface;
  readonly bootId: string;
  readonly window: WindowInput;
  readonly receiptContext: TrackPElectronReceiptContext;
  readonly receiptSink: TrackPNativeReceiptSink;
  readonly showWindow?: boolean;
}
export interface TrackPElectronDiscoveryHandle {
  readonly observed: Promise<boolean>;
  readonly partition: string;
  close(): Promise<'closed' | 'hold'>;
}
export interface TrackPElectronBootOptions {
  readonly electron: TrackPElectronModuleSurface;
  readonly run: TrackPPreferenceRun;
  readonly store: TrackPPreferenceStore;
  readonly environment: TrackPFoundationEnvironment;
  readonly window: WindowInput;
  readonly load: () => Promise<TrackPFoundationModules>;
  readonly receiptContext: TrackPElectronReceiptContext;
  readonly readPreferencePin: () => TrackPNativePreferencePin;
  readonly receiptSink: TrackPNativeReceiptSink;
  readonly ipcScope?: 'ipcMain' | 'webContents';
}
export interface TrackPElectronBootHandle {
  readonly ready: TrackPConnectedBootFixture['ready'];
  readonly windowReady: Promise<boolean>;
  readonly partition: string;
  close(): Promise<'closed' | 'hold'>;
}
type Reply = Awaited<ReturnType<TrackPConnectedIpcHandler>>;
type IpcTarget = Pick<Electron.IpcMain, 'handle' | 'removeHandler'>;

function bridge(target: IpcTarget, usable: () => boolean, admitting: () => boolean,
  finish?: (channel: string, reply: Reply) => Promise<Reply>,
  requestAllowed: (channel: string) => boolean = () => true): TrackPConnectedIpcOptions['ipc'] {
  mockOnly();
  if (!identity(target) || !method(target.handle) || !method(target.removeHandler)) refuse();
  const handle = target.handle, remove = target.removeHandler;
  const owned = new Set<string>();
  const live = () => admitting() && usable() && admitting();
  const enter = (channel: string) => requestAllowed(channel) && live() && requestAllowed(channel);
  return Object.freeze({
    handle(channel: string, listener: TrackPConnectedIpcHandler) {
      if (!channels.has(channel) || owned.has(channel) || !method(listener) || !live()) refuse();
      handle.call(target, channel, async (event, ...args: unknown[]) => {
        try {
          if (!owned.has(channel) || !enter(channel) || !identity(event)) return deny();
          const sender = event.sender;
          if (!enter(channel)) return deny();
          const senderFrame = event.senderFrame;
          if (!enter(channel)) return deny();
          const reply = await listener(Object.freeze({ sender, senderFrame }), ...args);
          if (!live()) return deny();
          return finish ? await finish(channel, reply) : reply;
        } catch { return deny(); }
      });
      owned.add(channel);
    },
    removeHandler(channel: string) {
      if (!owned.delete(channel) || !usable()) refuse();
      remove.call(target, channel);
    }
  });
}
export function createTrackPElectronIpcBridge(target: IpcTarget, isTargetUsable: () => boolean = () => true):
    TrackPConnectedIpcOptions['ipc'] {
  if (!method(isTargetUsable)) refuse();
  return bridge(target, isTargetUsable, () => true);
}

function capturePin(v: unknown, revision: number | undefined): TrackPNativePreferencePin {
  const p = fields(v, ['revision', 'sha256', 'bytes']);
  if (!integer(p.revision) || p.revision !== revision || typeof p.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(p.sha256) || !integer(p.bytes, 1, 65536)) refuse();
  return Object.freeze({ revision: p.revision, sha256: p.sha256, bytes: p.bytes });
}
function samePin(a: TrackPNativePreferencePin, b: TrackPNativePreferencePin): boolean {
  return a.revision === b.revision && a.sha256 === b.sha256 && a.bytes === b.bytes;
}
const runs = new WeakSet<object>();

function startAdapter(input: unknown) {
  mockOnly();
  const variant = 'runtime' as const;
  const raw = fields(input, ['electron', 'run', 'store', 'environment', 'window', 'load', 'receiptContext', 'readPreferencePin', 'receiptSink'], ['ipcScope']);
  const o = raw as unknown as TrackPElectronBootOptions;
  const context = captureContext(o.receiptContext, variant);
  const windowInput = captureWindow(o.window);
  const sink = fields(o.receiptSink, ['publish']);
  if (!method(sink.publish) || !identity(o.electron)) refuse();
  const publish = sink.publish as TrackPNativeReceiptSink['publish'];
  const e = fields(o.electron, ['app', 'session', 'BrowserWindow', 'ipcMain']) as unknown as TrackPElectronModuleSurface;
  if (!identity(e.app) || !identity(e.session) || !method(e.BrowserWindow)) refuse();
  const app = e.app, moduleSession = e.session, BrowserWindow = e.BrowserWindow;
    assertTrackPConnectedContext(o.run);
    assertTrackPPreferenceStore(o.run, o.store);
    assertTrackPPreferenceBootMode(o.run, o.store, false);
    assertTrackPPreferenceAuthority(o.run, o.store);
    if (runs.has(o.run) || o.run.id !== context.runId || pathKeys.some(k => o.run[k] !== context.paths[k]) ||
        !method(o.readPreferencePin) || !method(o.load) ||
        (o.ipcScope !== undefined && o.ipcScope !== 'ipcMain' && o.ipcScope !== 'webContents')) refuse();
    const env = fields(o.environment, ['readEnv', 'readCwd', 'setCwd', 'setTemp']);
    if (Object.values(env).some(v => !method(v))) refuse();
    const environment = Object.freeze(env) as unknown as TrackPFoundationEnvironment;
    runs.add(o.run);

  const now = context.now;
  let bootId: string | undefined;
  const partition = 'track-p-connected-' + (bootId ?? randomUUID());
  const startupDeadline = performance.now() + TRACK_P_WINDOW_STARTUP_MS;
  if (!Number.isFinite(startupDeadline)) refuse();
  const startedAt = timestamp(now);
  const ready = deferred<Awaited<TrackPConnectedBootFixture['ready']>>();
  void ready.promise.catch(() => {});
  const observed = deferred<boolean>(), closed = deferred<void>();
  let phase: 'starting' | 'live' | 'closing' | 'terminal' = 'starting';
  let closeDeadline = 0, closingAt: number | undefined, closeTask: Promise<'closed' | 'hold'> | undefined;
  let held = false, readyPublished = false, cleanupDone = false, cleanupTask: Promise<void> | undefined;
  let startCandidate: TrackPNativeReceiptPublication | undefined, stopCandidate: TrackPNativeReceiptPublication | undefined;
  let startupPin: TrackPNativePreferencePin | undefined, revision: number | undefined;
  let startupTimer: ReturnType<typeof setTimeout>;
  let ses: TrackPElectronSessionSurface | undefined, win: Window | undefined, contents: Electron.WebContents | undefined;
  let policy: TrackPConnectedWindowPolicy | undefined, frame: Electron.WebFrameMain | undefined;
  let frameProcess: number | undefined, frameRouting: number | undefined, boot: TrackPConnectedBootFixture | undefined;
  let creating = false, createdContents: Electron.WebContents | undefined, checkingEvent = false;
  let initialLoad = false, requestId: number | undefined, initialFrame = false, navigated = false, committed = false;
  let loadSeen = false, loadResolved = false, paintSeen = false, showSeen = false, destroyRequested = false, closedSeen = false;
  let publishing = false, closeListenerInstalled = false, invalidationForwarded = false;
  const appCleanups: Array<() => void> = [];
  function live(): boolean {
    return !held && (phase === 'live' || (phase === 'starting' && performance.now() < startupDeadline));
  }
  function closingLive(): boolean {
    return phase === 'closing' && performance.now() < closeDeadline;
  }
  function guard(): void { if (!live()) refuse(); }
  function closeGuard(): void { if (!closingLive()) refuse(); }
  function cleanGuard(): void { closeGuard(); if (held) refuse(); }
  function step<T>(work: () => T): T { guard(); const v = work(); guard(); return v; }
  function closeStep<T>(work: () => T): T { closeGuard(); const v = work(); closeGuard(); return v; }
  function invoke<T>(owner: object, get: () => (...args: never[]) => T, ...args: unknown[]): T {
    const fn = step(get);
    if (!method(fn)) refuse();
    return step(() => Reflect.apply(fn, owner, args) as T);
  }
  /** Preserve Electron's overloaded listener signatures while guarding the
   * method lookup separately from its invocation. */
  function liveMethod<T extends (...args: never[]) => unknown>(owner: object, get: () => T): T {
    const fn = step(get);
    if (!method(fn)) refuse();
    return ((...args: unknown[]) => step(() => Reflect.apply(fn, owner, args))) as unknown as T;
  }
  function closeInvoke<T>(owner: object, get: () => (...args: never[]) => T, ...args: unknown[]): T {
    const fn = closeStep(get);
    if (!method(fn)) refuse();
    return closeStep(() => Reflect.apply(fn, owner, args) as T);
  }
  function forwardInvalidation(): void {
    if (!boot || !win || !contents || invalidationForwarded) return;
    invalidationForwarded = true;
    boot.invalidate(win, contents);
  }
  function invalidate(): void {
    if (phase === 'terminal') return;
    held = true;
    void beginClose(false);
  }
  function event(work: () => void): void {
    if (!live()) { if (phase === 'starting') invalidate(); return; }
    if (checkingEvent || publishing) { invalidate(); return; }
    checkingEvent = true;
    try { work(); guard(); } catch { invalidate(); } finally { checkingEvent = false; }
  }
  function ownerLive(): void {
    if (!win || !contents || !ses || invoke(win, () => win!.isDestroyed) !== false ||
        step(() => win!.webContents) !== contents || invoke(contents, () => contents!.isDestroyed) !== false ||
        step(() => contents!.session) !== ses) refuse();
  }
  function topFrame(f: Electron.WebFrameMain): void {
    if (!identity(f) || invoke(f, () => f.isDestroyed) !== false || step(() => f.detached) !== false ||
        step(() => f.parent) !== null || step(() => f.top) !== f) refuse();
    const children = step(() => f.frames);
    if (!Array.isArray(children) || types.isProxy(children) || children.length !== 0) refuse();
  }
  function observation() {
    ownerLive();
    if (!frame || step(() => contents!.mainFrame) !== frame) refuse();
    topFrame(frame);
    if (step(() => frame!.url) !== policy!.indexUrl || step(() => frame!.processId) !== frameProcess ||
        step(() => frame!.routingId) !== frameRouting) refuse();
    return Object.freeze({ owner: win!, contents: contents!, frame, indexUrl: policy!.indexUrl,
      epoch: 1, ownerDestroyed: false, contentsDestroyed: false });
  }
  function common(kind: 'startup' | 'shutdown') {
    if (!bootId || bootId === context.runId) refuse();
    const pin = context.artifactPin;
    return { schema: 1, kind, build: pin.build, lane: pin.lane, variant,
      runId: context.runId, bootId, role: context.role, sequence: context.role === 'primary' ? 1 : 3,
      pid: context.pid, creationFileTime: context.creationFileTime,
      receiptName: 'evidence/' + bootId + '-' + kind + '.json',
      artifactPin: pin, policyId: pin.policyId, policySha256: pin.policySha256,
      paths: context.paths, locks, capabilities };
  }
  function startupPublication(pin: TrackPNativePreferencePin | null): TrackPNativeReceiptPublication {
    const emittedAt = step(() => timestamp(now));
    return buildTrackPNativeReceiptPublication({ ...common('startup'), stage: 'live',
      timestamps: { startedAt, emittedAt }, startupOutcome: 'ready',
      windowObserved: true, paintReady: true, bootReadyAuthority: true, preferences: pin, limitations });
  }
  function shutdownPublication(clean: boolean, pin: TrackPNativePreferencePin | null): TrackPNativeReceiptPublication {
    if (closingAt === undefined) refuse();
    if (clean) cleanGuard();
    const emittedAt = closeStep(() => timestamp(now));
    if (clean) cleanGuard();
    return buildTrackPNativeReceiptPublication({ ...common('shutdown'), stage: clean ? 'closed' : 'closing',
      timestamps: { startedAt, closingAt, emittedAt }, closeDisposition: clean ? 'closed' : 'hold',
      startupCompleted: readyPublished, windowObserved: committed, paintReady: paintSeen,
      preferences: clean ? pin : null, ownedCleanupVerified: clean, limitations });
  }
  function emit(publication: TrackPNativeReceiptPublication, cleanClose = false): void {
    const check = cleanClose
      ? publication.receipt.kind === 'shutdown' && publication.receipt.closeDisposition === 'closed' ? cleanGuard : closeGuard
      : guard;
    check();
    if (publishing) refuse();
    publishing = true;
    try { if (publish(publication) !== true) refuse(); check(); }
    finally { publishing = false; }
  }
  function acceptStartup(): void {
    guard();
    if (!committed || !loadSeen || !loadResolved || !paintSeen || readyPublished) refuse();
    observation();
    if (!startCandidate || !showSeen) refuse();
    // The RI-5 candidate was validated before final confirmation. Only
    // this continuation of its confirmed windowReady may publish it.
    emit(startCandidate);
    observation();
    readyPublished = true;
    phase = 'live';
    clearTimeout(startupTimer);
    observed.resolve(true);
  }
  function candidate(receipt: TrackPWindowLifecycleReceipt): boolean {
    try {
      if (receipt.synthetic !== true || receipt.disposition !== 'candidate' || receipt.epoch !== 1 ||
          receipt.runId !== context.runId || !uuid(receipt.bootId) || receipt.bootId === context.runId ||
          (bootId !== undefined && bootId !== receipt.bootId)) refuse();
      bootId = receipt.bootId;
      const readPin = o.readPreferencePin;
      if (receipt.phase === 'startup') {
        guard();
        if (startCandidate || !receipt.startupPredicatesObserved || !showSeen) refuse();
        startupPin = step(() => capturePin(readPin(), revision));
        startCandidate = startupPublication(startupPin);
      } else {
        cleanGuard();
        if (stopCandidate || !receipt.startupCompleted || !receipt.cleanupPredicatesObserved ||
            !readyPublished || !cleanupDone || !startupPin) refuse();
        const pin = closeStep(() => capturePin(readPin(), revision));
        cleanGuard();
        if (pin.revision < startupPin.revision ||
            (pin.revision === startupPin.revision && !samePin(pin, startupPin))) refuse();
        // Pre-release validation only. The receipt is staged, never
        // sent to the sink until the real RI-5 close has resolved.
        stopCandidate = shutdownPublication(true, pin);
      }
      return true;
    } catch { held = true; return false; }
  }

  const { installSession, installApp, installCloseListener, installWindow } = createTrackPElectronFences({
    get requestId() { return requestId; }, set requestId(value) { requestId = value; },
    get createdContents() { return createdContents; }, set createdContents(value) { createdContents = value; },
    get closedSeen() { return closedSeen; }, set closedSeen(value) { closedSeen = value; },
    get closeListenerInstalled() { return closeListenerInstalled; }, set closeListenerInstalled(value) { closeListenerInstalled = value; },
    get initialFrame() { return initialFrame; }, set initialFrame(value) { initialFrame = value; },
    get navigated() { return navigated; }, set navigated(value) { navigated = value; },
    get frame() { return frame; }, set frame(value) { frame = value; },
    get frameProcess() { return frameProcess; }, set frameProcess(value) { frameProcess = value; },
    get frameRouting() { return frameRouting; }, set frameRouting(value) { frameRouting = value; },
    get committed() { return committed; }, set committed(value) { committed = value; },
    get loadSeen() { return loadSeen; }, set loadSeen(value) { loadSeen = value; },
    get paintSeen() { return paintSeen; }, set paintSeen(value) { paintSeen = value; },
    get initialLoad() { return initialLoad; },
    get contents() { return contents; },
    get policy() { return policy; },
    get phase() { return phase; },
    get creating() { return creating; },
    get destroyRequested() { return destroyRequested; }
  }, {
    app, appCleanups, live, closingLive, guard, invalidate, step, liveMethod, event, ownerLive, topFrame, observation,
    onNavigation(w, wc, url) { if (boot && !boot.navigationStarted({ owner: w, contents: wc, url, isMainFrame: true })) refuse(); },
    onCommit() { if (boot && !boot.documentCommitted(observation())) refuse(); },
    onLoad(obs) { if (boot && !boot.loadCompleted(obs)) refuse(); },
    onPaint(obs) { if (boot && !boot.paintObserved(obs)) refuse(); },
    onClosed(w, wc) { if (boot && !boot.windowClosed(w, wc)) held = true; },
    signalClosed() { closed.resolve(); }, onClose() { void beginClose(true); }
  });
  async function loadFile(): Promise<void> {
    guard();
    if (initialLoad || !win) refuse();
    initialLoad = true;
    await invoke(win, () => win!.loadFile, windowInput.rendererIndex);
    guard();
    loadResolved = true;
  }
  function removeAppListeners(): void {
    let failed = false;
    while (appCleanups.length && closingLive()) {
      const remove = appCleanups.pop()!;
      try { closeStep(remove); } catch { failed = true; }
    }
    if (failed || appCleanups.length) refuse();
  }
  function cleanup(): Promise<void> {
    if (cleanupTask) return cleanupTask;
    cleanupTask = Promise.resolve().then(async () => {
      closeGuard();
      if (win) {
        if (!closedSeen) {
          if (closeInvoke(win, () => win!.isDestroyed) !== false || destroyRequested) refuse();
          destroyRequested = true;
          closeInvoke(win, () => win!.destroy);
          if (!closeListenerInstalled) refuse();
          await closed.promise;
          closeGuard();
        }
        if (!closedSeen) refuse();
      }
      removeAppListeners();
      if (ses) {
        await closeInvoke(ses, () => ses!.closeAllConnections);
        closeGuard();
        await closeInvoke(ses, () => ses!.clearStorageData);
        closeGuard();
      }
      closeGuard();
      cleanupDone = true;
    });
    return cleanupTask;
  }
  function beginClose(graceful: boolean): Promise<'closed' | 'hold'> {
    if (closeTask) {
      if (!graceful && phase !== 'terminal') { held = true; forwardInvalidation(); }
      return closeTask;
    }
    const wasReady = readyPublished && live();
    held ||= !graceful || !wasReady;
    phase = 'closing';
    clearTimeout(startupTimer);
    closeDeadline = performance.now() + TRACK_P_WINDOW_DRAIN_MS;
    const done = deferred<'closed' | 'hold'>();
    closeTask = done.promise;
    ready.reject(new Error(REFUSED)); observed.resolve(false);
    let timer: ReturnType<typeof setTimeout>;
    function terminal(result: 'closed' | 'hold') {
      if (phase === 'terminal') return;
      phase = 'terminal'; held ||= result === 'hold'; clearTimeout(timer);
      done.resolve(held ? 'hold' : result);
    }
    timer = setTimeout(() => {
      held = true;
      forwardInvalidation();
      terminal('hold');
    }, Math.max(0, closeDeadline - performance.now()));
    // Revoke a real boot synchronously, before cleanup or external work.
    if (held) forwardInvalidation();
    let bootClose = boot?.close();
    try { closingAt = closeStep(() => timestamp(now)); }
    catch { held = true; forwardInvalidation(); }
    void (async () => {
      let clean = false, attempted = false;
      try {
        // A synchronous callback during fixture construction may close the
        // adapter before the returned shell has been assigned. Join it once
        // that stack has unwound; never orphan a newly reserved store.
        if (!bootClose) {
          await Promise.resolve();
          if (boot) { if (held) forwardInvalidation(); bootClose = boot.close(); }
        }
        if (bootClose) await bootClose;
        else await cleanup();
        cleanGuard();
        if (!cleanupDone || !readyPublished || !stopCandidate) refuse();
        // The final RI-5 private proof and release have now succeeded.
        // Failure after release is adapter HOLD, never a claim of root custody.
        // Runtime publishes the exact private candidate: there is no fresh
        // clock, preference reader or other callback after root release.
        const pub = stopCandidate!;
        cleanGuard();
        attempted = true;
        emit(pub, true);
        clean = !held;
      } catch {
        held = true;
        if (closingLive()) {
          try { removeAppListeners(); } catch {}
          if (!attempted && bootId && closingAt !== undefined && closingLive()) {
            try { emit(shutdownPublication(false, null), true); } catch {}
          }
        }
      }
      terminal(clean ? 'closed' : 'hold');
    })();
    return closeTask;
  }

  startupTimer = setTimeout(invalidate, Math.max(0, startupDeadline - performance.now()));
  void (async () => {
    try {
      await invoke(app, () => app.whenReady);
      guard();
      if (invoke(app, () => app.isReady) !== true) refuse();
      const s = invoke(moduleSession, () => moduleSession.fromPartition, partition, { cache: false });
      if (!identity(s) || sessions.has(s) || s === step(() => moduleSession.defaultSession) ||
          invoke(s, () => s.isPersistent) !== false || invoke(s, () => s.getStoragePath) !== null) refuse();
      ses = s; sessions.add(s);
      policy = createTrackPConnectedWindowPolicy({ ...windowInput, session: s });
      installSession(s);
      await invoke(s, () => s.setProxy, { mode: 'direct' });
      guard();
      installApp();
      creating = true;
      try {
        win = new BrowserWindow({ width: 1080, height: 760, minWidth: 640, minHeight: 480, autoHideMenuBar: true,
          title: 'GemForge · Track P',
          ...policy.windowOptions, webPreferences: { ...policy.windowOptions.webPreferences, session: s as Electron.Session,
            allowRunningInsecureContent: false, navigateOnDragDrop: false, plugins: false, safeDialogs: true,
            disableDialogs: true, spellcheck: false, enableWebSQL: false, experimentalFeatures: false } });
      } finally { creating = false; }
      if (!identity(win) || windows.has(win)) { win = undefined; refuse(); }
      windows.add(win);
      guard();
      contents = step(() => win!.webContents);
      if (!identity(contents) || webContents.has(contents) || (createdContents && createdContents !== contents)) refuse();
      webContents.add(contents);
      installCloseListener(win, contents);
      ownerLive();
      invoke(win, () => win!.removeMenu);
      installWindow(win, contents);
      const target = o.ipcScope === 'webContents' ? step(() => contents!.ipc) : e.ipcMain;
      const usable = () => o.ipcScope !== 'webContents' || (!!contents && !closedSeen && contents.isDestroyed() === false);
      const ipc = bridge(target, usable, live, async (channel, reply) => {
        if (!live()) return deny();
        if (reply.ok && (channel === 'trackP:preferencesGet' || channel === 'trackP:preferencesSave')) {
          // This is receipt metadata, not an alternative commit authority.
          // Only RI-5's actual acknowledged store replies provide revision.
          const data = fields(reply.data, ['revision', 'preferences']);
          if (!integer(data.revision)) { invalidate(); return deny(); }
          revision = data.revision;
        }
        if (reply.ok && channel === 'trackP:paintReady' && await observed.promise !== true) return deny();
        if (!live()) return deny();
        try { assertTrackPPreferenceStore(o.run, o.store); }
        catch { invalidate(); return deny(); }
        return reply;
      }, channel => {
        // RI-5 has already committed readiness before the candidate reaches
        // the external startup sink. Keep every new request closed across
        // that publication boundary; only the previously admitted ACK may
        // finish. The inner registrar remains the actual operation authority.
        if (!live() || publishing) return false;
        if (readyPublished) return channel !== 'trackP:bootChallenge' && channel !== 'trackP:paintReady';
        return !startCandidate && (channel === 'state:get' || channel === 'trackP:preferencesGet' ||
          channel === 'trackP:bootChallenge' || channel === 'trackP:paintReady');
      });
      const ownedWin = win, ownedContents = contents;
      boot = startTrackPConnectedBootFixture(o.run, {
        preferenceStore: o.store, environment, ipc, owner: ownedWin, contents: ownedContents,
        window: { ...windowInput, session: s }, whenReady: async () => { guard(); }, load: async () => {
          const load = o.load;
          const modules = await step(() => load()); guard(); return modules;
        },
        loadWindow: async (url, options) => {
          guard();
          if (url !== policy!.indexUrl || options.webPreferences.session !== s ||
              options.webPreferences.preload !== windowInput.preload) refuse();
          await loadFile();
        },
        show: candidateOwner => {
          if (candidateOwner !== ownedWin || showSeen) return false;
          observation(); invoke(ownedWin, () => ownedWin.show); observation(); showSeen = true; return true;
        },
        writeReceipt: candidate,
        destroy: async candidateOwner => {
          if (candidateOwner !== ownedWin) refuse();
          if (!closeTask) void beginClose(false);
          await cleanup();
        }
      });
      guard();
      void boot.ready.then(state => { if (live()) ready.resolve(state); }, invalidate);
      void boot.windowReady.then(value => {
        try { if (value !== true) refuse(); acceptStartup(); }
        catch { invalidate(); }
      }, invalidate);
    } catch { invalidate(); }
  })();
  return Object.freeze({ ready: ready.promise, observed: observed.promise, partition, close: () => beginClose(true) });
}

export function startTrackPElectronDiscoveryAdapter(options: TrackPElectronDiscoveryOptions): TrackPElectronDiscoveryHandle {
  mockOnly();
  const raw = fields(options, ['electron', 'bootId', 'window', 'receiptContext', 'receiptSink'], ['showWindow']);
  const e = fields(raw.electron, ['app', 'session', 'BrowserWindow', 'ipcMain']);
  const handle = startTrackPDiscoveryWindow({ ...raw, electron: { app: e.app, session: e.session, BrowserWindow: e.BrowserWindow } });
  return Object.freeze({ observed: handle.observed, partition: handle.partition, close: handle.close });
}
/** RI-D3 Node-only fixture: one captured raw observation match owns both
 * receipt identity and adapter context. No caller-supplied bootId/context. */
export function startTrackPElectronDiscoveryFromObservationsFixture(options:
    Omit<TrackPElectronDiscoveryOptions, 'bootId' | 'receiptContext'> &
    Readonly<{ observations: unknown; now?: () => number }>): TrackPElectronDiscoveryHandle {
  mockOnly();
  const raw = fields(options, ['electron', 'observations', 'window', 'receiptSink'], ['showWindow', 'now']);
  const binding = createTrackPDiscoveryReceiptFixtureBinding(raw.observations, raw.receiptSink);
  return startTrackPElectronDiscoveryAdapter({
    electron: raw.electron, window: raw.window, showWindow: raw.showWindow,
    bootId: binding.bootId, receiptContext: { ...binding.receiptContext, now: raw.now },
    receiptSink: binding.receiptSink
  } as TrackPElectronDiscoveryOptions);
}
export function startTrackPElectronBootAdapter(options: TrackPElectronBootOptions): TrackPElectronBootHandle {
  const handle = startAdapter(options);
  return Object.freeze({ ready: handle.ready, windowReady: handle.observed, partition: handle.partition, close: handle.close });
}
