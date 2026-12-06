import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import { admitTrackPConnected, admitTrackPConnectedPreferences, type TrackPConnectedAppPaths } from '../src/main/track-p-connected-admission.js';
import { defaultTrackPPreferenceValues, encodeTrackPPreferences, type TrackPPreferenceSnapshot } from '../src/main/track-p-connected-preferences.js';
import { TRACK_P_CONNECTED_BUILD } from '../src/main/track-p-connected-policy.js';
import { startTrackPConnectedFoundation, startTrackPConnectedBootFixture, type TrackPFoundation,
  type TrackPConnectedBootFixture, type TrackPConnectedBootFixtureOptions } from '../src/main/track-p-connected-runtime.js';
import { createTrackPConnectedState } from '../src/main/track-p-connected-state.js';
import { registerTrackPConnectedReadOnlyIpc, type TrackPConnectedIpcHandler } from '../src/main/track-p-connected-ipc.js';

const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const names = ['userData', 'sessionData', 'logs', 'crashDumps', 'temp'] as const;
const errorText = 'Local status unavailable. No connection or settings changes are authorized.';
const htmlFile = new URL('../src/renderer/track-p-connected/index.html', import.meta.url);
const electron = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  invoke: vi.fn()
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electron.exposeInMainWorld },
  ipcRenderer: { invoke: electron.invoke }
}));

let dom: JSDOM | undefined;
let dir: string | undefined;
let foundation: TrackPFoundation | undefined;

async function actualFixture(preferenceMode = false, bootMode = false) {
  dir = fs.realpathSync.native(await makeTempDir('gf-track-p-ui-'));
  const fixtureDir = dir;
  const base = path.join(dir, 'outputs', 'gf-g2-20261130');
  const unpacked = path.join(base, 'candidate-pragmatic-v1', 'win-unpacked');
  const resources = path.join(unpacked, 'resources');
  const executable = path.join(unpacked, 'GemForge.exe');
  const root = path.join(base, 'native-pragmatic-runs-v1', id);
  const localAppData = path.join(dir, 'SyntheticLocalAppData');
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
  const prefFile = path.join(root, 'runtime', 'userData', 'track-p-preferences-v1.json');
  const binding = { runId: id, createdAt: 12345, markerSha256: createHash('sha256').update(fs.readFileSync(path.join(root, 'track-p-run.json'))).digest('hex') };
  if (preferenceMode) fs.writeFileSync(prefFile, encodeTrackPPreferences(binding, 0, defaultTrackPPreferenceValues()), { flag: 'wx' });
  function otherEntries() {
    const entries: Record<string, string> = {};
    function walk(p: string) {
      for (const item of fs.readdirSync(p, { withFileTypes: true })) {
        const file = path.join(p, item.name);
        if (file === prefFile) continue;
        const key = path.relative(root, file);
        if (item.isDirectory()) { entries[key] = 'directory'; walk(file); }
        else { expect(item.isFile()).toBe(true); entries[key] = fs.readFileSync(file).toString('hex'); }
      }
    }
    walk(base);
    return entries;
  }
  async function openFixture() {
  const env: NodeJS.ProcessEnv = { LOCALAPPDATA: localAppData, TEMP: fixtureDir, TMP: fixtureDir, TMPDIR: fixtureDir };
  const paths = new Map<string, string>();
  const app = {
    isReady: vi.fn(() => false), setName: vi.fn(),
    setPath: vi.fn((name: string, value: string) => { paths.set(name, value); }),
    getPath: vi.fn((name: string) => paths.get(name)!),
    requestSingleInstanceLock: vi.fn(() => true)
  } satisfies TrackPConnectedAppPaths;
  const input = {
    argv: ['--gf-track-p-root', root, '--gf-connected'], env, resources, executable,
    packaged: true, platform: 'win32' as const
  };
  const preferenceAdmission = preferenceMode ? admitTrackPConnectedPreferences(input, app) : undefined;
  const admission = preferenceAdmission ?? admitTrackPConnected(input, app);
  if (admission.kind !== 'primary') throw new Error('fixture primary expected');
  let cwd = fixtureDir;
  const rendererIndex = path.join(resources, 'renderer', 'index.html');
  const frame = { url: pathToFileURL(rendererIndex).href };
  const session = {};
  const contents = { isDestroyed: () => false, mainFrame: frame, ...(bootMode ? { session } : {}) };
  const owner = { isDestroyed: () => false, webContents: contents };
  const handlers = new Map<string, TrackPConnectedIpcHandler>();
  const environment: TrackPConnectedBootFixtureOptions['environment'] = {
    readEnv: () => ({ ...env }), readCwd: () => cwd,
    setCwd: value => { cwd = value; }, setTemp: (name, value) => { env[name] = value; }
  };
  const ipc: TrackPConnectedBootFixtureOptions['ipc'] = {
    handle: (channel, handler) => { if (handlers.has(channel)) throw new Error('duplicate fixture handler'); handlers.set(channel, handler); },
    removeHandler: channel => { handlers.delete(channel); }
  };
  const load = async () => ({ createState: createTrackPConnectedState, registerIpc: registerTrackPConnectedReadOnlyIpc });
  function openBoot() {
    if (preferenceAdmission?.kind !== 'primary' || contents.session !== session) throw new Error('boot preference fixture expected');
    const bootContents = contents as typeof contents & { session: object };
    const loadWindow = vi.fn<TrackPConnectedBootFixtureOptions['loadWindow']>(async () => {});
    const show = vi.fn<TrackPConnectedBootFixtureOptions['show']>(() => true);
    const writeReceipt = vi.fn<TrackPConnectedBootFixtureOptions['writeReceipt']>(() => true);
    let runtime!: TrackPConnectedBootFixture;
    const destroy = vi.fn<TrackPConnectedBootFixtureOptions['destroy']>(candidate => {
      expect(candidate).toBe(owner);
      expect(runtime.windowClosed(owner, contents)).toBe(true);
    });
    runtime = startTrackPConnectedBootFixture(preferenceAdmission.run, {
      preferenceStore: preferenceAdmission.store, environment, ipc, owner, contents: bootContents,
      window: { rendererRoot: path.dirname(rendererIndex), rendererIndex, preload: path.join(resources, 'preload', 'index.js'),
        session, assets: [{ relativePath: 'assets/main.js', resourceType: 'script' }] },
      whenReady: async () => {}, load, loadWindow, show, writeReceipt, destroy
    });
    const observation = { owner, contents, frame, indexUrl: frame.url, epoch: 1 as const, ownerDestroyed: false, contentsDestroyed: false };
    return { runtime, owner, contents, session, observation, loadWindow, show, writeReceipt, destroy };
  }
  const boot = bootMode ? openBoot() : undefined;
  foundation = boot?.runtime ?? startTrackPConnectedFoundation(admission.run, {
    ...(preferenceAdmission?.kind === 'primary' ? { preferenceStore: preferenceAdmission.store } : {}),
    environment, rendererIndex, getOwner: () => owner, ipc, load
  });
  const state = await foundation.ready;
  return { state, run: admission.run, app, handlers, rendererIndex, event: { sender: contents, senderFrame: frame },
    prefFile, binding, otherEntries, restart: openFixture, boot };
  }
  return openFixture();
}

