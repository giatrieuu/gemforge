/** RI-D4a bounded local observations of test-owned Windows preclaim fixtures.
 * No actual process collection, real app path mutation/lock claim, native permit,
 * Win32 FILETIME/Job/NTFS proof, or complete artifact/Chromium layout proof.
 * Node metadata checks are not a defense against arbitrary same-user races. */
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { types } from 'node:util';
import { planTrackPDiscoveryLocalLaunch } from './track-p-connected-native-manifest.js';
import type { TrackPDiscoveryLocalConsistency } from './track-p-connected-discovery-admission.js';
import { createTrackPDiscoveryDiskReader, type TrackPDiscoveryClaimPhase } from './track-p-connected-discovery-disk.js';

const REFUSED = 'TRACK_P_DISCOVERY_LOCAL_FIXTURE_REFUSED';
const runtimeDirs = ['userData', 'sessionData', 'logs', 'crashDumps', 'temp'] as const;
type Launch = ReturnType<typeof planTrackPDiscoveryLocalLaunch>;
function refuse(): never { throw new Error(REFUSED); }
function mockOnly(): void {
  if (process.versions.electron !== undefined || process.platform !== 'win32') refuse();
}
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Only a direct, canonical test temp child with the fixture prefix. This is
 * a scope check, NOT authentication of its owner against a same-user forger. */
function fixtureBoundary(plan: Launch): string {
  const base = path.dirname(path.dirname(plan.paths.stageBase));
  if (!/^gf-track-p-discovery-local-[A-Za-z0-9]{6}$/.test(path.basename(base)) ||
      plan.paths.stageBase !== path.join(base, 'outputs', 'gf-g2-20261130')) refuse();
  const temp = fs.realpathSync.native(tmpdir());
  if (path.dirname(base) !== temp) refuse();
  return base;
}
function capture(plan: Launch, fixture: string, phase: TrackPDiscoveryClaimPhase) {
  return createTrackPDiscoveryDiskReader(plan, fixture, fs, 'fixture').capture(phase);
}
function stableCapture(plan: Launch, fixture: string, phase: TrackPDiscoveryClaimPhase = 'preclaim') {
  return createTrackPDiscoveryDiskReader(plan, fixture, fs, 'fixture').stableCapture(phase);
}

export interface TrackPDiscoveryLocalFixtureObservation {
  readonly kind: 'local-preclaim-fixture-observation';
  readonly match: TrackPDiscoveryLocalConsistency;
  readonly limits: Readonly<{ nativeAuthority: false; processObservation: false; launcherAuthenticated: false;
    ntfsIdentityVerified: false; artifactVerified: false; closedLayoutVerified: false; priorExitVerified: false }>;
  /** Compare fresh supplied launch facts first; then re-read exactly the
   * same fixed fixture. Failure permanently invalidates this observation. */
  recheck(launch: unknown): void;
}
export function observeTrackPDiscoveryLocalFixture(launch: unknown): TrackPDiscoveryLocalFixtureObservation {
  mockOnly();
  try {
    const plan = planTrackPDiscoveryLocalLaunch(launch), fixture = fixtureBoundary(plan);
    const original = stableCapture(plan, fixture);
    let held = false, busy = false;
    return Object.freeze({
      kind: 'local-preclaim-fixture-observation' as const, match: original.match,
      limits: Object.freeze({ nativeAuthority: false as const, processObservation: false as const,
        launcherAuthenticated: false as const, ntfsIdentityVerified: false as const, artifactVerified: false as const,
        closedLayoutVerified: false as const, priorExitVerified: false as const }),
      recheck(value: unknown): void {
        if (held || busy) { held = true; refuse(); }
        busy = true;
        try {
          mockOnly();
          const current = planTrackPDiscoveryLocalLaunch(value);
          if (!same(plan, current) || fixtureBoundary(current) !== fixture || held) refuse();
          if (stableCapture(current, fixture).fingerprint !== original.fingerprint || held) refuse();
        } catch { held = true; refuse(); }
        finally { busy = false; }
      }
    });
  } catch { return refuse(); }
}

