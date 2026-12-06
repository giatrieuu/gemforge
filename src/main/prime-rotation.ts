/**
 * Tri-Provider Rotating Prime selector & exhaustion ledger (`Gemini Web` ↔ `AGY CLI` ↔ `ChatGPT Web`).
 *
 * Pure quota-aware target selection + bounded 30-minute exhaustion TTLs:
 * - Preserves `AGENTS.md §4`: automatic Gemini failover never crosses Pro ↔ Ultra account tiers
 *   silently (that stays an explicit manual click in `Rotate Prime`).
 * - Exploits AGY CLI's two independent quota pools (`gemini` vs `claude`) reported by `agy usage`,
 *   rotating across pools before leaving AGY and always picking a model + effort pair that passes
 *   `verifyAgyModelPreset` (`high` / `xhigh` floor, exact suffix match).
 * - Actual session rebind, local-history brief synthesis (`synthesizeLocalHistoryBrief`), swarm
 *   prime transfer, and browser/CLI dispatch stay owned by `bridge.ts` + `continuation.ts` +
 *   `agy-session-runner.ts` — one owner per invariant.
 */

import {
  agyModelQuotaPool,
  agyModelRequiredEffort,
  isAgyModelEligible,
  normalizeAgyEffort,
  type AgyEffort,
  type AgyModelOption,
  type AgyQuotaPool,
  type AgyStatusView,
  type AgyUsageWindow
} from '../shared/agy.js';
import {
  normalizePrimeRotationOrder,
  providerDisplayName,
  type ChatProvider
} from '../shared/chat-provider.js';
import type { GeminiAccountTier } from '../shared/gemini-account-routing.js';
import type { GeminiSlotInfo } from './gemini-main-browser-owner.js';

export const PRIME_EXHAUSTION_TTL_MS = 30 * 60_000;

export interface RotationCandidateTarget {
  provider: ChatProvider;
  /** Valid paired Gemini slot id when `provider === 'gemini'`. */
  geminiSlotId?: string | null;
  /** Canonical AGY model id when `provider === 'agy'`. */
  model?: string | null;
  /** Matching AGY reasoning effort (`high` or `xhigh`) when `provider === 'agy'`. */
  reasoningEffort?: AgyEffort | null;
  /** AGY quota pool when `provider === 'agy'`. */
  agyPool?: AgyQuotaPool;
  /** Human-readable reason for Activity log / timeline note. */
  reason: string;
}

export interface SelectNextPrimeInput {
  sourceProvider: ChatProvider;
  sourceGeminiSlotId?: string | null;
  sourceGeminiTier?: GeminiAccountTier | null;
  sourceAgyModel?: string | null;
  /** Priority order configured in `ui.primeRotationOrder`. */
  order: readonly ChatProvider[];
  /** Currently exhausted target keys (from `exhaustedPrimeKeys()`). */
  exhaustedKeys: Iterable<string>;
  /** Verified paired Gemini account slots. */
  geminiSlots: ReadonlyArray<Pick<GeminiSlotInfo, 'id' | 'tier' | 'valid'> & { active?: boolean }>;
  /** Latest known AGY status projection (null if never probed). */
  agyStatus: Pick<AgyStatusView, 'enabled' | 'state' | 'authenticated' | 'models' | 'usage' | 'configuredModel' | 'configuredEffort'> | null;
  /** True when the ChatGPT companion/connector is ready for a replacement chat. */
  chatgptReady: boolean;
  /** True when the session may legally switch across distinct providers (`ui.primeRotationAutopilot`). */
  allowCrossProvider: boolean;
  /** True when Gemini same-tier account failover is enabled (`ui.geminiQuotaAutopilot || ui.primeRotationAutopilot`). */
  allowGeminiSameTier: boolean;
}

const MAX_AUTOPILOT_HANDLED = 512;
const exhaustedUntil = new Map<string, number>();
const autopilotHandledConversations = new Set<string>();

export function geminiSlotExhaustionKey(slotId: string): string {
  return `gemini:${slotId}`;
}

export function agyPoolExhaustionKey(pool: AgyQuotaPool): string {
  return `agy:${pool}`;
}

export const CHATGPT_EXHAUSTION_KEY = 'chatgpt';

export function pruneExhaustedPrimeKeys(now = Date.now()): void {
  for (const [key, until] of exhaustedUntil) {
    if (until <= now) exhaustedUntil.delete(key);
  }
}

export function markPrimeTargetExhausted(key: string, now = Date.now(), ttlMs = PRIME_EXHAUSTION_TTL_MS): void {
  pruneExhaustedPrimeKeys(now);
  exhaustedUntil.set(key, now + Math.max(1_000, ttlMs));
}

export function clearPrimeTargetExhaustion(key: string): void {
  exhaustedUntil.delete(key);
}

export function exhaustedPrimeKeys(now = Date.now()): string[] {
  pruneExhaustedPrimeKeys(now);
  return [...exhaustedUntil.keys()];
}

