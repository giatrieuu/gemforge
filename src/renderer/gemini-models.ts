import { currentLanguage, ui, uiText, t } from './i18n.js';
import {
  GEMINI_MODEL_ALIASES,
  GEMINI_REASONING_EFFORTS,
  defaultGeminiCatalogModels,
  geminiModelDisplayLabel,
  geminiSlotCapabilities,
  isGeminiLegacyModelId,
  isGeminiModelAlias,
  isAvailableForSlot,
  normalizeGeminiSuccessorMap,
  resolveGeminiModel,
  type GeminiModelCatalog,
  type GeminiSuccessorMap
} from '../shared/gemini-models.js';
import type { GeminiAccountTier } from '../shared/gemini-account-routing.js';
import type { Config } from '../shared/types.js';
import type { GeminiModelFallbackReason, NativeObservedModel, ReasoningEffort } from '../shared/session.js';
import type { ModelUsage, UsageOverview } from '../shared/usage.js';
import { GEMINI_LONG_TEXT_THRESHOLD, GEMINI_LONG_TEXT_MAX_BYTES } from '../shared/input.js';
import { el, icon, run } from './dom.js';

type GeminiReply<T> = { ok: true; data: T } | { ok: false; error: string };
interface GeminiPreloadBridge {
  getGeminiModels?: () => Promise<GeminiReply<GeminiModelCatalog>>;
  requestGeminiModels?: (slotId?: string | null) => Promise<GeminiReply<GeminiModelCatalog>>;
  onGeminiModelsChanged?: (listener: (catalog: GeminiModelCatalog) => void) => () => void;
  getUsage?: (fresh?: boolean) => Promise<GeminiReply<UsageOverview>>;
}

const LEGACY_RENDERED_IDS = ['neon', 'hydrogen', 'carbon'] as const;
const effortNames: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High'
};

let catalog: GeminiModelCatalog = {
  state: 'unknown',
  requestedAt: null,
  observedAt: null,
  models: defaultGeminiCatalogModels()
};
let successorMap: GeminiSuccessorMap = {};
let activeSlotId: string | null = null;
let activeSlotTier: GeminiAccountTier | null = null;
let generation = 0;
let discovery: Promise<void> | null = null;
let catalogSubscribed = false;
let onComposerPaint: (() => void) | undefined;

const GEMINI_USAGE_CACHE_TTL_MS = 60_000;
let geminiUsageLimits: ModelUsage[] = [];
let geminiUsageFetchedAt = 0;
let geminiUsageGeneration = 0;
let geminiUsageFlight: Promise<void> | null = null;
let geminiUsageFlightFresh = false;

type ObservedSelection = {
  model: string;
  reasoningEffort?: ReasoningEffort;
  observedAt: number;
  nativeObserved?: NativeObservedModel;
};
let composerContext: { scope: string | null; observation: ObservedSelection | null; edited: boolean } | null = null;
let ordinaryDefaults: { model: string; reasoningEffort: ReasoningEffort } = {
  model: 'gemini-flagship',
  reasoningEffort: 'high'
};

const effortLabel = (effort: string): string => (effortNames[effort] ? t(effortNames[effort]) : effort);

function isGeminiEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && (GEMINI_REASONING_EFFORTS as readonly string[]).includes(value);
}

function geminiApi(): GeminiPreloadBridge {
  return (window as unknown as { api?: GeminiPreloadBridge }).api ?? {};
}

function currentSlotId(): string | null {
  if (activeSlotId) return activeSlotId;
  const activeSelect = document.getElementById('geminiAccountActive') as HTMLSelectElement | null;
  const composerSelect = document.getElementById('geminiComposerAccount') as HTMLSelectElement | null;
  const raw = activeSelect?.value?.trim() || composerSelect?.value?.trim() || '';
  return raw || null;
}

const displayOptions = () => ({ activeTier: activeSlotTier, slotId: currentSlotId() });

export function setGeminiActiveSlot(slotId: string | null | undefined, tier?: GeminiAccountTier | null): void {
  activeSlotId = slotId?.trim() || null;
  if (tier !== undefined) activeSlotTier = tier ?? null;
  paintGeminiPair();
  paintComposerContext();
  paintStatus();
  void refreshGeminiUsageSummary(false);
}

export function getGeminiCatalogSnapshot(): GeminiModelCatalog {
  return catalog;
}

