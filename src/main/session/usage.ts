import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import * as sessionStore from './store.js';
import { readDurable, writeDurableSoon } from '../durable.js';
import { logInfo } from '../logger.js';
import {
  MAX_TOOL_RESULT_TOKENS,
  estimateTokens,
  eventTokens,
  normalizedToolOutcome,
  storedTextTokens,
  type SessionEvent,
  type SessionSummary,
  type StoredText
} from '../../shared/session.js';
import { isInternalMcpResultPrompt } from '../../shared/user-prompt.js';
import { normalizeChatProvider } from '../../shared/chat-provider.js';
import {
  usageDateKey,
  usageMessageFamily,
  usageModelKey,
  usageWeekStart,
  type ModelUsage,
  type ProviderLimitFreshness,
  type ProviderLimitObservation,
  type UsageIntelligence,
  type UsageMessageDay,
  type UsageModelTokens,
  type UsageOverview,
  type UsageProviderModelBreakdown,
  type UsageRoleBreakdown,
  type UsageSessionRole,
  type UsageSlotBreakdown,
  type UsageTopSession,
  type UsageTurnCounts,
  type UsageWasteDetectors,
  type UsageWindowKey,
  type UsageWindowTotals
} from '../../shared/usage.js';
import { getChatModels } from '../chat-models.js';
import { isProModel } from '../../shared/chat-models.js';
import { mainGeminiBrowserOwner } from '../gemini-main-browser-owner.js';
import type { GeminiUsageRefreshOutcome, UsageAccountingStatus } from '../../shared/types.js';

function readSessionUsageEvents(sessionId: string): Promise<SessionEvent[]> {
  if ('readUsageEvents' in sessionStore && typeof sessionStore.readUsageEvents === 'function') {
    return sessionStore.readUsageEvents(sessionId);
  }
  return sessionStore.readEvents(sessionId);
}
// An extension from before 2.1.40 sends wham/usage windows as "shared": they were Codex's all along.
const legacyCodex = (entry: { model: string; scope: string }) => entry.scope === 'shared'
  ? { ...entry, model: entry.model === 'Shared usage' ? 'Codex' : entry.model, scope: 'codex' as const } : entry;
const row = z.object({ model: z.string().min(1).max(100), scope: z.enum(['model', 'feature', 'codex', 'shared']), remaining: z.number().finite().nonnegative().nullable(), remainingPercent: z.number().min(0).max(100).nullable(), resetAt: z.number().finite().positive().nullable(), windowSeconds: z.number().finite().positive().nullable() });
let limits: ModelUsage[] = [];
let latestObservedAt = 0;
const FRESH_MS = 10 * 60000;
export function observeUsage(raw: unknown, capturedAt: unknown = Date.now()): void {
  const parsed = z.array(row).max(80).parse(raw);
  const now = Date.now();
  if (typeof capturedAt !== 'number' || !Number.isFinite(capturedAt) || capturedAt > now + 5000 || now - capturedAt > FRESH_MS || capturedAt < latestObservedAt) return;
  // A snapshot is one account observation. Never merge old counters from another
  // account/tab into the latest response; an explicit empty snapshot clears them.
  latestObservedAt = capturedAt;
  limits = parsed.map((entry) => ({ ...legacyCodex(entry), observedAt: capturedAt }) as ModelUsage);
}
/** ChatGPT's latest reported limits, as the page last showed them. */
export function reportedUsageLimits(): ModelUsage[] {
  return limits.map(row => ({ ...row }));
}

export const GEMINI_USAGE_STATE = 'gemini-usage';
export const GEMINI_USAGE_STALE_MS = 30 * 60_000;
export const GEMINI_QUOTA_HIGH_PERCENT = 80;
export const GEMINI_QUOTA_CRITICAL_PERCENT = 90;
const GEMINI_USAGE_STORE_VERSION = 1;
const MAX_GEMINI_USAGE_SLOTS = 32;
const GEMINI_RESET_FUTURE_WINDOW_MS = 14 * 86_400_000;
const GEMINI_OBSERVED_FUTURE_SKEW_MS = 5000;

type GeminiUsageWindowKind = 'five_hour' | 'weekly';
export type GeminiUsageTier = 'pro' | 'ultra' | 'education';

export interface AuthoritativeGeminiQuotaWindow {
  usedPercent: number | null;
  remainingPercent: number | null;
  resetAt: number | null;
  observedAt: number | null;
  freshness: ProviderLimitFreshness;
}

export interface AuthoritativeGeminiQuota {
  slotId: string | null;
  ownershipStatus: 'bound' | 'single_slot_fallback' | 'unbound_ambiguous' | 'unknown';
  enrolledTier: GeminiUsageTier | null;
  observedProviderTier: GeminiUsageTier | null;
  tierMismatch: boolean;
  freshness: ProviderLimitFreshness;
  fiveHourWindow: AuthoritativeGeminiQuotaWindow;
  weeklyWindow: AuthoritativeGeminiQuotaWindow;
  maxUsedPercent: number | null;
  high: boolean;
  critical: boolean;
  lastRefresh: GeminiUsageRefreshOutcome | null;
}

interface StoredGeminiUsageWindow {
  kind: GeminiUsageWindowKind;
  usedPercent: number;
  resetAt: number | null;
  resetLabel: string | null;
  observedAt: number;
}

interface StoredGeminiUsageSlot {
  slotKey: string;
  slotId: string | null;
  accountLabel: string | null;
  tier: GeminiUsageTier | null;
  enrolledTier: GeminiUsageTier | null;
  observedProviderTier: GeminiUsageTier | null;
  tierMismatch: boolean;
  observedAt: number;
  windows: StoredGeminiUsageWindow[];
}

interface PendingGeminiUsageRefresh {
  nonce: string;
  slotId: string | null;
  requestedAt: number;
  expiresAt: number;
  sawStaleOrUnapplied: boolean;
  promise: Promise<boolean>;
  resolve: (value: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

const geminiWindowInputSchema = z.object({
  kind: z.enum(['five_hour', 'weekly']),
  usedPercent: z.number().finite().min(0).max(100),
  resetAt: z.union([z.number(), z.null()]).optional(),
  resetLabel: z.union([z.string(), z.null()]).optional()
});

const geminiUsageInputSchema = z.object({
  tier: z.enum(['pro', 'ultra', 'education']).nullable().optional(),
  observedAt: z.number().finite().positive().nullable().optional(),
  windows: z.array(geminiWindowInputSchema).min(1).max(8)
});

const persistedGeminiWindowSchema = z.object({
  kind: z.enum(['five_hour', 'weekly']),
  usedPercent: z.number().finite().min(0).max(100),
  resetAt: z.number().finite().positive().nullable(),
  resetLabel: z.string().max(120).nullable(),
  observedAt: z.number().finite().positive().optional()
});

const persistedGeminiSlotSchema = z.object({
  slotKey: z.string().min(1).max(64),
  slotId: z.string().min(1).max(64).nullable(),
  accountLabel: z.string().min(1).max(80).nullable(),
  tier: z.enum(['pro', 'ultra', 'education']).nullable(),
  enrolledTier: z.enum(['pro', 'ultra', 'education']).nullable().optional(),
  observedProviderTier: z.enum(['pro', 'ultra', 'education']).nullable().optional(),
  tierMismatch: z.boolean().optional(),
  observedAt: z.number().finite().positive(),
  windows: z.array(persistedGeminiWindowSchema).min(1).max(4)
});

const geminiUsageStoreSchema = z.object({
  version: z.literal(GEMINI_USAGE_STORE_VERSION),
  slots: z.array(persistedGeminiSlotSchema).max(MAX_GEMINI_USAGE_SLOTS)
});

const geminiUsageBySlot = new Map<string, StoredGeminiUsageSlot>();
const geminiRefreshOutcomeBySlot = new Map<string, GeminiUsageRefreshOutcome>();
let geminiUsageLoaded = false;
let geminiUsageLoadFlight: Promise<void> | null = null;
const geminiUsageRequests: PendingGeminiUsageRefresh[] = [];

export function recordGeminiRefreshOutcome(
  slotId: string | null | undefined,
  outcome: GeminiUsageRefreshOutcome
): void {
  const key = normalizeGeminiSlotId(slotId) ?? 'default';
  geminiRefreshOutcomeBySlot.set(key, {
    requestedAt: outcome.requestedAt,
    completedAt: outcome.completedAt,
    ok: Boolean(outcome.ok),
    timedOut: Boolean(outcome.timedOut),
    staleOrUnapplied: Boolean(outcome.staleOrUnapplied)
  });
}

export function lastGeminiRefreshOutcome(slotId?: string | null): GeminiUsageRefreshOutcome | null {
  const key = normalizeGeminiSlotId(slotId) ?? 'default';
  const entry = geminiRefreshOutcomeBySlot.get(key);
  return entry ? { ...entry } : null;
}

function normalizeGeminiSlotId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 64) : null;
}

function normalizeGeminiAccountLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 80) : null;
}

function normalizeGeminiResetAt(value: number | null | undefined, now: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  if (value > now + GEMINI_RESET_FUTURE_WINDOW_MS) return null;
  return value;
}

function normalizeGeminiResetLabel(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 120) : null;
}

function isGeminiWindowExpired(window: Pick<StoredGeminiUsageWindow, 'resetAt'>, now: number): boolean {
  return window.resetAt !== null && window.resetAt <= now;
}

function isGeminiWindowActive(window: StoredGeminiUsageWindow, slotObservedAt: number, now: number): boolean {
  const windowObservedAt = window.observedAt ?? slotObservedAt;
  if (isGeminiWindowExpired(window, now)) return false;
  if (now - windowObservedAt > GEMINI_USAGE_STALE_MS) return false;
  return true;
}

function pickPreferredGeminiWindow(
  current: StoredGeminiUsageWindow | undefined,
  candidate: StoredGeminiUsageWindow,
  now: number,
  preferCandidateOnTie: boolean
): { winner: StoredGeminiUsageWindow; replaced: boolean; appliedActive: boolean } {
  const candidateExpired = isGeminiWindowExpired(candidate, now);
  const candidateActive = isGeminiWindowActive(candidate, candidate.observedAt, now);
  if (!current) {
    return { winner: candidate, replaced: true, appliedActive: candidateActive };
  }
  const currentActive = isGeminiWindowActive(current, current.observedAt, now);
  // Already-expired or stale observations must NEVER overwrite an active non-expired window.
  if (candidateExpired || !candidateActive) {
    if (currentActive) {
      return { winner: current, replaced: false, appliedActive: false };
    }
    const newer = preferCandidateOnTie
      ? candidate.observedAt >= current.observedAt
      : candidate.observedAt > current.observedAt;
    return newer
      ? { winner: candidate, replaced: true, appliedActive: false }
      : { winner: current, replaced: false, appliedActive: false };
  }
  // Candidate is active & non-expired.
  if (!currentActive) {
    return { winner: candidate, replaced: true, appliedActive: true };
  }
  const newer = preferCandidateOnTie
    ? candidate.observedAt >= current.observedAt
    : candidate.observedAt > current.observedAt;
  return newer
    ? { winner: candidate, replaced: true, appliedActive: true }
    : { winner: current, replaced: false, appliedActive: false };
}

function geminiSlotModelLabel(tier: GeminiUsageTier | null, accountLabel: string | null): string {
  return `Gemini${tier ? ` ${tier.toUpperCase()}` : ''}${accountLabel ? ` (${accountLabel})` : ''}`;
}

