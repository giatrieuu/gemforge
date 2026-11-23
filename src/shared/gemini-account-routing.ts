/**
 * Explicit, account-scoped Gemini worker routing. A model name is NOT a
 * credential: the bridge still requires a native-approved browser owner, and
 * the Gemini Web picker must separately confirm the selected model/Thinking.
 * There is intentionally no silent cross-account/model fallback.
 */
export type GeminiAccountTier = 'pro' | 'ultra';

/**
 * The only approval authority for Gemini worker identities. Discovery is
 * intentionally separate: a new label seen on a provider page never edits
 * this registry, selects an account, or authorizes a worker Send.
 *
 * Future names use explicit generation-pinned keys, e.g. pro-g5-nova.
 * One reviewed registry addition suffices for main routing; the browser
 * adapter understands future version-pinned identities generically.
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

export type GeminiWorkerModel = keyof typeof GEMINI_APPROVED_MODELS;

export function geminiWorkerModel(value: unknown): value is GeminiWorkerModel {
  if (typeof value !== 'string' || !Object.prototype.hasOwnProperty.call(GEMINI_APPROVED_MODELS, value))
    return false;
  // The four pre-existing IDs stay intact for durable state compatibility.
  if (value === 'neon' || value === 'hydrogen' || value === 'argon' || value === 'carbon') return true;
  const entry = GEMINI_APPROVED_MODELS[value as GeminiWorkerModel];
  // A future reviewed entry must bind tier, generation and exact native name
  // into one immutable ID. An accidental "nova" alias cannot grant access.
  return value === entry.account + '-g' + entry.generation + '-' + entry.nativeName.toLowerCase() &&
    entry.generation >= 2 && entry.generation <= 99;
}

export function requiredGeminiAccount(model: GeminiWorkerModel): GeminiAccountTier {
  return GEMINI_APPROVED_MODELS[model].account;
}

export function geminiAccountRoute(
  model: unknown,
  available: ReadonlySet<GeminiAccountTier>
): { model: GeminiWorkerModel; account: GeminiAccountTier } | null {
  if (!geminiWorkerModel(model)) return null;
  const account = requiredGeminiAccount(model);
  return available.has(account) ? { model, account } : null;
}