export function claimAutopilotOnce(conversationId: string): boolean {
  if (!conversationId || autopilotHandledConversations.has(conversationId)) return false;
  autopilotHandledConversations.add(conversationId);
  while (autopilotHandledConversations.size > MAX_AUTOPILOT_HANDLED) {
    const oldest = autopilotHandledConversations.values().next().value;
    if (oldest === undefined) break;
    autopilotHandledConversations.delete(oldest);
  }
  return true;
}

export function resetPrimeRotationForTests(): void {
  exhaustedUntil.clear();
  autopilotHandledConversations.clear();
}

/**
 * Lowest remaining percentage observed for an AGY quota pool (`gemini` or `claude`) across its
 * reported windows (5-hour and weekly), or `null` when `agy usage` data is absent.
 */
export function agyPoolMinRemainingPct(usage: readonly AgyUsageWindow[], pool: AgyQuotaPool): number | null {
  const rows = usage.filter(row => row.pool === pool);
  if (rows.length === 0) return null;
  return Math.min(...rows.map(row => row.remainingPct));
}

const PREFERRED_AGY_MODELS: Record<AgyQuotaPool, readonly string[]> = {
  claude: ['claude-opus-5-5-high', 'claude-sonnet-5-5-high'],
  gemini: ['gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-carbon-high', 'gemini-4-hydrogen-high']
};

/**
 * Picks an eligible (`high` / `xhigh`) AGY model inside `pool` and returns an effort guaranteed
 * to satisfy `verifyAgyModelPreset` (never mismatched suffix).
 */
export function chooseAgyModelForPool(
  models: readonly AgyModelOption[],
  pool: AgyQuotaPool,
  configuredModel: string | null,
  configuredEffort: AgyEffort
): { model: string | null; effort: AgyEffort } | null {
  const eligible = models.filter(isAgyModelEligible);
  const inPool = eligible.filter(entry => agyModelQuotaPool(entry.id) === pool);

  // If the configured model already sits in this pool and is eligible, honor it first.
  if (configuredModel) {
    const matched = inPool.find(entry => entry.id === configuredModel || entry.label === configuredModel);
    if (matched) {
      const pinned = agyModelRequiredEffort(matched.id);
      const effort: AgyEffort = pinned === 'xhigh' ? 'xhigh' : pinned === 'high' ? 'high' : normalizeAgyEffort(configuredEffort);
      return { model: matched.id, effort };
    }
  }

  for (const preferred of PREFERRED_AGY_MODELS[pool]) {
    const found = inPool.find(entry => entry.id === preferred);
    if (found) {
      const pinned = agyModelRequiredEffort(found.id);
      const effort: AgyEffort = pinned === 'xhigh' ? 'xhigh' : pinned === 'high' ? 'high' : normalizeAgyEffort(configuredEffort);
      return { model: found.id, effort };
    }
  }

  const first = inPool[0];
  if (!first) return null;
  const pinned = agyModelRequiredEffort(first.id);
  const effort: AgyEffort = pinned === 'xhigh' ? 'xhigh' : pinned === 'high' ? 'high' : normalizeAgyEffort(configuredEffort);
  return { model: first.id, effort };
}

function selectAgyCandidate(
  agy: NonNullable<SelectNextPrimeInput['agyStatus']>,
  exhausted: ReadonlySet<string>,
  preferredOrder: readonly AgyQuotaPool[]
): RotationCandidateTarget | null {
  if (!agy.enabled || agy.state !== 'ready' || agy.authenticated !== true) return null;

  const scored = preferredOrder
    .filter(pool => !exhausted.has(agyPoolExhaustionKey(pool)))
    .map(pool => {
      const minPct = agyPoolMinRemainingPct(agy.usage, pool);
      const choice = chooseAgyModelForPool(agy.models, pool, agy.configuredModel, agy.configuredEffort);
      return { pool, minPct, choice };
    })
    .filter(item => item.choice !== null && (item.minPct === null || item.minPct > 0));

  if (scored.length === 0) {
    // Catalog empty (e.g. mocked CLI without models list): fall back only if not both pools exhausted.
    const openPool = preferredOrder.find(pool => !exhausted.has(agyPoolExhaustionKey(pool)));
    if (agy.models.length === 0 && openPool) {
      return {
        provider: 'agy',
        model: agy.configuredModel,
        reasoningEffort: normalizeAgyEffort(agy.configuredEffort),
        agyPool: openPool,
        reason: `AGY (${openPool} pool)`
      };
    }
    return null;
  }

  // Prefer the unexhausted pool with higher remaining headroom when usage telemetry is available.
  scored.sort((a, b) => {
    if (a.minPct !== null && b.minPct !== null && a.minPct !== b.minPct) return b.minPct - a.minPct;
    return preferredOrder.indexOf(a.pool) - preferredOrder.indexOf(b.pool);
  });

  const best = scored[0]!;
  const pctLabel = best.minPct !== null ? `, ${best.minPct}% remaining` : '';
  return {
    provider: 'agy',
    model: best.choice!.model,
    reasoningEffort: best.choice!.effort,
    agyPool: best.pool,
    reason: `AGY ${best.choice!.model ?? 'default'} (${best.pool} pool${pctLabel})`
  };
}