const appMethods = ['isReady', 'setName', 'getName', 'setPath', 'getPath', 'requestSingleInstanceLock'] as const;
const stateKeys = ['ready', 'name', ...runtimeDirs] as const;
type AppMethod = typeof appMethods[number];
const fixtureAppName = 'GemForge Track P Connected';
type Attempt = { running: boolean; held: boolean };
const fixtureApps = new WeakMap<object, Attempt>();
const fixtureStates = new WeakMap<object, Attempt>();
const fixtureRoots = new Map<string, Attempt>();
function ownFields<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> {
  if (typeof value !== 'object' || value === null || types.isProxy(value) || Array.isArray(value)) refuse();
  const proto = Object.getPrototypeOf(value);
  if ((proto !== Object.prototype && proto !== null) || Reflect.ownKeys(value).length !== keys.length) refuse();
  const out = Object.create(null) as Record<K, unknown>;
  for (const k of keys) {
    const d = Object.getOwnPropertyDescriptor(value, k);
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) refuse();
    out[k] = d.value;
  }
  return out;
}
function callable(value: unknown): value is (...args: never[]) => unknown {
  return typeof value === 'function' && !types.isProxy(value);
}
/** Test-owned, data-only state of the injected app fixture. No assumption
 * that Electron exposes such an atomic state or that a supplied slot is a
 * native observation. No callback or getter is invoked by this read. */
function captureAppState(value: unknown) {
  const s = ownFields(value, stateKeys);
  if (typeof s.ready !== 'boolean' ||
      stateKeys.slice(1).some(k => s[k] !== null && typeof s[k] !== 'string')) refuse();
  return s;
}
export interface TrackPDiscoveryClaimFixtureObservation {
  readonly kind: 'local-postclaim-fixture-observation';
  readonly role: 'primary' | 'secondary' | 'restart';
  readonly claimResult: boolean;
  readonly match: TrackPDiscoveryLocalConsistency;
  readonly limits: TrackPDiscoveryLocalFixtureObservation['limits'];
}
/** RI-D4b models the complete synchronous preclaim transition using only
 * test-owned app callbacks and D4a's selected fixture reader. The returned
 * observation is data, not a lease, native admission or runtime authority.
 * Never use this API on a live Electron app. */