function resolveGeminiSlotTiers(slot: Pick<StoredGeminiUsageSlot, 'slotId' | 'tier' | 'enrolledTier' | 'observedProviderTier' | 'tierMismatch'>): {
  effectiveTier: GeminiUsageTier | null;
  enrolledTier: GeminiUsageTier | null;
  observedProviderTier: GeminiUsageTier | null;
  tierMismatch: boolean;
} {
  const liveEnrolledTier = slot.slotId ? mainGeminiBrowserOwner.slotTier(slot.slotId) : null;
  const enrolledTier = liveEnrolledTier ?? slot.enrolledTier ?? null;
  const observedProviderTier = slot.observedProviderTier ?? null;
  const effectiveTier = enrolledTier ?? slot.tier ?? observedProviderTier;
  const tierMismatch = liveEnrolledTier !== null
    ? Boolean(observedProviderTier && liveEnrolledTier !== observedProviderTier)
    : Boolean(enrolledTier && observedProviderTier && enrolledTier !== observedProviderTier) || Boolean(slot.tierMismatch);
  return { effectiveTier, enrolledTier, observedProviderTier, tierMismatch };
}

function projectGeminiSlot(slot: StoredGeminiUsageSlot, now = Date.now()): ModelUsage[] {
  const { effectiveTier } = resolveGeminiSlotTiers(slot);
  const model = geminiSlotModelLabel(effectiveTier, slot.accountLabel);
  const ordered = [...slot.windows]
    .filter(window => isGeminiWindowActive(window, slot.observedAt, now))
    .sort((a, b) => (a.kind === 'five_hour' ? 0 : 1) - (b.kind === 'five_hour' ? 0 : 1));
  return ordered.map(window => {
    const usedPercent = Math.round(window.usedPercent * 10) / 10;
    const remainingPercent = Math.max(0, Math.min(100, Math.round((100 - window.usedPercent) * 10) / 10));
    return {
      model,
      scope: 'gemini',
      remaining: null,
      remainingPercent,
      usedPercent,
      resetAt: window.resetAt,
      resetLabel: window.resetLabel,
      windowSeconds: window.kind === 'weekly' ? 604800 : 18000,
      slotId: slot.slotId,
      accountLabel: slot.accountLabel,
      tier: effectiveTier as ModelUsage['tier'],
      observedAt: window.observedAt
    };
  });
}

function snapshotGeminiUsage(): { version: 1; slots: StoredGeminiUsageSlot[] } {
  const slots = [...geminiUsageBySlot.values()]
    .sort((a, b) => b.observedAt - a.observedAt)
    .slice(0, MAX_GEMINI_USAGE_SLOTS)
    .map(slot => ({
      ...slot,
      windows: slot.windows.map(window => ({ ...window }))
    }));
  return { version: GEMINI_USAGE_STORE_VERSION, slots };
}

function pruneExpiredGeminiUsageRequests(now = Date.now()): void {
  for (let index = geminiUsageRequests.length - 1; index >= 0; index--) {
    const request = geminiUsageRequests[index]!;
    if (request.expiresAt <= now) {
      clearTimeout(request.timer);
      geminiUsageRequests.splice(index, 1);
      recordGeminiRefreshOutcome(request.slotId, {
        requestedAt: request.requestedAt,
        completedAt: now,
        ok: false,
        timedOut: true,
        staleOrUnapplied: request.sawStaleOrUnapplied
      });
      request.resolve(false);
    }
  }
}

export async function ensureGeminiUsageLoaded(): Promise<void> {
  if (geminiUsageLoaded) return;
  if (geminiUsageLoadFlight) return geminiUsageLoadFlight;
  geminiUsageLoadFlight = (async () => {
    try {
      const saved = geminiUsageStoreSchema.safeParse(await readDurable(GEMINI_USAGE_STATE));
      if (saved.success) {
        const now = Date.now();
        for (const slot of saved.data.slots) {
          const savedWindows: StoredGeminiUsageWindow[] = slot.windows.map(window => ({
            ...window,
            observedAt: window.observedAt ?? slot.observedAt
          }));
          const savedEnrolledTier = slot.enrolledTier ?? (slot.slotId ? mainGeminiBrowserOwner.slotTier(slot.slotId) : null);
          const savedObservedProviderTier = slot.observedProviderTier ?? null;
          const savedTier = savedEnrolledTier ?? slot.tier ?? savedObservedProviderTier;
          const savedTierMismatch = slot.tierMismatch ?? Boolean(
            savedEnrolledTier && savedObservedProviderTier && savedEnrolledTier !== savedObservedProviderTier
          );
          const existing = geminiUsageBySlot.get(slot.slotKey);
          if (!existing) {
            const observedAt = Math.max(slot.observedAt, ...savedWindows.map(w => w.observedAt));
            geminiUsageBySlot.set(slot.slotKey, {
              ...slot,
              tier: savedTier,
              enrolledTier: savedEnrolledTier,
              observedProviderTier: savedObservedProviderTier,
              tierMismatch: savedTierMismatch,
              observedAt,
              windows: savedWindows
            });
          } else {
            // Merge persisted and in-memory readings per window independently so a partial
            // cold-boot observation for one window never drops or clobbers the sibling window.
            const byKind = new Map<GeminiUsageWindowKind, StoredGeminiUsageWindow>();
            for (const curWindow of existing.windows) {
              byKind.set(curWindow.kind, { ...curWindow, observedAt: curWindow.observedAt ?? existing.observedAt });
            }
            for (const savedWindow of savedWindows) {
              const { winner } = pickPreferredGeminiWindow(byKind.get(savedWindow.kind), savedWindow, now, false);
              byKind.set(savedWindow.kind, winner);
            }
            const merged = (['five_hour', 'weekly'] as const)
              .map(kind => byKind.get(kind))
              .filter((entry): entry is StoredGeminiUsageWindow => entry !== undefined);
            if (merged.length > 0) {
              const mergedObservedAt = Math.max(...merged.map(w => w.observedAt));
              const savedNewer = slot.observedAt > existing.observedAt;
              const mergedSlotId = existing.slotId ?? slot.slotId;
              const mergedEnrolledTier =
                (mergedSlotId ? mainGeminiBrowserOwner.slotTier(mergedSlotId) : null) ??
                existing.enrolledTier ??
                savedEnrolledTier ??
                null;
              const mergedObservedProviderTier = savedNewer
                ? (savedObservedProviderTier ?? existing.observedProviderTier)
                : (existing.observedProviderTier ?? savedObservedProviderTier);
              const mergedTier = mergedEnrolledTier ??
                (savedNewer ? (savedTier ?? existing.tier) : (existing.tier ?? savedTier)) ??
                mergedObservedProviderTier;
              const mergedTierMismatch = Boolean(
                mergedEnrolledTier && mergedObservedProviderTier && mergedEnrolledTier !== mergedObservedProviderTier
              );
              geminiUsageBySlot.set(slot.slotKey, {
                slotKey: slot.slotKey,
                slotId: mergedSlotId,
                accountLabel: savedNewer ? (slot.accountLabel ?? existing.accountLabel) : (existing.accountLabel ?? slot.accountLabel),
                tier: mergedTier,
                enrolledTier: mergedEnrolledTier,
                observedProviderTier: mergedObservedProviderTier,
                tierMismatch: mergedTierMismatch,
                observedAt: mergedObservedAt,
                windows: merged
              });
            }
          }
        }
      }
      geminiUsageLoaded = true;
    } finally {
      geminiUsageLoadFlight = null;
    }
  })();
  return geminiUsageLoadFlight;
}

export function observeGeminiUsage(
  raw: unknown,
  meta?: { slotId?: string | null; accountLabel?: string | null; tier?: GeminiUsageTier | null; nonce?: string | null }
): ModelUsage[] {
  const parsed = geminiUsageInputSchema.parse(raw);
  const now = Date.now();
  const observedAt = parsed.observedAt ?? now;
  if (!Number.isFinite(observedAt) || observedAt <= 0 || observedAt > now + GEMINI_OBSERVED_FUTURE_SKEW_MS) {
    throw new Error('invalid_gemini_usage_observed_at');
  }
  const slotId = normalizeGeminiSlotId(meta?.slotId);
  const slotKey = slotId ?? 'default';
  const accountLabel = normalizeGeminiAccountLabel(meta?.accountLabel);
  const explicitMetaTier: GeminiUsageTier | null =
    meta?.tier === 'pro' || meta?.tier === 'ultra' || meta?.tier === 'education' ? meta.tier : null;
  const ownerSlotTier: GeminiUsageTier | null = slotId ? mainGeminiBrowserOwner.slotTier(slotId) : null;
  // Authenticated enrolled tier from secrets.bin / meta ALWAYS takes precedence over DOM-parsed tier.
  const metaTier: GeminiUsageTier | null = explicitMetaTier ?? ownerSlotTier;
  const observedProviderTier: GeminiUsageTier | null = parsed.tier ?? null;
  const nonce = typeof meta?.nonce === 'string' && meta.nonce.trim() ? meta.nonce.trim().slice(0, 128) : null;

  const existing = geminiUsageBySlot.get(slotKey);
  const byKind = new Map<GeminiUsageWindowKind, StoredGeminiUsageWindow>();
  // Preserve every stored sibling window with its own independent observedAt so partial
  // or out-of-order updates for one window never overwrite or drop the other window.
  if (existing) {
    for (const prevWindow of existing.windows) {
      byKind.set(prevWindow.kind, { ...prevWindow, observedAt: prevWindow.observedAt ?? existing.observedAt });
    }
  }

  // Deduplicate incoming windows by kind (if a payload lists the same kind twice, active wins over expired).
  const incomingByKind = new Map<GeminiUsageWindowKind, StoredGeminiUsageWindow>();
  for (const window of parsed.windows) {
    const candidate: StoredGeminiUsageWindow = {
      kind: window.kind,
      usedPercent: window.usedPercent,
      resetAt: normalizeGeminiResetAt(window.resetAt, now),
      resetLabel: normalizeGeminiResetLabel(window.resetLabel),
      observedAt
    };
    const prior = incomingByKind.get(window.kind);
    if (!prior || !isGeminiWindowActive(prior, prior.observedAt, now) || isGeminiWindowActive(candidate, candidate.observedAt, now)) {
      incomingByKind.set(window.kind, candidate);
    }
  }

  let applied = false;
  let changed = false;
  for (const candidate of incomingByKind.values()) {
    const decision = pickPreferredGeminiWindow(byKind.get(candidate.kind), candidate, now, true);
    if (decision.replaced) {
      byKind.set(candidate.kind, decision.winner);
      changed = true;
    }
    if (decision.appliedActive) {
      applied = true;
    }
  }

  const windows = (['five_hour', 'weekly'] as const)
    .map(kind => byKind.get(kind))
    .filter((entry): entry is StoredGeminiUsageWindow => entry !== undefined);
  if (!windows.length) throw new Error('invalid_gemini_usage_windows');

  let record: StoredGeminiUsageSlot;
  if (!changed && existing) {
    record = existing;
  } else {
    const slotObservedAt = Math.max(...windows.map(w => w.observedAt));
    const incomingControlsMeta = !existing || observedAt >= existing.observedAt;
    const recordEnrolledTier: GeminiUsageTier | null = metaTier ?? existing?.enrolledTier ?? null;
    const recordObservedProviderTier: GeminiUsageTier | null = incomingControlsMeta
      ? observedProviderTier
      : (existing?.observedProviderTier ?? observedProviderTier);
    const recordTier: GeminiUsageTier | null =
      recordEnrolledTier ?? existing?.tier ?? recordObservedProviderTier;
    const recordTierMismatch = Boolean(
      recordEnrolledTier && recordObservedProviderTier && recordEnrolledTier !== recordObservedProviderTier
    );
    record = {
      slotKey,
      slotId: slotId ?? existing?.slotId ?? null,
      accountLabel: incomingControlsMeta ? (accountLabel ?? existing?.accountLabel ?? null) : (existing?.accountLabel ?? accountLabel ?? null),
      tier: recordTier,
      enrolledTier: recordEnrolledTier,
      observedProviderTier: recordObservedProviderTier,
      tierMismatch: recordTierMismatch,
      observedAt: slotObservedAt,
      windows
    };
    geminiUsageBySlot.set(slotKey, record);
    if (geminiUsageBySlot.size > MAX_GEMINI_USAGE_SLOTS) {
      const oldest = [...geminiUsageBySlot.values()].sort((a, b) => a.observedAt - b.observedAt);
      for (const drop of oldest.slice(0, geminiUsageBySlot.size - MAX_GEMINI_USAGE_SLOTS)) {
        geminiUsageBySlot.delete(drop.slotKey);
      }
    }
    if (geminiUsageLoaded) {
      writeDurableSoon(GEMINI_USAGE_STATE, snapshotGeminiUsage());
    } else {
      void ensureGeminiUsageLoaded()
        .then(() => { writeDurableSoon(GEMINI_USAGE_STATE, snapshotGeminiUsage()); })
        .catch(() => undefined);
    }
  }

  pruneExpiredGeminiUsageRequests(now);
  // Strict correlation: resolve a pending refresh request ONLY when at least one active
  // non-expired window was applied, observedAt >= requestedAt, exact nonce matches, and
  // slot-bound requests match exact slotId (an unscoped slotId === null never resolves them).
  // Requested refresh outcomes are strictly isolated from unsolicited passive /usage observations.
  if (nonce !== null) {
    for (let index = geminiUsageRequests.length - 1; index >= 0; index--) {
      const request = geminiUsageRequests[index]!;
      const slotMatches = request.slotId !== null ? slotId === request.slotId : true;
      if (request.nonce !== nonce || !slotMatches) continue;
      if (applied && observedAt >= request.requestedAt) {
        clearTimeout(request.timer);
        geminiUsageRequests.splice(index, 1);
        const outcome: GeminiUsageRefreshOutcome = {
          requestedAt: request.requestedAt,
          completedAt: now,
          ok: true,
          timedOut: false,
          staleOrUnapplied: false
        };
        recordGeminiRefreshOutcome(request.slotId, outcome);
        if (request.slotId === null && slotId !== null) {
          recordGeminiRefreshOutcome(slotId, outcome);
        }
        request.resolve(true);
      } else {
        // Correlated response arrived for this refresh request, but was expired, stale, or pre-request.
        // Keep the request pending so a valid subsequent observation can still satisfy it, while
        // recording staleOrUnapplied truthfully (never conflated with quota exhaustion).
        request.sawStaleOrUnapplied = true;
        recordGeminiRefreshOutcome(request.slotId ?? slotId, {
          requestedAt: request.requestedAt,
          completedAt: now,
          ok: false,
          timedOut: false,
          staleOrUnapplied: true
        });
      }
    }
  }

  return projectGeminiSlot(record, now);
}

