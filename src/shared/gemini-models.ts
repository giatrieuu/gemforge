/**
 * Shared Gemini dynamic model catalog, smart role aliases ('gemini-flagship',
 * 'gemini-fast'), successor mapping, and DOM override rule types.
 *
 * Tier isolation invariant: Pro ('pro') and Ultra ('ultra') models are never
 * silently mixed during alias resolution or successor substitution.
 */
import {
  GEMINI_APPROVED_MODELS,
  type GeminiAccountTier,
  type GeminiApprovedModel
} from './gemini-account-routing.js';
import {
  approvedGeminiNativeIdentity,
  parseGeminiNativeModelLabel,
  type GeminiNativeIdentity
} from './gemini-model-lifecycle.js';
import type { ReasoningEffort } from './session.js';

export const GEMINI_MODEL_ALIASES = ['gemini-flagship', 'gemini-fast'] as const;
export type GeminiModelAlias = (typeof GEMINI_MODEL_ALIASES)[number];

export const GEMINI_LEGACY_MODEL_IDS = ['neon', 'hydrogen', 'argon', 'carbon'] as const;
export type GeminiLegacyModelId = (typeof GEMINI_LEGACY_MODEL_IDS)[number];

export const GEMINI_REASONING_EFFORTS = ['low', 'medium', 'high'] as const;
export type GeminiReasoningEffort = (typeof GEMINI_REASONING_EFFORTS)[number];

export type GeminiCatalogModelStatus = 'available' | 'disabled' | 'retired';

export interface GeminiSlotModelObservation {
  status: GeminiCatalogModelStatus;
  modeId: string | null;
  observedAt: number;
  /** Account-specific picker metadata; old snapshots remain readable. */
  supportsThinking?: boolean;
  efforts?: ReasoningEffort[];
}

export interface GeminiCatalogModelOption {
  /** Stable catalog model ID (e.g. 'neon', 'carbon', 'pro-g5-oxygen', 'pro-ng-oxygen'). */
  id: string;
  /** Sanitized native candidate identity (e.g. 'g4-neon', 'g5-oxygen', 'ng-oxygen'). */
  candidateId: string;
  /** Native DOM data-mode-id from most recent live observation, or null when unverified. */
  modeId: string | null;
  /** Human-readable display label (e.g. '4 Neon', '5 Oxygen', 'Oxygen'). */
  label: string;
  /** Parsed generation number (2..99) or null for generation-less native labels. */
  generation: number | null;
  /** Canonical native model name without generation or New/Mới badge. */
  nativeName: string;
  /** Account tier strictly owning this model ('pro' | 'ultra'). */
  accountTier: GeminiAccountTier;
  /** Whether native Thinking effort levels ('low' | 'medium' | 'high') are supported. */
  supportsThinking: boolean;
  /** Supported reasoning efforts for this model. */
  efforts: ReasoningEffort[];
  /** Aggregate availability across paired slots on this tier. */
  status: GeminiCatalogModelStatus;
  /** True only for cold-start baseline entries before live slot discovery. */
  seeded?: boolean;
  /** Timestamp of latest live observation, or null when only cold-start seeded. */
  observedAt: number | null;
  /** Per-slot observations so refreshing one slot never wipes or retires other slots. */
  slots?: Record<string, GeminiSlotModelObservation>;
}

export interface GeminiModelCatalog {
  state: 'unknown' | 'pending' | 'ready' | 'unavailable';
  requestedAt: number | null;
  observedAt: number | null;
  requestedSlotId?: string | null;
  models: GeminiCatalogModelOption[];
  /** Discovery progress hint; never authorizes Send or model substitution. */
  waiting?: string;
  error?: string;
}

/** Picker evidence belongs to one slot. It is not evidence of provider capacity.
 * Until measured or explicitly documented for this account, provider limits stay null. */
export function geminiSlotCapabilities(catalog: GeminiModelCatalog, slotId: string | null, tier: GeminiAccountTier | null) {
  const models = slotId && tier ? catalog.models.flatMap(model => {
    const observation = model.accountTier === tier ? model.slots?.[slotId] : undefined;
    return observation ? [{
      id: model.id, status: observation.status, modeId: observation.modeId,
      observedAt: observation.observedAt, supportsThinking: observation.supportsThinking ?? null,
      efforts: observation.efforts ? [...observation.efforts] : null
    }] : [];
  }) : [];
  return {
    slotId, tier, models, observedAt: models.length ? Math.max(...models.map(model => model.observedAt)) : null,
    contextWindowTokens: null, maxOutputTokens: null, composerLimitChars: null, uploadLimitBytes: null, quota: null
  };
}

