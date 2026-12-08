import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import * as sessionStore from './store.js';
import { readDurable, writeDurableSoon } from '../durable.js';
import { logInfo } from '../logger.js';
import { eventTokens, type SessionEvent } from '../../shared/session.js';
import { normalizeChatProvider } from '../../shared/chat-provider.js';
import { usageDateKey, usageMessageFamily, usageModelKey, usageWeekStart, type ModelUsage, type UsageMessageDay, type UsageModelTokens, type UsageOverview } from '../../shared/usage.js';
import { getChatModels } from '../chat-models.js';
import { isProModel } from '../../shared/chat-models.js';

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
const GEMINI_USAGE_STORE_VERSION = 1;
const MAX_GEMINI_USAGE_SLOTS = 32;
const GEMINI_RESET_PAST_WINDOW_MS = 86_400_000;
const GEMINI_RESET_FUTURE_WINDOW_MS = 14 * 86_400_000;
const GEMINI_OBSERVED_FUTURE_SKEW_MS = 5000;

type GeminiUsageWindowKind = 'five_hour' | 'weekly';
type GeminiUsageTier = 'pro' | 'ultra' | 'education';

interface StoredGeminiUsageWindow {
  kind: GeminiUsageWindowKind;
  usedPercent: number;
  resetAt: number | null;
  resetLabel: string | null;
  observedAt?: number;
}

interface StoredGeminiUsageSlot {
  slotKey: string;
  slotId: string | null;
  accountLabel: string | null;
  tier: GeminiUsageTier | null;
  observedAt: number;
  windows: StoredGeminiUsageWindow[];
}

interface PendingGeminiUsageRefresh {
  nonce: string;
  slotId: string | null;
  expiresAt: number;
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
  observedAt: z.number().finite().positive(),
  windows: z.array(persistedGeminiWindowSchema).min(1).max(4)
});

const geminiUsageStoreSchema = z.object({
  version: z.literal(GEMINI_USAGE_STORE_VERSION),
  slots: z.array(persistedGeminiSlotSchema).max(MAX_GEMINI_USAGE_SLOTS)
});

const geminiUsageBySlot = new Map<string, StoredGeminiUsageSlot>();
let geminiUsageLoaded = false;
let geminiUsageLoadFlight: Promise<void> | null = null;
const geminiUsageRequests: PendingGeminiUsageRefresh[] = [];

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
  if (value < now - GEMINI_RESET_PAST_WINDOW_MS || value > now + GEMINI_RESET_FUTURE_WINDOW_MS) return null;
  return value;
}

function normalizeGeminiResetLabel(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 120) : null;
}

function isGeminiWindowActive(window: StoredGeminiUsageWindow, slotObservedAt: number, now: number): boolean {
  const windowObservedAt = window.observedAt ?? slotObservedAt;
  if (window.resetAt !== null && window.resetAt <= now) return false;
  if (now - windowObservedAt > GEMINI_USAGE_STALE_MS) return false;
  return true;
}

