/**
 * Persisted Operator Admission Pause Fence (`state/admission-fence.json`) — R4.3 / R4.4 / RC-13.
 *
 * Blocks ALL new authority-bearing admissions when paused:
 * - New durable wait barrier admissions
 * - New Goal Send Intent arming & new Goal draft dispatches
 * - New Gemini Prime / Worker mutating MCP tool admissions
 * - New background recovery revivals & continuation commits
 *
 * Permits existing admitted work to drain and recovery-only reconciliation operations to proceed.
 * Persisted with `{ sync: true }` BEFORE declaring a stable quiescence checkpoint.
 */

import { readDurable, writeDurableNow } from './durable.js';
import type { AuthoritativeStoreHealth, AuthoritativeStoreHealthStatus } from '../shared/types.js';

export const ADMISSION_FENCE_STATE = 'admission-fence' as const;

export interface AdmissionFenceRecord {
  version: 1;
  admissionsPaused: boolean;
  updatedAt: number;
  reason: string | null;
}

let admissionsPaused = false;
let admissionsPausedDurable = false;
let updatedAt = 0;
let pauseReason: string | null = null;
let loaded = false;
let explicitNotLoaded = false;
let fenceEverWrittenInProcess = false;
let storeStatus: AuthoritativeStoreHealthStatus = 'not_loaded';
let storeReason: string | null = 'not_loaded';
let storeHealthUpdatedAt = Date.now();
let writeChain: Promise<void> = Promise.resolve();
let writesInFlight = 0;
let writeFaultHookForTests: ((paused: boolean) => Promise<void> | void) | null = null;

function setStoreHealth(status: AuthoritativeStoreHealthStatus, reason: string | null): void {
  storeStatus = status;
  storeReason = reason;
  storeHealthUpdatedAt = Date.now();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validAdmissionFenceRecord(value: unknown): value is AdmissionFenceRecord {
  if (!isPlainObject(value)) return false;
  if (value['version'] !== 1) return false;
  if (typeof value['admissionsPaused'] !== 'boolean') return false;
  if (typeof value['updatedAt'] !== 'number' || !Number.isFinite(value['updatedAt']) || value['updatedAt'] < 0) {
    return false;
  }
  const reason = value['reason'];
  if (reason !== null && reason !== undefined && typeof reason !== 'string') return false;
  return true;
}

function enqueueFenceWrite<T>(work: () => Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    writesInFlight += 1;
    try {
      return await work();
    } finally {
      writesInFlight = Math.max(0, writesInFlight - 1);
    }
  };
  const next = writeChain.then(run, run);
  writeChain = next.then(() => undefined, () => undefined);
  return next;
}

export function setAdmissionFenceWriteFaultHookForTests(
  hook: ((paused: boolean) => Promise<void> | void) | null
): void {
  writeFaultHookForTests = hook;
}

export function setAdmissionFenceStoreHealthForTests(
  status: AuthoritativeStoreHealthStatus,
  reason: string | null = status === 'absent_empty' || status === 'loaded_valid' ? null : status
): void {
  setStoreHealth(status, reason);
  explicitNotLoaded = status === 'not_loaded';
  if (status === 'not_loaded') {
    loaded = false;
  } else if (status === 'unreadable' || status === 'malformed' || status === 'persistence_ambiguous') {
    loaded = true;
    admissionsPaused = true;
    admissionsPausedDurable = false;
  }
}

export function markAdmissionFenceBootPending(): void {
  loaded = false;
  explicitNotLoaded = true;
  setStoreHealth('not_loaded', 'not_loaded');
}

export function isAdmissionFenceHealthy(): boolean {
  return storeStatus === 'absent_empty' || storeStatus === 'loaded_valid';
}

export function getAdmissionFenceStoreHealth(): AuthoritativeStoreHealth {
  return {
    store: 'admissionFence',
    status: storeStatus,
    healthy: isAdmissionFenceHealthy(),
    reason: storeReason,
    updatedAt: storeHealthUpdatedAt
  };
}

export function isAdmissionsPaused(): boolean {
  const notLoadedFailClosed =
    storeStatus === 'not_loaded' &&
    (explicitNotLoaded || fenceEverWrittenInProcess);
  return (
    admissionsPaused ||
    notLoadedFailClosed ||
    storeStatus === 'unreadable' ||
    storeStatus === 'malformed' ||
    storeStatus === 'persistence_ambiguous'
  );
}

export function isAdmissionsPausedDurable(): boolean {
  return isAdmissionFenceHealthy() && admissionsPaused && admissionsPausedDurable;
}

export function isAdmissionFenceWriteLaneIdle(): boolean {
  return writesInFlight === 0;
}

export function getAdmissionFenceState(): {
  admissionsPaused: boolean;
  admissionsPausedDurable: boolean;
  updatedAt: number;
  reason: string | null;
} {
  return {
    admissionsPaused: isAdmissionsPaused(),
    admissionsPausedDurable: isAdmissionsPausedDurable(),
    updatedAt,
    reason: pauseReason ?? (isAdmissionFenceHealthy() ? null : storeReason)
  };
}

