/**
 * Explicit, account-scoped Gemini worker routing. A model name is NOT a
 * credential: the bridge still requires a native-approved browser owner, and
 * the Gemini Web picker must separately confirm the selected model/Thinking.
 * There is intentionally no silent cross-account/model fallback.
 */
import type {
  GeminiCatalogModelOption,
  GeminiModelAlias,
  GeminiModelCatalog
} from './gemini-models.js';

export type GeminiAccountTier = 'pro' | 'ultra';

/**
 * Baseline approved Gemini identities preserved for cold start and historical
 * session replay. Dynamic models discovered from paired profiles live in
 * `GeminiModelCatalog` (`state/gemini-models.json`).
 * Do not rename old keys: archived worker/replay identity depends on them.
 */
export const GEMINI_APPROVED_MODELS = {
  neon: { account: 'pro', generation: 4, nativeName: 'Neon', historical: false },
  hydrogen: { account: 'pro', generation: 4, nativeName: 'Hydrogen', historical: false },
  argon: { account: 'pro', generation: 4, nativeName: 'Argon', historical: true },
  carbon: { account: 'ultra', generation: 4, nativeName: 'Carbon', historical: false }
} as const satisfies Record<string, {
  account: GeminiAccountTier; generation: number; nativeName: string; historical: boolean;
}>;

export type GeminiApprovedModel = keyof typeof GEMINI_APPROVED_MODELS;
export type GeminiWorkerModel = GeminiApprovedModel | GeminiModelAlias | (string & {});

type CatalogInput = GeminiModelCatalog | readonly GeminiCatalogModelOption[] | null | undefined;

function catalogEntries(catalog: CatalogInput): readonly GeminiCatalogModelOption[] | null {
  if (!catalog) return null;
  if (Array.isArray(catalog)) return catalog;
  return Array.isArray((catalog as GeminiModelCatalog).models) ? (catalog as GeminiModelCatalog).models : null;
}

function isRoleAlias(value: string): value is GeminiModelAlias {
  return value === 'gemini-flagship' || value === 'gemini-fast';
}

function isLegacyApprovedModel(value: string): value is GeminiApprovedModel {
  if (!Object.prototype.hasOwnProperty.call(GEMINI_APPROVED_MODELS, value)) return false;
  if (value === 'neon' || value === 'hydrogen' || value === 'argon' || value === 'carbon') return true;
  const entry = GEMINI_APPROVED_MODELS[value as GeminiApprovedModel];
  return value === entry.account + '-g' + entry.generation + '-' + entry.nativeName.toLowerCase() &&
    entry.generation >= 2 && entry.generation <= 99;
}

export function geminiWorkerModel(
  value: unknown,
  catalog?: CatalogInput
): value is GeminiWorkerModel {
  if (typeof value !== 'string' || value.length === 0 || value.length > 80) return false;
  if (isLegacyApprovedModel(value)) return true;
  if (isRoleAlias(value)) {
    const entries = catalogEntries(catalog);
    if (!entries) return true;
    return entries.some(entry => entry.status === 'available');
  }
  const entries = catalogEntries(catalog);
  if (!entries) return false;
  return entries.some(entry => entry.id === value && entry.status === 'available');
}

export function requiredGeminiAccount(
  model: GeminiWorkerModel,
  catalog?: CatalogInput
): GeminiAccountTier {
  if (isLegacyApprovedModel(model)) {
    return GEMINI_APPROVED_MODELS[model].account;
  }
  const entries = catalogEntries(catalog);
  if (isRoleAlias(model)) {
    if (entries) {
      const hasPro = entries.some(entry => entry.accountTier === 'pro' && entry.status === 'available');
      if (hasPro) return 'pro';
      const hasUltra = entries.some(entry => entry.accountTier === 'ultra' && entry.status === 'available');
      if (hasUltra) return 'ultra';
    }
    return 'pro';
  }
  if (entries) {
    const found = entries.find(entry => entry.id === model);
    if (found && (found.accountTier === 'pro' || found.accountTier === 'ultra')) {
      return found.accountTier;
    }
  }
  if (model.startsWith('ultra-') || model.startsWith('ultra:')) return 'ultra';
  if (model.startsWith('pro-') || model.startsWith('pro:')) return 'pro';
  throw new Error(`Unknown Gemini model: ${String(model)}`);
}

export function geminiAccountRoute(
  model: unknown,
  available: ReadonlySet<GeminiAccountTier>,
  catalog?: CatalogInput
): { model: GeminiWorkerModel; account: GeminiAccountTier } | null {
  if (!geminiWorkerModel(model, catalog)) return null;
  if (isRoleAlias(model)) {
    const entries = catalogEntries(catalog);
    const tierHasModel = (tier: GeminiAccountTier): boolean =>
      !entries || entries.some(entry => entry.accountTier === tier && entry.status === 'available');
    if (available.has('pro') && tierHasModel('pro')) return { model, account: 'pro' };
    if (available.has('ultra') && tierHasModel('ultra')) return { model, account: 'ultra' };
    return null;
  }
  const account = requiredGeminiAccount(model, catalog);
  return available.has(account) ? { model, account } : null;
}