export type GeminiSuccessorMap = Record<string, string>;

export interface GeminiDomRules {
  version: 1;
  /** CSS selectors for the Gemini native mode picker button or host. */
  modePicker: string[];
  /** CSS selectors for the open Gemini native mode menu. */
  modeMenu: string[];
  /** CSS selectors for mode radio items inside the mode menu. */
  modeOption: string[];
  /** CSS selectors for the Thinking level trigger inside the mode menu. */
  thinkingTrigger: string[];
  /** CSS selectors for the 'Chat' / 'Cuộc trò chuyện' composer mode pill. */
  chatModePill: string[];
  /** CSS selectors for the 'Tasks' / 'Nhiệm vụ' composer mode pill. */
  taskModePill: string[];
  /** Localized labels matching the Chat mode pill. */
  chatModeLabels: string[];
  /** Localized labels matching the Task mode pill. */
  taskModeLabels: string[];
  /** CSS selectors for Gemini native Task cards/containers. */
  taskContainer: string[];
  /** CSS selectors indicating a Gemini Task or turn is actively running. */
  taskBusyIndicator: string[];
  /** CSS selectors for extracting the final body text of a Gemini Task. */
  taskResultBody: string[];
  /** Provider phrases indicating Gemini account quota exhaustion (EN/VI). */
  quotaErrorPhrases: string[];
  /** Exact provider assistant error responses indicating an unfulfilled turn (EN/VI). */
  unfulfilledErrorPhrases: string[];
}

export interface ResolveGeminiModelOptions {
  successorMap?: GeminiSuccessorMap | null;
  availableTiers?: Iterable<GeminiAccountTier> | ReadonlySet<GeminiAccountTier> | null;
  activeTier?: GeminiAccountTier | null;
  slotId?: string | null;
}

export interface ResolvedGeminiModel {
  id: string;
  requested: string;
  candidateId: string;
  modeId: string | null;
  label: string;
  generation: number | null;
  nativeName: string;
  accountTier: GeminiAccountTier;
  supportsThinking: boolean;
  efforts: ReasoningEffort[];
  via: 'exact' | 'alias' | 'successor' | 'label';
}

const VALID_MODEL_ID = /^[a-z0-9][a-z0-9._:-]{0,79}$/;
const MAX_SUCCESSOR_ENTRIES = 32;
const MAX_SUCCESSOR_HOPS = 4;

export function isGeminiModelAlias(value: unknown): value is GeminiModelAlias {
  return value === 'gemini-flagship' || value === 'gemini-fast';
}

export function isGeminiLegacyModelId(value: unknown): value is GeminiLegacyModelId {
  return value === 'neon' || value === 'hydrogen' || value === 'argon' || value === 'carbon';
}

/** Seeded baseline catalog derived from `GEMINI_APPROVED_MODELS` before live discovery. */
export function defaultGeminiCatalogModels(): GeminiCatalogModelOption[] {
  return (Object.keys(GEMINI_APPROVED_MODELS) as GeminiApprovedModel[]).map(id => {
    const entry = GEMINI_APPROVED_MODELS[id];
    return {
      id,
      candidateId: approvedGeminiNativeIdentity(id),
      modeId: id === 'argon' ? 'argon' : null,
      label: `${entry.generation} ${entry.nativeName}`,
      generation: entry.generation,
      nativeName: entry.nativeName,
      accountTier: entry.account,
      supportsThinking: true,
      efforts: [...GEMINI_REASONING_EFFORTS],
      status: entry.historical ? 'retired' : 'available',
      seeded: true,
      observedAt: null,
      slots: {}
    };
  });
}

/** Canonical catalog ID for a discovered `(accountTier, identity)` pair. */
export function geminiCatalogIdForIdentity(
  accountTier: GeminiAccountTier,
  identity: GeminiNativeIdentity
): string {
  if (accountTier === 'pro') {
    if (identity.candidateId === 'g4-neon') return 'neon';
    if (identity.candidateId === 'g4-hydrogen') return 'hydrogen';
    if (identity.candidateId === 'g4-argon') return 'argon';
  } else if (accountTier === 'ultra') {
    if (identity.candidateId === 'g4-carbon') return 'carbon';
  }
  return `${accountTier}-${identity.candidateId}`;
}

