/** Discovery-only internal lifecycle. Both callers use the same RI-6 fences;
 * authority remains with the caller: Node fixture wrapper or exact native owner.
 * No runtime/store/IPC/boot-authority import or real Electron value import. */
import type * as Electron from 'electron';
import { buildTrackPNativeReceiptPublication, type TrackPNativeReceiptPublication, type TrackPNativeReceiptSink } from './track-p-connected-native-receipts.js';
import { createTrackPConnectedWindowPolicy, type TrackPConnectedWindowPolicy } from './track-p-connected-window-policy.js';
import { uuid, refuse, identity, fields, method, timestamp, deferred, captureWindow, captureContext, locks, capabilities, limitations, sessions, windows, webContents, createTrackPElectronFences, type Window, type TrackPElectronSessionSurface } from './track-p-connected-electron-fences.js';
import { types } from 'node:util';

// Same fixed RI-6 budgets, without importing runtime boot authority.
const TRACK_P_WINDOW_STARTUP_MS = 15_000, TRACK_P_WINDOW_DRAIN_MS = 5_000;
export function startTrackPDiscoveryWindow(input: unknown, beforeEffect: () => void = () => {}) {
  const variant = 'discovery' as const;
  const o = fields(input, ['electron', 'bootId', 'window', 'receiptContext', 'receiptSink'], ['showWindow']);
  const context = captureContext(o.receiptContext, variant);
  const windowInput = captureWindow(o.window);
  const sink = fields(o.receiptSink, ['publish']);
  if (!method(sink.publish) || !method(beforeEffect)) refuse();
  const publish = sink.publish as TrackPNativeReceiptSink['publish'];
  const e = fields(o.electron, ['app', 'session', 'BrowserWindow']);
  if (!identity(e.app) || !identity(e.session) || !method(e.BrowserWindow)) refuse();
  const app = e.app as Pick<Electron.App, 'whenReady' | 'isReady' | 'on' | 'off'>;
  const moduleSession = e.session as { fromPartition(partition: string, options?: Electron.FromPartitionOptions): TrackPElectronSessionSurface; readonly defaultSession: unknown };
  const BrowserWindow = e.BrowserWindow as unknown as new (options?: Electron.BrowserWindowConstructorOptions) => Window;
  if (!uuid(o.bootId) || o.bootId === context.runId || (o.showWindow !== undefined && typeof o.showWindow !== 'boolean')) refuse();
  const bootId = o.bootId, showWindow = o.showWindow === true, now = context.now;
  const partition = 'track-p-connected-' + bootId;
  const startupDeadline = performance.now() + TRACK_P_WINDOW_STARTUP_MS;
  if (!Number.isFinite(startupDeadline)) refuse();
  const startedAt = timestamp(now);
  const observed = deferred<boolean>(), closed = deferred<void>(), completion = deferred<'closed' | 'hold'>();
  let phase: 'starting' | 'live' | 'closing' | 'terminal' = 'starting';
  let closeDeadline = 0, closingAt: number | undefined, closeTask: Promise<'closed' | 'hold'> | undefined;
  let held = false, readyPublished = false, cleanupDone = false, cleanupTask: Promise<void> | undefined;
  let startupTimer: ReturnType<typeof setTimeout>;
  let ses: TrackPElectronSessionSurface | undefined, win: Window | undefined, contents: Electron.WebContents | undefined;
  let policy: TrackPConnectedWindowPolicy | undefined, frame: Electron.WebFrameMain | undefined;
  let frameProcess: number | undefined, frameRouting: number | undefined;
  let creating = false, createdContents: Electron.WebContents | undefined, checkingEvent = false;
  let initialLoad = false, requestId: number | undefined, initialFrame = false, navigated = false, committed = false;
  let loadSeen = false, loadResolved = false, paintSeen = false, destroyRequested = false, closedSeen = false;
  let publishing = false, closeListenerInstalled = false;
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
  let diagEmitted = false;
  function emitWindowDiag(diagPhase: string, err?: unknown): void {
    if (diagEmitted) return;
    try {
      const proc = typeof process === 'object' && process !== null ? process as { versions?: { electron?: unknown }; type?: unknown; defaultApp?: unknown } : null;
      if (!proc || !proc.versions || typeof proc.versions.electron !== 'string' || !proc.versions.electron ||
          proc.type !== 'browser' || proc.defaultApp === true) return;
      diagEmitted = true;
      const p = diagPhase.replace(/[^A-Za-z0-9_:-]/g, '_').slice(0, 40) || 'window';
      const raw = err instanceof Error && typeof err.message === 'string' && err.message ? err.message : 'HOLD';
      const c = raw.replace(/[^A-Za-z0-9_:-]/g, '_').slice(0, 64) || 'HOLD';
      console.error(('TRACK_P_DISCOVERY_DIAG phase=' + p + ' code=' + c + ' pid=' + String(context.pid) +
        ' runId=' + context.runId + ' bootId=' + bootId).slice(0, 256));
    } catch { /* diagnostic failure must never change control flow */ }
  }
  function invalidate(reason?: string, err?: unknown): void {
    if (phase === 'terminal') return;
    emitWindowDiag(reason ?? ('window_' + phase), err);
    held = true;
    void beginClose(false);
  }
  function event(work: () => void): void {
    if (!live()) { if (phase === 'starting') invalidate('event_not_live'); return; }
    if (checkingEvent || publishing) { invalidate('event_reentrant'); return; }
    checkingEvent = true;
    try { work(); guard(); } catch (err) { invalidate('event_error', err); } finally { checkingEvent = false; }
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
  function startupPublication(): TrackPNativeReceiptPublication {
    const emittedAt = step(() => timestamp(now));
    return buildTrackPNativeReceiptPublication({ ...common('startup'), stage: 'live',
      timestamps: { startedAt, emittedAt }, startupOutcome: 'observed',
      windowObserved: true, paintReady: true, bootReadyAuthority: false, preferences: null, limitations });
  }
  function shutdownPublication(clean: boolean): TrackPNativeReceiptPublication {
    if (closingAt === undefined) refuse();
    if (clean) cleanGuard();
    const emittedAt = closeStep(() => timestamp(now));
    if (clean) cleanGuard();
    return buildTrackPNativeReceiptPublication({ ...common('shutdown'), stage: clean ? 'closed' : 'closing',
      timestamps: { startedAt, closingAt, emittedAt }, closeDisposition: clean ? 'closed' : 'hold',
      startupCompleted: readyPublished, windowObserved: committed, paintReady: paintSeen,
      preferences: null, ownedCleanupVerified: clean, limitations });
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
    if (showWindow) { invoke(win!, () => win!.show); observation(); }
    emit(startupPublication());
    observation();
    readyPublished = true;
    phase = 'live';
    clearTimeout(startupTimer);
    observed.resolve(true);
  }
  function discoveryReady(): void {
    if (committed && loadSeen && loadResolved && paintSeen && !readyPublished)
      acceptStartup();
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
    onNavigation() {}, onCommit() {},
    onLoad() { discoveryReady(); }, onPaint() { discoveryReady(); }, onClosed() {},
    signalClosed() { closed.resolve(); }, onClose() { void beginClose(true); }
  });
  async function loadFile(): Promise<void> {
    guard();
    if (initialLoad || !win) refuse();
    initialLoad = true;
    await invoke(win, () => win!.loadFile, windowInput.rendererIndex);
    guard();
    loadResolved = true;
    discoveryReady();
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
      if (!graceful && phase !== 'terminal') held = true;
      return closeTask;
    }
    const wasReady = readyPublished && live();
    held ||= !graceful || !wasReady;
    phase = 'closing';
    clearTimeout(startupTimer);
    closeDeadline = performance.now() + TRACK_P_WINDOW_DRAIN_MS;
    closeTask = completion.promise;
    observed.resolve(false);
    let timer: ReturnType<typeof setTimeout>;
    function terminal(result: 'closed' | 'hold') {
      if (phase === 'terminal') return;
      phase = 'terminal'; held ||= result === 'hold'; clearTimeout(timer);
      completion.resolve(held ? 'hold' : result);
    }
    timer = setTimeout(() => {
      held = true;
      terminal('hold');
    }, Math.max(0, closeDeadline - performance.now()));
    try { closingAt = closeStep(() => timestamp(now)); }
    catch { held = true; }
    void (async () => {
      let clean = false, attempted = false;
      try {
        await cleanup();
        cleanGuard();
        if (!cleanupDone || !readyPublished) refuse();
        const pub = shutdownPublication(true);
        cleanGuard();
        attempted = true;
        emit(pub, true);
        clean = !held;
      } catch (err) {
        emitWindowDiag('window_close', err);
        held = true;
        if (closingLive()) {
          try { removeAppListeners(); } catch {}
          if (!attempted && bootId && closingAt !== undefined && closingLive()) {
            try { emit(shutdownPublication(false), true); } catch {}
          }
        }
      }
      terminal(clean ? 'closed' : 'hold');
    })();
    return closeTask;
  }
  startupTimer = setTimeout(() => invalidate('startup_timeout'), Math.max(0, startupDeadline - performance.now()));
  let bootStep = 'when_ready';
  void (async () => {
    try {
      await invoke(app, () => app.whenReady);
      guard();
      if (invoke(app, () => app.isReady) !== true) refuse();
      bootStep = 'before_session_reprove';
      step(beforeEffect);
      bootStep = 'from_partition';
      const s = invoke(moduleSession, () => moduleSession.fromPartition, partition, { cache: false });
      if (!identity(s) || sessions.has(s) || s === step(() => moduleSession.defaultSession) ||
          invoke(s, () => s.isPersistent) !== false || invoke(s, () => s.getStoragePath) !== null) refuse();
      ses = s; sessions.add(s);
      bootStep = 'window_policy';
      policy = createTrackPConnectedWindowPolicy({ ...windowInput, session: s });
      installSession(s);
      bootStep = 'set_proxy';
      await invoke(s, () => s.setProxy, { mode: 'direct' });
      guard();
      installApp();
      bootStep = 'before_window_reprove';
      step(beforeEffect);
      bootStep = 'create_window';
      creating = true;
      try {
        win = new BrowserWindow({ width: 1080, height: 760, minWidth: 640, minHeight: 480, autoHideMenuBar: true,
          title: 'GemForge · Track P Discovery',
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
      bootStep = 'before_load_reprove';
      step(beforeEffect);
      bootStep = 'load_file';
      await loadFile();
    } catch (err) { invalidate('boot_' + bootStep, err); }
  })();
  return Object.freeze({ observed: observed.promise, partition, close: () => beginClose(true), completion: completion.promise });
}
