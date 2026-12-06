import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parseTrackPConnectedState, parseTrackPConnectedStateReply, type TrackPConnectedUiApi,
  parseTrackPPreferenceSnapshot, parseTrackPPreferenceSave, parseTrackPPreferenceReply,
  type TrackPConnectedPreferenceUiApi
} from '../src/shared/track-p-connected-ui.js';
import { encodeTrackPPreferences, decodeTrackPPreferences } from '../src/main/track-p-connected-preferences.js';

const electron = vi.hoisted(() => ({ invoke: vi.fn(), expose: vi.fn() }));
vi.mock('electron', () => ({ ipcRenderer: { invoke: electron.invoke }, contextBridge: { exposeInMainWorld: electron.expose } }));
const refused = { ok: false, error: 'TRACK_P_CONNECTED_IPC_REFUSED' };
const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function fixture(windows = false) {
  const sep = windows ? '\\' : '/';
  const root = (windows ? 'E:\\Synthetic\\outputs\\gf-g2-20261130\\native-pragmatic-runs-v1\\' : '/synthetic/outputs/gf-g2-20261130/native-pragmatic-runs-v1/') + id;
  const runtime = root + sep + 'runtime' + sep;
  const project = root + sep + 'synthetic-project';
  return {
    runId: id, lane: 'track-p-connected-v1', build: 'GF_TRACK_P_CONNECTED_V1',
    paths: { root, userData: runtime + 'userData', sessionData: runtime + 'sessionData', logs: runtime + 'logs',
      crashDumps: runtime + 'crashDumps', temp: runtime + 'temp', project, evidence: root + sep + 'evidence' },
    config: { readOnly: true, ui: { projectLock: true, secretsShield: true },
      capabilities: { pairing: false, modelModeObservation: false, send: false, draftSubmission: false, queue: false,
        replay: false, toolDispatch: false, workers: false, osFallback: false, goal: false, automation: false,
        provider: false, plugins: false, controlApi: false, tunnel: false, updates: false } },
    projects: [{ id, name: 'Synthetic Track P project', path: project, createdAt: 12345, secretsShield: true, readOnly: true }],
    geminiModels: { state: 'unavailable', models: [], observedAt: null },
    enrollment: { state: 'unavailable', paired: false, slots: [] },
    connection: { state: 'unavailable', port: null }, model: null, provider: null
  };
}

async function loadApi(): Promise<TrackPConnectedUiApi> {
  await import('../src/preload/track-p-connected.js');
  expect(electron.expose).toHaveBeenCalledTimes(1);
  expect(electron.expose.mock.calls[0]![0]).toBe('trackPConnected');
  return electron.expose.mock.calls[0]![1] as TrackPConnectedUiApi;
}
beforeEach(() => { vi.resetModules(); electron.expose.mockReset(); electron.invoke.mockReset(); });

