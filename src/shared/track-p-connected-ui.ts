/** U1 wire validation only. Main admission remains the authority; lexical
 * path consistency here does not attest filesystem identity or OS containment. */
import type { TrackPConnectedState } from '../main/track-p-connected-state.js';
import type { TrackPPreferenceSnapshot, TrackPPreferenceValues } from '../main/track-p-connected-preferences.js';

export type TrackPConnectedUiReply<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: 'TRACK_P_CONNECTED_IPC_REFUSED' };

export interface TrackPConnectedUiApi {
  getState(): Promise<TrackPConnectedUiReply<TrackPConnectedState>>;
  listProjects(): Promise<TrackPConnectedUiReply<TrackPConnectedState['projects']>>;
  getGeminiModels(): Promise<TrackPConnectedUiReply<TrackPConnectedState['geminiModels']>>;
  getEnrollmentStatus(): Promise<TrackPConnectedUiReply<TrackPConnectedState['enrollment']>>;
}

export type TrackPPreferenceSave = Readonly<{ expectedRevision: number; preferences: TrackPPreferenceValues }>;

/** Separate synthetic fixture contract; it does not authorize a store or a
 * real renderer and never changes the effective U1 state. */
export interface TrackPConnectedPreferenceUiApi {
  getPreferences(): Promise<TrackPConnectedUiReply<TrackPPreferenceSnapshot>>;
  savePreferences(payload: TrackPPreferenceSave): Promise<TrackPConnectedUiReply<TrackPPreferenceSnapshot>>;
}

/** RI5 boot wire only; the main-owned lifecycle remains the authority. */
export type TrackPBootChallengeWire = Readonly<{ runId: string; bootId: string; epoch: 1; nonce: string }>;
export interface TrackPConnectedBootUiApi {
  getBootChallenge(): Promise<TrackPConnectedUiReply<TrackPBootChallengeWire>>;
  paintReady(challenge: TrackPBootChallengeWire): Promise<TrackPConnectedUiReply<true>>;
}

const refused = Object.freeze({ ok: false, error: 'TRACK_P_CONNECTED_IPC_REFUSED' } as const);
const capabilities = {
  pairing: false, modelModeObservation: false, send: false, draftSubmission: false,
  queue: false, replay: false, toolDispatch: false, workers: false, osFallback: false,
  goal: false, automation: false, provider: false, plugins: false, controlApi: false,
  tunnel: false, updates: false
} as const;

// Read only exact own enumerable data fields, never accessors or inherited
// properties. Copy captured fields before validating/constructing the result.
function fields(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && Object.getPrototypeOf(prototype) !== null) return null;
  const actual = Reflect.ownKeys(value);
  if (actual.length !== keys.length || actual.some(key => typeof key !== 'string' || !keys.includes(key))) return null;
  const captured: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return null;
    captured[key] = descriptor.value;
  }
  return captured;
}

function items(value: unknown, size: 0 | 1): unknown[] | null {
  if (!Array.isArray(value)) return null;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== size + 1 || !keys.includes('length') ||
      Object.getOwnPropertyDescriptor(value, 'length')?.value !== size) return null;
  if (size === 0) return [];
  const item = Object.getOwnPropertyDescriptor(value, '0');
  return keys.includes('0') && item?.enumerable && Object.prototype.hasOwnProperty.call(item, 'value') ? [item.value] : null;
}

function runId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

function absolutePath(value: unknown): { separator: '/' | '\\'; parts: string[] } | null {
  if (typeof value !== 'string' || value.length > 4096) return null;
  const windows = /^[A-Za-z]:\\/.test(value);
  if (!windows && !value.startsWith('/')) return null;
  const separator = windows ? '\\' : '/';
  const parts = value.slice(windows ? 3 : 1).split(separator);
  if (parts.some(part => !part || /[\x00-\x1f\x7f<>:"|?*\\/]/.test(part) || /[. ]$/.test(part) ||
      (windows && (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part) || /~[0-9]+(?:\.|$)/.test(part))))) return null;
  return { separator, parts };
}

function rootSeparator(value: unknown, id: string): '/' | '\\' | null {
  const parsed = absolutePath(value);
  if (!parsed) return null;
  const suffix = parsed.parts.slice(-4);
  return suffix.join('/') === 'outputs/gf-g2-20261130/native-pragmatic-runs-v1/' + id ? parsed.separator : null;
}