function page(api?: unknown, rendererUrl = htmlFile.href, preferences?: unknown) {
  dom = new JSDOM(fs.readFileSync(htmlFile, 'utf8'), { url: rendererUrl });
  const window = dom.window;
  if (api !== undefined) Object.defineProperty(window, 'trackPConnected', { value: api, configurable: true });
  if (preferences !== undefined) Object.defineProperty(window, 'trackPConnectedPreferences', { value: preferences, configurable: true });
  // A missing or invalid candidate API must never touch the normal global API.
  const normalApi = vi.fn(() => { throw new Error('normal API must not be accessed'); });
  Object.defineProperty(window, 'api', { get: normalApi });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', window.document);
  return { window, normalApi, document: window.document };
}
function node(id: string) { return dom!.window.document.getElementById(id)!; }
function themeControl() { return node('preference-theme') as HTMLSelectElement; }
function fontControl() { return node('preference-font') as HTMLSelectElement; }
function checkbox(id: string) { return node(id) as HTMLInputElement; }
function saveControl() { return node('preference-save') as HTMLButtonElement; }
function allPreferenceControls() { return [...dom!.window.document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>('#preference-host select, #preference-host input, #preference-host button')]; }
const changedPreferences = { theme: 'light' as const, appearance: { fontSize: 18 }, dualBrainVerify: true, geminiWorkerFirst: true, geminiContextMode: true };
function editPreferences() {
  themeControl().value = 'light';
  fontControl().value = '18';
  for (const id of ['preference-dual', 'preference-worker', 'preference-context']) checkbox(id).checked = true;
}
function expectDisplayed(snapshot: TrackPPreferenceSnapshot) {
  expect(node('preference-revision').textContent).toBe(String(snapshot.revision));
  expect(themeControl().value).toBe(snapshot.preferences.theme);
  expect(fontControl().value).toBe(snapshot.preferences.appearance === null ? 'default' : String(snapshot.preferences.appearance.fontSize));
  expect(checkbox('preference-dual').checked).toBe(snapshot.preferences.dualBrainVerify);
  expect(checkbox('preference-worker').checked).toBe(snapshot.preferences.geminiWorkerFirst);
  expect(checkbox('preference-context').checked).toBe(snapshot.preferences.geminiContextMode);
}
function clickSaveEvenIfDisabled() {
  saveControl().dispatchEvent(new dom!.window.Event('click', { bubbles: true }));
}
async function mount() {
  // JSDOM does not execute module scripts. Execute the exact selected HTML
  // module entry explicitly, so this exercises its real top-level mount.
  const scripts = Array.from(dom!.window.document.querySelectorAll('script'));
  expect(scripts.map(script => [script.type, script.getAttribute('src'), script.textContent])).toEqual([['module', './main.ts', '']]);
  await import('../src/renderer/track-p-connected/main.js');
  await Promise.resolve();
}
function expectUnavailable() {
  expect(node('status').textContent).toBe(errorText);
  expect(node('details').hidden).toBe(true);
  expect(node('run-id').textContent).toBe('');
  expect(node('project-name').textContent).toBe('');
  expect(dom!.window.document.body.textContent).not.toContain('private-fixture');
}
function defer() {
  let resolve!: (value: unknown) => void, reject!: (error: unknown) => void;
  const promise = new Promise<unknown>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

afterEach(async () => {
  if (dom) {
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    dom.window.close();
  }
  dom = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  try { await foundation?.close(); }
  finally {
    foundation = undefined;
    if (dir) await removeTempDir(dir);
    dir = undefined;
    electron.exposeInMainWorld.mockReset();
    electron.invoke.mockReset();
    vi.restoreAllMocks();
    vi.resetModules();
  }
});

describe('Track P selected renderer', () => {
  it('mounts the selected HTML through real synthetic admission, foundation, IPC and mocked Electron preload', async () => {
    const fixture = await actualFixture();
    const p = page(undefined, pathToFileURL(fixture.rendererIndex).href);
    electron.exposeInMainWorld.mockImplementation((key: string, value: unknown) => {
      Object.defineProperty(p.window, key, { value, configurable: true });
    });
    electron.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      const handler = fixture.handlers.get(channel);
      if (!handler) throw new Error('unexpected fixture channel');
      // Simulate Electron's structured-clone boundary.
      return structuredClone(await handler(fixture.event, ...args));
    });
    await import('../src/preload/track-p-connected.js');
    await mount();
    await vi.waitFor(() => expect(node('details').hidden).toBe(false));
    expect(node('status').textContent).toBe('Local read-only status received.');
    expect(node('run-id').textContent).toBe(fixture.run.id);
    expect(node('project-name').textContent).toBe(fixture.state.projects[0]!.name);
    for (const lock of ['project-lock', 'secrets-shield', 'read-only']) expect(node(lock).textContent).toBe('On');
    for (const field of ['transport', 'extension', 'model', 'enrollment']) expect(node(field).textContent).toContain('Unavailable');
    expect(node('settings').textContent).toContain('not authorized');
    expect(fixture.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(electron.invoke.mock.calls).toEqual([['state:get']]);
    expect(p.normalApi).not.toHaveBeenCalled();
    expect(p.document.body.textContent).not.toContain(fixture.run.root);
    expect(p.document.querySelectorAll('button,input,select,textarea,a,form,iframe,webview,img,link').length).toBe(0);
    expect(p.window).not.toHaveProperty('trackPConnectedPreferences');
    expect(node('preference-host').hidden).toBe(true);
    expect(p.document.body.textContent).not.toMatch(/reinstall|refresh models|extension missing/i);

    // These events and time advancement must not lead to background work.
    vi.useFakeTimers();
    p.window.dispatchEvent(new p.window.Event('focus'));
    p.window.dispatchEvent(new p.window.Event('popstate'));
    p.document.dispatchEvent(new p.window.Event('visibilitychange'));
    p.document.body.dispatchEvent(new p.window.Event('click', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(electron.invoke.mock.calls).toEqual([['state:get']]);
    expect(vi.getTimerCount()).toBe(0);
    const legacy = ['bridge:extensionPath', 'sessions:outbox', 'sessions:pausedHelpers', 'chatModels:request',
      'plugins:snapshot', 'skills:recommended', 'sessions:retainDraftAttachments', 'update:refresh',
      'sessions:imageStorage', 'desktopAsk:pending', 'ui:stopNoticeTexts', 'ui:mainTexts', 'ui:language'];
    expect(electron.invoke.mock.calls.some(([channel]) => legacy.includes(channel))).toBe(false);
    vi.useRealTimers();
    await foundation!.close();
    expect(fixture.handlers.size).toBe(0);
  });

  it.each([
    undefined, null, {}, { ok: true, data: {} },
    { ok: true, data: { runId: 'private-fixture' } },
    { ok: false, error: 'private-fixture' }, { ok: false, error: 'TRACK_P_CONNECTED_IPC_REFUSED' }
  ])('shows one sanitized error for malformed/denied replies %#', async reply => {
    const getState = vi.fn(async () => reply);
    const p = page({ getState });
    await mount();
    expectUnavailable();
    expect(getState).toHaveBeenCalledExactlyOnceWith();
    expect(p.normalApi).not.toHaveBeenCalled();
  });

  it('rejects a spoofed connection even when the rest of the actual state is valid', async () => {
    const { state } = await actualFixture();
    const getState = vi.fn(async () => ({ ok: true, data: { ...state, connection: { state: 'connected', port: 34765 } } }));
    page({ getState });
    await mount();
    expectUnavailable();
    expect(getState).toHaveBeenCalledTimes(1);
  });

  it('shows one sanitized error on a rejected invocation without retry or fallback', async () => {
    const getState = vi.fn(async () => { throw new Error('private-fixture'); });
    const p = page({ getState });
    await mount();
    expectUnavailable();
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(getState).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(p.normalApi).not.toHaveBeenCalled();
  });

  it('fails visibly when the dedicated API is absent', async () => {
    const p = page();
    await mount();
    expectUnavailable();
    expect(p.normalApi).not.toHaveBeenCalled();
  });

  it.each(['resolve', 'reject'] as const)('does not repaint after pagehide and late %s', async kind => {
    const { state } = await actualFixture();
    const pending = defer();
    const getState = vi.fn(() => pending.promise);
    const p = page({ getState });
    await mount();
    expect(getState).toHaveBeenCalledTimes(1);
    expect(node('details').hidden).toBe(true);
    p.window.dispatchEvent(new p.window.Event('pagehide'));
    const closed = p.document.body.textContent;
    if (kind === 'resolve') pending.resolve({ ok: true, data: state });
    else pending.reject(new Error('private-fixture'));
    await Promise.resolve();
    await Promise.resolve();
    expect(p.document.body.textContent).toBe(closed);
    expect(node('details').hidden).toBe(true);
    expect(node('run-id').textContent).toBe('');
    expect(getState).toHaveBeenCalledTimes(1);
    expect(p.normalApi).not.toHaveBeenCalled();
  });

  it('does not retain displayed run identity after the page is disposed', async () => {
    const { state } = await actualFixture();
    const getState = vi.fn(async () => ({ ok: true, data: state }));
    const p = page({ getState });
    await mount();
    expect(node('run-id').textContent).toBe(id);
    p.window.dispatchEvent(new p.window.Event('pagehide'));
    expect(node('details').hidden).toBe(true);
    expect(node('run-id').textContent).toBe('');
    expect(node('project-name').textContent).toBe('');
    p.window.dispatchEvent(new p.window.Event('pageshow'));
    expect(getState).toHaveBeenCalledTimes(1);
  });
});

describe('U2B synthetic Settings binding', () => {
  const defaultSnapshot = { revision: 0, preferences: defaultTrackPPreferenceValues() };
  const success = (data: unknown) => ({ ok: true, data });
  const refusal = { ok: false, error: 'TRACK_P_CONNECTED_IPC_REFUSED' };
  const uncertain = 'Save outcome unconfirmed. Further saves disabled for this page.';

  async function mountWithFixture(fixture: Awaited<ReturnType<typeof actualFixture>>) {
    const p = page(undefined, pathToFileURL(fixture.rendererIndex).href);
    electron.exposeInMainWorld.mockImplementation((key: string, value: unknown) => {
      Object.defineProperty(p.window, key, { value, configurable: true });
    });
    electron.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      const handler = fixture.handlers.get(channel);
      if (!handler) throw new Error('unexpected fixture channel');
      return structuredClone(await handler(fixture.event, ...structuredClone(args)));
    });
    const preload = await import('../src/preload/track-p-connected.js');
    preload.installTrackPConnectedPreferenceFixturePreload();
    await mount();
    await vi.waitFor(() => expect(node('preference-status')?.textContent).toBe('Committed preferences received.'));
    return p;
  }

  async function mockSettings(getPreferences: () => unknown, savePreferences: (...args: unknown[]) => unknown) {
    const { state } = await actualFixture();
    const p = page({ getState: vi.fn(async () => success(state)) }, htmlFile.href, { getPreferences, savePreferences });
    await mount();
    return p;
  }

  it('saves all five values through actual fixture admission/foundation/IPC/preload/selected HTML and restores on clean synthetic restart', async () => {
    const fixture = await actualFixture(true);
    const unchanged = fixture.otherEntries();
    const before = fixture.state;
    expect(before.config.readOnly).toBe(true);
    expect(before.config.ui).toEqual({ projectLock: true, secretsShield: true });
    expect(Object.keys(before.config.capabilities)).toHaveLength(16);
    expect(Object.values(before.config.capabilities).every(value => value === false)).toBe(true);
    const p = await mountWithFixture(fixture);
    expect(electron.invoke.mock.calls).toEqual([['state:get'], ['trackP:preferencesGet']]);
    expectDisplayed(defaultSnapshot);
    expect(allPreferenceControls()).toHaveLength(6);
    expect(allPreferenceControls().every(c => !c.disabled)).toBe(true);
    expect(p.document.body.textContent).toContain('saved intent, inactive');
    editPreferences();
    expect(fs.readFileSync(fixture.prefFile)).toEqual(Buffer.from(encodeTrackPPreferences(fixture.binding, 0, defaultSnapshot.preferences)));
    saveControl().click();
    clickSaveEvenIfDisabled();
    expect(allPreferenceControls().every(c => c.disabled)).toBe(true);
    await vi.waitFor(() => expect(node('preference-status').textContent).toBe('Preferences saved.'));
    expectDisplayed({ revision: 1, preferences: changedPreferences });
    expect(electron.invoke.mock.calls).toEqual([['state:get'], ['trackP:preferencesGet'],
      ['trackP:preferencesSave', { expectedRevision: 0, preferences: changedPreferences }]]);
    expect(fs.readFileSync(fixture.prefFile)).toEqual(Buffer.from(encodeTrackPPreferences(fixture.binding, 1, changedPreferences)));
    expect(fixture.otherEntries()).toEqual(unchanged);
    expect(createTrackPConnectedState(fixture.run)).toEqual(before);
    expect(p.normalApi).not.toHaveBeenCalled();
    expect(fixture.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    // Ordinary event/time stimuli must not create an extra call or retry.
    vi.useFakeTimers();
    p.window.dispatchEvent(new p.window.Event('focus'));
    p.document.dispatchEvent(new p.window.Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(electron.invoke).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    p.window.dispatchEvent(new p.window.Event('pagehide'));
    p.window.close();
    dom = undefined;
    await foundation!.close();
    expect(fixture.handlers.size).toBe(0);
    const restarted = await fixture.restart();
    expect(restarted.run).not.toBe(fixture.run);
    expect(restarted.state).toEqual(before);
    electron.invoke.mockClear();
    vi.resetModules();
    const restored = await mountWithFixture(restarted);
    expectDisplayed({ revision: 1, preferences: changedPreferences });
    expect(electron.invoke.mock.calls).toEqual([['state:get'], ['trackP:preferencesGet']]);
    expect(restarted.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(restarted.otherEntries()).toEqual(unchanged);
    expect(restored.normalApi).not.toHaveBeenCalled();
  });

  it('holds the UI after an actual verified commit whose acknowledgement is lost, without retrying or undoing committed bytes', async () => {
    const fixture = await actualFixture(true);
    const unchanged = fixture.otherEntries();
    const p = await mountWithFixture(fixture);
    electron.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
      const handler = fixture.handlers.get(channel);
      if (!handler) throw new Error('unexpected fixture channel');
      const result = await handler(fixture.event, ...structuredClone(args));
      if (channel === 'trackP:preferencesSave') {
        expect(result).toEqual(success({ revision: 1, preferences: changedPreferences }));
        // The mock bridge loses only the acknowledgement, not the commit.
        throw new Error('private-fixture lost acknowledgement');
      }
      return structuredClone(result);
    });
    editPreferences();
    clickSaveEvenIfDisabled();
    await vi.waitFor(() => expect(node('preference-status').textContent).toBe(uncertain));
    expectDisplayed(defaultSnapshot);
    expect(allPreferenceControls().every(c => c.disabled)).toBe(true);
    clickSaveEvenIfDisabled();
    expect(electron.invoke).toHaveBeenCalledTimes(3);
    expect(fs.readFileSync(fixture.prefFile)).toEqual(Buffer.from(encodeTrackPPreferences(fixture.binding, 1, changedPreferences)));
    expect(fixture.otherEntries()).toEqual(unchanged);
    expect(p.document.body.textContent).not.toContain('private-fixture');
    p.window.dispatchEvent(new p.window.Event('pagehide'));
    p.window.close();
    dom = undefined;
    await foundation!.close();
    // This is a healthy idle close after a verified store commit, not a
    // revoked or uncertain private transaction. A fresh fixture may read it.
    const restarted = await fixture.restart();
    electron.invoke.mockClear();
    vi.resetModules();
    await mountWithFixture(restarted);
    expectDisplayed({ revision: 1, preferences: changedPreferences });
    expect(electron.invoke.mock.calls).toEqual([['state:get'], ['trackP:preferencesGet']]);
  });

  it('never looks up the preference namespace when the state read fails', async () => {
    const p = page({ getState: vi.fn(async () => refusal) });
    const probe = vi.fn(() => { throw new Error('private-fixture'); });
    Object.defineProperty(p.window, 'trackPConnectedPreferences', { get: probe });
    await mount();
    expectUnavailable();
    expect(probe).not.toHaveBeenCalled();
    expect(allPreferenceControls()).toHaveLength(0);
  });

  it('does not request preferences when API discovery synchronously disposes the page', async () => {
    const { state } = await actualFixture();
    const get = vi.fn(async () => success(defaultSnapshot)), save = vi.fn();
    const p = page({ getState: vi.fn(async () => success(state)) });
    Object.defineProperty(p.window, 'trackPConnectedPreferences', { get() {
      p.window.dispatchEvent(new p.window.Event('pagehide'));
      return { getPreferences: get, savePreferences: save };
    } });
    await mount();
    expect(node('status').textContent).toBe('Page closed.');
    expect(get).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(allPreferenceControls()).toHaveLength(0);
  });

  it('keeps every preference control disabled until an exact snapshot is received', async () => {
    const pending = defer();
    const get = vi.fn(() => pending.promise), save = vi.fn();
    await mockSettings(get, save);
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    expect(allPreferenceControls()).toHaveLength(6);
    expect(allPreferenceControls().every(c => c.disabled)).toBe(true);
    clickSaveEvenIfDisabled();
    expect(save).not.toHaveBeenCalled();
    pending.resolve(success(defaultSnapshot));
    await vi.waitFor(() => expect(saveControl().disabled).toBe(false));
    expectDisplayed(defaultSnapshot);
  });

  it.each([undefined, refusal, success({ ...defaultSnapshot, extra: true }), success({ revision: -0, preferences: defaultSnapshot.preferences })])(
    'does not enable controls on malformed or denied preference read %#', async value => {
      const save = vi.fn();
      await mockSettings(vi.fn(async () => value), save);
      await vi.waitFor(() => expect(node('preference-status')?.textContent).toBe('Synthetic preferences unavailable.'));
      expect(allPreferenceControls().every(c => c.disabled)).toBe(true);
      clickSaveEvenIfDisabled();
      expect(save).not.toHaveBeenCalled();
    }
  );

  it('denies overflow and locally invalid values without dispatching a save', async () => {
    const save = vi.fn();
    await mockSettings(vi.fn(async () => success(defaultSnapshot)), save);
    await vi.waitFor(() => expect(saveControl()?.disabled).toBe(false));
    themeControl().value = 'not-a-theme';
    clickSaveEvenIfDisabled();
    expect(node('preference-status').textContent).toBe('Invalid preferences. Nothing submitted.');
    expect(save).not.toHaveBeenCalled();
    expect(saveControl().disabled).toBe(false);
  });

  it('disables all saves at the maximum safe revision', async () => {
    const save = vi.fn();
    await mockSettings(vi.fn(async () => success({ ...defaultSnapshot, revision: Number.MAX_SAFE_INTEGER })), save);
    await vi.waitFor(() => expect(node('preference-status')?.textContent).toBe('Revision limit reached. Further saves disabled.'));
    expect(allPreferenceControls().every(c => c.disabled)).toBe(true);
    clickSaveEvenIfDisabled();
    expect(save).not.toHaveBeenCalled();
  });

  it.each(['refusal', 'throw', 'malformed', 'wrong revision', 'wrong values'] as const)(
    'blocks further saves after a dispatched but unconfirmed %s acknowledgement', async kind => {
      const save = vi.fn(async () => {
        if (kind === 'throw') throw new Error('private-fixture');
        if (kind === 'refusal') return refusal;
        if (kind === 'malformed') return success({});
        if (kind === 'wrong revision') return success({ revision: 2, preferences: changedPreferences });
        return success({ revision: 1, preferences: defaultSnapshot.preferences });
      });
      await mockSettings(vi.fn(async () => success(defaultSnapshot)), save);
      await vi.waitFor(() => expect(saveControl()?.disabled).toBe(false));
      editPreferences();
      clickSaveEvenIfDisabled();
      await vi.waitFor(() => expect(node('preference-status').textContent).toBe(uncertain));
      expectDisplayed(defaultSnapshot);
      expect(allPreferenceControls().every(c => c.disabled)).toBe(true);
      clickSaveEvenIfDisabled();
      expect(save).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 0, preferences: changedPreferences });
      expect(dom!.window.document.body.textContent).not.toContain('private-fixture');
    }
  );

  it.each(['get', 'save'] as const)('clears settings and never paints or submits after pagehide during %s', async kind => {
    const pending = defer();
    const get = vi.fn(() => kind === 'get' ? pending.promise : Promise.resolve(success(defaultSnapshot)));
    const save = vi.fn(() => pending.promise);
    const p = await mockSettings(get, save);
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    if (kind === 'save') {
      await vi.waitFor(() => expect(saveControl()?.disabled).toBe(false));
      editPreferences();
      clickSaveEvenIfDisabled();
      expect(save).toHaveBeenCalledTimes(1);
    }
    const oldSave = saveControl();
    p.window.dispatchEvent(new p.window.Event('pagehide'));
    const closed = p.document.body.textContent;
    pending.resolve(success({ revision: 1, preferences: changedPreferences }));
    await Promise.resolve();
    await Promise.resolve();
    oldSave.dispatchEvent(new p.window.Event('click'));
    expect(p.document.body.textContent).toBe(closed);
    expect(allPreferenceControls()).toHaveLength(0);
    expect(save).toHaveBeenCalledTimes(kind === 'save' ? 1 : 0);
    expect(node('run-id').textContent).toBe('');
  });
});