describe('Track P connected wire and preload', () => {
  it.each([false, true])('accepts canonical owned path projection (Windows=%s) as a fresh frozen snapshot', windows => {
    const original = fixture(windows);
    const parsed = parseTrackPConnectedState(original)!;
    expect(parsed).toEqual(original);
    expect(parsed).not.toBe(original);
    function frozen(value: unknown): void {
      if (value && typeof value === 'object') {
        expect(Object.isFrozen(value)).toBe(true);
        for (const child of Object.values(value)) frozen(child);
      }
    }
    frozen(parsed);
    original.config.capabilities.send = true;
    original.projects[0]!.path = '/other';
    expect(parsed.config.capabilities.send).toBe(false);
    expect(parsed.projects[0]!.path).toBe(parsed.paths.project);
  });

  const mutations: Array<[string, (state: ReturnType<typeof fixture>) => void]> = [
    ['extra top-level field', s => Object.assign(s, { secret: 'secret' })],
    ['wrong build', s => { s.build = 'GF_NATIVE_ISOLATION_DISCONNECTED_V1'; }],
    ['wrong lane', s => { s.lane = 'track-p-connected-v2'; }],
    ['invalid UUID version', s => { s.runId = 'aaaaaaaa-bbbb-1ccc-8ddd-eeeeeeeeeeee'; }],
    ['runId mismatch', s => { s.runId = '11111111-bbbb-4ccc-8ddd-eeeeeeeeeeee'; }],
    ['lock false', s => { s.config.ui.projectLock = false; }],
    ['shield false', s => { s.config.ui.secretsShield = false; }],
    ['write enabled', s => { s.config.readOnly = false; }],
    ['send enabled', s => { s.config.capabilities.send = true; }],
    ['extra capability', s => Object.assign(s.config.capabilities, { execute: true })],
    ['missing capability', s => Reflect.deleteProperty(s.config.capabilities, 'workers')],
    ['extra UI field', s => Object.assign(s.config.ui, { theme: 'dark' })],
    ['extra path', s => Object.assign(s.paths, { external: '/foreign' })],
    ['foreign path', s => { s.paths.temp = '/foreign/temp'; }],
    ['traversal', s => { s.paths.project = s.paths.root + '/other/../synthetic-project'; s.projects[0]!.path = s.paths.project; }],
    ['case alias', s => { s.paths.temp = s.paths.temp.replace('/temp', '/Temp'); }],
    ['relative root', s => { s.paths.root = s.paths.root.slice(1); }],
    ['overlong root', s => { s.paths.root = '/' + 'a'.repeat(4097); }],
    ['multiple projects', s => { s.projects.push({ ...s.projects[0]! }); }],
    ['project id mismatch', s => { s.projects[0]!.id = '11111111-bbbb-4ccc-8ddd-eeeeeeeeeeee'; }],
    ['project foreign path', s => { s.projects[0]!.path = '/foreign'; }],
    ['unsafe project timestamp', s => { s.projects[0]!.createdAt = Number.MAX_SAFE_INTEGER + 1; }],
    ['project extra field', s => Object.assign(s.projects[0]!, { owner: 'other' })],
    ['enrolled', s => { s.enrollment.paired = true; }],
    ['slot data', s => Object.assign(s.enrollment, { slots: [{ id: 'pro' }] })],
    ['models available', s => { s.geminiModels.state = 'ready'; }],
    ['observed model', s => Object.assign(s.geminiModels, { models: ['Neon'] })],
    ['observation timestamp', s => Object.assign(s.geminiModels, { observedAt: 12345 })],
    ['port claim', s => Object.assign(s.connection, { port: 34765 })],
    ['connected claim', s => { s.connection.state = 'connected'; }],
    ['provider claim', s => Object.assign(s, { provider: 'gemini' })],
    ['model claim', s => Object.assign(s, { model: 'Neon' })]
  ];
  it.each(mutations)('rejects %s', (_name, mutate) => {
    const state = fixture(); mutate(state);
    expect(parseTrackPConnectedState(state)).toBeNull();
    expect(parseTrackPConnectedStateReply({ ok: true, data: state })).toEqual(refused);
  });
  it.each(['E:\\Alias~1', 'E:\\Synthetic\\..\\Other', 'E:\\Synthetic\\.', 'E:\\Synthetic. ', 'E:/Synthetic', '\\\\host\\share', 'E:\\CON', 'E:\\Synthetic:stream', 'E:\\Synthetic\\\\Other'])('rejects noncanonical Windows prefix %s even if all paths agree', prefix => {
    const state = fixture(true);
    const rewrite = (value: string) => value.replace('E:\\Synthetic', prefix);
    for (const name of Object.keys(state.paths) as Array<keyof typeof state.paths>) state.paths[name] = rewrite(state.paths[name]);
    state.projects[0]!.path = rewrite(state.projects[0]!.path);
    expect(parseTrackPConnectedState(state)).toBeNull();
  });
  it('rejects nonowned root layout and accessor/symbol fields without reading their data', () => {
    const foreign = fixture();
    for (const name of Object.keys(foreign.paths) as Array<keyof typeof foreign.paths>) foreign.paths[name] = foreign.paths[name].replace('/outputs/', '/foreign/');
    foreign.projects[0]!.path = foreign.paths.project;
    expect(parseTrackPConnectedState(foreign)).toBeNull();
    const state = fixture(); const getter = vi.fn(() => state.config);
    Object.defineProperty(state, 'config', { get: getter });
    expect(parseTrackPConnectedState(state)).toBeNull(); expect(getter).not.toHaveBeenCalled();
    expect(parseTrackPConnectedState(Object.assign(fixture(), { [Symbol('extra')]: true }))).toBeNull();
  });
  it.each([null, {}, { ok: 'true' }, { ok: true, data: null }, { ok: true, data: fixture(), error: 'extra' }, { ok: false, error: 'private/path' }, { ok: false, error: 'TRACK_P_CONNECTED_IPC_REFUSED', data: fixture() }])('sanitizes invalid/refused reply %j', value => {
    expect(parseTrackPConnectedStateReply(value)).toEqual(refused);
  });
  it('exposes only the four named methods and invokes exact channels without payload', async () => {
    const api = await loadApi(); const state = fixture();
    expect(Object.keys(api).sort()).toEqual(['getEnrollmentStatus', 'getGeminiModels', 'getState', 'listProjects']);
    expect(Object.isFrozen(api)).toBe(true);
    electron.invoke.mockResolvedValueOnce({ ok: true, data: state })
      .mockResolvedValueOnce({ ok: true, data: state.projects })
      .mockResolvedValueOnce({ ok: true, data: state.geminiModels })
      .mockResolvedValueOnce({ ok: true, data: state.enrollment });
    expect(await api.getState()).toEqual({ ok: true, data: state });
    expect(await api.listProjects()).toEqual({ ok: true, data: state.projects });
    expect(await api.getGeminiModels()).toEqual({ ok: true, data: state.geminiModels });
    expect(await api.getEnrollmentStatus()).toEqual({ ok: true, data: state.enrollment });
    expect(electron.invoke.mock.calls).toEqual([['state:get'], ['projects:list'], ['geminiModels:get'], ['gemini:enrollmentStatus']]);
  });
  it('refuses JS arguments before IPC and never forwards arbitrary channels', async () => {
    const api = await loadApi();
    for (const method of Object.values(api)) {
      expect(await Reflect.apply(method, null, ['sessions:send'])).toEqual(refused);
      expect(await Reflect.apply(method, null, [undefined])).toEqual(refused);
    }
    expect(electron.invoke).not.toHaveBeenCalled();
  });
  it('sanitizes thrown/rejected IPC and malformed sub-projections', async () => {
    const api = await loadApi();
    electron.invoke.mockRejectedValueOnce(new Error('private/path')).mockImplementationOnce(() => { throw new Error('private'); });
    expect(await api.getState()).toEqual(refused);
    expect(await api.getState()).toEqual(refused);
    electron.invoke.mockResolvedValueOnce({ ok: true, data: [{ ...fixture().projects[0]!, path: '/foreign' }] });
    expect(await api.listProjects()).toEqual(refused);
    electron.invoke.mockResolvedValueOnce({ ok: true, data: { ...fixture().geminiModels, models: ['Neon'] } });
    expect(await api.getGeminiModels()).toEqual(refused);
    electron.invoke.mockResolvedValueOnce({ ok: true, data: { ...fixture().enrollment, paired: true } });
    expect(await api.getEnrollmentStatus()).toEqual(refused);
  });
});

