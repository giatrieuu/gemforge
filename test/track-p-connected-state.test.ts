import { describe, expect, it, vi } from 'vitest';
import type { TrackPConnectedRun } from '../src/main/track-p-connected-admission.js';
import { createTrackPConnectedState } from '../src/main/track-p-connected-state.js';

// Unit seam only: actual admitted-context identity is tested in admission/runtime.
const fixture = vi.hoisted(() => ({ trusted: null as unknown }));
vi.mock('../src/main/track-p-connected-admission.js', () => ({
  assertTrackPConnectedContext(run: unknown) {
    if (run !== fixture.trusted) throw new Error('TRACK_P_CONNECTED_REFUSED');
  }
}));

const root = 'synthetic/run';
const run: TrackPConnectedRun = Object.freeze({
  id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', root, createdAt: 12345,
  userData: root + '/runtime/userData', sessionData: root + '/runtime/sessionData',
  logs: root + '/runtime/logs', crashDumps: root + '/runtime/crashDumps', temp: root + '/runtime/temp',
  project: root + '/synthetic-project', evidence: root + '/evidence',
  resources: 'synthetic/deployment/resources', executable: 'synthetic/deployment/GemForge.exe',
  localAppData: 'synthetic/unrelated-local-app-data', build: 'GF_TRACK_P_CONNECTED_V1',
  lane: 'track-p-connected-v1', port: 34765, rootDevice: 1, rootInode: 2
});
fixture.trusted = run;

describe('Track P connected local state projection', () => {
  it('refuses a copied/fabricated context before reading paths', () => {
    expect(() => createTrackPConnectedState({ ...run })).toThrow();
    expect(() => createTrackPConnectedState(null as unknown as TrackPConnectedRun)).toThrow();
  });
  it('exposes only the exact synthetic project and run-owned paths', () => {
    const state = createTrackPConnectedState(run);
    expect(state.runId).toBe(run.id);
    expect(state.paths).toEqual({ root, userData: root + '/runtime/userData', sessionData: root + '/runtime/sessionData',
      logs: root + '/runtime/logs', crashDumps: root + '/runtime/crashDumps', temp: root + '/runtime/temp',
      project: root + '/synthetic-project', evidence: root + '/evidence' });
    expect(state.projects).toEqual([{ id: run.id, name: 'Synthetic Track P project', path: run.project, createdAt: 12345, secretsShield: true, readOnly: true }]);
    expect(JSON.stringify(state)).not.toContain(run.localAppData);
    expect(JSON.stringify(state)).not.toContain(run.resources);
    expect(JSON.stringify(state)).not.toContain(run.executable);
  });
  it('has mandatory locks and no actual capabilities, model, provider or transport claims', () => {
    const state = createTrackPConnectedState(run);
    expect(state.config.readOnly).toBe(true);
    expect(state.config.ui).toEqual({ projectLock: true, secretsShield: true });
    expect(state.config.capabilities).toEqual({ pairing: false, modelModeObservation: false, send: false,
      draftSubmission: false, queue: false, replay: false, toolDispatch: false, workers: false,
      osFallback: false, goal: false, automation: false, provider: false, plugins: false, controlApi: false,
      tunnel: false, updates: false });
    expect(state.geminiModels).toEqual({ state: 'unavailable', models: [], observedAt: null });
    expect(state.enrollment).toEqual({ state: 'unavailable', paired: false, slots: [] });
    expect(state.connection).toEqual({ state: 'unavailable', port: null });
    expect(state.model).toBeNull();
    expect(state.provider).toBeNull();
  });
  it('deep-freezes every nested object and array; rejects mutation', () => {
    const state = createTrackPConnectedState(run);
    function assertFrozen(value: unknown) {
      if (!value || typeof value !== 'object') return;
      expect(Object.isFrozen(value)).toBe(true);
      for (const child of Object.values(value)) assertFrozen(child);
    }
    assertFrozen(state);
    expect(Reflect.set(state.config.ui, 'projectLock', false)).toBe(false);
    expect(Reflect.set(state.config.capabilities, 'send', true)).toBe(false);
    expect(Reflect.set(state.projects[0]!, 'path', 'foreign')).toBe(false);
    expect(Reflect.set(state.projects, '1', {})).toBe(false);
  });
});