describe('RI5 selected HTML boot and paint opportunity', () => {
  const challenge = { runId: id, bootId: '11111111-2222-4333-8444-555555555555',
    epoch: 1, nonce: '66666666-7777-4888-9999-aaaaaaaaaaaa' } as const;
  const initial = { revision: 0, preferences: { ...defaultTrackPPreferenceValues(), theme: 'dark' as const, appearance: { fontSize: 13 } } };
  const success = (data: unknown) => ({ ok: true, data });
  const refusal = { ok: false, error: 'TRACK_P_CONNECTED_IPC_REFUSED' };
  function frames(p: ReturnType<typeof page>) {
    const callbacks = new Map<number, FrameRequestCallback>();
    let next = 0;
    const request = vi.fn((callback: FrameRequestCallback) => { callbacks.set(++next, callback); return next; });
    const cancel = vi.fn((frame: number) => { callbacks.delete(frame); });
    Object.defineProperty(p.window, 'requestAnimationFrame', { configurable: true, value: request });
    Object.defineProperty(p.window, 'cancelAnimationFrame', { configurable: true, value: cancel });
    async function advance() {
      expect(callbacks.size).toBe(1);
      const [frame, callback] = [...callbacks.entries()][0]!;
      callbacks.delete(frame);
      callback(frame * 16);
      await Promise.resolve();
      await Promise.resolve();
    }
    return { callbacks, request, cancel, advance };
  }
  async function setup(options: { getState?: () => unknown; getPreferences?: () => unknown; getBootChallenge?: () => unknown;
      paintReady?: (...args: unknown[]) => unknown; savePreferences?: (...args: unknown[]) => unknown; boot?: unknown; fakeTimers?: boolean } = {}) {
    const { state } = await actualFixture();
    const getState = vi.fn(options.getState ?? (() => success(state)));
    const getPreferences = vi.fn(options.getPreferences ?? (() => success(initial)));
    const getBootChallenge = vi.fn(options.getBootChallenge ?? (() => success(challenge)));
    const paintReady = vi.fn(options.paintReady ?? (() => success(true)));
    const savePreferences = vi.fn(options.savePreferences ?? (() => success({ revision: 1, preferences: changedPreferences })));
    const p = page({ getState }, htmlFile.href, { getPreferences, savePreferences });
    Object.defineProperty(p.window, 'trackPConnectedBoot', { configurable: true, value:
      Object.prototype.hasOwnProperty.call(options, 'boot') ? options.boot : { getBootChallenge, paintReady } });
    const raf = frames(p);
    if (options.fakeTimers) vi.useFakeTimers();
    await mount();
    return { ...p, ...raf, getState, getPreferences, getBootChallenge, paintReady, savePreferences };
  }

  it('orders validated state, committed prefs, challenge, two frames and ready-confirmed reply through actual mocked preload', async () => {
    const { state } = await actualFixture();
    const p = page();
    const raf = frames(p);
    const ack = defer();
    electron.exposeInMainWorld.mockImplementation((key: string, value: unknown) =>
      Object.defineProperty(p.window, key, { value, configurable: true }));
    electron.invoke.mockImplementation(async (channel: string) => {
      if (channel === 'state:get') return success(state);
      if (channel === 'trackP:preferencesGet') return success(initial);
      if (channel === 'trackP:bootChallenge') return success(challenge);
      if (channel === 'trackP:paintReady') return ack.promise;
      if (channel === 'trackP:preferencesSave') return success({ revision: 1, preferences: changedPreferences });
      throw new Error('unexpected fixture channel');
    });
    const preload = await import('../src/preload/track-p-connected.js');
    expect(typeof preload.installTrackPConnectedBootFixturePreload).toBe('function');
    preload.installTrackPConnectedPreferenceFixturePreload();
    preload.installTrackPConnectedBootFixturePreload();
    await mount();
    await vi.waitFor(() => expect(raf.callbacks.size).toBe(1));
    expect(electron.invoke.mock.calls).toEqual([['state:get'], ['trackP:preferencesGet'], ['trackP:bootChallenge']]);
    expectDisplayed(initial);
    const style = p.document.documentElement.style;
    expect(style.getPropertyValue('--background')).toBe('#13201d');
    expect(style.getPropertyValue('--accent')).toBe('#a0e5c6');
    expect(style.fontSize).toBe('13px');
    expect(allPreferenceControls().every(c => c.disabled)).toBe(true);
    clickSaveEvenIfDisabled();
    await raf.advance();
    expect(electron.invoke).toHaveBeenCalledTimes(3);
    expect(raf.callbacks.size).toBe(1);
    await raf.advance();
    await vi.waitFor(() => expect(electron.invoke).toHaveBeenCalledTimes(4));
    expect(electron.invoke.mock.calls[3]).toEqual(['trackP:paintReady', challenge]);
    expect(allPreferenceControls().every(c => c.disabled)).toBe(true);
    clickSaveEvenIfDisabled();
    expect(electron.invoke).toHaveBeenCalledTimes(4);
    ack.resolve(success(true));
    await vi.waitFor(() => expect(saveControl().disabled).toBe(false));
    editPreferences();
    expect(style.getPropertyValue('--background')).toBe('#13201d');
    expect(style.fontSize).toBe('13px');
    clickSaveEvenIfDisabled();
    await vi.waitFor(() => expect(node('preference-status').textContent).toBe('Preferences saved.'));
    expectDisplayed({ revision: 1, preferences: changedPreferences });
    expect(style.getPropertyValue('--background')).toBe('#f4f7f6');
    expect(style.getPropertyValue('--accent')).toBe('#176951');
    expect(style.fontSize).toBe('18px');
    expect(electron.invoke.mock.calls[4]).toEqual(['trackP:preferencesSave', { expectedRevision: 0, preferences: changedPreferences }]);
    expect(p.normalApi).not.toHaveBeenCalled();
  });

  it('runs the real legacy store and RI5 boot controller through selected HTML, commits all five values and reboots with fresh owned identity', async () => {
    const fixture = await actualFixture(true, true);
    const unchanged = fixture.otherEntries();
    const defaultSnapshot = { revision: 0, preferences: defaultTrackPPreferenceValues() };
    const next = { revision: 1, preferences: changedPreferences };
    const completed = async (f: Awaited<ReturnType<typeof actualFixture>>, expected: TrackPPreferenceSnapshot) => {
      const boot = f.boot!;
      expect(boot).toBeDefined();
      expect(f.handlers.size).toBe(0);
      expect(boot.loadWindow).toHaveBeenCalledExactlyOnceWith(boot.observation.indexUrl,
        { show: false, paintWhenInitiallyHidden: true, webPreferences: {
          preload: path.join(path.dirname(path.dirname(f.rendererIndex)), 'preload', 'index.js'), session: boot.session,
          sandbox: true, contextIsolation: true, webSecurity: true, nodeIntegration: false,
          nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webviewTag: false, devTools: false } });
      expect(boot.runtime.navigationStarted({ owner: boot.owner, contents: boot.contents,
        url: boot.observation.indexUrl, isMainFrame: true })).toBe(true);
      expect(f.handlers.size).toBe(0);
      expect(boot.runtime.documentCommitted(boot.observation)).toBe(true);
      expect([...f.handlers.keys()]).toEqual(['state:get', 'projects:list', 'geminiModels:get',
        'gemini:enrollmentStatus', 'trackP:preferencesGet', 'trackP:preferencesSave',
        'trackP:bootChallenge', 'trackP:paintReady']);
      const p = page(undefined, boot.observation.indexUrl);
      const raf = frames(p);
      const delivered: Array<{ channel: string; reply: unknown }> = [];
      electron.exposeInMainWorld.mockImplementation((key: string, value: unknown) =>
        Object.defineProperty(p.window, key, { value, configurable: true }));
      electron.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
        const handler = f.handlers.get(channel);
        if (!handler) throw new Error('unexpected fixture channel');
        const reply = structuredClone(await handler(f.event, ...structuredClone(args)));
        delivered.push({ channel, reply });
        return reply;
      });
      const preload = await import('../src/preload/track-p-connected.js');
      preload.installTrackPConnectedPreferenceFixturePreload();
      preload.installTrackPConnectedBootFixturePreload();
      await mount();
      await vi.waitFor(() => expect(raf.callbacks.size).toBe(1));
      expectDisplayed(expected);
      expect(node('run-id').textContent).toBe(f.run.id);
      for (const lock of ['project-lock', 'secrets-shield', 'read-only']) expect(node(lock).textContent).toBe('On');
      for (const name of ['transport', 'extension', 'model', 'enrollment']) expect(node(name).textContent).toContain('Unavailable');
      expect(p.document.body.textContent).toContain('saved intent, inactive');
      expect(Object.values(f.state.config.capabilities)).toEqual(Array(16).fill(false));
      const style = p.document.documentElement.style;
      if (expected.preferences.theme === 'light') expect(style.getPropertyValue('--background')).toBe('#f4f7f6');
      if (expected.preferences.theme === 'system') expect(style.getPropertyValue('--background')).toBe('');
      expect(style.fontSize).toBe(expected.preferences.appearance ? expected.preferences.appearance.fontSize + 'px' : '');
      expect(electron.invoke.mock.calls).toEqual([['state:get'], ['trackP:preferencesGet'], ['trackP:bootChallenge']]);
      expect(delivered.slice(0, 2)).toEqual([{ channel: 'state:get', reply: success(f.state) },
        { channel: 'trackP:preferencesGet', reply: success(expected) }]);
      const issued = delivered[2]!.reply as { ok: true; data: typeof challenge };
      expect(issued).toEqual(success({ runId: f.run.id, bootId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        epoch: 1, nonce: expect.stringMatching(/^[0-9a-f-]{36}$/) }));
      expect(allPreferenceControls().every(c => c.disabled)).toBe(true);
      clickSaveEvenIfDisabled();
      await raf.advance();
      expect(electron.invoke).toHaveBeenCalledTimes(3);
      await raf.advance();
      await vi.waitFor(() => expect(electron.invoke).toHaveBeenCalledTimes(4));
      expect(electron.invoke.mock.calls[3]).toEqual(['trackP:paintReady', issued.data]);
      // Renderer ACK is pending: the independent modeled load/paint events
      // have not happened, and even a direct save cannot commit.
      expect(delivered).toHaveLength(3);
      expect(boot.show).not.toHaveBeenCalled();
      expect(allPreferenceControls().every(c => c.disabled)).toBe(true);
      clickSaveEvenIfDisabled();
      const early = await f.handlers.get('trackP:preferencesSave')!(f.event,
        { expectedRevision: expected.revision, preferences: changedPreferences });
      expect(early).toEqual(refusal);
      expect(fs.readFileSync(f.prefFile)).toEqual(Buffer.from(encodeTrackPPreferences(f.binding, expected.revision, expected.preferences)));
      expect(boot.runtime.loadCompleted(boot.observation)).toBe(true);
      expect(boot.show).not.toHaveBeenCalled();
      expect(delivered).toHaveLength(3);
      expect(boot.runtime.paintObserved(boot.observation)).toBe(true);
      expect(await boot.runtime.windowReady).toBe(true);
      await vi.waitFor(() => expect(saveControl().disabled).toBe(false));
      expect(delivered[3]).toEqual({ channel: 'trackP:paintReady', reply: success(true) });
      expect(boot.show).toHaveBeenCalledExactlyOnceWith(boot.owner);
      expect(boot.writeReceipt).toHaveBeenCalledExactlyOnceWith({ phase: 'startup', runId: f.run.id,
        bootId: issued.data.bootId, epoch: 1, synthetic: true, disposition: 'candidate', startupPredicatesObserved: true });
      expect(electron.invoke).toHaveBeenCalledTimes(4);
      expect(p.normalApi).not.toHaveBeenCalled();
      expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
      return { p, issued };
    };
    const first = await completed(fixture, defaultSnapshot);
    const oldSave = fixture.handlers.get('trackP:preferencesSave')!;
    const oldState = fixture.handlers.get('state:get')!;
    editPreferences();
    expect(fs.readFileSync(fixture.prefFile)).toEqual(Buffer.from(encodeTrackPPreferences(fixture.binding, 0, defaultSnapshot.preferences)));
    clickSaveEvenIfDisabled();
    clickSaveEvenIfDisabled();
    await vi.waitFor(() => expect(node('preference-status').textContent).toBe('Preferences saved.'));
    expectDisplayed(next);
    expect(first.p.document.documentElement.style.getPropertyValue('--background')).toBe('#f4f7f6');
    expect(first.p.document.documentElement.style.fontSize).toBe('18px');
    expect(electron.invoke.mock.calls[4]).toEqual(['trackP:preferencesSave', { expectedRevision: 0, preferences: changedPreferences }]);
    expect(electron.invoke).toHaveBeenCalledTimes(5);
    const committed = Buffer.from(encodeTrackPPreferences(fixture.binding, 1, changedPreferences));
    expect(fs.readFileSync(fixture.prefFile)).toEqual(committed);
    expect(fixture.otherEntries()).toEqual(unchanged);
    expect(createTrackPConnectedState(fixture.run)).toEqual(fixture.state);
    const boot = fixture.boot!;
    const close = boot.runtime.close();
    expect(boot.runtime.close()).toBe(close);
    await close;
    expect(fixture.handlers.size).toBe(0);
    expect(boot.destroy).toHaveBeenCalledExactlyOnceWith(boot.owner);
    expect(boot.writeReceipt.mock.calls[1]).toEqual([{ phase: 'shutdown', runId: fixture.run.id,
      bootId: first.issued.data.bootId, epoch: 1, synthetic: true, disposition: 'candidate',
      startupCompleted: true, cleanupPredicatesObserved: true }]);
    expect(boot.writeReceipt).toHaveBeenCalledTimes(2);
    expect(fixture.otherEntries()).toEqual(unchanged);
    first.p.window.dispatchEvent(new first.p.window.Event('pagehide'));
    first.p.window.close();
    dom = undefined;
    electron.invoke.mockClear();
    electron.exposeInMainWorld.mockClear();
    vi.resetModules();
    const restarted = await fixture.restart();
    expect(restarted.run).not.toBe(fixture.run);
    expect(restarted.boot!.owner).not.toBe(boot.owner);
    expect(restarted.boot!.contents).not.toBe(boot.contents);
    expect(restarted.boot!.session).not.toBe(boot.session);
    expect(restarted.event.senderFrame).not.toBe(fixture.event.senderFrame);
    expect(restarted.state).toEqual(fixture.state);
    expect(fs.readFileSync(restarted.prefFile)).toEqual(committed);
    const second = await completed(restarted, next);
    expect(second.issued.data.bootId).not.toBe(first.issued.data.bootId);
    expect(second.issued.data.nonce).not.toBe(first.issued.data.nonce);
    expect(await oldState(fixture.event)).toEqual(refusal);
    expect(await oldSave(fixture.event, { expectedRevision: 1, preferences: defaultSnapshot.preferences })).toEqual(refusal);
    expect(await restarted.handlers.get('trackP:preferencesSave')!(fixture.event,
      { expectedRevision: 1, preferences: defaultSnapshot.preferences })).toEqual(refusal);
    expect(restarted.otherEntries()).toEqual(unchanged);
    expect(fs.readFileSync(restarted.prefFile)).toEqual(committed);
    await restarted.boot!.runtime.close();
    expect(restarted.handlers.size).toBe(0);
    expect(restarted.otherEntries()).toEqual(unchanged);
  });

  it.each([undefined, null, {}, { getBootChallenge: () => success(challenge) }])('fails closed on explicitly present malformed boot namespace %#', async boot => {
    const p = await setup({ boot });
    await vi.waitFor(() => expect(node('status').textContent).not.toBe('Reading local status…'));
    expect(allPreferenceControls().every(c => c.disabled)).toBe(true);
    expect(p.savePreferences).not.toHaveBeenCalled();
    expect(p.request).not.toHaveBeenCalled();
  });

  it('never executes an accessor on the boot namespace', async () => {
    const probe = vi.fn(() => success(challenge));
    const p = await setup({ boot: Object.defineProperty({ paintReady: vi.fn() }, 'getBootChallenge', { enumerable: true, get: probe }) });
    expect(probe).not.toHaveBeenCalled();
    expect(allPreferenceControls().every(c => c.disabled)).toBe(true);
    expect(p.request).not.toHaveBeenCalled();
  });

  it.each(['state', 'prefs'] as const)('never requests a challenge after denied %s', async denied => {
    const p = await setup(denied === 'state' ? { getState: () => refusal } : { getPreferences: () => refusal });
    expect(p.getBootChallenge).not.toHaveBeenCalled();
    expect(p.paintReady).not.toHaveBeenCalled();
    expect(p.request).not.toHaveBeenCalled();
    expect(allPreferenceControls().every(c => c.disabled)).toBe(true);
  });

  it.each([refusal, success({ ...challenge, runId: challenge.bootId }), success({ ...challenge, epoch: 2 }),
    success({ ...challenge, nonce: 'private-fixture' }), success({ ...challenge, extra: true })])
  ('denies malformed, stale or foreign-run challenge %# without paint or save', async reply => {
    const p = await setup({ getBootChallenge: () => reply });
    await vi.waitFor(() => expect(p.getBootChallenge).toHaveBeenCalledTimes(1));
    expect(p.request).not.toHaveBeenCalled();
    expect(p.paintReady).not.toHaveBeenCalled();
    expect(allPreferenceControls().every(c => c.disabled)).toBe(true);
    clickSaveEvenIfDisabled();
    expect(p.savePreferences).not.toHaveBeenCalled();
  });

  it.each([refusal, success(false), success({ ready: true }), { ...success(true), extra: true }])
  ('keeps Settings locked when readiness is unconfirmed %#', async reply => {
    const p = await setup({ paintReady: () => reply });
    await vi.waitFor(() => expect(p.callbacks.size).toBe(1));
    await p.advance();
    await p.advance();
    expect(p.paintReady).toHaveBeenCalledExactlyOnceWith(challenge);
    expect(allPreferenceControls().every(c => c.disabled)).toBe(true);
    clickSaveEvenIfDisabled();
    expect(p.savePreferences).not.toHaveBeenCalled();
    expect(p.getBootChallenge).toHaveBeenCalledTimes(1);
  });

  it.each(['challenge', 'frame1', 'frame2', 'ack'] as const)('cancels boot at pagehide during %s and ignores late completion', async phase => {
    const pending = defer();
    const p = await setup({ ...(phase === 'challenge' ? { getBootChallenge: () => pending.promise } : {}),
      ...(phase === 'ack' ? { paintReady: () => pending.promise } : {}) });
    await vi.waitFor(() => expect(p.getBootChallenge).toHaveBeenCalledTimes(1));
    if (phase !== 'challenge') {
      await vi.waitFor(() => expect(p.callbacks.size).toBe(1));
      if (phase === 'frame2' || phase === 'ack') await p.advance();
      if (phase === 'ack') await p.advance();
    }
    const late = [...p.callbacks.values()];
    const oldSave = saveControl();
    p.window.dispatchEvent(new p.window.Event('pagehide'));
    expect(p.callbacks.size).toBe(0);
    if (phase === 'frame1' || phase === 'frame2') expect(p.cancel).toHaveBeenCalledTimes(1);
    pending.resolve(success(phase === 'ack' ? true : challenge));
    for (const callback of late) callback(999);
    await Promise.resolve();
    await Promise.resolve();
    oldSave.dispatchEvent(new p.window.Event('click'));
    expect(node('status').textContent).toBe('Page closed.');
    expect(node('run-id').textContent).toBe('');
    expect(p.document.documentElement.style.fontSize).toBe('');
    expect(p.document.documentElement.style.getPropertyValue('--background')).toBe('');
    expect(allPreferenceControls()).toHaveLength(0);
    expect(p.paintReady).toHaveBeenCalledTimes(phase === 'ack' ? 1 : 0);
    expect(p.savePreferences).not.toHaveBeenCalled();
  });

  it.each(['challenge', 'frame', 'ack'] as const)('bounds boot wait during %s and ignores late reply/frame', async phase => {
    const pending = defer();
    const p = await setup({ fakeTimers: true,
      ...(phase === 'challenge' ? { getBootChallenge: () => pending.promise } : {}),
      ...(phase === 'ack' ? { paintReady: () => pending.promise } : {}) });
    await vi.waitFor(() => expect(p.getBootChallenge).toHaveBeenCalledTimes(1));
    if (phase !== 'challenge') await vi.waitFor(() => expect(p.callbacks.size).toBe(1));
    if (phase === 'ack') { await p.advance(); await p.advance(); }
    const late = [...p.callbacks.values()];
    const oldSave = saveControl();
    await vi.advanceTimersByTimeAsync(15_001);
    expect(p.callbacks.size).toBe(0);
    pending.resolve(success(phase === 'ack' ? true : challenge));
    for (const callback of late) callback(999);
    await Promise.resolve();
    await Promise.resolve();
    oldSave.dispatchEvent(new p.window.Event('click'));
    expect(allPreferenceControls().every(c => c.disabled)).toBe(true);
    expect(p.paintReady).toHaveBeenCalledTimes(phase === 'ack' ? 1 : 0);
    expect(p.savePreferences).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('removes only fixed cosmetic overrides on confirmed system/default save, and retains acknowledged values after denial', async () => {
    const next = { ...initial.preferences, theme: 'system' as const, appearance: null };
    const p = await setup({ savePreferences: vi.fn().mockResolvedValueOnce(success({ revision: 1, preferences: next })).mockResolvedValueOnce(refusal) });
    await vi.waitFor(() => expect(p.callbacks.size).toBe(1));
    await p.advance();
    await p.advance();
    await vi.waitFor(() => expect(saveControl().disabled).toBe(false));
    themeControl().value = 'system'; fontControl().value = 'default';
    clickSaveEvenIfDisabled();
    await vi.waitFor(() => expect(node('preference-revision').textContent).toBe('1'));
    const style = p.document.documentElement.style;
    expect(style.getPropertyValue('--background')).toBe('');
    expect(style.getPropertyValue('color-scheme')).toBe('');
    expect(style.fontSize).toBe('');
    editPreferences();
    clickSaveEvenIfDisabled();
    await vi.waitFor(() => expect(node('preference-status').textContent).toContain('unconfirmed'));
    expectDisplayed({ revision: 1, preferences: next });
    expect(style.getPropertyValue('--background')).toBe('');
    expect(style.fontSize).toBe('');
    expect(allPreferenceControls().every(c => c.disabled)).toBe(true);
    clickSaveEvenIfDisabled();
    expect(p.savePreferences).toHaveBeenCalledTimes(2);
  });
});