const values = () => ({ theme: 'light' as const, appearance: { fontSize: 15 }, dualBrainVerify: true,
  geminiWorkerFirst: false, geminiContextMode: true });
const savePayload = () => ({ expectedRevision: 3, preferences: values() });
const snapshot = () => ({ revision: 4, preferences: values() });
const success = () => ({ ok: true, data: snapshot() });

async function loadPreferenceApi(): Promise<TrackPConnectedPreferenceUiApi> {
  const module = await import('../src/preload/track-p-connected.js');
  expect(electron.expose.mock.calls.map(call => call[0])).toEqual(['trackPConnected']);
  module.installTrackPConnectedPreferenceFixturePreload();
  expect(electron.expose.mock.calls.map(call => call[0])).toEqual(['trackPConnected', 'trackPConnectedPreferences']);
  return electron.expose.mock.calls[1]![1] as TrackPConnectedPreferenceUiApi;
}

describe('Track P synthetic preference wire and fixture preload', () => {
  it('matches the actual U2A codec snapshot and copies it into deeply frozen wire values', () => {
    const binding = { runId: id, createdAt: 12345, markerSha256: 'ab'.repeat(32) };
    const producer = decodeTrackPPreferences(encodeTrackPPreferences(binding, 4, values()), binding);
    const parsed = parseTrackPPreferenceSnapshot(producer)!;
    expect(parsed).toEqual(producer);
    expect(parsed).not.toBe(producer);
    expect(parsed.preferences).not.toBe(producer.preferences);
    expect(parsed.preferences.appearance).not.toBe(producer.preferences.appearance);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.preferences)).toBe(true);
    expect(Object.isFrozen(parsed.preferences.appearance)).toBe(true);
    expect(parseTrackPPreferenceSnapshot({ ...producer, revision: Number.MAX_SAFE_INTEGER })).not.toBeNull();
  });
  it('accepts all approved themes, null appearance and exact font size bounds', () => {
    for (const theme of ['dark', 'light', 'system']) {
      for (const appearance of [null, { fontSize: 12 }, { fontSize: 18 }]) {
        const prefs = { ...values(), theme, appearance };
        const payload = { expectedRevision: Number.MAX_SAFE_INTEGER - 1, preferences: prefs };
        expect(parseTrackPPreferenceSave(payload)).toEqual(payload);
        expect(parseTrackPPreferenceSnapshot({ revision: 0, preferences: prefs })).toEqual({ revision: 0, preferences: prefs });
      }
    }
  });
  it.each([-0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1', null, undefined])('rejects invalid snapshot/save revision %s', revision => {
    expect(parseTrackPPreferenceSnapshot({ revision, preferences: values() })).toBeNull();
    expect(parseTrackPPreferenceSave({ expectedRevision: revision, preferences: values() })).toBeNull();
  });
  it('refuses save revision overflow even when the maximum revision is a valid read', () => {
    expect(parseTrackPPreferenceSave({ ...savePayload(), expectedRevision: Number.MAX_SAFE_INTEGER })).toBeNull();
  });
  it.each([
    null, {}, { ...values(), theme: 'auto' }, { ...values(), theme: 'light\n' },
    { ...values(), appearance: { fontSize: 11 } }, { ...values(), appearance: { fontSize: 19 } },
    { ...values(), appearance: { fontSize: 14.5 } }, { ...values(), appearance: { fontSize: '14' } },
    { ...values(), appearance: { fontSize: 14, css: 'unsafe' } }, { ...values(), appearance: {} },
    { ...values(), dualBrainVerify: 1 }, { ...values(), geminiWorkerFirst: 'false' }, { ...values(), geminiContextMode: undefined },
    { ...values(), readOnly: false }, { ...values(), capabilities: { workers: true } },
    { ...values(), path: '/foreign' }, { ...values(), port: 34765 }
  ])('rejects invalid/authority-bearing values %j', preferences => {
    expect(parseTrackPPreferenceSnapshot({ revision: 0, preferences })).toBeNull();
    expect(parseTrackPPreferenceSave({ expectedRevision: 0, preferences })).toBeNull();
  });
  it('rejects unexpected envelope fields, accessors, nonenumerable fields and symbol data without invoking getters', () => {
    const getter = vi.fn(() => { throw new Error('private/path'); });
    const invalid = [Object.assign(savePayload(), { path: '/foreign' }),
      Object.defineProperty(savePayload(), 'expectedRevision', { get: getter }),
      Object.defineProperty(savePayload(), 'preferences', { enumerable: false }),
      Object.assign(savePayload(), { [Symbol('extra')]: true }),
      { ...savePayload(), preferences: Object.defineProperty(values(), 'theme', { get: getter }) },
      { ...savePayload(), preferences: { ...values(), appearance: Object.defineProperty({}, 'fontSize', { enumerable: true, get: getter }) } },
      { ...savePayload(), preferences: Object.assign(values(), { [Symbol('extra')]: true }) },
      { ...savePayload(), preferences: Object.create(values()) },
      new Proxy(savePayload(), { ownKeys() { throw new Error('private/path'); } })];
    for (const payload of invalid) expect(parseTrackPPreferenceSave(payload)).toBeNull();
    expect(parseTrackPPreferenceSnapshot({ ...snapshot(), markerSha256: 'secret' })).toBeNull();
    expect(parseTrackPPreferenceReply(Object.defineProperty(success(), 'data', { get: getter }))).toEqual(refused);
    expect(getter).not.toHaveBeenCalled();
  });
  it('does not install or invoke preferences on ordinary import and refuses installer in Electron', async () => {
    const module = await import('../src/preload/track-p-connected.js');
    expect(electron.expose.mock.calls.map(call => call[0])).toEqual(['trackPConnected']);
    const descriptor = Object.getOwnPropertyDescriptor(process.versions, 'electron');
    try {
      // No real Electron process: simulate only the presence of version metadata.
      Object.defineProperty(process.versions, 'electron', { configurable: true, value: '' });
      expect(() => module.installTrackPConnectedPreferenceFixturePreload()).toThrow('TRACK_P_CONNECTED_IPC_REFUSED');
      expect(electron.expose.mock.calls.map(call => call[0])).toEqual(['trackPConnected']);
      expect(electron.invoke).not.toHaveBeenCalled();
    } finally {
      if (descriptor) Object.defineProperty(process.versions, 'electron', descriptor);
      else Reflect.deleteProperty(process.versions, 'electron');
    }
  });
  it('exposes exactly the fixture methods and invokes exact get/save channels with captured immutable payload', async () => {
    const api = await loadPreferenceApi();
    expect(Object.keys(api).sort()).toEqual(['getPreferences', 'savePreferences']);
    expect(Object.isFrozen(api)).toBe(true);
    const input = savePayload();
    electron.invoke.mockResolvedValueOnce(success()).mockImplementationOnce((_channel, captured) => {
      expect(captured).toEqual(savePayload());
      expect(captured).not.toBe(input);
      expect(Object.isFrozen(captured)).toBe(true);
      expect(Object.isFrozen(captured.preferences)).toBe(true);
      expect(Object.isFrozen(captured.preferences.appearance)).toBe(true);
      input.preferences.appearance.fontSize = 18;
      return Promise.resolve(success());
    });
    expect(await api.getPreferences()).toEqual(success());
    const saved = await api.savePreferences(input);
    expect(saved).toEqual(success());
    expect(Object.isFrozen(saved)).toBe(true);
    if (!saved.ok) throw new Error('expected valid acknowledgement');
    expect(Object.isFrozen(saved.data.preferences.appearance)).toBe(true);
    expect(electron.invoke.mock.calls).toEqual([['trackP:preferencesGet'], ['trackP:preferencesSave', savePayload()]]);
  });
  it('refuses all malformed arities and payloads locally without dispatch', async () => {
    const api = await loadPreferenceApi();
    for (const args of [[undefined], [null], ['trackP:preferencesSave']]) {
      expect(await Reflect.apply(api.getPreferences, null, args)).toEqual(refused);
    }
    for (const args of [[], [undefined], [null], [savePayload(), undefined],
      [{ ...savePayload(), expectedRevision: Number.MAX_SAFE_INTEGER }], [{ ...savePayload(), preferences: { ...values(), send: true } }]]) {
      expect(await Reflect.apply(api.savePreferences, null, args)).toEqual(refused);
    }
    expect(electron.invoke).not.toHaveBeenCalled();
  });
  it.each([
    null, {}, { ok: false, error: 'private/path' }, { ...success(), extra: true },
    { ok: true, data: { ...snapshot(), revision: 3 } }, { ok: true, data: { ...snapshot(), revision: 5 } },
    { ok: true, data: { ...snapshot(), preferences: { ...values(), theme: 'dark' } } },
    { ok: true, data: { ...snapshot(), preferences: { ...values(), appearance: null } } },
    { ok: true, data: { ...snapshot(), preferences: { ...values(), appearance: { fontSize: 16 } } } },
    { ok: true, data: { ...snapshot(), preferences: { ...values(), dualBrainVerify: false } } },
    { ok: true, data: { ...snapshot(), preferences: { ...values(), geminiWorkerFirst: true } } },
    { ok: true, data: { ...snapshot(), preferences: { ...values(), geminiContextMode: false } } }
  ])('denies wrong/uncertain dispatched save acknowledgement %j', reply => {
    // A refusal after dispatch is not proof of a failed commit.
    return loadPreferenceApi().then(async api => {
      electron.invoke.mockResolvedValueOnce(reply);
      expect(await api.savePreferences(savePayload())).toEqual(refused);
      expect(electron.invoke.mock.calls).toEqual([['trackP:preferencesSave', savePayload()]]);
    });
  });
  it('sanitizes thrown/rejected get/save responses without retry or fake success', async () => {
    const api = await loadPreferenceApi();
    electron.invoke.mockRejectedValueOnce(new Error('private/path')).mockImplementationOnce(() => { throw new Error('secret'); })
      .mockResolvedValueOnce({ ok: true, data: { ...snapshot(), path: '/foreign' } });
    expect(await api.getPreferences()).toEqual(refused);
    expect(await api.savePreferences(savePayload())).toEqual(refused);
    expect(await api.getPreferences()).toEqual(refused);
    expect(electron.invoke.mock.calls).toEqual([['trackP:preferencesGet'], ['trackP:preferencesSave', savePayload()], ['trackP:preferencesGet']]);
  });
});