/** Durable Gemini `/usage` 5-hour and weekly quota readings across paired slots (excluding expired/stale). */
export function reportedGeminiUsageLimits(now = Date.now()): ModelUsage[] {
  const slots = [...geminiUsageBySlot.values()].sort((a, b) => b.observedAt - a.observedAt);
  return slots.flatMap(slot => projectGeminiSlot(slot, now));
}

function emptyAuthoritativeWindow(): AuthoritativeGeminiQuotaWindow {
  return { usedPercent: null, remainingPercent: null, resetAt: null, observedAt: null, freshness: 'unknown' };
}

function projectAuthoritativeWindow(
  slot: StoredGeminiUsageSlot | undefined,
  kind: GeminiUsageWindowKind,
  now: number
): AuthoritativeGeminiQuotaWindow {
  const window = slot?.windows.find(entry => entry.kind === kind);
  if (!slot || !window) return emptyAuthoritativeWindow();
  const windowObservedAt = window.observedAt ?? slot.observedAt;
  const expired = isGeminiWindowExpired(window, now);
  const stale = now - windowObservedAt > GEMINI_USAGE_STALE_MS;
  const freshness: ProviderLimitFreshness = expired ? 'expired_window' : stale ? 'stale' : 'fresh';
  const usedPercent = expired ? null : Math.round(window.usedPercent * 10) / 10;
  const remainingPercent = expired ? null : Math.max(0, Math.min(100, Math.round((100 - window.usedPercent) * 10) / 10));
  return {
    usedPercent,
    remainingPercent,
    resetAt: window.resetAt,
    observedAt: windowObservedAt,
    freshness
  };
}

/**
 * Single authoritative Gemini quota resolver used across Goal reviewer, offload gates, and status views.
 * Strictly separates bound slot, sole-slot fallback, unbound ambiguity, stale/expired readings,
 * enrolled vs observed tier mismatch, and requested refresh failures (never treating unknown/failed as exhausted).
 */
export function resolveAuthoritativeGeminiQuota(
  session?: Pick<SessionSummary, 'conversationId' | 'geminiSlotId' | 'geminiConversationSlots'> | null,
  now = Date.now()
): AuthoritativeGeminiQuota {
  const convId = session?.conversationId ?? '';
  const boundSlotId = normalizeGeminiSlotId(
    (convId ? session?.geminiConversationSlots?.[convId] : undefined) ??
    session?.geminiSlotId ??
    null
  );

  let targetSlotId: string | null = boundSlotId;
  let ownershipStatus: AuthoritativeGeminiQuota['ownershipStatus'] = 'unknown';

  if (boundSlotId !== null) {
    ownershipStatus = 'bound';
  } else {
    const validSlots = mainGeminiBrowserOwner.listSlots(now).filter(slot => slot.valid);
    const selectedSlotId = normalizeGeminiSlotId(mainGeminiBrowserOwner.selectedSlot());
    if (validSlots.length > 1) {
      ownershipStatus = 'unbound_ambiguous';
    } else if (validSlots.length === 1 && selectedSlotId !== null && validSlots[0]!.id === selectedSlotId) {
      const hasFreshOtherSlot = [...geminiUsageBySlot.values()].some(
        stored =>
          stored.slotId !== null &&
          stored.slotId !== selectedSlotId &&
          stored.windows.some(window => isGeminiWindowActive(window, stored.observedAt, now))
      );
      if (hasFreshOtherSlot) {
        ownershipStatus = 'unbound_ambiguous';
      } else {
        targetSlotId = selectedSlotId;
        ownershipStatus = 'single_slot_fallback';
      }
    } else {
      ownershipStatus = 'unknown';
    }
  }

  if (targetSlotId === null || (ownershipStatus !== 'bound' && ownershipStatus !== 'single_slot_fallback')) {
    return {
      slotId: null,
      ownershipStatus,
      enrolledTier: null,
      observedProviderTier: null,
      tierMismatch: false,
      freshness: 'unknown',
      fiveHourWindow: emptyAuthoritativeWindow(),
      weeklyWindow: emptyAuthoritativeWindow(),
      maxUsedPercent: null,
      high: false,
      critical: false,
      lastRefresh: null
    };
  }

  // Exact slot match only: NEVER apply legacy unscoped (slotId === null) readings when a slot is bound or enrolled.
  const rawStored = geminiUsageBySlot.get(targetSlotId);
  const stored = rawStored && rawStored.slotId === targetSlotId ? rawStored : undefined;

  const liveEnrolledTier = mainGeminiBrowserOwner.slotTier(targetSlotId);
  const enrolledTier: GeminiUsageTier | null = liveEnrolledTier ?? stored?.enrolledTier ?? null;
  const observedProviderTier: GeminiUsageTier | null = stored?.observedProviderTier ?? null;
  const tierMismatch = liveEnrolledTier !== null
    ? Boolean(observedProviderTier && liveEnrolledTier !== observedProviderTier)
    : Boolean(enrolledTier && observedProviderTier && enrolledTier !== observedProviderTier) || Boolean(stored?.tierMismatch);

  const fiveHourWindow = projectAuthoritativeWindow(stored, 'five_hour', now);
  const weeklyWindow = projectAuthoritativeWindow(stored, 'weekly', now);

  const freshnesses: ProviderLimitFreshness[] = [fiveHourWindow.freshness, weeklyWindow.freshness];
  const freshness: ProviderLimitFreshness = freshnesses.includes('fresh')
    ? 'fresh'
    : freshnesses.includes('stale')
      ? 'stale'
      : freshnesses.includes('expired_window')
        ? 'expired_window'
        : 'unknown';

  // Only verified fresh, non-expired windows may establish quota pressure.
  const freshUsedValues = [fiveHourWindow, weeklyWindow]
    .filter(window => window.freshness === 'fresh' && window.usedPercent !== null)
    .map(window => window.usedPercent!);
  const maxUsedPercent = freshUsedValues.length > 0 ? Math.max(...freshUsedValues) : null;
  const high = maxUsedPercent !== null && maxUsedPercent >= GEMINI_QUOTA_HIGH_PERCENT;
  const critical = maxUsedPercent !== null && maxUsedPercent >= GEMINI_QUOTA_CRITICAL_PERCENT;

  return {
    slotId: targetSlotId,
    ownershipStatus,
    enrolledTier,
    observedProviderTier,
    tierMismatch,
    freshness,
    fiveHourWindow,
    weeklyWindow,
    maxUsedPercent,
    high,
    critical,
    lastRefresh: lastGeminiRefreshOutcome(targetSlotId)
  };
}

/**
 * Truthful provider-reported limit observations across ChatGPT, Codex, and Gemini (including
 * fresh, stale, expired_window, and unknown enrolled Gemini slots — never mapping missing/stale to 0%).
 */