export function admitTrackPDiscoveryClaimFixture(value: unknown): TrackPDiscoveryClaimFixtureObservation {
  mockOnly();
  let attempt: Attempt | undefined;
  try {
    const input = ownFields(value, ['launch', 'app', 'appState', 'readLaunch']);
    const plan = planTrackPDiscoveryLocalLaunch(input.launch);
    const app = input.app as object;
    const methods = ownFields(app, appMethods);
    const appState = input.appState as object;
    let expectedState = captureAppState(appState);
    const readLaunch = input.readLaunch;
    if (!callable(readLaunch) || appMethods.some(k => !callable(methods[k]))) refuse();
    // Reserve before filesystem observation or supplied callback. A same
    // root/app attempt cannot be restarted, even if the callback swallowed
    // an inner refusal or the prior effect was uncertain.
    const rootKey = plan.root.toLowerCase();
    const collisions = [fixtureApps.get(app), fixtureStates.get(appState), fixtureRoots.get(rootKey)]
      .filter((a): a is Attempt => a !== undefined);
    if (collisions.length) {
      for (const a of collisions) if (a.running) a.held = true;
      refuse();
    }
    const state: Attempt = { running: true, held: false };
    attempt = state;
    fixtureApps.set(app, state); fixtureStates.set(appState, state); fixtureRoots.set(rootKey, state);
    function guard(): void {
      mockOnly();
      if (state.held || !state.running || fixtureApps.get(app) !== state || fixtureStates.get(appState) !== state ||
          fixtureRoots.get(rootKey) !== state) refuse();
      const current = ownFields(app, appMethods);
      if (appMethods.some(k => current[k] !== methods[k])) refuse();
      // A fresh launch callback or even the final path getter may change
      // persistent mock state. Prove the entire slot after every callback
      // and immediately at effects/return, without another callback.
      if (expectedState.ready !== false || !same(captureAppState(appState), expectedState)) refuse();
    }
    function fresh(): void {
      guard();
      const current = planTrackPDiscoveryLocalLaunch(Reflect.apply(readLaunch as () => unknown, undefined, []));
      guard();
      if (!same(plan, current)) refuse();
    }
    function call(key: AppMethod, ...args: unknown[]): unknown {
      fresh(); guard();
      // No supplied callback between the last layout proof and a mutating
      // app method. Compare the original preclaim snapshot before each
      // setter, and double-capture the final preclaim before the lock.
      if (key === 'setName' || key === 'setPath' || key === 'requestSingleInstanceLock') {
        const before = key === 'requestSingleInstanceLock' ? stableCapture(plan, fixture) : capture(plan, fixture, 'preclaim');
        if (before.fingerprint !== initial.fingerprint) refuse();
        guard();
      }
      // Only this exact setter's intended state change is permitted. All
      // other mock state fields must remain equal, including readiness.
      const next = key === 'setName' ? { ...expectedState, name: args[0] } :
        key === 'setPath' ? { ...expectedState, [args[0] as string]: args[1] } : expectedState;
      const result = Reflect.apply(methods[key] as (...args: unknown[]) => unknown, app, args);
      expectedState = next;
      guard(); fresh();
      return result;
    }
    function notReady(): void { if (call('isReady') !== false) refuse(); }
    function paths(): void {
      if (call('getName') !== fixtureAppName) refuse();
      for (const key of runtimeDirs) if (call('getPath', key) !== plan.paths[key]) refuse();
    }
    const fixture = fixtureBoundary(plan);
    guard();
    const initial = stableCapture(plan, fixture);
    guard(); fresh();
    const d = initial.match.descriptorClaims;
    const role = d.role;
    notReady();
    if (call('setName', fixtureAppName) !== undefined || call('getName') !== fixtureAppName) refuse();
    for (const key of runtimeDirs) {
      notReady();
      if (call('setPath', key, plan.paths[key]) !== undefined || call('getPath', key) !== plan.paths[key]) refuse();
    }
    paths(); notReady();
    // The only claim, with the same fixed lane payload for all roles.
    const result = call('requestSingleInstanceLock', Object.freeze({
      build: d.artifactPin.build, lane: d.artifactPin.lane, runId: d.runId
    }));
    if (result !== (role !== 'secondary')) refuse();
    paths(); notReady();
    const post = stableCapture(plan, fixture, 'postclaim');
    if (post.invariantFingerprint !== initial.invariantFingerprint ||
        (role === 'secondary' && post.fingerprint !== initial.fingerprint)) refuse();
    guard(); fresh();
    // No further supplied callbacks after final fresh launch; repeat local
    // capture to catch mutation during that last observer and preserve phase.
    if (stableCapture(plan, fixture, 'postclaim').fingerprint !== post.fingerprint) refuse();
    guard();
    return Object.freeze({
      kind: 'local-postclaim-fixture-observation' as const, role, claimResult: result as boolean, match: post.match,
      limits: Object.freeze({ nativeAuthority: false as const, processObservation: false as const,
        launcherAuthenticated: false as const, ntfsIdentityVerified: false as const, artifactVerified: false as const,
        closedLayoutVerified: false as const, priorExitVerified: false as const })
    });
  } catch {
    if (attempt) attempt.held = true;
    return refuse();
  } finally { if (attempt) attempt.running = false; }
}