describe('RI5 boot wire and explicit fixture preload', () => {
  const challenge = () => ({ runId: id, bootId: '11111111-2222-4333-8444-555555555555',
    epoch: 1 as const, nonce: '66666666-7777-4888-9999-aaaaaaaaaaaa' });
  const success = (data: unknown) => ({ ok: true, data });
  async function bootApi() {
    const preload = await import('../src/preload/track-p-connected.js');
    expect(typeof preload.installTrackPConnectedBootFixturePreload).toBe('function');
    preload.installTrackPConnectedBootFixturePreload();
    expect(electron.expose.mock.calls.map(call => call[0])).toEqual(['trackPConnected', 'trackPConnectedBoot']);
    return electron.expose.mock.calls[1]![1] as import('../src/shared/track-p-connected-ui.js').TrackPConnectedBootUiApi;
  }

  it('rebuilds only exact canonical challenge fields and accepts only literal true as readiness', async () => {
    const wire = await import('../src/shared/track-p-connected-ui.js');
    expect(typeof wire.parseTrackPBootChallenge).toBe('function');
    const input = challenge();
    const parsed = wire.parseTrackPBootChallenge(input);
    expect(parsed).toEqual(challenge());
    expect(parsed).not.toBe(input);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(wire.parseTrackPBootChallengeReply(success(input))).toEqual(success(challenge()));
    expect(wire.parseTrackPPaintReadyReply(success(true))).toEqual(success(true));
    for (const data of [false, 1, 'true', null, {}, [true]]) {
      expect(wire.parseTrackPPaintReadyReply(success(data))).toEqual(refused);
    }
    expect(wire.parseTrackPPaintReadyReply({ ...success(true), extra: true })).toEqual(refused);
  });

  it('rejects malformed challenge fields and reply accessors without invoking them', async () => {
    const wire = await import('../src/shared/track-p-connected-ui.js');
    expect(typeof wire.parseTrackPBootChallenge).toBe('function');
    const getter = vi.fn(() => challenge().nonce);
    const invalid: unknown[] = [null, {}, [],
      { ...challenge(), runId: id.toUpperCase() }, { ...challenge(), bootId: '11111111-2222-1333-8444-555555555555' },
      { ...challenge(), nonce: '66666666-7777-4888-0999-aaaaaaaaaaaa' },
      { ...challenge(), epoch: 0 }, { ...challenge(), epoch: 2 }, { ...challenge(), epoch: '1' },
      { ...challenge(), extra: true }, Object.assign(challenge(), { [Symbol('extra')]: true }),
      Object.defineProperty(challenge(), 'nonce', { get: getter }), Object.defineProperty(challenge(), 'nonce', { enumerable: false }),
      Object.create(challenge()), new Proxy(challenge(), { ownKeys() { throw new Error('private-fixture'); } })];
    for (const input of invalid) {
      expect(wire.parseTrackPBootChallenge(input)).toBeNull();
      expect(wire.parseTrackPBootChallengeReply(success(input))).toEqual(refused);
    }
    expect(wire.parseTrackPBootChallengeReply(Object.defineProperty(success(challenge()), 'data', { get: getter }))).toEqual(refused);
    expect(wire.parseTrackPPaintReadyReply(Object.defineProperty(success(true), 'data', { get: getter }))).toEqual(refused);
    expect(getter).not.toHaveBeenCalled();
  });

  it('does not install boot on ordinary import and refuses simulated Electron before effects', async () => {
    const preload = await import('../src/preload/track-p-connected.js');
    expect(electron.expose.mock.calls.map(call => call[0])).toEqual(['trackPConnected']);
    expect(typeof preload.installTrackPConnectedBootFixturePreload).toBe('function');
    const descriptor = Object.getOwnPropertyDescriptor(process.versions, 'electron');
    try {
      Object.defineProperty(process.versions, 'electron', { configurable: true, value: '' });
      expect(() => preload.installTrackPConnectedBootFixturePreload()).toThrow('TRACK_P_CONNECTED_IPC_REFUSED');
      expect(electron.expose.mock.calls.map(call => call[0])).toEqual(['trackPConnected']);
      expect(electron.invoke).not.toHaveBeenCalled();
    } finally {
      if (descriptor) Object.defineProperty(process.versions, 'electron', descriptor);
      else Reflect.deleteProperty(process.versions, 'electron');
    }
  });

  it('exposes exactly two methods and invokes fixed channels with captured immutable challenge', async () => {
    const api = await bootApi();
    expect(Object.keys(api).sort()).toEqual(['getBootChallenge', 'paintReady']);
    expect(Object.isFrozen(api)).toBe(true);
    const original = challenge();
    electron.invoke.mockResolvedValueOnce(success(original)).mockImplementationOnce((channel, captured) => {
      expect(channel).toBe('trackP:paintReady');
      expect(captured).not.toBe(original);
      expect(Object.isFrozen(captured)).toBe(true);
      original.nonce = id;
      expect(captured).toEqual(challenge());
      return success(true);
    });
    expect(await api.getBootChallenge()).toEqual(success(challenge()));
    expect(await api.paintReady(original)).toEqual(success(true));
    expect(electron.invoke.mock.calls).toEqual([['trackP:bootChallenge'], ['trackP:paintReady', challenge()]]);
  });

  it('denies malformed arity and challenge locally before invoking either channel', async () => {
    const api = await bootApi();
    for (const args of [[undefined], [null], ['trackP:paintReady']]) {
      expect(await Reflect.apply(api.getBootChallenge, null, args)).toEqual(refused);
    }
    for (const args of [[], [undefined], [null], [challenge(), undefined], [{ ...challenge(), epoch: 2 }], [{ ...challenge(), lease: {} }]]) {
      expect(await Reflect.apply(api.paintReady, null, args)).toEqual(refused);
    }
    expect(electron.invoke).not.toHaveBeenCalled();
  });

  it('sanitizes denial, malformed response and thrown boot IPC without retries', async () => {
    const api = await bootApi();
    electron.invoke.mockResolvedValueOnce(success({ ...challenge(), epoch: 2 }))
      .mockRejectedValueOnce(new Error('private-fixture'))
      .mockResolvedValueOnce(success(false))
      .mockResolvedValueOnce({ ...success(true), extra: true })
      .mockRejectedValueOnce(new Error('private-fixture'));
    expect(await api.getBootChallenge()).toEqual(refused);
    expect(await api.getBootChallenge()).toEqual(refused);
    for (let i = 0; i < 3; i++) expect(await api.paintReady(challenge())).toEqual(refused);
    expect(electron.invoke.mock.calls).toEqual([['trackP:bootChallenge'], ['trackP:bootChallenge'],
      ['trackP:paintReady', challenge()], ['trackP:paintReady', challenge()], ['trackP:paintReady', challenge()]]);
  });
});