/**
 * Sanitize user-configured model successor mappings: lowercase valid IDs,
 * strip prototype keys/invalid tokens/self-loops, and drop cycle-closing edges.
 */
export function normalizeGeminiSuccessorMap(input: unknown): GeminiSuccessorMap {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out: GeminiSuccessorMap = {};
  let count = 0;
  for (const [rawFrom, rawTo] of Object.entries(input as Record<string, unknown>)) {
    if (count >= MAX_SUCCESSOR_ENTRIES) break;
    if (rawFrom === '__proto__' || rawFrom === 'constructor' || rawFrom === 'prototype') continue;
    if (typeof rawTo !== 'string') continue;
    const from = rawFrom.trim().toLowerCase();
    const to = rawTo.trim().toLowerCase();
    if (!VALID_MODEL_ID.test(from) || !VALID_MODEL_ID.test(to) || from === to) continue;

    // Reject edges that would create a cycle in `out`.
    let cursor: string | undefined = to;
    let cyclic = false;
    let hops = 0;
    while (cursor !== undefined && hops < MAX_SUCCESSOR_ENTRIES) {
      if (cursor === from) {
        cyclic = true;
        break;
      }
      cursor = out[cursor];
      hops++;
    }
    if (cyclic) continue;
    out[from] = to;
    count++;
  }
  return out;
}

function extractModels(
  catalog: GeminiModelCatalog | readonly GeminiCatalogModelOption[] | null | undefined
): readonly GeminiCatalogModelOption[] {
  if (!catalog) return defaultGeminiCatalogModels();
  if (Array.isArray(catalog)) return catalog;
  return Array.isArray((catalog as GeminiModelCatalog).models)
    ? (catalog as GeminiModelCatalog).models
    : defaultGeminiCatalogModels();
}

export function isAvailableForSlot(model: GeminiCatalogModelOption, slotId?: string | null): boolean {
  if (slotId && model.slots && Object.prototype.hasOwnProperty.call(model.slots, slotId)) {
    return model.slots[slotId]?.status === 'available';
  }
  // Education plans vary by institution. Never borrow another student's discovery.
  if (model.accountTier === 'education') return !slotId && model.status === 'available' && !model.seeded;
  // A discovery belonging to another named account is not availability here.
  // Unscoped legacy/seed entries remain suggestions pending native verification.
  if (slotId && model.slots && Object.keys(model.slots).length) return false;
  return model.status === 'available';
}

function effectiveModeId(model: GeminiCatalogModelOption, slotId?: string | null): string | null {
  if (slotId) return model.slots?.[slotId]?.modeId ?? null;
  return model.modeId;
}

function toResolved(
  model: GeminiCatalogModelOption,
  requested: string,
  via: ResolvedGeminiModel['via'],
  slotId?: string | null
): ResolvedGeminiModel {
  const slot = slotId ? model.slots?.[slotId] : undefined;
  const modeId = effectiveModeId(model, slotId);
  const supportsThinking = slotId ? (slot?.supportsThinking ?? model.supportsThinking ?? true) : model.supportsThinking;
  const unverifiedTask = modeId === 'task' && !slot?.efforts;
  const fallbackEfforts =
    !supportsThinking || unverifiedTask || model.accountTier === 'education'
      ? []
      : GEMINI_REASONING_EFFORTS;
  return {
    id: model.id,
    requested,
    candidateId: model.candidateId,
    modeId,
    label: model.label,
    generation: model.generation,
    nativeName: model.nativeName,
    accountTier: model.accountTier,
    // Unknown picker metadata never inherits a different account's observation.
    // Non-thinking modes, unverified `task` modes, and Education accounts never claim verified efforts.
    supportsThinking,
    efforts: [...(slotId ? (slot?.efforts ?? fallbackEfforts) : (supportsThinking && modeId !== 'task' ? model.efforts : []))],
    via
  };
}

function isFastLaneModel(model: GeminiCatalogModelOption): boolean {
  return /\b(?:hydrogen|flash|lite|fast|mini|nano)\b/i.test(model.nativeName) || model.id === 'hydrogen';
}

function flagshipTieScore(model: GeminiCatalogModelOption): number {
  const name = model.nativeName.toLowerCase();
  if (name.includes('carbon') || name.includes('ultra')) return 5;
  if (name.includes('oxygen') || name.includes('nova')) return 4;
  if (name.includes('neon')) return 3;
  if (name.includes('pro')) return 2;
  return 1;
}

