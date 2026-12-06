/** Headless DEC-4b-1 projection only; no normal config, stores or provider state. */
import { assertTrackPConnectedContext, type TrackPConnectedRun } from './track-p-connected-admission.js';

const snapshots = new WeakSet<object>();
const empty = Object.freeze([] as const);

/** Only the admitted run can supply identity and the synthetic project paths.
 * The proposed P1a policy is a ceiling, not the effective headless authority. */
export function createTrackPConnectedState(run: TrackPConnectedRun) {
  assertTrackPConnectedContext(run);
  const state = Object.freeze({
    runId: run.id,
    lane: run.lane,
    build: run.build,
    paths: Object.freeze({ root: run.root, userData: run.userData, sessionData: run.sessionData,
      logs: run.logs, crashDumps: run.crashDumps, temp: run.temp, project: run.project, evidence: run.evidence }),
    config: Object.freeze({
      readOnly: true,
      ui: Object.freeze({ projectLock: true, secretsShield: true }),
      capabilities: Object.freeze({ pairing: false, modelModeObservation: false, send: false,
        draftSubmission: false, queue: false, replay: false, toolDispatch: false, workers: false,
        osFallback: false, goal: false, automation: false, provider: false, plugins: false,
        controlApi: false, tunnel: false, updates: false })
    }),
    projects: Object.freeze([Object.freeze({ id: run.id, name: 'Synthetic Track P project',
      path: run.project, createdAt: run.createdAt, secretsShield: true, readOnly: true })]),
    geminiModels: Object.freeze({ state: 'unavailable', models: empty, observedAt: null }),
    enrollment: Object.freeze({ state: 'unavailable', paired: false, slots: empty }),
    connection: Object.freeze({ state: 'unavailable', port: null }),
    model: null,
    provider: null
  } as const);
  snapshots.add(state);
  return state;
}

export type TrackPConnectedState = ReturnType<typeof createTrackPConnectedState>;

/** A structurally matching copy is not an admitted projection. */
export function assertTrackPConnectedState(state: unknown): asserts state is TrackPConnectedState {
  if (typeof state !== 'object' || state === null || !snapshots.has(state)) throw new Error('TRACK_P_CONNECTED_STATE_REFUSED');
}