function parsePaths(value: unknown, id: string): TrackPConnectedState['paths'] | null {
  const p = fields(value, ['root', 'userData', 'sessionData', 'logs', 'crashDumps', 'temp', 'project', 'evidence']);
  if (!p || typeof p.root !== 'string') return null;
  const separator = rootSeparator(p.root, id);
  if (!separator) return null;
  const root = p.root;
  const runtime = root + separator + 'runtime' + separator;
  const expected = { root, userData: runtime + 'userData', sessionData: runtime + 'sessionData',
    logs: runtime + 'logs', crashDumps: runtime + 'crashDumps', temp: runtime + 'temp',
    project: root + separator + 'synthetic-project', evidence: root + separator + 'evidence' };
  if (Object.entries(expected).some(([key, path]) => path.length > 4096 || p[key] !== path)) return null;
  return Object.freeze(expected);
}

function parseProjects(value: unknown): TrackPConnectedState['projects'] | null {
  const list = items(value, 1);
  if (!list) return null;
  const p = fields(list[0], ['id', 'name', 'path', 'createdAt', 'secretsShield', 'readOnly']);
  if (!p || !runId(p.id) || p.name !== 'Synthetic Track P project' || typeof p.path !== 'string' ||
      p.secretsShield !== true || p.readOnly !== true || typeof p.createdAt !== 'number' ||
      !Number.isSafeInteger(p.createdAt) || p.createdAt <= 0) return null;
  const parsed = absolutePath(p.path);
  if (!parsed || parsed.parts[parsed.parts.length - 1] !== 'synthetic-project') return null;
  const root = p.path.slice(0, -('synthetic-project'.length + 1));
  if (rootSeparator(root, p.id) !== parsed.separator) return null;
  return Object.freeze([Object.freeze({ id: p.id, name: 'Synthetic Track P project', path: p.path,
    createdAt: p.createdAt, secretsShield: true, readOnly: true } as const)]);
}

function parseConfig(value: unknown): TrackPConnectedState['config'] | null {
  const config = fields(value, ['readOnly', 'ui', 'capabilities']);
  if (!config || config.readOnly !== true) return null;
  const ui = fields(config.ui, ['projectLock', 'secretsShield']);
  const caps = fields(config.capabilities, Object.keys(capabilities));
  if (!ui || ui.projectLock !== true || ui.secretsShield !== true || !caps ||
      Object.keys(capabilities).some(key => caps[key] !== false)) return null;
  return Object.freeze({ readOnly: true, ui: Object.freeze({ projectLock: true, secretsShield: true }),
    capabilities: Object.freeze({ ...capabilities }) } as const);
}

function parseModels(value: unknown): TrackPConnectedState['geminiModels'] | null {
  const m = fields(value, ['state', 'models', 'observedAt']);
  if (!m || m.state !== 'unavailable' || m.observedAt !== null || !items(m.models, 0)) return null;
  return Object.freeze({ state: 'unavailable', models: Object.freeze([] as const), observedAt: null });
}

function parseEnrollment(value: unknown): TrackPConnectedState['enrollment'] | null {
  const e = fields(value, ['state', 'paired', 'slots']);
  if (!e || e.state !== 'unavailable' || e.paired !== false || !items(e.slots, 0)) return null;
  return Object.freeze({ state: 'unavailable', paired: false, slots: Object.freeze([] as const) });
}

/** Exact local snapshot, rebuilt rather than trusting or freezing caller data. */
export function parseTrackPConnectedState(value: unknown): TrackPConnectedState | null {
  try {
    const s = fields(value, ['runId', 'lane', 'build', 'paths', 'config', 'projects', 'geminiModels', 'enrollment', 'connection', 'model', 'provider']);
    if (!s || !runId(s.runId) || s.lane !== 'track-p-connected-v1' || s.build !== 'GF_TRACK_P_CONNECTED_V1' || s.model !== null || s.provider !== null) return null;
    const paths = parsePaths(s.paths, s.runId), config = parseConfig(s.config), projects = parseProjects(s.projects);
    const geminiModels = parseModels(s.geminiModels), enrollment = parseEnrollment(s.enrollment);
    const connection = fields(s.connection, ['state', 'port']);
    if (!paths || !config || !projects || projects[0]?.id !== s.runId || projects[0]?.path !== paths.project ||
        !geminiModels || !enrollment || !connection || connection.state !== 'unavailable' || connection.port !== null) return null;
    return Object.freeze({ runId: s.runId, lane: 'track-p-connected-v1', build: 'GF_TRACK_P_CONNECTED_V1', paths, config,
      projects, geminiModels, enrollment, connection: Object.freeze({ state: 'unavailable', port: null }),
      model: null, provider: null });
  } catch { return null; }
}