/**
 * Pure deterministic selector for the next healthy Prime target after a quota hit.
 *
 * Resolution order:
 * 1. If source is `'gemini'` and `allowGeminiSameTier`: another unexhausted valid slot of the
 *    SAME tier (active slot first; never crosses Pro ↔ Ultra automatically).
 * 2. If `!allowCrossProvider`: return `null`.
 * 3. If source is `'agy'`: try the OTHER AGY quota pool (`gemini` ↔ `claude`) first if healthy.
 * 4. Walk normalized `order` (`primeRotationOrder`) and return the first ready unexhausted target.
 */
export function selectNextPrimeTarget(input: SelectNextPrimeInput): RotationCandidateTarget | null {
  const exhausted = new Set(input.exhaustedKeys);
  if (input.sourceProvider === 'gemini' && input.sourceGeminiSlotId) {
    exhausted.add(geminiSlotExhaustionKey(input.sourceGeminiSlotId));
  } else if (input.sourceProvider === 'agy') {
    exhausted.add(agyPoolExhaustionKey(agyModelQuotaPool(input.sourceAgyModel ?? input.agyStatus?.configuredModel)));
  } else if (input.sourceProvider === 'chatgpt') {
    exhausted.add(CHATGPT_EXHAUSTION_KEY);
  }

  // 1. Same-tier Gemini backup slot always goes first when Gemini hits quota.
  if (input.sourceProvider === 'gemini' && input.allowGeminiSameTier && input.sourceGeminiTier) {
    const sameTier = input.geminiSlots.filter(
      slot => slot.valid && slot.tier === input.sourceGeminiTier && !exhausted.has(geminiSlotExhaustionKey(slot.id))
    );
    const chosen = sameTier.find(slot => slot.active) ?? sameTier[0];
    if (chosen) {
      return {
        provider: 'gemini',
        geminiSlotId: chosen.id,
        reason: `Gemini backup slot ${chosen.id} (${chosen.tier})`
      };
    }
  }

  if (!input.allowCrossProvider) return null;

  // 2. Inside AGY, check the independent sibling pool (Gemini <-> Claude) before changing surface.
  if (input.sourceProvider === 'agy' && input.agyStatus) {
    const srcPool = agyModelQuotaPool(input.sourceAgyModel ?? input.agyStatus.configuredModel);
    const otherPool: AgyQuotaPool = srcPool === 'claude' ? 'gemini' : 'claude';
    const sibling = selectAgyCandidate(input.agyStatus, exhausted, [otherPool]);
    if (sibling) return sibling;
  }

  // 3. Walk the user's configured provider rotation order.
  const order = normalizePrimeRotationOrder(input.order);
  for (const provider of order) {
    if (provider === 'gemini') {
      // Step 1 already handled same-tier Gemini failover when `sourceGeminiTier` was proven;
      // never guess or cross Pro <-> Ultra silently when the source itself was Gemini.
      if (input.sourceProvider === 'gemini') continue;
      const eligible = input.geminiSlots.filter(slot =>
        slot.valid && !exhausted.has(geminiSlotExhaustionKey(slot.id))
      );
      const chosen = eligible.find(slot => slot.active) ?? eligible[0];
      if (chosen) {
        return {
          provider: 'gemini',
          geminiSlotId: chosen.id,
          reason: `Gemini Web slot ${chosen.id} (${chosen.tier})`
        };
      }
      continue;
    }

    if (provider === 'agy' && input.agyStatus) {
      const pools: AgyQuotaPool[] = input.sourceProvider === 'gemini'
        ? ['claude', 'gemini']
        : ['gemini', 'claude'];
      const candidate = selectAgyCandidate(input.agyStatus, exhausted, pools);
      if (candidate) return candidate;
      continue;
    }

    if (provider === 'chatgpt') {
      if (input.chatgptReady && !exhausted.has(CHATGPT_EXHAUSTION_KEY)) {
        return {
          provider: 'chatgpt',
          reason: 'ChatGPT Web'
        };
      }
    }
  }

  return null;
}

/** Wraps a persisted local-history handoff brief for seamless continuation inside AGY CLI. */
export function buildAgyResumePrompt(handoffSummary: string, fromProvider: ChatProvider, reason: 'manual' | 'quota_failover' | 'auto_compaction'): string {
  const origin = providerDisplayName(fromProvider);
  const trigger = reason === 'quota_failover'
    ? 'after the previous Prime reached its usage limit'
    : reason === 'auto_compaction'
      ? 'after automatic context compaction'
      : 'via manual Prime rotation';
  return [
    `[GemForge Prime Rotation Handoff — continuing from ${origin} ${trigger}]`,
    'Review the verified local session brief below carefully. Preserve the existing project, plan, completed edits, and any active browser sub-agent workers without redoing finished work.',
    '',
    handoffSummary.trim(),
    '',
    'Acknowledge briefly where the session stands (2–4 bullets) and continue directly with the next incomplete step (or confirm if awaiting user direction).'
  ].join('\n');
}
