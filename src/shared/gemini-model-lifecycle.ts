/**
 * Passive Gemini Web model lifecycle analysis. The provider's DOM is evidence,
 * NOT permission. No function here changes a model registry, worker assignment,
 * account binding, browser state or native selection.
 */
import { GEMINI_APPROVED_MODELS, type GeminiWorkerModel } from './gemini-account-routing.js';

export const MAX_GEMINI_NATIVE_MODES = 16;
export type GeminiNativeMode = {
  /** Bounded visible text from an actual native Gemini menuitemradio. */
  label: string;
  enabled: boolean;
  selected: boolean;
};
export type GeminiNativeInventory = {
  /** A closed/unreadable picker is NEVER evidence that a model was removed. */
  state: 'open' | 'closed' | 'unreadable';
  modes: readonly GeminiNativeMode[];
  truncated?: boolean;
};
export type GeminiNativeIdentity = {
  /** Immutable identity for discovery, not a worker model approval. */
  candidateId: string;
  generation: number;
  nativeName: string;
};
export type GeminiModelAvailability = 'available' | 'disabled' | 'missing' | 'ambiguous' | 'unverified';
export type GeminiModelLifecycleReport = {
  state: GeminiNativeInventory['state'];
  registered: ReadonlyArray<{ model: GeminiWorkerModel; availability: GeminiModelAvailability }>;
  candidates: ReadonlyArray<GeminiNativeIdentity & { enabled: boolean; count: number }>;
  unreadableNativeLabels: number;
  truncated: boolean;
  /** No migration or automatic model substitution is EVER authorized here. */
  canAutoMigrate: false;
};

/**
 * Match terminal native labels such as "Deeper analysis 4 Neon Mới",
 * "4 Hydrogen", and "Most complex work 4 Carbon".
 * A trailing "New" badge is not a model alias or version.
 * "5 Neon" is distinct from "4 Neon", despite the shared name.
 */
export function parseGeminiNativeModelLabel(value: unknown): GeminiNativeIdentity | null {
  if (typeof value !== 'string' || value.length > 160) return null;
  const label = value.normalize('NFKC').replace(/\s+/g, ' ').trim();
  const match = /(?:^|\s)([1-9][0-9]?) ([A-Za-z][A-Za-z0-9-]{1,31})(?: (?:New|Mới))?$/i.exec(label);
  if (!match || !match[2]) return null;
  const generation = Number(match[1]);
  const name = match[2].toLowerCase();
  if (generation < 2 || generation > 99 || !/^[a-z][a-z0-9-]{1,31}$/.test(name)) return null;
  return { candidateId: 'g' + generation + '-' + name, generation, nativeName: match[2] };
}

export function approvedGeminiNativeIdentity(model: GeminiWorkerModel): string {
  const approved = GEMINI_APPROVED_MODELS[model];
  return 'g' + approved.generation + '-' + approved.nativeName.toLowerCase();
}

/** A candidate can only be promoted by a separate explicit registry/code review. */
export function compareGeminiNativeInventory(inventory: GeminiNativeInventory): GeminiModelLifecycleReport {
  const registered = (Object.keys(GEMINI_APPROVED_MODELS) as GeminiWorkerModel[])
    .map(model => ({ model, availability: 'unverified' as GeminiModelAvailability }));
  if (inventory.state !== 'open' || inventory.truncated === true ||
      !Array.isArray(inventory.modes) || inventory.modes.length === 0 ||
      inventory.modes.length > MAX_GEMINI_NATIVE_MODES)
    return { state: inventory.state, registered, candidates: [], unreadableNativeLabels: 0,
      truncated: inventory.truncated === true || (inventory.modes?.length ?? 0) > MAX_GEMINI_NATIVE_MODES,
      canAutoMigrate: false };

  const observed = new Map<string, { identity: GeminiNativeIdentity; count: number; enabled: boolean }>();
  let unreadableNativeLabels = 0;
  for (const mode of inventory.modes) {
    const identity = parseGeminiNativeModelLabel(mode?.label);
    if (!identity || typeof mode.enabled !== 'boolean' || typeof mode.selected !== 'boolean') {
      unreadableNativeLabels++;
      continue;
    }
    const existing = observed.get(identity.candidateId);
    if (existing) { existing.count++; existing.enabled ||= mode.enabled; }
    else observed.set(identity.candidateId, { identity, count: 1, enabled: mode.enabled });
  }
  const known = new Set<string>();
  for (const record of registered) {
    const id = approvedGeminiNativeIdentity(record.model);
    known.add(id);
    const found = observed.get(id);
    // An incomplete native menu must not create a false absence signal.
    record.availability = unreadableNativeLabels ? 'unverified' : !found ? 'missing' :
      found.count !== 1 ? 'ambiguous' : found.enabled ? 'available' : 'disabled';
  }
  const candidates = [...observed.entries()]
    .filter(([key]) => !known.has(key))
    .map(([, item]) => ({ ...item.identity, enabled: item.enabled && item.count === 1, count: item.count }));
  return { state: inventory.state, registered, candidates, unreadableNativeLabels,
    truncated: false, canAutoMigrate: false };
}

/**
 * Rehydrate only sanitized model identifiers from an authenticated passive
 * selection diagnostic. This is safe to log and compare, but still cannot
 * approve a model or prove a native Thinking level.
 */
export function compareGeminiSanitizedModes(
  modes: readonly { candidateId: string | null; enabled: boolean; selected: boolean }[],
  truncated = false
): GeminiModelLifecycleReport {
  return compareGeminiNativeInventory({
    state: 'open', truncated,
    modes: modes.map(mode => {
      const match = /^g([1-9][0-9]?)-([a-z][a-z0-9-]{1,31})$/.exec(mode.candidateId || '');
      return {
        label: match && Number(match[1]) >= 2 ? match[1] + ' ' + match[2] : '',
        enabled: mode.enabled, selected: mode.selected
      };
    })
  });
}