export function reportedProviderLimits(now = Date.now()): ProviderLimitObservation[] {
  const out: ProviderLimitObservation[] = [];

  for (const entry of limits) {
    const expired = entry.resetAt !== null && entry.resetAt <= now;
    const stale = now - entry.observedAt > FRESH_MS;
    const freshness: ProviderLimitFreshness = expired ? 'expired_window' : stale ? 'stale' : 'fresh';
    const usedPercent = expired
      ? null
      : typeof entry.usedPercent === 'number' && Number.isFinite(entry.usedPercent)
        ? Math.round(entry.usedPercent * 10) / 10
        : entry.remainingPercent !== null && Number.isFinite(entry.remainingPercent)
          ? Math.max(0, Math.min(100, Math.round((100 - entry.remainingPercent) * 10) / 10))
          : null;
    out.push({
      source: 'provider_reported',
      provider: entry.scope === 'codex' ? 'codex' : 'chatgpt',
      scope: entry.scope,
      model: entry.model,
      freshness,
      ageMs: Math.max(0, now - entry.observedAt),
      observedAt: entry.observedAt,
      slotId: entry.slotId ?? null,
      accountLabel: entry.accountLabel ?? null,
      tier: entry.tier ?? null,
      windowSeconds: entry.windowSeconds,
      remaining: expired ? null : entry.remaining,
      usedPercent,
      remainingPercent: expired ? null : entry.remainingPercent,
      resetAt: entry.resetAt,
      resetLabel: entry.resetLabel ?? null
    });
  }

  const seenGeminiSlots = new Set<string>();
  const storedSlots = [...geminiUsageBySlot.values()].sort((a, b) => b.observedAt - a.observedAt);
  for (const slot of storedSlots) {
    if (slot.slotId) seenGeminiSlots.add(slot.slotId);
    const { effectiveTier, enrolledTier, observedProviderTier, tierMismatch } = resolveGeminiSlotTiers(slot);
    const model = geminiSlotModelLabel(effectiveTier, slot.accountLabel);
    const ordered = [...slot.windows].sort((a, b) => (a.kind === 'five_hour' ? 0 : 1) - (b.kind === 'five_hour' ? 0 : 1));
    for (const window of ordered) {
      const windowObservedAt = window.observedAt ?? slot.observedAt;
      const expired = isGeminiWindowExpired(window, now);
      const stale = now - windowObservedAt > GEMINI_USAGE_STALE_MS;
      const freshness: ProviderLimitFreshness = expired ? 'expired_window' : stale ? 'stale' : 'fresh';
      const usedPercent = expired ? null : Math.round(window.usedPercent * 10) / 10;
      const remainingPercent = expired ? null : Math.max(0, Math.min(100, Math.round((100 - window.usedPercent) * 10) / 10));
      out.push({
        source: 'provider_reported',
        provider: 'gemini',
        scope: 'gemini',
        model,
        freshness,
        ageMs: Math.max(0, now - windowObservedAt),
        observedAt: windowObservedAt,
        slotId: slot.slotId,
        accountLabel: slot.accountLabel,
        tier: effectiveTier,
        enrolledTier,
        observedProviderTier,
        tierMismatch,
        windowSeconds: window.kind === 'weekly' ? 604800 : 18000,
        remaining: null,
        usedPercent,
        remainingPercent,
        resetAt: window.resetAt,
        resetLabel: window.resetLabel
      });
    }
  }

  for (const enrolled of mainGeminiBrowserOwner.listSlots(now)) {
    if (seenGeminiSlots.has(enrolled.id)) continue;
    out.push({
      source: 'provider_reported',
      provider: 'gemini',
      scope: 'gemini',
      model: geminiSlotModelLabel(enrolled.tier, enrolled.label || null),
      freshness: 'unknown',
      ageMs: null,
      observedAt: null,
      slotId: enrolled.id,
      accountLabel: enrolled.label || null,
      tier: enrolled.tier,
      enrolledTier: enrolled.tier,
      observedProviderTier: null,
      tierMismatch: false,
      windowSeconds: null,
      remaining: null,
      usedPercent: null,
      remainingPercent: null,
      resetAt: null,
      resetLabel: null
    });
  }

  return out;
}

/** Lightweight O(1) current ChatGPT + Gemini quota limits with zero session disk or JSONL scans. */
export async function currentUsageLimits(now = Date.now()): Promise<ModelUsage[]> {
  await ensureGeminiUsageLoaded();
  const chatgptLimits = limits
    .filter((entry) => now - entry.observedAt <= FRESH_MS && (entry.resetAt === null || entry.resetAt > now))
    .map((entry) => ({ ...entry }));
  return [...chatgptLimits, ...reportedGeminiUsageLimits(now)];
}

/** Lightweight O(1) provider limit observations across fresh, stale, expired, and unknown enrolled slots. */
export async function currentProviderLimits(now = Date.now()): Promise<ProviderLimitObservation[]> {
  await ensureGeminiUsageLoaded();
  return reportedProviderLimits(now);
}

export function pendingGeminiUsageRequest(
  slotId?: string | null
): { nonce: string; slotId: string | null; expiresAt: number } | null {
  pruneExpiredGeminiUsageRequests();
  if (slotId === undefined) {
    const first = geminiUsageRequests[0];
    return first ? { nonce: first.nonce, slotId: first.slotId, expiresAt: first.expiresAt } : null;
  }
  const normalized = normalizeGeminiSlotId(slotId);
  if (normalized !== null) {
    const exact = geminiUsageRequests.find(request => request.slotId === normalized);
    if (exact) return { nonce: exact.nonce, slotId: exact.slotId, expiresAt: exact.expiresAt };
    const wildcard = geminiUsageRequests.find(request => request.slotId === null);
    return wildcard ? { nonce: wildcard.nonce, slotId: wildcard.slotId, expiresAt: wildcard.expiresAt } : null;
  }
  const wildcard = geminiUsageRequests.find(request => request.slotId === null);
  return wildcard ? { nonce: wildcard.nonce, slotId: wildcard.slotId, expiresAt: wildcard.expiresAt } : null;
}

export function requestGeminiUsageRefresh(options?: {
  slotId?: string | null;
  timeoutMs?: number;
  wake?: () => Promise<void> | void;
}): Promise<boolean> {
  const now = Date.now();
  pruneExpiredGeminiUsageRequests(now);
  const slotId = normalizeGeminiSlotId(options?.slotId);
  const existing = geminiUsageRequests.find(request => request.slotId === slotId && request.expiresAt > now);
  if (existing) {
    if (options?.wake) {
      try { void Promise.resolve(options.wake()).catch(() => undefined); } catch { /* ignore wake failure */ }
    }
    return existing.promise;
  }
  const rawTimeout = options?.timeoutMs;
  const timeoutMs = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.max(10, Math.min(30_000, Math.round(rawTimeout)))
    : 5000;
  const nonce = randomUUID();
  const expiresAt = now + timeoutMs;
  let resolvePromise!: (value: boolean) => void;
  const promise = new Promise<boolean>(resolve => { resolvePromise = resolve; });
  const request: PendingGeminiUsageRefresh = {
    nonce,
    slotId,
    requestedAt: now,
    expiresAt,
    sawStaleOrUnapplied: false,
    promise,
    resolve: resolvePromise,
    timer: setTimeout(() => {
      const idx = geminiUsageRequests.indexOf(request);
      if (idx >= 0) {
        geminiUsageRequests.splice(idx, 1);
        recordGeminiRefreshOutcome(request.slotId, {
          requestedAt: request.requestedAt,
          completedAt: Date.now(),
          ok: false,
          timedOut: true,
          staleOrUnapplied: request.sawStaleOrUnapplied
        });
      }
      resolvePromise(false);
    }, timeoutMs)
  };
  request.timer.unref?.();
  geminiUsageRequests.push(request);
  if (options?.wake) {
    try { void Promise.resolve(options.wake()).catch(() => undefined); } catch { /* ignore wake failure */ }
  }
  return promise;
}

export function resetGeminiUsageForTests(): void {
  geminiUsageBySlot.clear();
  geminiRefreshOutcomeBySlot.clear();
  geminiUsageLoaded = false;
  geminiUsageLoadFlight = null;
  for (const request of geminiUsageRequests.splice(0)) {
    clearTimeout(request.timer);
    request.resolve(false);
  }
}
// One derived cache owns token totals, verified sends, and compact per-session intelligence.
// Display preferences project this baseline; only changed canonical session revisions reread transcripts.
const CACHE_VERSION = 10;
const SLOW_OVERVIEW_MS = 250;
const OVERSIZED_TOOL_RESULT_CHARS = 10_000;
const HIGH_REPLAY_PEAK_THRESHOLD = 150_000;
const HIGH_REPLAY_RATIO_THRESHOLD = 8;
const MAX_INTEL_BUCKETS = 256;
const MAX_HOURLY_INTEL_BUCKETS = 768;
const TOP_SESSIONS_LIMIT = 15;
const WINDOW_DURATIONS_MS: Record<Exclude<UsageWindowKey, 'all'>, number> = {
  '5h': 5 * 3_600_000,
  '24h': 24 * 3_600_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000
};

const MUTATING_TOOLS = new Set([
  'apply_patch',
  'edit',
  'create',
  'write',
  'delete',
  'move',
  'save_image',
  'exec_command',
  'write_stdin',
  'computer',
  'linux_act',
  'click',
  'press_key',
  'type_text',
  'scroll',
  'set_value',
  'drag',
  'perform_secondary_action',
  'launch_app',
  'write_clipboard'
]);
const MUTATING_SUMMARY_KINDS = new Set(['edit', 'create', 'delete', 'move', 'run', 'process', 'input']);

const modelTokens = z.object({ model: z.string().min(1).max(100), reasoningEffort: z.string().max(100).nullable(), assumed: z.boolean(), tokens: z.number().finite().nonnegative() });
const verifiedMessage = z.object({ id: z.string().min(1).max(512), time: z.number().finite().positive().max(8.64e15), model: z.enum(['gpt-5.6', 'gpt-6']) });
type VerifiedMessage = z.infer<typeof verifiedMessage>;

const cachedIntelModelSchema = z.object({
  model: z.string().min(1).max(100),
  reasoningEffort: z.string().max(100).nullable(),
  requests: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  failedTurns: z.number().int().nonnegative(),
  localEstimatedTokens: z.number().finite().nonnegative(),
  replayTokensEst: z.number().finite().nonnegative()
});
type CachedIntelModel = z.infer<typeof cachedIntelModelSchema>;

// Compact numeric tuple (zero strings/paths/prompts):
// [timestampMs, requests, toolCalls, toolFailures, localEstimatedTokens, replayTokensEst, completedTurns, failedTurns]
const cachedIntelBucketSchema = z.tuple([
  z.number().finite().nonnegative(),
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
  z.number().finite().nonnegative(),
  z.number().finite().nonnegative(),
  z.number().int().nonnegative(),
  z.number().int().nonnegative()
]);
type CachedIntelBucket = z.infer<typeof cachedIntelBucketSchema>;

const cachedSessionIntelSchema = z.object({
  inputTokensEst: z.number().finite().nonnegative(),
  outputTokensEst: z.number().finite().nonnegative(),
  unbucketedTokensEst: z.number().finite().nonnegative().optional(),
  accountingStatus: z.enum(['bucketed', 'partial_unbucketed', 'unbucketed']).optional(),
  contextPeakTokens: z.number().finite().nonnegative(),
  contextReplayTokensEst: z.number().finite().nonnegative(),
  aiRequests: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  toolFailures: z.number().int().nonnegative(),
  hasObservedModel: z.boolean(),
  turns: z.object({
    completed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    stopped: z.number().int().nonnegative(),
    stalled: z.number().int().nonnegative(),
    abandoned: z.number().int().nonnegative()
  }),
  models: z.array(cachedIntelModelSchema).max(200),
  buckets: z.array(cachedIntelBucketSchema).max(MAX_HOURLY_INTEL_BUCKETS),
  waste: z.object({
    repeatedReadsCount: z.number().int().nonnegative(),
    repeatedReadsChars: z.number().int().nonnegative(),
    redundantStatusPolls: z.number().int().nonnegative(),
    failedRetryLoops: z.number().int().nonnegative(),
    abandonedOrNoProgressTurns: z.number().int().nonnegative(),
    oversizedCount: z.number().int().nonnegative(),
    oversizedTokens: z.number().int().nonnegative(),
    oversizedExec: z.number().int().nonnegative(),
    oversizedRead: z.number().int().nonnegative(),
    oversizedAgents: z.number().int().nonnegative(),
    oversizedOther: z.number().int().nonnegative()
  })
});
export type CachedSessionIntelligence = z.infer<typeof cachedSessionIntelSchema>;