function projectGeminiSlot(slot: StoredGeminiUsageSlot, now = Date.now()): ModelUsage[] {
  const model = `Gemini${slot.tier ? ` ${slot.tier.toUpperCase()}` : ''}${slot.accountLabel ? ` (${slot.accountLabel})` : ''}`;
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
      tier: slot.tier as ModelUsage['tier'],
      observedAt: window.observedAt ?? slot.observedAt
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
          const existing = geminiUsageBySlot.get(slot.slotKey);
          if (!existing || slot.observedAt > existing.observedAt) {
            geminiUsageBySlot.set(slot.slotKey, {
              ...slot,
              windows: slot.windows.map(window => ({ ...window }))
            });
          } else {
            const byKind = new Map<GeminiUsageWindowKind, StoredGeminiUsageWindow>();
            for (const savedWindow of slot.windows) {
              const savedObs = savedWindow.observedAt ?? slot.observedAt;
              if (isGeminiWindowActive(savedWindow, slot.observedAt, now)) {
                byKind.set(savedWindow.kind, { ...savedWindow, observedAt: savedObs });
              }
            }
            for (const curWindow of existing.windows) {
              byKind.set(curWindow.kind, { ...curWindow, observedAt: curWindow.observedAt ?? existing.observedAt });
            }
            const merged = (['five_hour', 'weekly'] as const)
              .map(kind => byKind.get(kind))
              .filter((entry): entry is StoredGeminiUsageWindow => entry !== undefined);
            if (merged.length > 0) {
              geminiUsageBySlot.set(slot.slotKey, { ...existing, windows: merged });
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
  const metaTier: GeminiUsageTier | null =
    meta?.tier === 'pro' || meta?.tier === 'ultra' || meta?.tier === 'education' ? meta.tier : null;
  const tier: GeminiUsageTier | null = parsed.tier ?? metaTier;
  const nonce = typeof meta?.nonce === 'string' && meta.nonce.trim() ? meta.nonce.trim().slice(0, 128) : null;

  const existing = geminiUsageBySlot.get(slotKey);
  const byKind = new Map<GeminiUsageWindowKind, StoredGeminiUsageWindow>();
  // Preserve an unexpired, non-stale sibling window (five_hour or weekly) for the same slot
  // when a partial /usage scrape reports only one window kind.
  if (existing) {
    for (const prevWindow of existing.windows) {
      const prevObservedAt = prevWindow.observedAt ?? existing.observedAt;
      if (isGeminiWindowActive(prevWindow, existing.observedAt, now)) {
        byKind.set(prevWindow.kind, { ...prevWindow, observedAt: prevObservedAt });
      }
    }
  }
  for (const window of parsed.windows) {
    byKind.set(window.kind, {
      kind: window.kind,
      usedPercent: window.usedPercent,
      resetAt: normalizeGeminiResetAt(window.resetAt, now),
      resetLabel: normalizeGeminiResetLabel(window.resetLabel),
      observedAt
    });
  }
  const windows = (['five_hour', 'weekly'] as const)
    .map(kind => byKind.get(kind))
    .filter((entry): entry is StoredGeminiUsageWindow => entry !== undefined);
  if (!windows.length) throw new Error('invalid_gemini_usage_windows');

  let record: StoredGeminiUsageSlot;
  if (existing && observedAt < existing.observedAt) {
    record = existing;
  } else {
    record = {
      slotKey,
      slotId,
      accountLabel: accountLabel ?? existing?.accountLabel ?? null,
      tier: tier ?? existing?.tier ?? null,
      observedAt,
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
  for (let index = geminiUsageRequests.length - 1; index >= 0; index--) {
    const request = geminiUsageRequests[index]!;
    const matches =
      (nonce !== null && request.nonce === nonce && (request.slotId === null || slotId === null || request.slotId === slotId)) ||
      request.slotId === null ||
      (slotId !== null && request.slotId === slotId);
    if (matches) {
      clearTimeout(request.timer);
      geminiUsageRequests.splice(index, 1);
      request.resolve(true);
    }
  }

  return projectGeminiSlot(record, now);
}

/** Durable Gemini `/usage` 5-hour and weekly quota readings across paired slots (excluding expired/stale). */
export function reportedGeminiUsageLimits(now = Date.now()): ModelUsage[] {
  const slots = [...geminiUsageBySlot.values()].sort((a, b) => b.observedAt - a.observedAt);
  return slots.flatMap(slot => projectGeminiSlot(slot, now));
}

/** Lightweight O(1) current ChatGPT + Gemini quota limits with zero session disk or JSONL scans. */
export async function currentUsageLimits(now = Date.now()): Promise<ModelUsage[]> {
  await ensureGeminiUsageLoaded();
  const chatgptLimits = limits
    .filter((entry) => now - entry.observedAt <= FRESH_MS && (entry.resetAt === null || entry.resetAt > now))
    .map((entry) => ({ ...entry }));
  return [...chatgptLimits, ...reportedGeminiUsageLimits(now)];
}

export function pendingGeminiUsageRequest(
  slotId?: string | null
): { nonce: string; slotId: string | null; expiresAt: number } | null {
  pruneExpiredGeminiUsageRequests();
  const normalized = normalizeGeminiSlotId(slotId);
  if (normalized !== null) {
    const exact = geminiUsageRequests.find(request => request.slotId === normalized);
    if (exact) return { nonce: exact.nonce, slotId: exact.slotId, expiresAt: exact.expiresAt };
    const wildcard = geminiUsageRequests.find(request => request.slotId === null);
    return wildcard ? { nonce: wildcard.nonce, slotId: wildcard.slotId, expiresAt: wildcard.expiresAt } : null;
  }
  const first = geminiUsageRequests[0];
  return first ? { nonce: first.nonce, slotId: first.slotId, expiresAt: first.expiresAt } : null;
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
    expiresAt,
    promise,
    resolve: resolvePromise,
    timer: setTimeout(() => {
      const idx = geminiUsageRequests.indexOf(request);
      if (idx >= 0) geminiUsageRequests.splice(idx, 1);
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
  geminiUsageLoaded = false;
  geminiUsageLoadFlight = null;
  for (const request of geminiUsageRequests.splice(0)) {
    clearTimeout(request.timer);
    request.resolve(false);
  }
}
// One derived cache owns token totals and verified sends. Display preferences project
// this baseline; only changed canonical session revisions reread transcripts.
const CACHE_VERSION = 9;
const SLOW_OVERVIEW_MS = 250;
const modelTokens = z.object({ model: z.string().min(1).max(100), reasoningEffort: z.string().max(100).nullable(), assumed: z.boolean(), tokens: z.number().finite().nonnegative() });
const verifiedMessage = z.object({ id: z.string().min(1).max(512), time: z.number().finite().positive().max(8.64e15), model: z.enum(['gpt-5.6', 'gpt-6']) });
type VerifiedMessage = z.infer<typeof verifiedMessage>;
const cacheRow = z.object({ id: z.string().max(64), revision: z.string().max(200), days: z.array(z.tuple([z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.array(modelTokens)])).max(36600), messages: z.array(verifiedMessage).max(100000) });
const cacheSchema = z.object({ version: z.literal(CACHE_VERSION), rows: z.array(cacheRow).max(100000) });
const dayCache = new Map<string, { revision: string; days: Map<string, UsageModelTokens[]>; messages: VerifiedMessage[] }>();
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
async function computeOverview(signal?: AbortSignal): Promise<UsageOverview> {
  signal?.throwIfAborted();
  const started = performance.now();
  // One observed Pro choice raises the comparison ceiling for the whole account,
  // including ordinary models. Read existing catalog evidence without discovery.
  const contextTokenCap = getChatModels().models.some(model => isProModel(model.id) || model.efforts.includes('pro')) ? 400_000 : 256_000;
  let rebuilt = 0;
  if (!cacheLoaded) {
    const saved = cacheSchema.safeParse(await readDurable('usage-cache'));
    if (saved.success) for (const row of saved.data.rows) dayCache.set(row.id, { revision: row.revision, days: new Map(row.days), messages: row.messages });
    cacheLoaded = true;
  }
  const sessions = await sessionStore.listUsageSessions();
  let dirty = false;
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const days = new Map<string, Map<string, UsageModelTokens>>();
  const models = new Map<string, UsageModelTokens>();
  const projects = new Map<string | null, Map<string, UsageModelTokens>>();
  const messages = new Map<string, VerifiedMessage | null>();
  for (const session of sessions) {
    signal?.throwIfAborted();
    const sessionProvider = normalizeChatProvider(session.provider);
    const fallbackAttribution: Attribution =
      sessionProvider === 'gemini'
        ? { model: session.selectedModel?.model || 'gemini', reasoningEffort: session.selectedModel?.reasoningEffort ?? null, assumed: true }
        : sessionProvider === 'agy'
          ? { model: session.selectedModel?.model || 'agy', reasoningEffort: session.selectedModel?.reasoningEffort ?? null, assumed: true }
          : LEGACY;
    const revision = `${contextTokenCap}:${timezone}:${sessionProvider}:${session.selectedModel?.model ?? ''}:${session.updatedAt}:${session.events}:${session.estimatedTokens}`.slice(0, 200);
    let cached = dayCache.get(session.id);
    if (cached?.revision !== revision) {
      if (session.toolCalls === 0 && (session.userMessages === 0 || (sessionProvider !== 'chatgpt' && (session.chatIds?.length ?? 0) <= 1))) {
        rebuilt++;
        dirty = true;
        cached = { revision, days: new Map(), messages: [] };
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
        const finishSegment = () => {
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
          if (event.kind === 'session_start') { finishSegment(); conversation = event.conversationId; }
          if (event.kind === 'tool_call') {
            if (countedCalls.has(event.call.callId)) continue;
            countedCalls.add(event.call.callId);
            if (!event.call.conversationId || (conversation && conversation !== event.call.conversationId)) finishSegment();
            conversation = event.call.conversationId;
          }
          // Recorded selection belongs to this frontend history, never a mutable
          // global picker or a worker's requested-but-unconfirmed spawn setting.
          if (event.kind === 'user_message' && !event.messageId?.startsWith('input:')) selected = fallbackAttribution;
          if (event.kind !== 'user_message' || !event.messageId?.startsWith('input:')) selected = attribution(event, selected);
          context += eventTokens(event);
          if (event.kind !== 'tool_call') continue;
          const day = usageDateKey(new Date(event.time));
          calls.push({ day, attribution: attribution(event.call, selected) });
          if (!conversation) finishSegment();
        }
        finishSegment();
        dirty = true;
        cached = { revision, days: new Map([...perDay].map(([day, values]) => [day, [...values.values()]])), messages: verified }; dayCache.set(session.id, cached);
      }
    }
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
  if (dirty) writeDurableSoon('usage-cache', { version: CACHE_VERSION, rows: [...dayCache].map(([id, row]) => ({ id, revision: row.revision, days: [...row.days], messages: row.messages })) });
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
  return {
    contextTokenCap,
    messages: { through, days: [...messageDays.values()].sort((a, b) => a.date.localeCompare(b.date)) },
    limits: [...chatgptLimits, ...reportedGeminiUsageLimits(now)],
    days: [...days].sort(([a], [b]) => a.localeCompare(b)).map(([date, rows]) => ({ date, tokens: [...rows.values()].reduce((sum, row) => sum + row.tokens, 0), models: [...rows.values()] })),
    models: [...models.values()],
    projects: [...projects].map(([projectId, rows]) => ({ projectId, tokens: [...rows.values()].reduce((sum, row) => sum + row.tokens, 0), models: [...rows.values()] })).sort((a, b) => b.tokens - a.tokens),
    tokens: [...models.values()].reduce((sum, row) => sum + row.tokens, 0), sessions: sessions.length
  };
}