function pickBestForRole(
  role: GeminiModelAlias,
  candidates: readonly GeminiCatalogModelOption[]
): GeminiCatalogModelOption | undefined {
  if (candidates.length === 0) return undefined;
  const sorted = [...candidates].sort((a, b) => {
    const aFast = isFastLaneModel(a);
    const bFast = isFastLaneModel(b);
    if (role === 'gemini-flagship') {
      if (aFast !== bFast) return aFast ? 1 : -1;
      const aLive = a.seeded ? 0 : 1;
      const bLive = b.seeded ? 0 : 1;
      if (aLive !== bLive) return bLive - aLive;
      if (a.generation !== null && b.generation !== null && a.generation !== b.generation) {
        return b.generation - a.generation;
      }
      const scoreDiff = flagshipTieScore(b) - flagshipTieScore(a);
      if (scoreDiff !== 0) return scoreDiff;
      return (b.observedAt ?? 0) - (a.observedAt ?? 0);
    }
    // gemini-fast: prefer lightweight/fast models, then live-observed, then newer generation.
    if (aFast !== bFast) return aFast ? -1 : 1;
    const aLive = a.seeded ? 0 : 1;
    const bLive = b.seeded ? 0 : 1;
    if (aLive !== bLive) return bLive - aLive;
    if (a.generation !== null && b.generation !== null && a.generation !== b.generation) {
      return b.generation - a.generation;
    }
    return (b.observedAt ?? 0) - (a.observedAt ?? 0);
  });
  return sorted[0];
}

function inferredTierFromModelId(id: string): GeminiAccountTier | null {
  if (isGeminiLegacyModelId(id)) return GEMINI_APPROVED_MODELS[id].account;
  if (id.startsWith('pro-') || id.startsWith('pro:')) return 'pro';
  if (id.startsWith('ultra-') || id.startsWith('ultra:')) return 'ultra';
  if (id.startsWith('education-') || id.startsWith('education:')) return 'education';
  return null;
}

function followSuccessor(
  startId: string,
  expectedTier: GeminiAccountTier,
  models: readonly GeminiCatalogModelOption[],
  successorMap: GeminiSuccessorMap,
  slotId?: string | null
): GeminiCatalogModelOption | null {
  let current = successorMap[startId];
  let hops = 0;
  const visited = new Set<string>([startId]);
  while (current && hops < MAX_SUCCESSOR_HOPS) {
    if (visited.has(current)) return null;
    visited.add(current);
    const target = models.find(item => item.id === current);
    if (target) {
      // Never cross Pro <-> Ultra tiers via successor mappings.
      if (target.accountTier !== expectedTier) return null;
      if (isAvailableForSlot(target, slotId)) return target;
    }
    current = successorMap[current];
    hops++;
  }
  return null;
}

/**
 * Resolve a requested Gemini model ID, role alias ('gemini-flagship' | 'gemini-fast'),
 * successor-mapped legacy ID, or unambiguous display label against `catalog`.
 *
 * Strictly enforces tier boundaries: 'pro' and 'ultra' models are NEVER silently mixed.
 */