function parseReply<T>(value: unknown, parse: (data: unknown) => T | null): TrackPConnectedUiReply<T> {
  try {
    const reply = fields(value, ['ok', 'data']);
    if (!reply || reply.ok !== true) return refused;
    const data = parse(reply.data);
    return data === null ? refused : Object.freeze({ ok: true, data });
  } catch { return refused; }
}

export function parseTrackPConnectedStateReply(value: unknown): TrackPConnectedUiReply<TrackPConnectedState> {
  return parseReply(value, parseTrackPConnectedState);
}
export function parseTrackPConnectedProjectsReply(value: unknown): TrackPConnectedUiReply<TrackPConnectedState['projects']> {
  return parseReply(value, parseProjects);
}
export function parseTrackPConnectedModelsReply(value: unknown): TrackPConnectedUiReply<TrackPConnectedState['geminiModels']> {
  return parseReply(value, parseModels);
}
export function parseTrackPConnectedEnrollmentReply(value: unknown): TrackPConnectedUiReply<TrackPConnectedState['enrollment']> {
  return parseReply(value, parseEnrollment);
}

function preferenceValues(value: unknown): TrackPPreferenceValues | null {
  const prefs = fields(value, ['theme', 'appearance', 'dualBrainVerify', 'geminiWorkerFirst', 'geminiContextMode']);
  if (!prefs) return null;
  const { theme, appearance, dualBrainVerify, geminiWorkerFirst, geminiContextMode } = prefs;
  if ((theme !== 'dark' && theme !== 'light' && theme !== 'system') ||
      typeof dualBrainVerify !== 'boolean' || typeof geminiWorkerFirst !== 'boolean' || typeof geminiContextMode !== 'boolean') return null;
  let size: TrackPPreferenceValues['appearance'] = null;
  if (appearance !== null) {
    const a = fields(appearance, ['fontSize']);
    if (!a || typeof a.fontSize !== 'number' || !Number.isInteger(a.fontSize) || a.fontSize < 12 || a.fontSize > 18) return null;
    size = Object.freeze({ fontSize: a.fontSize });
  }
  return Object.freeze({ theme, appearance: size, dualBrainVerify, geminiWorkerFirst, geminiContextMode });
}

function preferenceRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

export function parseTrackPPreferenceSnapshot(value: unknown): TrackPPreferenceSnapshot | null {
  try {
    const snapshot = fields(value, ['revision', 'preferences']);
    if (!snapshot || !preferenceRevision(snapshot.revision)) return null;
    const preferences = preferenceValues(snapshot.preferences);
    return preferences ? Object.freeze({ revision: snapshot.revision, preferences }) : null;
  } catch { return null; }
}

export function parseTrackPPreferenceSave(value: unknown): TrackPPreferenceSave | null {
  try {
    const payload = fields(value, ['expectedRevision', 'preferences']);
    if (!payload || !preferenceRevision(payload.expectedRevision) || payload.expectedRevision === Number.MAX_SAFE_INTEGER) return null;
    const preferences = preferenceValues(payload.preferences);
    return preferences ? Object.freeze({ expectedRevision: payload.expectedRevision, preferences }) : null;
  } catch { return null; }
}

export function parseTrackPPreferenceReply(value: unknown): TrackPConnectedUiReply<TrackPPreferenceSnapshot> {
  return parseReply(value, parseTrackPPreferenceSnapshot);
}

export function parseTrackPBootChallenge(value: unknown): TrackPBootChallengeWire | null {
  try {
    const challenge = fields(value, ['runId', 'bootId', 'epoch', 'nonce']);
    if (!challenge || !runId(challenge.runId) || !runId(challenge.bootId) ||
        challenge.epoch !== 1 || !runId(challenge.nonce)) return null;
    return Object.freeze({ runId: challenge.runId, bootId: challenge.bootId, epoch: 1, nonce: challenge.nonce } as const);
  } catch { return null; }
}

export function parseTrackPBootChallengeReply(value: unknown): TrackPConnectedUiReply<TrackPBootChallengeWire> {
  return parseReply(value, parseTrackPBootChallenge);
}

export function parseTrackPPaintReadyReply(value: unknown): TrackPConnectedUiReply<true> {
  return parseReply<true>(value, data => data === true ? true : null);
}