async function restoreAdmissionFenceUnlocked(): Promise<boolean> {
  try {
    const raw = await readDurable<unknown>(ADMISSION_FENCE_STATE, { strict: true });
    loaded = true;
    explicitNotLoaded = false;
    if (raw === null) {
      admissionsPaused = false;
      admissionsPausedDurable = false;
      updatedAt = 0;
      pauseReason = null;
      setStoreHealth('absent_empty', null);
      return false;
    }
    if (!validAdmissionFenceRecord(raw)) {
      // Never overwrite malformed admission-fence state; fail closed paused.
      admissionsPaused = true;
      admissionsPausedDurable = false;
      pauseReason = 'admission_fence_malformed';
      setStoreHealth('malformed', 'invalid_admission_fence_schema');
      return true;
    }
    admissionsPaused = raw.admissionsPaused;
    admissionsPausedDurable = raw.admissionsPaused;
    updatedAt = raw.updatedAt;
    pauseReason = typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason.trim().slice(0, 160) : null;
    setStoreHealth('loaded_valid', null);
    return admissionsPaused;
  } catch (err) {
    // Never overwrite unreadable/damaged admission-fence state; fail closed paused.
    loaded = true;
    explicitNotLoaded = false;
    admissionsPaused = true;
    admissionsPausedDurable = false;
    const damaged = (err as { damaged?: boolean } | null)?.damaged === true;
    const status: AuthoritativeStoreHealthStatus = damaged ? 'malformed' : 'unreadable';
    const reason = err instanceof Error && err.message ? err.message : `admission_fence_${status}`;
    pauseReason = `admission_fence_${status}`;
    setStoreHealth(status, reason);
    return true;
  }
}

export async function restoreAdmissionFenceNow(): Promise<boolean> {
  return enqueueFenceWrite(() => restoreAdmissionFenceUnlocked());
}

export async function ensureAdmissionFenceLoaded(): Promise<void> {
  if (loaded) return;
  await restoreAdmissionFenceNow();
}

/**
 * Durably toggles the operator admission-pause fence.
 * When pausing (`paused === true`), the fence is fsynced BEFORE publishing `admissionsPausedDurable = true`.
 * Never overwrites an `unreadable` or `malformed` file on disk.
 * If the write fails before reaching disk, in-memory state stays unchanged and the error propagates;
 * if disk write itself fails ambiguously, marks `persistence_ambiguous` fail-closed and propagates.
 */
export async function setAdmissionsPausedNow(
  paused: boolean,
  reason?: string | null
): Promise<{
  admissionsPaused: boolean;
  admissionsPausedDurable: boolean;
  updatedAt: number;
  reason: string | null;
}> {
  return enqueueFenceWrite(async () => {
    const notLoadedStrict =
      storeStatus === 'not_loaded' &&
      (explicitNotLoaded || fenceEverWrittenInProcess);
    if (!paused && notLoadedStrict) {
      throw new Error('admission_fence_store_unhealthy: refusing to unpause while admission-fence state is not_loaded');
    }
    if (!loaded && storeStatus === 'not_loaded') {
      await restoreAdmissionFenceUnlocked();
    }
    if (storeStatus === 'unreadable' || storeStatus === 'malformed') {
      throw new Error(`admission_fence_store_unhealthy: refusing to overwrite ${storeStatus} admission-fence state`);
    }
    const now = Date.now();
    const cleanReason = paused
      ? (typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 160) : 'operator_recovery_pause')
      : null;
    const payload: AdmissionFenceRecord = {
      version: 1,
      admissionsPaused: paused,
      updatedAt: now,
      reason: cleanReason
    };
    if (writeFaultHookForTests) {
      await writeFaultHookForTests(paused);
    }
    try {
      fenceEverWrittenInProcess = true;
      await writeDurableNow(ADMISSION_FENCE_STATE, payload, { sync: true });
    } catch (writeErr) {
      admissionsPausedDurable = false;
      setStoreHealth(
        'persistence_ambiguous',
        writeErr instanceof Error && writeErr.message ? writeErr.message : 'admission_fence_write_ambiguous'
      );
      throw writeErr;
    }
    loaded = true;
    explicitNotLoaded = false;
    admissionsPaused = paused;
    admissionsPausedDurable = paused;
    updatedAt = now;
    pauseReason = cleanReason;
    setStoreHealth('loaded_valid', null);
    return getAdmissionFenceState();
  });
}

export function resetAdmissionFenceForTests(options?: { notLoaded?: boolean }): void {
  admissionsPaused = false;
  admissionsPausedDurable = false;
  updatedAt = 0;
  pauseReason = null;
  loaded = false;
  explicitNotLoaded = options?.notLoaded === true;
  fenceEverWrittenInProcess = false;
  setStoreHealth(options?.notLoaded === true ? 'not_loaded' : 'absent_empty', options?.notLoaded === true ? 'not_loaded' : null);
  writeChain = Promise.resolve();
  writesInFlight = 0;
  writeFaultHookForTests = null;
}
