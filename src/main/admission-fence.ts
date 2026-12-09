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
let writeChain: Promise<void> = Promise.resolve();
let writesInFlight = 0;
let writeFaultHookForTests: ((paused: boolean) => Promise<void> | void) | null = null;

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

export function isAdmissionsPaused(): boolean {
  return admissionsPaused;
}

export function isAdmissionsPausedDurable(): boolean {
  return admissionsPaused && admissionsPausedDurable;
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
    admissionsPaused,
    admissionsPausedDurable: admissionsPaused && admissionsPausedDurable,
    updatedAt,
    reason: pauseReason
  };
}

export async function restoreAdmissionFenceNow(): Promise<boolean> {
  return enqueueFenceWrite(async () => {
    const raw = await readDurable<Partial<AdmissionFenceRecord>>(ADMISSION_FENCE_STATE);
    loaded = true;
    if (raw && raw.version === 1 && typeof raw.admissionsPaused === 'boolean') {
      admissionsPaused = raw.admissionsPaused;
      admissionsPausedDurable = raw.admissionsPaused;
      updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now();
      pauseReason = typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason.trim().slice(0, 160) : null;
      return admissionsPaused;
    }
    admissionsPaused = false;
    admissionsPausedDurable = false;
    updatedAt = 0;
    pauseReason = null;
    return false;
  });
}

export async function ensureAdmissionFenceLoaded(): Promise<void> {
  if (loaded) return;
  await restoreAdmissionFenceNow();
}

/**
 * Durably toggles the operator admission-pause fence.
 * When pausing (`paused === true`), the fence is fsynced BEFORE publishing `admissionsPausedDurable = true`.
 * If the write fails, in-memory state stays unchanged and the error propagates.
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
    await writeDurableNow(ADMISSION_FENCE_STATE, payload, { sync: true });
    loaded = true;
    admissionsPaused = paused;
    admissionsPausedDurable = paused;
    updatedAt = now;
    pauseReason = cleanReason;
    return getAdmissionFenceState();
  });
}

export function resetAdmissionFenceForTests(): void {
  admissionsPaused = false;
  admissionsPausedDurable = false;
  updatedAt = 0;
  pauseReason = null;
  loaded = false;
  writeChain = Promise.resolve();
  writesInFlight = 0;
  writeFaultHookForTests = null;
}