export function resolveGeminiModel(
  requested: unknown,
  catalog?: GeminiModelCatalog | readonly GeminiCatalogModelOption[] | null,
  options?: ResolveGeminiModelOptions
): ResolvedGeminiModel | null {
  if (typeof requested !== 'string') return null;
  const trimmed = requested.trim();
  if (!trimmed || trimmed.length > 160) return null;

  const models = extractModels(catalog);
  const successorMap = normalizeGeminiSuccessorMap(options?.successorMap);
  const slotId = options?.slotId?.trim() || null;

  const allowedTiers = options?.availableTiers
    ? new Set<GeminiAccountTier>(options.availableTiers)
    : null;
  if (allowedTiers && allowedTiers.size === 0) return null;

  const activeTier = options?.activeTier ?? null;
  if (activeTier && allowedTiers && !allowedTiers.has(activeTier)) {
    return null;
  }

  const tierPermitted = (tier: GeminiAccountTier): boolean => {
    if (activeTier && tier !== activeTier) return false;
    if (allowedTiers && !allowedTiers.has(tier)) return false;
    return true;
  };

  if (isGeminiModelAlias(trimmed)) {
    // Role aliases resolve strictly within one target tier without ever crossing Pro <-> Ultra.
    let targetTier: GeminiAccountTier;
    if (activeTier) {
      targetTier = activeTier;
    } else if (allowedTiers && allowedTiers.size === 1) {
      targetTier = [...allowedTiers][0]!;
    } else {
      targetTier = 'pro';
    }
    if (!tierPermitted(targetTier)) return null;

    const mappedAliasTarget = followSuccessor(trimmed, targetTier, models, successorMap, slotId);
    if (mappedAliasTarget) {
      return toResolved(mappedAliasTarget, trimmed, 'successor', slotId);
    }

    const availableInTier = models.filter(
      item => item.accountTier === targetTier && isAvailableForSlot(item, slotId)
    );
    const chosen = pickBestForRole(trimmed, availableInTier);
    return chosen ? toResolved(chosen, trimmed, 'alias', slotId) : null;
  }

  const exact = models.find(item => item.id === trimmed);
  if (exact) {
    if (!tierPermitted(exact.accountTier)) return null;
    if (isAvailableForSlot(exact, slotId)) {
      return toResolved(exact, trimmed, 'exact', slotId);
    }
    const replacement = followSuccessor(exact.id, exact.accountTier, models, successorMap, slotId);
    return replacement ? toResolved(replacement, trimmed, 'successor', slotId) : null;
  }

  // Handle an explicit successor entry for a saved ID not currently in `models` if its tier is provable.
  const lowerId = trimmed.toLowerCase();
  if (VALID_MODEL_ID.test(lowerId) && successorMap[lowerId]) {
    const sourceTier = inferredTierFromModelId(lowerId) ?? activeTier;
    if (sourceTier && tierPermitted(sourceTier)) {
      const replacement = followSuccessor(lowerId, sourceTier, models, successorMap, slotId);
      if (replacement) return toResolved(replacement, trimmed, 'successor', slotId);
    }
  }

  // Fallback: unambiguous native label match (e.g. "5 Oxygen" or "Oxygen") within permitted tier(s).
  const parsedLabel = parseGeminiNativeModelLabel(trimmed);
  if (!parsedLabel) return null;
  const labelMatches = models.filter(
    item =>
      item.candidateId === parsedLabel.candidateId &&
      tierPermitted(item.accountTier) &&
      isAvailableForSlot(item, slotId)
  );
  return labelMatches.length === 1 ? toResolved(labelMatches[0]!, trimmed, 'label', slotId) : null;
}

function titleCaseSlug(slug: string): string {
  return slug
    .split('-')
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

/** Human-readable label for a Gemini model ID, role alias, or successor-mapped historical ID. */
export function geminiModelDisplayLabel(
  id: string | null | undefined,
  catalog?: GeminiModelCatalog | readonly GeminiCatalogModelOption[] | null,
  successorMap?: GeminiSuccessorMap | null,
  options?: ResolveGeminiModelOptions
): string {
  const trimmed = (id ?? '').trim();
  if (!trimmed) return 'Gemini';

  if (trimmed === 'gemini-flagship' || trimmed === 'gemini-fast') {
    const base = trimmed === 'gemini-flagship' ? 'Gemini Flagship' : 'Gemini Fast';
    if (!catalog) return base;
    const resolved = resolveGeminiModel(trimmed, catalog, { ...options, successorMap });
    return resolved ? `${base} (${resolved.label})` : base;
  }

  const models = extractModels(catalog);
  const normalizedMap = normalizeGeminiSuccessorMap(successorMap);
  const found = models.find(item => item.id === trimmed);
  if (found) {
    if (!isAvailableForSlot(found, options?.slotId)) {
      const replacement = followSuccessor(found.id, found.accountTier, models, normalizedMap, options?.slotId);
      if (replacement) return `${found.label} → ${replacement.label}`;
    }
    return found.label;
  }

  if (isGeminiLegacyModelId(trimmed)) {
    const legacy = GEMINI_APPROVED_MODELS[trimmed];
    return `${legacy.generation} ${legacy.nativeName}`;
  }

  const numbered = /^(?:pro|ultra|education)-g([1-9][0-9]?)-([a-z0-9-]+)$/.exec(trimmed);
  if (numbered && numbered[1] && numbered[2]) {
    return `${numbered[1]} ${titleCaseSlug(numbered[2])}`;
  }
  const unnumbered = /^(?:pro|ultra|education)-(?:ng-)?([a-z0-9-]+)$/.exec(trimmed);
  if (unnumbered && unnumbered[1]) {
    return titleCaseSlug(unnumbered[1]);
  }
  return trimmed;
}
