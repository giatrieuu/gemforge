/**
 * Positive IPC allowlist for the disconnected artifact. No normal registrars,
 * no provider, browser owner, secret store or agent execution imports.
 */
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron';
import type { SettingsPatch, SessionList, GeminiEnrollmentStatus } from '../preload/index.js';
import type { AppState, Config } from '../shared/types.js';
import type { LocalProject } from '../shared/projects.js';
import type { LogEntry } from '../shared/types.js';
import type { ChatModelCatalog } from '../shared/chat-models.js';
import type { GeminiModelCatalog } from '../shared/gemini-models.js';
import { getConfig, updateConfig } from './config.js';
import { UI_BASE_ZOOM } from './window-layout.js';

const DENIED = 'Native isolation is disconnected; this operation is refused.';
type Reply = { ok: true; data: unknown } | { ok: false; error: string };
type Handler = (payload: unknown, owner: BrowserWindow) => unknown | Promise<unknown>;
const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const equal = (a: unknown, b: unknown): boolean => isDeepStrictEqual(json(a), json(b));

export function isolationSettingsSnapshot(config: Config): SettingsPatch {
  return {
    connectorSuffix: config.connectorSuffix ?? '',
    capabilities: config.capabilities, readOnly: config.readOnly,
    commandAllowlist: config.commandAllowlist, tunnel: config.tunnel,
    ui: config.ui, sessions: config.sessions, compaction: config.compaction,
    multiAgent: config.multiAgent, goal: config.goal, mcp: config.mcp,
    controlApi: config.controlApi, projects: config.projects
  };
}
/** Actual normal config transaction; no side effects from the normal save
 * handler. The full renderer base/patch contract is retained, but only the five
 * approved UI preferences may differ. Config also enforces the ceiling at the
 * persistence boundary, including direct/internal updateConfig callers. */
export async function saveIsolationSettings(payload: unknown): Promise<void> {
  await updateConfig(current => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
        Object.keys(payload).sort().join('|') !== 'base|patch') throw new Error(DENIED);
    const { base, patch } = payload as { base: unknown; patch: SettingsPatch };
    const snapshot = isolationSettingsSnapshot(current);
    if (!base || !patch || !patch.ui || !equal(base, snapshot)) throw new Error(DENIED);
    const ui: Config['ui'] = {
      ...current.ui, theme: patch.ui.theme, appearance: patch.ui.appearance,
      dualBrainVerify: patch.ui.dualBrainVerify,
      geminiWorkerFirst: patch.ui.geminiWorkerFirst,
      geminiContextMode: patch.ui.geminiContextMode
    };
    if (!equal(patch, { ...snapshot, ui })) throw new Error(DENIED);
    return { ...current, ui };
  });
}
function sameLocalFile(url: string, file: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'file:' || parsed.host || parsed.search || parsed.hash) return false;
    return path.relative(file, fileURLToPath(parsed)) === '';
  } catch { return false; }
}
function trusted(event: IpcMainInvokeEvent, owner: BrowserWindow | null, rendererIndex: string): owner is BrowserWindow {
  return !!owner && !owner.isDestroyed() && !owner.webContents.isDestroyed() &&
    event.sender === owner.webContents && !!event.senderFrame &&
    event.senderFrame === owner.webContents.mainFrame && sameLocalFile(event.senderFrame.url, rendererIndex);
}
const noPayload = (payload: unknown): void => { if (payload !== undefined) throw new Error(DENIED); };
const emptySessions = (): SessionList => ({
  sessions: [], activeId: null, blocked: [], approval: [], recoveryStopped: [], trusted: [],
  pressure: [], total: 0, nextCursor: null
});
const noEnrollment = (): GeminiEnrollmentStatus => ({
  pro: false, ultra: false, education: false, paused: true, slots: [],
  activeSlots: { pro: null, ultra: null, education: null }, selectedSlot: null
});
const noModels = (): ChatModelCatalog & GeminiModelCatalog => ({
  state: 'unavailable', requestedAt: null, observedAt: null, models: [], error: DENIED
});