const cacheRow = z.object({
  id: z.string().max(64),
  revision: z.string().max(200),
  days: z.array(z.tuple([z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.array(modelTokens)])).max(36600),
  messages: z.array(verifiedMessage).max(100000),
  intel: cachedSessionIntelSchema.optional()
});
const cacheSchema = z.object({ version: z.literal(CACHE_VERSION), rows: z.array(cacheRow).max(100000) });
const dayCache = new Map<string, { revision: string; days: Map<string, UsageModelTokens[]>; messages: VerifiedMessage[]; intel?: CachedSessionIntelligence }>();
let cacheLoaded = false;
let overviewFlight: Promise<UsageOverview> | null = null;
export function usageOverview(signal?: AbortSignal): Promise<UsageOverview> {
  return overviewFlight ??= computeOverview(signal).finally(() => { overviewFlight = null; });
}
function mergeModels(target: Map<string, UsageModelTokens>, rows: readonly UsageModelTokens[]): void {
  for (const row of rows) {
    const key = usageModelKey(row);
    const previous = target.get(key);
    target.set(key, { ...row, tokens: (previous?.tokens ?? 0) + row.tokens });
  }
}
type Attribution = Pick<UsageModelTokens, 'model' | 'reasoningEffort' | 'assumed'>;
const LEGACY: Attribution = { model: 'gpt-5.6', reasoningEffort: 'high', assumed: true };
function attribution(raw: { model?: string; reasoningEffort?: string }, previous: Attribution): Attribution {
  const model = raw.model?.trim();
  const effort = raw.reasoningEffort?.trim();
  if (model) return { model, reasoningEffort: effort || (!previous.assumed && model === previous.model ? previous.reasoningEffort : null), assumed: false };
  if (effort) return { ...previous, reasoningEffort: effort };
  return previous;
}

