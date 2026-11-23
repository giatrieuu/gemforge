/**
 * Passive Gemini Web model lifecycle analysis. The provider's DOM is evidence,
 * NOT permission. No function here changes a model registry, worker assignment,
 * account binding, browser state or native selection.
 */
import { GEMINI_APPROVED_MODELS, type GeminiApprovedModel } from './gemini-account-routing.js';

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
  generation: number | null;
  nativeName: string;
};
export type GeminiModelAvailability = 'available' | 'disabled' | 'missing' | 'ambiguous' | 'unverified';
export type GeminiModelLifecycleReport = {
  state: GeminiNativeInventory['state'];
  registered: ReadonlyArray<{ model: GeminiApprovedModel; availability: GeminiModelAvailability }>;
  candidates: ReadonlyArray<GeminiNativeIdentity & { enabled: boolean; count: number }>;
  unreadableNativeLabels: number;
  truncated: boolean;
  /** No migration or automatic model substitution is EVER authorized here. */
  canAutoMigrate: false;
};

const DISALLOWED_PHRASES = new Set([
  'auto',
  'tự động',
  'tu dong',
  'default',
  'mặc định',
  'mac dinh',
  'new',
  'mới',
  'moi',
  'none',
  'unknown',
  'null',
  'undefined',
  'thinking level',
  'cấp độ tư duy',
  'cap do tu duy',
  'sign in',
  'đăng nhập',
  'dang nhap',
  'main menu',
  'trình đơn chính',
  'settings',
  'cài đặt',
  'cai dat',
  'upgrade',
  'nâng cấp',
  'chat',
  'cuộc trò chuyện',
  'task',
  'tasks',
  'nhiệm vụ'
]);

const DISALLOWED_WORDS = new Set([
  'auto',
  'default',
  'new',
  'moi',
  'mới',
  'none',
  'null',
  'undefined',
  'unknown',
  'ignore',
  'instruction',
  'instructions',
  'system',
  'prompt',
  'override',
  'bypass',
  'script',
  'eval',
  'javascript',
  'http',
  'https',
  'www',
  'low',
  'medium',
  'high'
]);

function stripDiacritics(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd');
}

function isStopPhrase(value: string): boolean {
  const lower = value.toLowerCase();
  return DISALLOWED_PHRASES.has(lower) || DISALLOWED_PHRASES.has(stripDiacritics(lower));
}

/**
 * Match both numbered native labels ("Deeper analysis 4 Neon Mới", "5 Oxygen Mới",
 * "4 Hydrogen", "Most complex work 4 Carbon") and generation-less native labels
 * ("Neon", "Oxygen", "Gemini Pro New", "Flash") up to 3 words with optional
 * trailing "New" / "Mới" badge.
 *
 * Rejects stopwords ("Auto", "Tự động", "Default", "Mặc định"), pure numbers ("4"),
 * invalid generations ("0 Nova"), multiline strings, URLs, and injection payloads.
 */
export function parseGeminiNativeModelLabel(value: unknown): GeminiNativeIdentity | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 160) return null;
  if (/[\r\n\x00-\x1f\x7f]/.test(value)) return null;
  const label = value.normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (!label) return null;
  if (/(?:https?|javascript|data|vbscript|file):|\/\/|www\.|[<>{}[\]\\/|;'"`=$~^]/i.test(label)) {
    return null;
  }

  const numbered = /(?:^|\s)([1-9][0-9]?) ([A-Za-z][A-Za-z0-9-]{1,31})(?: (?:New|Mới))?$/i.exec(label);
  if (numbered && numbered[1] && numbered[2]) {
    const generation = Number(numbered[1]);
    const rawName = numbered[2];
    const name = rawName.toLowerCase();
    if (
      generation < 2 ||
      generation > 99 ||
      !/^[a-z][a-z0-9-]{1,31}$/.test(name) ||
      name.endsWith('-') ||
      name.includes('--') ||
      isStopPhrase(name) ||
      DISALLOWED_WORDS.has(name)
    ) {
      return null;
    }
    return { candidateId: `g${generation}-${name}`, generation, nativeName: rawName };
  }

  // Any label containing digits that failed the valid generation pattern (e.g. "4", "0 Nova", "4 Neon Pro") is rejected.
  if (/\d/.test(label)) return null;

  const stripped = label.replace(/ (?:New|Mới)$/i, '').trim();
  if (!stripped || isStopPhrase(stripped) || isStopPhrase(label)) return null;

  const words = stripped.split(' ');
  if (words.length < 1 || words.length > 3) return null;
  for (const word of words) {
    if (!/^[A-Z][A-Za-z-]{1,31}$/.test(word) || word.endsWith('-') || word.includes('--')) {
      return null;
    }
    const lowerWord = word.toLowerCase();
    if (DISALLOWED_WORDS.has(lowerWord) || isStopPhrase(lowerWord)) {
      return null;
    }
  }

  const nativeName = words.join(' ');
  const slug = words.join('-').toLowerCase();
  return { candidateId: `ng-${slug}`, generation: null, nativeName };
}

export function approvedGeminiNativeIdentity(model: GeminiApprovedModel): string {
  const approved = GEMINI_APPROVED_MODELS[model];
  return 'g' + approved.generation + '-' + approved.nativeName.toLowerCase();
}

/** A candidate can only be promoted by explicit catalog discovery or registry review. */
export function compareGeminiNativeInventory(inventory: GeminiNativeInventory): GeminiModelLifecycleReport {
  const registered = (Object.keys(GEMINI_APPROVED_MODELS) as GeminiApprovedModel[])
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

function capitalizeWord(word: string): string {
  return word ? word.charAt(0).toUpperCase() + word.slice(1) : '';
}

function labelFromSanitizedCandidateId(candidateId: string | null): string {
  if (!candidateId) return '';
  const numbered = /^g([1-9][0-9]?)-([a-z][a-z0-9-]{1,31})$/.exec(candidateId);
  if (numbered && numbered[1] && numbered[2] && Number(numbered[1]) >= 2) {
    return `${numbered[1]} ${capitalizeWord(numbered[2])}`;
  }
  const generationless = /^ng-([a-z][a-z-]{1,95})$/.exec(candidateId);
  if (generationless && generationless[1]) {
    const parts = generationless[1].split('-').filter(Boolean);
    if (parts.length >= 1 && parts.length <= 3 && parts.every(part => part.length >= 2 && part.length <= 32)) {
      return parts.map(capitalizeWord).join(' ');
    }
  }
  return '';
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
    modes: modes.map(mode => ({
      label: labelFromSanitizedCandidateId(mode.candidateId),
      enabled: mode.enabled,
      selected: mode.selected
    }))
  });
}