export interface IsolationIpcOptions {
  ipc: Pick<IpcMain, 'handle' | 'removeHandler'>;
  getWindow: () => BrowserWindow | null;
  rendererIndex: string;
  state: () => AppState;
  project: LocalProject;
  log: () => LogEntry[];
  rendererReady?: () => void;
}
export function registerIsolationIpc(options: IsolationIpcOptions): { close(): Promise<void> } {
  let closing = false;
  let stateDelivered = false;
  let ready = false;
  const pending = new Set<Promise<Reply>>();
  const handlers = new Map<string, Handler>();
  const read = (channel: string, value: () => unknown): void => {
    handlers.set(channel, payload => { noPayload(payload); return value(); });
  };
  read('state:get', () => {
    const state = options.state();
    stateDelivered = true;
    return state;
  });
  if (options.rendererReady) {
    handlers.set('nativeIsolation:rendererReady', payload => {
      noPayload(payload);
      if (!stateDelivered || ready) throw new Error(DENIED);
      ready = true;
      options.rendererReady!();
      return true;
    });
  }
  read('projects:list', () => [options.project]);
  read('log:get', options.log);
  read('swarm:get', () => ({ enabled: false, running: false, agents: [] }));
  read('chatModels:get', noModels);
  read('geminiModels:get', noModels);
  read('gemini:enrollmentStatus', noEnrollment);
  read('chatGroups:get', () => ({ version: 1, groups: [], members: {} }));
  read('pets:list', () => ({ pets: [] }));
  read('pets:overlayState', () => ({ visible: false, ready: false, activeCount: 0, activityCount: 0 }));
  read('skills:list', () => []);
  read('skills:managed', () => []);
  handlers.set('sessions:list', payload => {
    // The lane owns no session store. Validate the actual list query shape,
    // rather than interpreting any renderer-provided filesystem path.
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error(DENIED);
    const q = payload as Record<string, unknown>;
    if (Object.keys(q).some(key => !['limit', 'projectId', 'cursor'].includes(key)) ||
        (q.limit !== undefined && (!Number.isInteger(q.limit) || Number(q.limit) < 1 || Number(q.limit) > 1000)) ||
        (q.projectId !== undefined && q.projectId !== options.project.id) ||
        q.cursor !== undefined) throw new Error(DENIED);
    return emptySessions();
  });
  handlers.set('settings:save', async payload => {
    await saveIsolationSettings(payload);
    return options.state();
  });
  handlers.set('window:getZoom', (payload, owner) => {
    noPayload(payload); return owner.webContents.getZoomFactor() / UI_BASE_ZOOM;
  });
  handlers.set('window:zoom', (payload, owner) => {
    if (!payload || typeof payload !== 'object' || Object.keys(payload).join('|') !== 'factor') throw new Error(DENIED);
    const factor = (payload as { factor: number }).factor;
    if (typeof factor !== 'number' || !Number.isFinite(factor) || factor < .5 || factor > 2) throw new Error(DENIED);
    owner.webContents.setZoomFactor(factor * UI_BASE_ZOOM);
    return owner.webContents.getZoomFactor() / UI_BASE_ZOOM;
  });
  for (const [channel, handler] of handlers) {
    options.ipc.handle(channel, (event, payload: unknown) => {
      const owner = options.getWindow();
      if (closing || !trusted(event, owner, options.rendererIndex)) return { ok: false, error: DENIED };
      const work = Promise.resolve().then(async (): Promise<Reply> => {
        if (closing || !trusted(event, options.getWindow(), options.rendererIndex)) return { ok: false, error: DENIED };
        try { return { ok: true, data: await handler(payload, owner) }; }
        catch { return { ok: false, error: DENIED }; }
      });
      pending.add(work);
      void work.finally(() => pending.delete(work));
      return work;
    });
  }
  return {
    async close() {
      closing = true;
      for (const channel of handlers.keys()) options.ipc.removeHandler(channel);
      await Promise.allSettled([...pending]);
    }
  };
}

/** Local-only status projection. No claims of real model discovery, pairing,
 * keychain availability or a working normal bridge. */
export function isolationState(runId: string, diagnosticPort: number, version: string, stamp: string): AppState {
  return {
    config: getConfig(),
    nativeIsolation: { mode: 'disconnected', runId, diagnosticPort, extensionStamp: stamp },
    status: {
      state: 'disconnected', detail: 'Native isolation: diagnostic listener only; provider disabled.',
      localMcpReady: false, publicUrl: null, localUrl: null, handshakeAt: null,
      lastRequestAt: null, lastToolCallAt: null, health: null, surfaces: []
    },
    connectorSchemas: {}, platform: { family: 'windows', name: 'Windows', desktopAutomation: false },
    loginStartupAvailable: false,
    secureStorage: { available: false, detail: 'Credential access disabled in native isolation.' },
    hasApiKey: false, hasGoalKey: false, hasCustomProviderKey: false, hasPhonePushToken: false,
    resolvedBinary: null, bundledTunnelVersion: null,
    bridge: { running: false, port: null, paired: false, present: false, lastSeenAt: null, extensionVersion: null, disconnected: true },
    update: { current: version, latest: null, stage: 'idle', error: null, checkedAt: null },
    cosBrowserSignedIn: null, settingsRecovered: false
  };
}