function storedTextChars(value: StoredText | undefined): number {
  if (!value) return 0;
  if (value.truncated && Number.isSafeInteger(value.chars) && value.chars >= 0) return value.chars;
  return typeof value.text === 'string' ? value.text.length : 0;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

function isReadToolName(tool: string | undefined): boolean {
  const bare = (tool ?? '').trim().toLowerCase().replace(/^core\./, '');
  return bare === 'read';
}

function canonicalReadHash(tool: string | undefined, args: StoredText | undefined): string {
  const bare = (tool ?? '').trim().toLowerCase().replace(/^core\./, '');
  let fingerprint = '';
  if (args) {
    if (args.truncated && args.digest) {
      fingerprint = `digest:${args.digest}:${args.chars}`;
    } else {
      const raw = typeof args.text === 'string' ? args.text.trim() : '';
      try {
        fingerprint = stableJson(JSON.parse(raw));
      } catch {
        fingerprint = raw;
      }
    }
  }
  return createHash('sha256').update(bare).update('\0').update(fingerprint).digest('hex').slice(0, 24);
}

function isMutatingToolCall(call: { tool?: string; changes?: unknown[]; summary?: { kind?: string } }): boolean {
  if (Array.isArray(call.changes) && call.changes.length > 0) return true;
  const bare = (call.tool ?? '').trim().toLowerCase().replace(/^(?:core|desktop)\./, '');
  if (MUTATING_TOOLS.has(bare)) return true;
  const summaryKind = call.summary?.kind;
  return typeof summaryKind === 'string' && MUTATING_SUMMARY_KINDS.has(summaryKind);
}

function isAgentStatusCall(call: { tool?: string; args?: StoredText }): boolean {
  const bare = (call.tool ?? '').trim().toLowerCase().replace(/^core\./, '');
  if (bare !== 'agents') return false;
  const text = typeof call.args?.text === 'string' ? call.args.text : '';
  if (!text) return false;
  try {
    const parsed = JSON.parse(text) as { action?: unknown };
    return Boolean(parsed && typeof parsed === 'object' && parsed.action === 'status');
  } catch {
    return /"action"\s*:\s*"status"/.test(text);
  }
}

function oversizedPayloadBucket(tool: string | undefined): 'exec_command' | 'read' | 'agents' | 'other' {
  const bare = (tool ?? '').trim().toLowerCase().replace(/^core\./, '');
  if (bare === 'exec_command') return 'exec_command';
  if (bare === 'read') return 'read';
  if (bare === 'agents') return 'agents';
  return 'other';
}

function sessionRole(session: Partial<SessionSummary>): UsageSessionRole {
  if (session.origin?.kind === 'worker') return 'worker';
  if (session.origin?.kind === 'helper') return 'helper';
  return 'prime';
}

function sessionGeminiSlotId(session: Partial<SessionSummary>, provider: 'chatgpt' | 'gemini' | 'agy'): string | null {
  if (provider !== 'gemini') return null;
  const direct = normalizeGeminiSlotId(session.geminiSlotId);
  if (direct) return direct;
  if (session.conversationId && session.geminiConversationSlots) {
    return normalizeGeminiSlotId(session.geminiConversationSlots[session.conversationId]);
  }
  return null;
}

function emptyWindowTotals(): UsageWindowTotals {
  return {
    requests: 0,
    toolCalls: 0,
    toolFailures: 0,
    localEstimatedTokens: 0,
    replayTokensEst: 0,
    completedTurns: 0,
    failedTurns: 0
  };
}

function emptyIntelWaste(): CachedSessionIntelligence['waste'] {
  return {
    repeatedReadsCount: 0,
    repeatedReadsChars: 0,
    redundantStatusPolls: 0,
    failedRetryLoops: 0,
    abandonedOrNoProgressTurns: 0,
    oversizedCount: 0,
    oversizedTokens: 0,
    oversizedExec: 0,
    oversizedRead: 0,
    oversizedAgents: 0,
    oversizedOther: 0
  };
}

function emptyTurnCounts(): UsageTurnCounts {
  return { completed: 0, failed: 0, stopped: 0, stalled: 0, abandoned: 0 };
}

function finalizeIntelBuckets(bucketMap: Map<number, CachedIntelBucket>): CachedIntelBucket[] {
  if (bucketMap.size <= MAX_INTEL_BUCKETS) {
    return [...bucketMap.values()].sort((a, b) => a[0] - b[0]);
  }
  const hourly = new Map<number, CachedIntelBucket>();
  for (const entry of bucketMap.values()) {
    const hourTs = Math.floor(entry[0] / 3_600_000) * 3_600_000;
    const prev = hourly.get(hourTs);
    if (!prev) {
      hourly.set(hourTs, [hourTs, entry[1], entry[2], entry[3], entry[4], entry[5], entry[6], entry[7]]);
    } else {
      prev[1] += entry[1];
      prev[2] += entry[2];
      prev[3] += entry[3];
      prev[4] += entry[4];
      prev[5] += entry[5];
      prev[6] += entry[6];
      prev[7] += entry[7];
    }
  }
  const sorted = [...hourly.values()].sort((a, b) => a[0] - b[0]);
  return sorted.length > MAX_HOURLY_INTEL_BUCKETS ? sorted.slice(-MAX_HOURLY_INTEL_BUCKETS) : sorted;
}

function intelFromSessionSummary(session: Partial<SessionSummary>): CachedSessionIntelligence {
  const userMessages = Math.max(0, Math.round(session.userMessages ?? 0));
  const toolCalls = Math.max(0, Math.round(session.toolCalls ?? 0));
  const aiRequests = userMessages + toolCalls;
  const localEstimatedTokens = Math.max(0, Number.isFinite(session.estimatedTokens) ? session.estimatedTokens! : 0);
  const contextTokens = Math.max(0, Number.isFinite(session.contextTokens) ? session.contextTokens! : 0);
  const contextPeakTokens = Math.max(contextTokens, localEstimatedTokens);
  const contextReplayTokensEst = aiRequests <= 1
    ? localEstimatedTokens
    : Math.round(contextPeakTokens * aiRequests / 2);
  const turns = emptyTurnCounts();
  const waste = emptyIntelWaste();
  let completedTurns = 0;
  let failedTurns = 0;
  if (session.lastTurnOutcome) {
    if (session.lastTurnOutcome === 'completed') {
      turns.completed = 1;
      completedTurns = 1;
    } else {
      waste.abandonedOrNoProgressTurns = 1;
      if (session.lastTurnOutcome === 'failed') { turns.failed = 1; failedTurns = 1; }
      else if (session.lastTurnOutcome === 'stopped') { turns.stopped = 1; }
      else if (session.lastTurnOutcome === 'stalled') { turns.stalled = 1; failedTurns = 1; }
      else { turns.abandoned = 1; failedTurns = 1; }
    }
  }
  const hasUnbucketedHistory =
    aiRequests > 0 || localEstimatedTokens > 0 || completedTurns > 0 || failedTurns > 0;
  // Never attribute historical summary-only sessions to mutable `session.selectedModel`,
  // never fabricate inputTokensEst when role split is unknown, and NEVER stamp `session.updatedAt`
  // into recent time windows (`buckets: []`).
  const models: CachedIntelModel[] = hasUnbucketedHistory
    ? [{
        model: 'unknown',
        reasoningEffort: null,
        requests: aiRequests,
        toolCalls,
        failedTurns,
        localEstimatedTokens,
        replayTokensEst: contextReplayTokensEst
      }]
    : [];
  return {
    inputTokensEst: 0,
    outputTokensEst: 0,
    unbucketedTokensEst: localEstimatedTokens,
    accountingStatus: hasUnbucketedHistory ? 'unbucketed' : 'bucketed',
    contextPeakTokens,
    contextReplayTokensEst,
    aiRequests,
    toolCalls,
    toolFailures: 0,
    hasObservedModel: false,
    turns,
    models,
    buckets: [],
    waste
  };
}

function fallbackIntelFromLegacyV9(
  session: Partial<SessionSummary>,
  cachedDays: ReadonlyMap<string, UsageModelTokens[]>
): CachedSessionIntelligence {
  const base = intelFromSessionSummary(session);
  const toolCalls = Math.max(0, Math.round(session.toolCalls ?? 0));
  if (toolCalls === 0 && cachedDays.size === 0) return base;
  const modelMap = new Map<string, CachedIntelModel>();
  let totalReplay = 0;
  let hasObservedModel = false;
  for (const rows of cachedDays.values()) {
    for (const row of rows) {
      if (!row.assumed) hasObservedModel = true;
      const modelName = row.assumed ? 'unknown' : row.model;
      const effort = row.assumed ? null : row.reasoningEffort;
      const key = JSON.stringify([modelName, effort]);
      const replay = Math.max(0, row.tokens * 2);
      totalReplay += replay;
      const existing = modelMap.get(key) ?? {
        model: modelName,
        reasoningEffort: effort,
        requests: 0,
        toolCalls: 0,
        failedTurns: 0,
        localEstimatedTokens: 0,
        replayTokensEst: 0
      };
      existing.replayTokensEst += replay;
      modelMap.set(key, existing);
    }
  }
  const aiRequests = Math.max(base.aiRequests, toolCalls);
  const replayEst = Math.max(base.contextReplayTokensEst, totalReplay);
  const hasUnbucketedHistory =
    (base.unbucketedTokensEst ?? 0) > 0 || aiRequests > 0 || toolCalls > 0 || totalReplay > 0;
  return {
    ...base,
    aiRequests,
    toolCalls,
    contextReplayTokensEst: replayEst,
    hasObservedModel,
    accountingStatus: hasUnbucketedHistory ? 'unbucketed' : 'bucketed',
    models: modelMap.size > 0 ? [...modelMap.values()] : base.models,
    // Never stamp `session.updatedAt` into recent time windows for legacy unbucketed summaries.
    buckets: []
  };
}

async function computeOverview(signal?: AbortSignal): Promise<UsageOverview> {
  signal?.throwIfAborted();
  const started = performance.now();
  // One observed Pro choice raises the comparison ceiling for the whole account,
  // including ordinary models. Read existing catalog evidence without discovery.
  const contextTokenCap = getChatModels().models.some(model => isProModel(model.id) || model.efforts.includes('pro')) ? 400_000 : 256_000;
  let rebuilt = 0;
  if (!cacheLoaded) {
    const saved = cacheSchema.safeParse(await readDurable('usage-cache'));
    if (saved.success) {
      for (const row of saved.data.rows) {
        dayCache.set(row.id, { revision: row.revision, days: new Map(row.days), messages: row.messages, ...(row.intel ? { intel: row.intel } : {}) });
      }
    }
    cacheLoaded = true;
  }
  const sessions = await sessionStore.listUsageSessions();
  let dirty = false;
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const days = new Map<string, Map<string, UsageModelTokens>>();
  const models = new Map<string, UsageModelTokens>();
  const projects = new Map<string | null, Map<string, UsageModelTokens>>();
  const messages = new Map<string, VerifiedMessage | null>();

  const sessionIntels: Array<{
    session: SessionSummary;
    provider: 'chatgpt' | 'gemini' | 'agy';
    role: UsageSessionRole;
    slotId: string | null;
    intel: CachedSessionIntelligence;
  }> = [];

  for (const session of sessions) {
    signal?.throwIfAborted();
    const sessionProvider = normalizeChatProvider(session.provider);
    const fallbackAttribution: Attribution =
      sessionProvider === 'gemini'
        ? { model: 'gemini', reasoningEffort: null, assumed: true }
        : sessionProvider === 'agy'
          ? { model: 'agy', reasoningEffort: null, assumed: true }
          : LEGACY;
    const revision = `${contextTokenCap}:${timezone}:${sessionProvider}:${session.updatedAt}:${session.events}:${session.estimatedTokens}`.slice(0, 200);
    let cached = dayCache.get(session.id);
    if (cached?.revision !== revision || !cached.intel) {
      const hasSummaryActivity =
        (session.userMessages ?? 0) > 0 ||
        (session.toolCalls ?? 0) > 0 ||
        (session.estimatedTokens ?? 0) > 0 ||
        (session.events ?? 0) > 0;
      if (!hasSummaryActivity) {
        rebuilt++;
        dirty = true;
        cached = { revision, days: new Map(), messages: [], intel: intelFromSessionSummary(session) };
        dayCache.set(session.id, cached);
      } else {
        // Startup and the Usage page share this one flight. Read only one changed
        // session at a time, giving interactive work a turn before each disk read.
        await yieldToEventLoop(undefined, { signal });
        rebuilt++;
        const perDay = new Map<string, Map<string, UsageModelTokens>>();
        let context = 0;
        let conversation: string | null = null;
        let selected = fallbackAttribution;
        const calls: Array<{ day: string; attribution: Attribution }> = [];
        const countedCalls = new Set<string>();
        const verified: VerifiedMessage[] = [];

        // Single-pass Truthful Usage Intelligence accumulators for this session.
        let inputTokensEst = 0;
        let outputTokensEst = 0;
        let unbucketedTokensEst = 0;
        let contextPeakTokens = 0;
        let contextReplayTokensEst = 0;
        let aiRequests = 0;
        let toolCalls = 0;
        let toolFailures = 0;
        let hasObservedModel = false;
        const turns = emptyTurnCounts();
        const waste = emptyIntelWaste();
        const intelModels = new Map<string, CachedIntelModel>();
        const intelBuckets = new Map<number, CachedIntelBucket>();
        const seenReadsByConv = new Map<string, Set<string>>();
        const prevAgentStatusByConv = new Map<string, boolean>();
        const lastFailedToolByConv = new Map<string, string | null>();

        const intelModelIdentity = (attr: Attribution, overrideModel?: string): { model: string; reasoningEffort: string | null } => {
          const explicit = overrideModel?.trim();
          if (explicit) {
            const effort = !attr.assumed && attr.model === explicit ? attr.reasoningEffort : null;
            return { model: explicit, reasoningEffort: effort };
          }
          if (!attr.assumed) return { model: attr.model, reasoningEffort: attr.reasoningEffort };
          // Never retroactively attribute unattributed historical turns to mutable `session.selectedModel`.
          return { model: 'unknown', reasoningEffort: null };
        };

        const addIntelModel = (
          identity: { model: string; reasoningEffort: string | null },
          delta: { requests?: number; toolCalls?: number; failedTurns?: number; localEstimatedTokens?: number; replayTokensEst?: number }
        ): void => {
          const key = JSON.stringify([identity.model, identity.reasoningEffort]);
          const row = intelModels.get(key) ?? {
            model: identity.model,
            reasoningEffort: identity.reasoningEffort,
            requests: 0,
            toolCalls: 0,
            failedTurns: 0,
            localEstimatedTokens: 0,
            replayTokensEst: 0
          };
          row.requests += delta.requests ?? 0;
          row.toolCalls += delta.toolCalls ?? 0;
          row.failedTurns += delta.failedTurns ?? 0;
          row.localEstimatedTokens += delta.localEstimatedTokens ?? 0;
          row.replayTokensEst += delta.replayTokensEst ?? 0;
          intelModels.set(key, row);
        };

        const addIntelBucket = (
          time: number,
          delta: { requests?: number; toolCalls?: number; toolFailures?: number; localEstimatedTokens?: number; replayTokensEst?: number; completedTurns?: number; failedTurns?: number }
        ): void => {
          if (!Number.isFinite(time) || time <= 0) {
            unbucketedTokensEst += delta.localEstimatedTokens ?? 0;
            return;
          }
          const bucket = intelBuckets.get(time) ?? [time, 0, 0, 0, 0, 0, 0, 0];
          bucket[1] += delta.requests ?? 0;
          bucket[2] += delta.toolCalls ?? 0;
          bucket[3] += delta.toolFailures ?? 0;
          bucket[4] += delta.localEstimatedTokens ?? 0;
          bucket[5] += delta.replayTokensEst ?? 0;
          bucket[6] += delta.completedTurns ?? 0;
          bucket[7] += delta.failedTurns ?? 0;
          intelBuckets.set(time, bucket);
        };

        const finishSegment = () => {
          contextPeakTokens = Math.max(contextPeakTokens, context);
          // Cap each frontend before the baseline divisor and call aggregation.
          // Model switches divide attribution, never the frontend context.
          const billingContext = Math.min(context, contextTokenCap);
          for (const call of calls) {
            const totals = perDay.get(call.day) ?? new Map<string, UsageModelTokens>();
            mergeModels(totals, [{ ...call.attribution, tokens: billingContext / 2 }]);
            perDay.set(call.day, totals);
          }
          calls.length = 0; context = 0; selected = fallbackAttribution;
        };
        const events = await readSessionUsageEvents(session.id);
        signal?.throwIfAborted();
        // A send typed on the page carries no model of its own. The reply that answers it does:
        // ChatGPT's server stamps it with the model that actually ran. Only that reply, before
        // the next send, may prove the model — never the picker or a later tool.
        let unproven: { id: string; time: number } | null = null;
        for (const event of events) {
          // The delivered native row owns model proof. Never borrow the mutable picker,
          // a later tool's model or LEGACY's token-estimation assumptions for this count.
          if (event.kind === 'user_message' && event.messageId && !event.messageId.startsWith('input:') && event.inputDelivery !== 'offered') {
            const model = usageMessageFamily(event.model);
            const time = event.authoredAt ?? event.time;
            unproven = null;
            if (Number.isFinite(time) && time > 0 && time <= 8.64e15) {
              if (model) verified.push({ id: event.messageId, time, model });
              else if (!event.model) unproven = { id: event.messageId, time };
            }
          } else if (event.kind === 'user_message') {
            unproven = null;
          }
          if (event.kind === 'assistant_message' && unproven && event.resolvedModel) {
            const model = usageMessageFamily(event.resolvedModel);
            if (model) verified.push({ ...unproven, model });
            unproven = null;
          }
          // A code-mode child is local execution evidence, not another model round trip.
          if (event.kind === 'tool_call' && event.call.nested === true) continue;
          if (event.kind === 'session_start') {
            finishSegment();
            conversation = event.conversationId;
            const convKey = conversation ?? '__default__';
            seenReadsByConv.delete(convKey);
            prevAgentStatusByConv.set(convKey, false);
            lastFailedToolByConv.set(convKey, null);
          }
          if (event.kind === 'tool_call') {
            if (countedCalls.has(event.call.callId)) continue;
            countedCalls.add(event.call.callId);
            if (!event.call.conversationId || (conversation && conversation !== event.call.conversationId)) finishSegment();
            conversation = event.call.conversationId;
          }
          // Recorded selection belongs to this frontend history, never a mutable
          // global picker or a worker's requested-but-unconfirmed spawn setting.
          const isInjectedInput = event.kind === 'user_message' && Boolean(event.messageId?.startsWith('input:'));
          if (event.kind === 'user_message' && !isInjectedInput) selected = fallbackAttribution;
          if (
            !isInjectedInput ||
            (Boolean(event.model?.trim()) && (event.inputDelivery === 'confirmed' || (sessionProvider !== 'chatgpt' && event.inputDelivery !== 'offered')))
          ) {
            selected = attribution(event, selected);
            if (event.model?.trim()) hasObservedModel = true;
          }
          if (event.kind === 'assistant_message' && event.resolvedModel?.trim()) hasObservedModel = true;

          const tok = eventTokens(event);
          context += tok;
          contextPeakTokens = Math.max(contextPeakTokens, context);

          const eventTime = event.kind === 'user_message' && Number.isFinite(event.authoredAt) && event.authoredAt! > 0
            ? event.authoredAt!
            : event.time;
          const convKey = (event.kind === 'tool_call' ? event.call.conversationId : event.kind === 'user_message' ? event.conversationId : null) ?? conversation ?? '__default__';

          if (event.kind === 'user_message') {
            const isInternal = event.mcpResult === true || (!event.inputId && isInternalMcpResultPrompt(event.message?.text ?? ''));
            const isOffered = event.inputDelivery === 'offered';
            inputTokensEst += tok;
            if (!isInternal && !isOffered) {
              aiRequests += 1;
              const replay = context;
              contextReplayTokensEst += replay;
              prevAgentStatusByConv.set(convKey, false);
              const modelId = intelModelIdentity(selected);
              addIntelModel(modelId, { requests: 1, localEstimatedTokens: tok, replayTokensEst: replay });
              addIntelBucket(eventTime, { requests: 1, localEstimatedTokens: tok, replayTokensEst: replay });
            } else if (tok > 0) {
              const modelId = intelModelIdentity(selected);
              addIntelModel(modelId, { localEstimatedTokens: tok });
              addIntelBucket(eventTime, { localEstimatedTokens: tok });
            }
          } else if (event.kind === 'assistant_message') {
            if (event.retracted !== true && tok > 0) {
              outputTokensEst += tok;
              const modelId = intelModelIdentity(selected, event.resolvedModel);
              addIntelModel(modelId, { localEstimatedTokens: tok });
              addIntelBucket(eventTime, { localEstimatedTokens: tok });
            }
          } else if (event.kind === 'agent_message') {
            prevAgentStatusByConv.set(convKey, false);
            if (tok > 0) {
              inputTokensEst += tok;
              const modelId = intelModelIdentity(selected);
              addIntelModel(modelId, { localEstimatedTokens: tok });
              addIntelBucket(eventTime, { localEstimatedTokens: tok });
            }
          } else if (event.kind === 'chat_error' || event.kind === 'note') {
            if (tok > 0) {
              inputTokensEst += tok;
              const modelId = intelModelIdentity(selected);
              addIntelModel(modelId, { localEstimatedTokens: tok });
              addIntelBucket(eventTime, { localEstimatedTokens: tok });
            }
          } else if (event.kind === 'turn_end') {
            const modelId = intelModelIdentity(selected);
            if (event.outcome === 'completed') {
              turns.completed += 1;
              addIntelBucket(eventTime, { completedTurns: 1 });
            } else {
              waste.abandonedOrNoProgressTurns += 1;
              if (event.outcome === 'failed') {
                turns.failed += 1;
                addIntelModel(modelId, { failedTurns: 1 });
                addIntelBucket(eventTime, { failedTurns: 1 });
              } else if (event.outcome === 'stopped') {
                turns.stopped += 1;
              } else if (event.outcome === 'stalled') {
                turns.stalled += 1;
                addIntelModel(modelId, { failedTurns: 1 });
                addIntelBucket(eventTime, { failedTurns: 1 });
              } else {
                turns.abandoned += 1;
                addIntelModel(modelId, { failedTurns: 1 });
                addIntelBucket(eventTime, { failedTurns: 1 });
              }
            }
          }

          if (event.kind !== 'tool_call') continue;
          const callAttr = attribution(event.call, selected);
          if (event.call.model?.trim()) hasObservedModel = true;

          const argsOutTok = storedTextTokens(event.call.args) + estimateTokens(event.call.summary?.title ?? '');
          const resultInTok = Math.min(MAX_TOOL_RESULT_TOKENS, storedTextTokens(event.call.result));
          outputTokensEst += argsOutTok;
          inputTokensEst += resultInTok;
          aiRequests += 1;
          toolCalls += 1;
          const replay = context;
          contextReplayTokensEst += replay;

          const outcome = normalizedToolOutcome({
            tool: event.call.tool ?? '',
            summary: event.call.summary ?? { title: '', tone: 'neutral', kind: 'other' },
            outcome: event.call.outcome
          });
          const isFailure = outcome !== null && outcome !== 'ok';
          if (isFailure) toolFailures += 1;

          // Waste detector 1: repeated identical core.read within one conversation without intervening mutation.
          if (isReadToolName(event.call.tool)) {
            const readHash = canonicalReadHash(event.call.tool, event.call.args);
            let seen = seenReadsByConv.get(convKey);
            if (!seen) {
              seen = new Set<string>();
              seenReadsByConv.set(convKey, seen);
            }
            if (seen.has(readHash)) {
              waste.repeatedReadsCount += 1;
              waste.repeatedReadsChars += storedTextChars(event.call.result);
            } else {
              seen.add(readHash);
            }
          } else if (isMutatingToolCall(event.call)) {
            seenReadsByConv.delete(convKey);
          }

          // Waste detector 2: consecutive agents status polls in same conversation with no intervening work/completion.
          if (isAgentStatusCall(event.call)) {
            if (prevAgentStatusByConv.get(convKey) === true) {
              waste.redundantStatusPolls += 1;
            }
            prevAgentStatusByConv.set(convKey, true);
          } else {
            prevAgentStatusByConv.set(convKey, false);
          }

          // Waste detector 3: consecutive non-ok outcomes on the same tool.
          const normalizedToolName = (event.call.tool ?? '').trim().toLowerCase();
          if (isFailure) {
            if (normalizedToolName && lastFailedToolByConv.get(convKey) === normalizedToolName) {
              waste.failedRetryLoops += 1;
            }
            lastFailedToolByConv.set(convKey, normalizedToolName || null);
          } else {
            lastFailedToolByConv.set(convKey, null);
          }

          // Waste detector 6: oversized tool payloads (> 10k chars).
          const resultChars = storedTextChars(event.call.result);
          if (resultChars > OVERSIZED_TOOL_RESULT_CHARS) {
            waste.oversizedCount += 1;
            waste.oversizedTokens += Math.ceil(resultChars / 4);
            const bucket = oversizedPayloadBucket(event.call.tool);
            if (bucket === 'exec_command') waste.oversizedExec += 1;
            else if (bucket === 'read') waste.oversizedRead += 1;
            else if (bucket === 'agents') waste.oversizedAgents += 1;
            else waste.oversizedOther += 1;
          }

          const modelId = intelModelIdentity(callAttr);
          addIntelModel(modelId, { requests: 1, toolCalls: 1, localEstimatedTokens: tok, replayTokensEst: replay });
          addIntelBucket(eventTime, { requests: 1, toolCalls: 1, toolFailures: isFailure ? 1 : 0, localEstimatedTokens: tok, replayTokensEst: replay });

          const day = usageDateKey(new Date(event.time));
          calls.push({ day, attribution: callAttr });
          if (!conversation) finishSegment();
        }
        finishSegment();
        dirty = true;
        const hasEventActivity =
          aiRequests > 0 ||
          toolCalls > 0 ||
          inputTokensEst > 0 ||
          outputTokensEst > 0 ||
          turns.completed > 0 ||
          turns.failed > 0 ||
          turns.stopped > 0 ||
          turns.stalled > 0 ||
          turns.abandoned > 0;
        const hasLegacySummaryTotals =
          (session.userMessages ?? 0) > 0 ||
          (session.toolCalls ?? 0) > 0 ||
          (session.estimatedTokens ?? 0) > 0;
        const finalBuckets = finalizeIntelBuckets(intelBuckets);
        const intel: CachedSessionIntelligence = !hasEventActivity && hasLegacySummaryTotals
          ? intelFromSessionSummary(session)
          : {
              inputTokensEst,
              outputTokensEst,
              unbucketedTokensEst,
              accountingStatus: unbucketedTokensEst === 0
                ? 'bucketed'
                : finalBuckets.length > 0
                  ? 'partial_unbucketed'
                  : 'unbucketed',
              contextPeakTokens,
              contextReplayTokensEst,
              aiRequests,
              toolCalls,
              toolFailures,
              hasObservedModel,
              turns,
              models: [...intelModels.values()],
              buckets: finalBuckets,
              waste
            };
        cached = {
          revision,
          days: new Map([...perDay].map(([day, values]) => [day, [...values.values()]])),
          messages: verified,
          intel
        };
        dayCache.set(session.id, cached);
      }
    }

    const sessionIntel = cached.intel ?? fallbackIntelFromLegacyV9(session, cached.days);
    sessionIntels.push({
      session,
      provider: sessionProvider,
      role: sessionRole(session),
      slotId: sessionGeminiSlotId(session, sessionProvider),
      intel: sessionIntel
    });

    for (const [date, rows] of cached.days) {
      const totals = days.get(date) ?? new Map<string, UsageModelTokens>();
      mergeModels(totals, rows); days.set(date, totals); mergeModels(models, rows);
    }
    // Grouped by the chat's project now, not when it ran: the cache holds no project, so moving
    // a chat moves its whole history without rereading it.
    if (cached.days.size) {
      const project = projects.get(session.projectId ?? null) ?? new Map<string, UsageModelTokens>();
      for (const rows of cached.days.values()) mergeModels(project, rows);
      projects.set(session.projectId ?? null, project);
    }
    for (const message of cached.messages) {
      const previous = messages.get(message.id);
      // Re-observing the same native ID never adds a send, including copied history.
      // Conflicting proof abstains instead of choosing a model or a week arbitrarily.
      messages.set(message.id, previous === undefined ? message : previous && previous.model === message.model && previous.time === message.time ? previous : null);
    }
  }
  const ids = new Set(sessions.map((session) => session.id));
  signal?.throwIfAborted();
  for (const id of dayCache.keys()) if (!ids.has(id)) { dayCache.delete(id); dirty = true; }
  if (dirty) {
    writeDurableSoon('usage-cache', {
      version: CACHE_VERSION,
      rows: [...dayCache].map(([id, row]) => ({
        id,
        revision: row.revision,
        days: [...row.days],
        messages: row.messages,
        ...(row.intel ? { intel: row.intel } : {})
      }))
    });
  }
  const through = Date.now();
  const earliest = usageWeekStart((new Date(through).getDay() + 1) % 7, through);
  const messageDays = new Map<string, UsageMessageDay>();
  for (const message of messages.values()) {
    if (!message || message.time < earliest || message.time > through) continue;
    const date = usageDateKey(new Date(message.time));
    const day = messageDays.get(date) ?? { date, gpt56: 0, gpt6: 0 };
    day[message.model === 'gpt-6' ? 'gpt6' : 'gpt56']++;
    messageDays.set(date, day);
  }
  // The open Usage page refreshes this every few seconds. A pass that only reused the cache is
  // not news; logging each one buried the real events in Activity under identical lines.
  const elapsed = Math.round(performance.now() - started);
  if (rebuilt > 0 || dirty || elapsed >= SLOW_OVERVIEW_MS) {
    logInfo(`usage overview sessions=${sessions.length} reused=${sessions.length - rebuilt} rebuilt=${rebuilt} elapsed_ms=${elapsed}`);
  }
  await ensureGeminiUsageLoaded();
  signal?.throwIfAborted();
  const now = Date.now();
  const chatgptLimits = limits
    .filter((entry) => now - entry.observedAt <= FRESH_MS && (entry.resetAt === null || entry.resetAt > now))
    .map((entry) => ({ ...entry }));

  const providerReported = reportedProviderLimits(now);

  // Aggregate truthful usage intelligence across all sessions without mixing provider quotas.
  let totalInputTokensEst = 0;
  let totalOutputTokensEst = 0;
  let totalUnbucketedTokensEst = 0;
  let maxContextPeakTokens = 0;
  let totalContextReplayTokensEst = 0;
  let totalAiRequests = 0;
  let totalToolCalls = 0;
  let totalToolFailures = 0;
  let unbucketedSessionsCount = 0;
  let hasBucketedData = false;
  const totalTurns = emptyTurnCounts();
  const wasteDetectors: UsageWasteDetectors = {
    repeatedReads: { count: 0, estimatedChars: 0 },
    redundantStatusPolls: { count: 0 },
    failedRetryLoops: { count: 0 },
    abandonedOrNoProgressTurns: { count: 0 },
    highReplaySessions: { count: 0, totalReplayTokensEst: 0 },
    oversizedToolPayloads: {
      count: 0,
      estimatedTokens: 0,
      byTool: { exec_command: 0, read: 0, agents: 0, other: 0 }
    }
  };
  const slotMap = new Map<string, UsageSlotBreakdown>();
  const providerModelMap = new Map<string, UsageProviderModelBreakdown>();
  const roleMap = new Map<UsageSessionRole, UsageRoleBreakdown>();
  const topSessionCandidates: UsageTopSession[] = [];
  const windows: Record<UsageWindowKey, UsageWindowTotals> = {
    '5h': emptyWindowTotals(),
    '24h': emptyWindowTotals(),
    '7d': emptyWindowTotals(),
    '30d': emptyWindowTotals(),
    all: emptyWindowTotals()
  };
  let sessionsWithoutModelCount = 0;
  let sessionsWithoutSlotCount = 0;
  const observedGeminiSlots = new Set<string>();

  for (const item of sessionIntels) {
    const { session, provider, role, slotId, intel } = item;
    const roleAttributedTokens = intel.inputTokensEst + intel.outputTokensEst;
    const sessionUnbucketedTokens = intel.unbucketedTokensEst ?? 0;
    const localEstimatedTokens = roleAttributedTokens > 0 ? roleAttributedTokens : sessionUnbucketedTokens;
    const sessionAccountingStatus: UsageAccountingStatus = intel.accountingStatus ?? (
      sessionUnbucketedTokens > 0
        ? (intel.buckets.length > 0 ? 'partial_unbucketed' : 'unbucketed')
        : 'bucketed'
    );
    const sessionFailedTurns = intel.turns.failed + intel.turns.stalled + intel.turns.abandoned;

    totalInputTokensEst += intel.inputTokensEst;
    totalOutputTokensEst += intel.outputTokensEst;
    totalUnbucketedTokensEst += sessionUnbucketedTokens;
    if (intel.buckets.length > 0) hasBucketedData = true;
    if (sessionAccountingStatus !== 'bucketed') unbucketedSessionsCount += 1;
    maxContextPeakTokens = Math.max(maxContextPeakTokens, intel.contextPeakTokens);
    totalContextReplayTokensEst += intel.contextReplayTokensEst;
    totalAiRequests += intel.aiRequests;
    totalToolCalls += intel.toolCalls;
    totalToolFailures += intel.toolFailures;

    totalTurns.completed += intel.turns.completed;
    totalTurns.failed += intel.turns.failed;
    totalTurns.stopped += intel.turns.stopped;
    totalTurns.stalled += intel.turns.stalled;
    totalTurns.abandoned += intel.turns.abandoned;

    if (!intel.hasObservedModel) sessionsWithoutModelCount += 1;
    if (provider === 'gemini') {
      if (slotId === null) sessionsWithoutSlotCount += 1;
      else observedGeminiSlots.add(slotId);
    }

    // Waste detectors
    wasteDetectors.repeatedReads.count += intel.waste.repeatedReadsCount;
    wasteDetectors.repeatedReads.estimatedChars += intel.waste.repeatedReadsChars;
    wasteDetectors.redundantStatusPolls.count += intel.waste.redundantStatusPolls;
    wasteDetectors.failedRetryLoops.count += intel.waste.failedRetryLoops;
    wasteDetectors.abandonedOrNoProgressTurns.count += intel.waste.abandonedOrNoProgressTurns;
    wasteDetectors.oversizedToolPayloads.count += intel.waste.oversizedCount;
    wasteDetectors.oversizedToolPayloads.estimatedTokens += intel.waste.oversizedTokens;
    wasteDetectors.oversizedToolPayloads.byTool.exec_command += intel.waste.oversizedExec;
    wasteDetectors.oversizedToolPayloads.byTool.read += intel.waste.oversizedRead;
    wasteDetectors.oversizedToolPayloads.byTool.agents += intel.waste.oversizedAgents;
    wasteDetectors.oversizedToolPayloads.byTool.other += intel.waste.oversizedOther;
    if (
      intel.contextPeakTokens > HIGH_REPLAY_PEAK_THRESHOLD &&
      intel.contextReplayTokensEst > intel.contextPeakTokens * HIGH_REPLAY_RATIO_THRESHOLD
    ) {
      wasteDetectors.highReplaySessions.count += 1;
      wasteDetectors.highReplaySessions.totalReplayTokensEst += intel.contextReplayTokensEst;
    }

    // By slot
    const tier = provider === 'gemini' && slotId
      ? (mainGeminiBrowserOwner.slotTier(slotId) ?? geminiUsageBySlot.get(slotId)?.tier ?? null)
      : null;
    const slotAggKey = JSON.stringify([provider, slotId, tier]);
    const slotRow = slotMap.get(slotAggKey) ?? {
      slotId,
      tier,
      provider,
      sessions: 0,
      aiRequests: 0,
      toolCalls: 0,
      localEstimatedTokens: 0,
      replayTokensEst: 0
    };
    slotRow.sessions += 1;
    slotRow.aiRequests += intel.aiRequests;
    slotRow.toolCalls += intel.toolCalls;
    slotRow.localEstimatedTokens += localEstimatedTokens;
    slotRow.replayTokensEst += intel.contextReplayTokensEst;
    slotMap.set(slotAggKey, slotRow);

    // By provider/model
    for (const modelEntry of intel.models) {
      const modelAggKey = JSON.stringify([provider, modelEntry.model, modelEntry.reasoningEffort]);
      const modelRow = providerModelMap.get(modelAggKey) ?? {
        provider,
        model: modelEntry.model,
        reasoningEffort: modelEntry.reasoningEffort,
        requests: 0,
        toolCalls: 0,
        failedTurns: 0,
        localEstimatedTokens: 0,
        replayTokensEst: 0
      };
      modelRow.requests += modelEntry.requests;
      modelRow.toolCalls += modelEntry.toolCalls;
      modelRow.failedTurns += modelEntry.failedTurns;
      modelRow.localEstimatedTokens += modelEntry.localEstimatedTokens;
      modelRow.replayTokensEst += modelEntry.replayTokensEst;
      providerModelMap.set(modelAggKey, modelRow);
    }

    // By role
    const roleRow = roleMap.get(role) ?? {
      role,
      sessions: 0,
      aiRequests: 0,
      toolCalls: 0,
      localEstimatedTokens: 0,
      replayTokensEst: 0
    };
    roleRow.sessions += 1;
    roleRow.aiRequests += intel.aiRequests;
    roleRow.toolCalls += intel.toolCalls;
    roleRow.localEstimatedTokens += localEstimatedTokens;
    roleRow.replayTokensEst += intel.contextReplayTokensEst;
    roleMap.set(role, roleRow);

    // Top session candidate (opaque sessionId only, never exported to CSV)
    const primaryModel = [...intel.models]
      .filter(entry => entry.model !== 'unknown')
      .sort((a, b) => b.replayTokensEst - a.replayTokensEst || b.toolCalls - a.toolCalls || b.localEstimatedTokens - a.localEstimatedTokens)[0]?.model
      ?? null;
    topSessionCandidates.push({
      sessionId: session.id,
      provider,
      role,
      slotId,
      model: primaryModel,
      aiRequests: intel.aiRequests,
      toolCalls: intel.toolCalls,
      toolFailures: intel.toolFailures,
      contextPeakTokens: intel.contextPeakTokens,
      localEstimatedTokens,
      replayTokensEst: intel.contextReplayTokensEst,
      unbucketedTokensEst: sessionUnbucketedTokens,
      accountingStatus: sessionAccountingStatus
    });

    // Time windows
    windows.all.requests += intel.aiRequests;
    windows.all.toolCalls += intel.toolCalls;
    windows.all.toolFailures += intel.toolFailures;
    windows.all.localEstimatedTokens += localEstimatedTokens;
    windows.all.replayTokensEst += intel.contextReplayTokensEst;
    windows.all.completedTurns += intel.turns.completed;
    windows.all.failedTurns += sessionFailedTurns;

    for (const bucket of intel.buckets) {
      const ts = bucket[0];
      if (ts > now) continue;
      const age = now - ts;
      for (const key of ['5h', '24h', '7d', '30d'] as const) {
        if (age <= WINDOW_DURATIONS_MS[key]) {
          const target = windows[key];
          target.requests += bucket[1];
          target.toolCalls += bucket[2];
          target.toolFailures += bucket[3];
          target.localEstimatedTokens += bucket[4];
          target.replayTokensEst += bucket[5];
          target.completedTurns += bucket[6];
          target.failedTurns += bucket[7];
        }
      }
    }
  }

  const freshGeminiSlotIds = new Set(
    providerReported
      .filter(entry => entry.provider === 'gemini' && entry.freshness === 'fresh' && entry.slotId)
      .map(entry => entry.slotId!)
  );
  const candidateGeminiSlots = new Set<string>(observedGeminiSlots);
  for (const enrolled of mainGeminiBrowserOwner.listSlots(now)) candidateGeminiSlots.add(enrolled.id);
  for (const stored of geminiUsageBySlot.values()) if (stored.slotId) candidateGeminiSlots.add(stored.slotId);
  const slotsWithoutRecentProviderUsage = [...candidateGeminiSlots]
    .filter(slotId => !freshGeminiSlotIds.has(slotId))
    .sort((a, b) => a.localeCompare(b));

  const hasUnbucketedData = totalUnbucketedTokensEst > 0 || unbucketedSessionsCount > 0;
  const overviewAccountingStatus: UsageAccountingStatus = !hasUnbucketedData
    ? 'bucketed'
    : hasBucketedData
      ? 'partial_unbucketed'
      : 'unbucketed';

  const intelligence: UsageIntelligence = {
    providerReported,
    localEstimated: {
      basis: 'local_estimated_replay',
      inputTokensEst: totalInputTokensEst,
      outputTokensEst: totalOutputTokensEst,
      unbucketedTokensEst: totalUnbucketedTokensEst,
      accountingStatus: overviewAccountingStatus,
      contextPeakTokens: maxContextPeakTokens,
      contextReplayTokensEst: totalContextReplayTokensEst,
      aiRequests: totalAiRequests,
      toolCalls: totalToolCalls,
      toolFailures: totalToolFailures,
      turns: totalTurns,
      bySlot: [...slotMap.values()].sort(
        (a, b) => b.replayTokensEst - a.replayTokensEst || b.localEstimatedTokens - a.localEstimatedTokens || b.toolCalls - a.toolCalls
      ),
      byProviderModel: [...providerModelMap.values()].sort(
        (a, b) => b.replayTokensEst - a.replayTokensEst || b.localEstimatedTokens - a.localEstimatedTokens || b.requests - a.requests
      ),
      byRole: [...roleMap.values()].sort(
        (a, b) => b.replayTokensEst - a.replayTokensEst || b.sessions - a.sessions
      ),
      topSessions: topSessionCandidates
        .sort((a, b) => b.replayTokensEst - a.replayTokensEst || b.toolCalls - a.toolCalls || b.localEstimatedTokens - a.localEstimatedTokens || a.sessionId.localeCompare(b.sessionId))
        .slice(0, TOP_SESSIONS_LIMIT),
      windows
    },
    unbucketedTokensEst: totalUnbucketedTokensEst,
    accountingStatus: overviewAccountingStatus,
    wasteDetectors,
    unknown: {
      sessionsWithoutModelCount,
      sessionsWithoutSlotCount,
      slotsWithoutRecentProviderUsage,
      unbucketedSessionsCount
    }
  };

  return {
    contextTokenCap,
    messages: { through, days: [...messageDays.values()].sort((a, b) => a.date.localeCompare(b.date)) },
    limits: [...chatgptLimits, ...reportedGeminiUsageLimits(now)],
    days: [...days].sort(([a], [b]) => a.localeCompare(b)).map(([date, rows]) => ({ date, tokens: [...rows.values()].reduce((sum, row) => sum + row.tokens, 0), models: [...rows.values()] })),
    models: [...models.values()],
    projects: [...projects].map(([projectId, rows]) => ({ projectId, tokens: [...rows.values()].reduce((sum, row) => sum + row.tokens, 0), models: [...rows.values()] })).sort((a, b) => b.tokens - a.tokens),
    tokens: [...models.values()].reduce((sum, row) => sum + row.tokens, 0),
    sessions: sessions.length,
    intelligence
  };
}
