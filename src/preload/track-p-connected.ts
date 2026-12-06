/** Build-selected U1 read-only preload; U2B preferences are mock-fixture only. */
import { contextBridge, ipcRenderer } from 'electron';
import {
  parseTrackPConnectedStateReply, parseTrackPConnectedProjectsReply, parseTrackPConnectedModelsReply,
  parseTrackPConnectedEnrollmentReply, type TrackPConnectedUiApi, type TrackPConnectedUiReply,
  parseTrackPPreferenceReply, parseTrackPPreferenceSave, type TrackPConnectedPreferenceUiApi,
  parseTrackPBootChallenge, parseTrackPBootChallengeReply, parseTrackPPaintReadyReply, type TrackPConnectedBootUiApi
} from '../shared/track-p-connected-ui.js';

const refused = Object.freeze({ ok: false, error: 'TRACK_P_CONNECTED_IPC_REFUSED' } as const);
async function read<T>(channel: 'state:get' | 'projects:list' | 'geminiModels:get' | 'gemini:enrollmentStatus',
  parse: (value: unknown) => TrackPConnectedUiReply<T>, args: unknown[]): Promise<TrackPConnectedUiReply<T>> {
  // Even callers bypassing TypeScript cannot pass payload or channel names.
  if (args.length !== 0) return refused;
  try { return parse(await ipcRenderer.invoke(channel)); }
  catch { return refused; }
}

const api: TrackPConnectedUiApi = Object.freeze({
  getState: (...args: unknown[]) => read('state:get', parseTrackPConnectedStateReply, args),
  listProjects: (...args: unknown[]) => read('projects:list', parseTrackPConnectedProjectsReply, args),
  getGeminiModels: (...args: unknown[]) => read('geminiModels:get', parseTrackPConnectedModelsReply, args),
  getEnrollmentStatus: (...args: unknown[]) => read('gemini:enrollmentStatus', parseTrackPConnectedEnrollmentReply, args)
});

contextBridge.exposeInMainWorld('trackPConnected', api);

/** Explicit synthetic harness seam. No ordinary preload path invokes this.
 * Real Electron activation is forbidden even if the installer is imported. */
export function installTrackPConnectedPreferenceFixturePreload(): void {
  if (process.versions.electron !== undefined) throw new Error(refused.error);
  const preferences: TrackPConnectedPreferenceUiApi = Object.freeze({
    getPreferences: async (...args: unknown[]) => {
      if (args.length !== 0) return refused;
      try { return parseTrackPPreferenceReply(await ipcRenderer.invoke('trackP:preferencesGet')); }
      catch { return refused; }
    },
    savePreferences: async (...args: unknown[]) => {
      if (args.length !== 1) return refused;
      const captured = parseTrackPPreferenceSave(args[0]);
      if (!captured) return refused;
      try {
        const reply = parseTrackPPreferenceReply(await ipcRenderer.invoke('trackP:preferencesSave', captured));
        if (!reply.ok || reply.data.revision !== captured.expectedRevision + 1) return refused;
        const actual = reply.data.preferences, expected = captured.preferences;
        if (actual.theme !== expected.theme || (actual.appearance?.fontSize ?? null) !== (expected.appearance?.fontSize ?? null) ||
            actual.dualBrainVerify !== expected.dualBrainVerify || actual.geminiWorkerFirst !== expected.geminiWorkerFirst ||
            actual.geminiContextMode !== expected.geminiContextMode) return refused;
        return reply;
      } catch { return refused; }
    }
  });
  contextBridge.exposeInMainWorld('trackPConnectedPreferences', preferences);
}

/** RI5 fixture only, separate from both existing preload namespaces. */
export function installTrackPConnectedBootFixturePreload(): void {
  if (process.versions.electron !== undefined) throw new Error(refused.error);
  const boot: TrackPConnectedBootUiApi = Object.freeze({
    getBootChallenge: async (...args: unknown[]) => {
      if (args.length !== 0) return refused;
      try { return parseTrackPBootChallengeReply(await ipcRenderer.invoke('trackP:bootChallenge')); }
      catch { return refused; }
    },
    paintReady: async (...args: unknown[]) => {
      if (args.length !== 1) return refused;
      const captured = parseTrackPBootChallenge(args[0]);
      if (!captured) return refused;
      try { return parseTrackPPaintReadyReply(await ipcRenderer.invoke('trackP:paintReady', captured)); }
      catch { return refused; }
    }
  });
  contextBridge.exposeInMainWorld('trackPConnectedBoot', boot);
}