export interface GeminiChoiceItem {
  id: string;
  label: () => string;
  efforts: ReasoningEffort[];
}

function normalizeChoiceKey(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function geminiModelChoices(): GeminiChoiceItem[] {
  const choices: GeminiChoiceItem[] = [];
  const seen = new Set<string>();
  const seenCandidateIds = new Set<string>();
  const seenLabels = new Set<string>();
  const matchesActiveTier = (tier: GeminiAccountTier | null | undefined): boolean =>
    !activeSlotTier || !tier || tier === activeSlotTier;
  const legacyTierFor = (id: (typeof LEGACY_RENDERED_IDS)[number]): 'pro' | 'ultra' =>
    id === 'carbon' ? 'ultra' : 'pro';
  const add = (
    id: string,
    efforts: readonly ReasoningEffort[] = GEMINI_REASONING_EFFORTS,
    concreteMeta?: { candidateId?: string | null; label?: string | null }
  ): void => {
    if (!id || seen.has(id)) return;
    if (concreteMeta) {
      const candidateKey = normalizeChoiceKey(concreteMeta.candidateId);
      const labelKey = normalizeChoiceKey(concreteMeta.label ?? geminiModelDisplayLabel(id, catalog, successorMap, displayOptions()));
      if ((candidateKey && seenCandidateIds.has(candidateKey)) || (labelKey && seenLabels.has(labelKey))) return;
      if (candidateKey) seenCandidateIds.add(candidateKey);
      if (labelKey) seenLabels.add(labelKey);
    }
    seen.add(id);
    const valid = efforts.filter(isGeminiEffort);
    choices.push({
      id,
      label: () => geminiModelDisplayLabel(id, catalog, successorMap, displayOptions()),
      efforts: valid
    });
  };

  if (activeSlotTier !== 'education') {
    for (const alias of GEMINI_MODEL_ALIASES) {
      const resolved = resolveGeminiModel(alias, catalog, { ...displayOptions(), successorMap });
      if (resolved) {
        add(alias, resolved.supportsThinking === false ? ['high'] : resolved.efforts, {
          candidateId: resolved.candidateId,
          label: resolved.label
        });
      } else {
        add(alias, GEMINI_REASONING_EFFORTS);
      }
    }
  }
  for (const model of catalog.models) {
    if (!model.seeded && matchesActiveTier(model.accountTier) && isAvailableForSlot(model, currentSlotId()) &&
        (model.accountTier !== 'education' || activeSlotTier === 'education')) {
      const resolved = resolveGeminiModel(model.id, catalog, displayOptions());
      if (!resolved) continue;
      add(model.id, resolved.supportsThinking === false ? ['high'] : resolved.efforts, {
        candidateId: model.candidateId,
        label: model.label
      });
    }
  }
  for (const model of catalog.models) {
    if (model.seeded && matchesActiveTier(model.accountTier) && isAvailableForSlot(model, currentSlotId())) {
      const resolved = resolveGeminiModel(model.id, catalog, displayOptions());
      if (!resolved) continue;
      add(model.id, resolved.supportsThinking === false ? ['high'] : resolved.efforts, {
        candidateId: model.candidateId,
        label: model.label
      });
    }
  }
  for (const legacyId of LEGACY_RENDERED_IDS) {
    if (activeSlotTier && legacyTierFor(legacyId) !== activeSlotTier) continue;
    const entry = catalog.models.find(item => item.id === legacyId);
    const slot = currentSlotId();
    const resolved = resolveGeminiModel(legacyId, catalog, { ...displayOptions(), successorMap });
    if (slot && entry?.slots?.[slot] && !resolved) continue;
    add(legacyId, resolved?.supportsThinking === false ? ['high'] : resolved?.efforts ?? GEMINI_REASONING_EFFORTS, {
      candidateId: entry?.candidateId ?? `g4-${legacyId}`,
      label: geminiModelDisplayLabel(legacyId, catalog, successorMap, displayOptions())
    });
  }
  return choices;
}

export function canonicalGeminiChoiceId(modelId: string, choices = geminiModelChoices()): string {
  const trimmed = modelId.trim();
  if (!trimmed || choices.some(choice => choice.id === trimmed)) return trimmed;
  if (activeSlotTier === 'education') return trimmed;
  const opts = { ...displayOptions(), successorMap };
  const resolved = resolveGeminiModel(trimmed, catalog, opts);
  if (!resolved) return trimmed;
  const resolvedCandidate = normalizeChoiceKey(resolved.candidateId);
  for (const alias of GEMINI_MODEL_ALIASES) {
    if (!choices.some(choice => choice.id === alias)) continue;
    const aliasResolved = resolveGeminiModel(alias, catalog, opts);
    if (!aliasResolved) continue;
    if (
      aliasResolved.id === resolved.id ||
      (resolvedCandidate && normalizeChoiceKey(aliasResolved.candidateId) === resolvedCandidate)
    ) {
      return alias;
    }
  }
  return trimmed;
}

function knownGeminiModelId(value: string | undefined): string | null {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return null;
  if (isGeminiModelAlias(trimmed) || isGeminiLegacyModelId(trimmed)) return trimmed;
  if (catalog.models.some(item => item.id === trimmed)) return trimmed;
  const resolved = resolveGeminiModel(trimmed, catalog, { ...displayOptions(), successorMap });
  return resolved?.id ?? null;
}

export function geminiModelName(model: string, reasoningEffort?: string): string {
  const label = geminiModelDisplayLabel(model, catalog, successorMap, displayOptions());
  return reasoningEffort ? `${label} · ${effortLabel(reasoningEffort)}` : label;
}

function syncSelect(
  select: HTMLSelectElement,
  choices: Array<{ id: string; label: () => string }>,
  value: string,
  unavailableLabel?: () => string
): void {
  const desired = choices.map(choice => {
    const node = el('option', '', choice.label) as HTMLOptionElement;
    node.value = choice.id;
    return node;
  });
  if (value && !choices.some(choice => choice.id === value)) {
    const extra = el('option', '', unavailableLabel ?? (() => geminiModelDisplayLabel(value, catalog, successorMap, displayOptions()))) as HTMLOptionElement;
    extra.value = value;
    if (unavailableLabel) extra.disabled = true;
    desired.push(extra);
  }
  if (
    select.options.length !== desired.length ||
    desired.some((node, index) => {
      const current = select.options[index];
      return !current || current.value !== node.value || current.text !== node.text || current.disabled !== node.disabled;
    })
  ) {
    select.replaceChildren(...desired);
  }
  select.value = value;
}

function paintGeminiPair(modelValue?: string, effortValue?: string): void {
  const modelSelect = document.getElementById('geminiComposerModel') as HTMLSelectElement | null;
  const effortSelect = document.getElementById('geminiComposerReasoning') as HTMLSelectElement | null;
  if (!modelSelect || !effortSelect) return;

  const choices = geminiModelChoices();
  let nextModel = (modelValue ?? modelSelect.value) || ordinaryDefaults.model || 'gemini-flagship';
  if (activeSlotTier === 'education' && !choices.some(choice => choice.id === nextModel)) {
    // Old native observations may say 'neon' even though the selected account
    // owns education-g4-neon. Preserve the native identity, not the Pro tier.
    const legacyCandidate = isGeminiLegacyModelId(nextModel) ? `g4-${nextModel}` : null;
    const matching = legacyCandidate && catalog.models.find(item => item.accountTier === 'education' &&
      item.candidateId === legacyCandidate && choices.some(choice => choice.id === item.id));
    nextModel = matching ? matching.id : '';
  } else if (activeSlotTier !== 'education') {
    nextModel = canonicalGeminiChoiceId(nextModel, choices);
  }
  const matched = choices.find(choice => choice.id === nextModel);
  const supported = matched?.efforts ?? [...GEMINI_REASONING_EFFORTS];
  const rawEffort = effortValue ?? effortSelect.value;
  // Keep the person's requested effort even if the selected slot cannot serve
  // it. Display it as unavailable; require an explicit change before Send.
  const nextEffort: ReasoningEffort = isGeminiEffort(rawEffort) ? rawEffort : ordinaryDefaults.reasoningEffort;

  syncSelect(modelSelect, choices, nextModel);
  syncSelect(
    effortSelect,
    supported.map(id => ({ id, label: () => effortLabel(id) })),
    nextEffort,
    () => t('{0} (unavailable)', [effortLabel(nextEffort)])
  );
}

function paintComposerContext(): void {
  if (!composerContext || composerContext.edited) return;
  if (composerContext.scope === null) {
    paintGeminiPair(ordinaryDefaults.model, ordinaryDefaults.reasoningEffort);
    return;
  }
  const observed = composerContext.observation;
  if (observed?.model) {
    const modelId = canonicalGeminiChoiceId(knownGeminiModelId(observed.model) ?? observed.model);
    paintGeminiPair(modelId, observed.reasoningEffort ?? ordinaryDefaults.reasoningEffort);
  } else {
    paintGeminiPair(ordinaryDefaults.model, ordinaryDefaults.reasoningEffort);
  }
}

export function applyGeminiComposerSessionModel(scope: string | null, observation: ObservedSelection | null): void {
  if (!composerContext || composerContext.scope !== scope) {
    composerContext = { scope, observation, edited: false };
  } else if (observation) {
    const prev = composerContext.observation;
    const staleNative =
      prev &&
      observation.observedAt === prev.observedAt &&
      prev.nativeObserved &&
      observation.nativeObserved &&
      observation.nativeObserved.observedAt < prev.nativeObserved.observedAt;
    if (!prev || (observation.observedAt >= prev.observedAt && !staleNative)) {
      composerContext.observation = observation;
    }
  }
  paintComposerContext();
  paintStatus();
}

export function geminiComposerSendModel(): { model: string; reasoningEffort: ReasoningEffort } {
  const modelSelect = document.getElementById('geminiComposerModel') as HTMLSelectElement | null;
  const effortSelect = document.getElementById('geminiComposerReasoning') as HTMLSelectElement | null;
  const model = modelSelect?.value?.trim() || ordinaryDefaults.model || 'gemini-flagship';
  const effort = isGeminiEffort(effortSelect?.value) ? effortSelect.value : ordinaryDefaults.reasoningEffort;
  return { model, reasoningEffort: effort };
}

/** Education sends carry a concrete slot-observed ID, never an unscoped alias. */
export function geminiComposerConfirmedModel(): { model: string; reasoningEffort: ReasoningEffort } | null {
  const selection = geminiComposerSendModel();
  const choices = geminiModelChoices();
  const modelId = activeSlotTier === 'education' ? selection.model : canonicalGeminiChoiceId(selection.model, choices);
  const choice = choices.find(item => item.id === modelId);
  if (!choice || !choice.efforts.includes(selection.reasoningEffort)) return null;
  if (activeSlotTier !== 'education') return modelId.startsWith('education-') ? null : { model: modelId, reasoningEffort: selection.reasoningEffort };
  const model = (document.getElementById('geminiComposerModel') as HTMLSelectElement | null)?.value;
  const slotId = currentSlotId();
  if (!model || !slotId) return null;
  const resolved = resolveGeminiModel(model, catalog, { ...displayOptions(), successorMap });
  if (!resolved || resolved.accountTier !== 'education' || !resolved.efforts.includes(selection.reasoningEffort)) return null;
  return { model: resolved.id, reasoningEffort: selection.reasoningEffort };
}

interface WebFallbackInfo {
  nativeModel: string;
  nativeLabel: string;
  requestedLabel: string;
  reason?: GeminiModelFallbackReason;
}

function activeWebFallback(requestedModel: string): WebFallbackInfo | null {
  if (!composerContext || composerContext.scope === null || composerContext.edited) return null;
  const nativeObserved = composerContext.observation?.nativeObserved;
  const nativeModel = nativeObserved?.model?.trim();
  if (!nativeModel) return null;

  const opts = { ...displayOptions(), successorMap };
  const requestedResolved = resolveGeminiModel(requestedModel, catalog, opts);
  const nativeResolved = resolveGeminiModel(nativeModel, catalog, opts);

  const sameId =
    normalizeChoiceKey(requestedModel) === normalizeChoiceKey(nativeModel) ||
    Boolean(requestedResolved && nativeResolved && requestedResolved.id === nativeResolved.id);
  const sameCandidate = Boolean(
    requestedResolved?.candidateId &&
    nativeResolved?.candidateId &&
    normalizeChoiceKey(requestedResolved.candidateId) === normalizeChoiceKey(nativeResolved.candidateId)
  );
  const requestedLabel = requestedResolved?.label ?? geminiModelDisplayLabel(requestedModel, catalog, successorMap, displayOptions());
  const nativeLabel = nativeResolved?.label ?? geminiModelDisplayLabel(nativeModel, catalog, successorMap, displayOptions());
  const sameLabel = Boolean(requestedLabel && nativeLabel && normalizeChoiceKey(requestedLabel) === normalizeChoiceKey(nativeLabel));
  if (sameId || sameCandidate || sameLabel) return null;

  return {
    nativeModel,
    nativeLabel,
    requestedLabel,
    reason: nativeObserved?.fallbackReason
  };
}

function webFallbackTooltip(fallback: WebFallbackInfo): string {
  if (fallback.reason === 'picker_drift') {
    return t('Gemini Web is currently on {0} (picker drift); GemForge will re-select {1} on the next turn.', [
      fallback.nativeLabel,
      fallback.requestedLabel
    ]);
  }
  if (fallback.reason === 'mode_disabled') {
    return t('Gemini Web switched to {0} because {1} is temporarily disabled; GemForge will re-select {1} when available.', [
      fallback.nativeLabel,
      fallback.requestedLabel
    ]);
  }
  return t('Gemini Web temporarily switched to {0} (high demand); GemForge will re-select {1} when available.', [
    fallback.nativeLabel,
    fallback.requestedLabel
  ]);
}

function paintComposerLabel(): void {
  const node = document.getElementById('geminiComposerModelLabel');
  if (!node) return;
  const { model, reasoningEffort } = geminiComposerSendModel();
  const modelText = () => geminiModelDisplayLabel(model, catalog, successorMap, displayOptions());
  const fallback = activeWebFallback(model);
  const children: Array<Node | string> = [
    el('strong', '', modelText),
    uiText(() => ` · ${effortLabel(reasoningEffort)}`)
  ];
  if (fallback) {
    const badge = el('span', 'gemini-fallback-badge', () => ` · Web: ${fallback.nativeLabel}`);
    badge.dataset.geminiWebFallback = 'true';
    if (fallback.reason) badge.dataset.fallbackReason = fallback.reason;
    ui(badge, 'title', () => webFallbackTooltip(fallback));
    children.push(badge);
    node.dataset.geminiWebFallback = 'true';
  } else {
    delete node.dataset.geminiWebFallback;
  }
  const fullText = () =>
    fallback
      ? `${modelText()} · ${effortLabel(reasoningEffort)} · Web: ${fallback.nativeLabel} — ${webFallbackTooltip(fallback)}`
      : `${modelText()} · ${effortLabel(reasoningEffort)}`;
  node.replaceChildren(...children);
  ui(node, 'title', fullText);
  onComposerPaint?.();
}

function choicesSignature(choices: readonly GeminiChoiceItem[]): string {
  const modelSelect = document.getElementById('geminiComposerModel') as HTMLSelectElement | null;
  const effortSelect = document.getElementById('geminiComposerReasoning') as HTMLSelectElement | null;
  const nativeObserved = composerContext && composerContext.scope !== null && !composerContext.edited
    ? composerContext.observation?.nativeObserved ?? null
    : null;
  return JSON.stringify([
    catalog.state,
    catalog.observedAt,
    activeSlotId,
    activeSlotTier,
    successorMap,
    choices.map(item => [item.id, item.label(), item.efforts]),
    modelSelect?.value ?? '',
    effortSelect?.value ?? '',
    nativeObserved?.model ?? '',
    nativeObserved?.reasoningEffort ?? '',
    nativeObserved?.fallbackReason ?? '',
    nativeObserved?.observedAt ?? 0
  ]);
}

function paintComposerChoices(): void {
  const modelOptions = document.getElementById('geminiComposerModelOptions');
  const effortOptions = document.getElementById('geminiComposerEffortChoices');
  const modelSelect = document.getElementById('geminiComposerModel') as HTMLSelectElement | null;
  const effortSelect = document.getElementById('geminiComposerReasoning') as HTMLSelectElement | null;
  if (!modelOptions || !effortOptions || !modelSelect || !effortSelect) return;

  const choices = geminiModelChoices();
  const signature = choicesSignature(choices);
  if (modelOptions.dataset.signature === signature) return;
  modelOptions.dataset.signature = signature;

  modelOptions.replaceChildren();
  for (const choice of choices) {
    const button = el('button', 'model-choice') as HTMLButtonElement;
    button.type = 'button';
    button.dataset.keepMenu = 'true';
    button.dataset.model = choice.id;
    button.setAttribute('aria-pressed', String(choice.id === modelSelect.value));
    button.append(el('span', '', choice.label), icon('i-check'));
    button.addEventListener('click', event => {
      event.stopPropagation();
      if (modelSelect.value === choice.id) return;
      const focused = document.activeElement === button;
      modelSelect.value = choice.id;
      modelSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
      if (focused) modelOptions.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
    });
    modelOptions.append(button);
  }

  const currentChoice = choices.find(choice => choice.id === modelSelect.value);
  const supported = currentChoice?.efforts ?? [...GEMINI_REASONING_EFFORTS];
  const powerTitle = document.getElementById('geminiComposerPowerTitle');
  const powerModel = document.getElementById('geminiComposerPowerModel');
  if (powerTitle) ui(powerTitle, 'textContent', () => effortLabel(effortSelect.value || 'high'));
  if (powerModel) ui(powerModel, 'textContent', () => geminiModelDisplayLabel(modelSelect.value, catalog, successorMap, displayOptions()));

  effortOptions.replaceChildren();
  for (const power of supported) {
    const button = el('button', 'btn gemini-effort-choice', () => effortLabel(power)) as HTMLButtonElement;
    button.type = 'button';
    button.dataset.keepMenu = 'true';
    button.dataset.effort = power;
    button.setAttribute('aria-pressed', String(power === effortSelect.value));
    button.disabled = supported.length < 2 && supported.includes(effortSelect.value as ReasoningEffort);
    button.addEventListener('click', event => {
      event.stopPropagation();
      if (effortSelect.value === power) return;
      effortSelect.value = power;
      effortSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    effortOptions.append(button);
  }
}

function matchingGeminiUsageLimits(slotId: string | null): ModelUsage[] {
  const entries = geminiUsageLimits.filter(entry => entry.scope === 'gemini');
  if (!entries.length) return [];
  if (slotId) {
    const exact = entries.filter(entry => entry.slotId === slotId);
    if (exact.length) return exact;
    if (activeSlotTier) {
      const byTier = entries.filter(entry => !entry.slotId && entry.tier === activeSlotTier);
      if (byTier.length) return byTier;
    }
    return [];
  }
  if (activeSlotTier) {
    const byTier = entries.filter(entry => entry.tier === activeSlotTier);
    if (byTier.length) {
      const tierSlots = new Set(byTier.map(entry => entry.slotId ?? ''));
      if (tierSlots.size === 1) return byTier;
    }
  }
  const distinctSlots = new Set(entries.map(entry => entry.slotId ?? ''));
  return distinctSlots.size === 1 ? entries : [];
}

function formatGeminiCompactReset(entry: ModelUsage): string | null {
  if (entry.resetAt !== null && Number.isFinite(entry.resetAt)) {
    const resetDate = new Date(entry.resetAt);
    const now = new Date();
    const sameDay =
      resetDate.getFullYear() === now.getFullYear() &&
      resetDate.getMonth() === now.getMonth() &&
      resetDate.getDate() === now.getDate();
    const lang = currentLanguage();
    const timeText = sameDay
      ? resetDate.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      : resetDate.toLocaleString(lang, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    return `resets ${timeText}`;
  }
  const label = entry.resetLabel?.trim();
  return label || null;
}

function formatGeminiContextStatus(slotId: string | null): string {
  const fallback = () =>
    t('Provider context, output, upload and quota unknown. GF local transport: .txt at {0} UTF-16 units, max {1} MiB UTF-8.', [
      GEMINI_LONG_TEXT_THRESHOLD.toLocaleString(),
      GEMINI_LONG_TEXT_MAX_BYTES / 1048576
    ]);
  const matched = matchingGeminiUsageLimits(slotId);
  if (!matched.length) return fallback();
  const sorted = [...matched].sort((a, b) => (a.windowSeconds ?? 0) - (b.windowSeconds ?? 0));
  const parts: string[] = [];
  for (const entry of sorted) {
    const used =
      typeof entry.usedPercent === 'number' && Number.isFinite(entry.usedPercent)
        ? Math.round(entry.usedPercent)
        : entry.remainingPercent !== null
          ? Math.max(0, Math.min(100, Math.round(100 - entry.remainingPercent)))
          : null;
    const left =
      entry.remainingPercent !== null
        ? Math.max(0, Math.min(100, Math.round(entry.remainingPercent)))
        : used !== null
          ? Math.max(0, Math.min(100, 100 - used))
          : null;
    if (used === null && left === null) continue;
    const label = entry.windowSeconds === 604800
      ? 'Weekly'
      : entry.windowSeconds
        ? `${Math.round(entry.windowSeconds / 3600)}h`
        : 'Current';
    const reset = formatGeminiCompactReset(entry);
    if (used !== null && left !== null) {
      parts.push(`${label} ${used}% used (${left}% left${reset ? ` · ${reset}` : ''})`);
    } else if (left !== null) {
      parts.push(`${label} ${left}% left${reset ? ` · ${reset}` : ''}`);
    } else {
      parts.push(`${label} ${used}% used${reset ? ` · ${reset}` : ''}`);
    }
  }
  if (!parts.length) return fallback();
  const tier = sorted.find(entry => entry.tier)?.tier ?? (activeSlotTier === 'pro' || activeSlotTier === 'ultra' ? activeSlotTier : null);
  const header = tier ? `Gemini ${tier.toUpperCase()} quota` : 'Gemini quota';
  return `${header}: ${parts.join(' · ')} · GF .txt at ${GEMINI_LONG_TEXT_THRESHOLD.toLocaleString(currentLanguage())} UTF-16 units (max ${GEMINI_LONG_TEXT_MAX_BYTES / 1048576} MiB).`;
}

function paintContextStatus(): void {
  const contextStatus = document.getElementById('geminiContextStatus');
  if (!contextStatus) return;
  ui(contextStatus, 'textContent', () => formatGeminiContextStatus(currentSlotId()));
}

export function syncGeminiUsageLimits(limits: readonly ModelUsage[]): void {
  geminiUsageLimits = limits.filter(entry => entry.scope === 'gemini');
  geminiUsageFetchedAt = Date.now();
  paintContextStatus();
}

export function refreshGeminiUsageSummary(fresh = false): Promise<void> {
  if (!fresh && geminiUsageFetchedAt > 0 && Date.now() - geminiUsageFetchedAt < GEMINI_USAGE_CACHE_TTL_MS) {
    return Promise.resolve();
  }
  if (geminiUsageFlight && (!fresh || geminiUsageFlightFresh)) return geminiUsageFlight;
  const api = geminiApi();
  if (!api.getUsage) return Promise.resolve();
  const requested = ++geminiUsageGeneration;
  geminiUsageFlightFresh = fresh;
  const work = (async () => {
    const reply = await api.getUsage!(fresh).catch(() => null);
    if (requested !== geminiUsageGeneration || !reply?.ok || !reply.data || !Array.isArray(reply.data.limits)) return;
    geminiUsageLimits = reply.data.limits.filter(entry => entry.scope === 'gemini');
    geminiUsageFetchedAt = Date.now();
    paintContextStatus();
  })();
  const tracked = work.finally(() => {
    if (geminiUsageFlight === tracked) {
      geminiUsageFlight = null;
      geminiUsageFlightFresh = false;
    }
  });
  geminiUsageFlight = tracked;
  return tracked;
}

function paintStatus(): void {
  paintComposerChoices();
  const slotId = currentSlotId();
  const capability = geminiSlotCapabilities(catalog, slotId, activeSlotTier);
  const matchingDiscovery = (catalog.requestedSlotId ?? null) === slotId;
  paintContextStatus();
  const error = () =>
    catalog.error?.startsWith('Model discovery timed out. ')
      ? t('Model discovery timed out. {0}', [t(catalog.error.slice('Model discovery timed out. '.length))])
      : t(catalog.error ?? '');
  const needsEducationDiscovery = activeSlotTier === 'education' && geminiModelChoices().length === 0;
  const message = () =>
    catalog.state === 'pending' && matchingDiscovery
      ? t(catalog.waiting ?? 'Reading your Gemini account’s model choices…')
      : catalog.error && matchingDiscovery
        ? catalog.models.length
          ? t('Refresh failed. Previously observed choices remain available. {0}', [error()])
          : error()
        : needsEducationDiscovery
          ? t('Refresh models for the selected Education / Student account.')
        : capability.observedAt
          ? t('Available in your Gemini account · checked {0}', [
              new Date(capability.observedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
            ])
          : slotId ? t('Reload Gemini models') + ' — ' + t('Picker evidence unknown for this account.') : t('Pair a Gemini account to load live models.');

  for (const id of ['geminiModelStatus', 'geminiComposerModelStatus']) {
    const node = document.getElementById(id);
    if (node) {
      ui(node, 'textContent', message);
      if (id === 'geminiComposerModelStatus') {
        node.hidden = !needsEducationDiscovery && !!capability.observedAt &&
          !(matchingDiscovery && (catalog.state === 'pending' || catalog.error));
      }
    }
  }
  for (const id of ['refreshGeminiModels', 'refreshComposerGeminiModels']) {
    const button = document.getElementById(id) as HTMLButtonElement | null;
    if (button) {
      button.disabled = catalog.state === 'pending';
      if (id === 'refreshComposerGeminiModels') {
        ui(button, 'title', () => (catalog.state === 'pending' ? t('Reading Gemini models') : t('Reload Gemini models')));
        ui(button, 'aria-label', () => (catalog.state === 'pending' ? t('Reading Gemini models') : t('Reload Gemini models')));
      }
    }
  }
  paintComposerLabel();
}

export function refreshGeminiModelCatalog(slotId?: string | null): Promise<void> {
  if (discovery) return discovery;
  const api = geminiApi();
  if (!api.requestGeminiModels) return Promise.resolve();
  const requested = ++generation;
  const targetSlot = slotId !== undefined ? slotId : currentSlotId();
  catalog = { ...catalog, state: 'pending', requestedAt: Date.now(), error: undefined };
  paintStatus();
  const work = (async () => {
    const result = await run(
      targetSlot ? api.requestGeminiModels!(targetSlot) : api.requestGeminiModels!()
    ).catch(() => null);
    if (requested !== generation) return;
    catalog = result
      ? { ...result, models: result.models?.length ? result.models : catalog.models }
      : { ...catalog, state: 'unavailable', error: t('Model discovery could not start.') };
    paintGeminiPair();
    paintComposerContext();
    paintStatus();
  })();
  discovery = work.finally(() => {
    discovery = null;
  });
  return discovery;
}

export function applyGeminiModels(config: Config): void {
  const uiConfig = config.ui as Config['ui'] & { geminiSuccessorMap?: Record<string, string> };
  successorMap = normalizeGeminiSuccessorMap(uiConfig?.geminiSuccessorMap);
  const configuredModel = knownGeminiModelId(config.ui?.defaultChatModel);
  const configuredEffort = isGeminiEffort(config.ui?.defaultChatReasoning) ? config.ui.defaultChatReasoning : 'high';
  ordinaryDefaults = {
    model: configuredModel ?? 'gemini-flagship',
    reasoningEffort: configuredEffort
  };
  paintGeminiPair();
  paintComposerContext();
  paintStatus();

  if (catalogSubscribed && catalog.state !== 'unknown') return;
  const api = geminiApi();
  if (!api.getGeminiModels) return;
  const requested = ++generation;
  void api.getGeminiModels().then(result => {
    if (requested !== generation || !result?.ok || !result.data) return;
    catalog = {
      ...result.data,
      models: result.data.models?.length ? result.data.models : defaultGeminiCatalogModels()
    };
    paintGeminiPair();
    paintComposerContext();
    paintStatus();
  }).catch(() => undefined);
}

export function initGeminiModels(onPaint?: () => void): void {
  onComposerPaint = onPaint;
  const api = geminiApi();
  if (api.onGeminiModelsChanged) {
    catalogSubscribed = true;
    api.onGeminiModelsChanged(value => {
      if (!value) return;
      ++generation;
      catalog = {
        ...value,
        models: value.models?.length ? value.models : defaultGeminiCatalogModels()
      };
      paintGeminiPair();
      paintComposerContext();
      paintStatus();
    });
  }

  const menu = document.getElementById('geminiModelMenu') as HTMLDetailsElement | null;
  menu?.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    menu.open = false;
    menu.querySelector('summary')?.focus();
  });

  const modelSelect = document.getElementById('geminiComposerModel') as HTMLSelectElement | null;
  const effortSelect = document.getElementById('geminiComposerReasoning') as HTMLSelectElement | null;
  modelSelect?.addEventListener('change', () => {
    if (composerContext) composerContext.edited = true;
    paintGeminiPair(modelSelect.value, effortSelect?.value);
    paintStatus();
  });
  effortSelect?.addEventListener('change', () => {
    if (composerContext) composerContext.edited = true;
    paintGeminiPair(modelSelect?.value, effortSelect.value);
    paintStatus();
  });

  for (const id of ['refreshGeminiModels', 'refreshComposerGeminiModels']) {
    document.getElementById(id)?.addEventListener('click', () => {
      void refreshGeminiModelCatalog();
    });
  }

  paintGeminiPair(ordinaryDefaults.model, ordinaryDefaults.reasoningEffort);
  paintStatus();
  void refreshGeminiUsageSummary(false);
}
