import { ui, uiText, t } from './i18n.js';
import {
  GEMINI_MODEL_ALIASES,
  GEMINI_REASONING_EFFORTS,
  defaultGeminiCatalogModels,
  geminiModelDisplayLabel,
  isGeminiLegacyModelId,
  isGeminiModelAlias,
  normalizeGeminiSuccessorMap,
  resolveGeminiModel,
  type GeminiModelCatalog,
  type GeminiSuccessorMap
} from '../shared/gemini-models.js';
import type { Config } from '../shared/types.js';
import type { ReasoningEffort } from '../shared/session.js';
import { el, icon, run } from './dom.js';

type GeminiReply<T> = { ok: true; data: T } | { ok: false; error: string };
interface GeminiPreloadBridge {
  getGeminiModels?: () => Promise<GeminiReply<GeminiModelCatalog>>;
  requestGeminiModels?: (slotId?: string | null) => Promise<GeminiReply<GeminiModelCatalog>>;
  onGeminiModelsChanged?: (listener: (catalog: GeminiModelCatalog) => void) => () => void;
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
let activeSlotTier: 'pro' | 'ultra' | null = null;
let generation = 0;
let discovery: Promise<void> | null = null;
let catalogSubscribed = false;
let onComposerPaint: (() => void) | undefined;

type ObservedSelection = { model: string; reasoningEffort?: ReasoningEffort; observedAt: number };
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

export function setGeminiActiveSlot(slotId: string | null | undefined, tier?: 'pro' | 'ultra' | null): void {
  activeSlotId = slotId?.trim() || null;
  if (tier !== undefined) activeSlotTier = tier ?? null;
  paintGeminiPair();
  paintComposerContext();
  paintStatus();
}

export function getGeminiCatalogSnapshot(): GeminiModelCatalog {
  return catalog;
}

export interface GeminiChoiceItem {
  id: string;
  label: () => string;
  efforts: ReasoningEffort[];
}

export function geminiModelChoices(): GeminiChoiceItem[] {
  const choices: GeminiChoiceItem[] = [];
  const seen = new Set<string>();
  const seenCandidateIds = new Set<string>();
  const seenLabels = new Set<string>();
  const normalizeKey = (value: string | null | undefined): string =>
    (value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const matchesActiveTier = (tier: 'pro' | 'ultra' | null | undefined): boolean =>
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
      const candidateKey = normalizeKey(concreteMeta.candidateId);
      const labelKey = normalizeKey(concreteMeta.label ?? geminiModelDisplayLabel(id, catalog, successorMap, displayOptions()));
      if ((candidateKey && seenCandidateIds.has(candidateKey)) || (labelKey && seenLabels.has(labelKey))) return;
      if (candidateKey) seenCandidateIds.add(candidateKey);
      if (labelKey) seenLabels.add(labelKey);
    }
    seen.add(id);
    const valid = efforts.filter(isGeminiEffort);
    choices.push({
      id,
      label: () => geminiModelDisplayLabel(id, catalog, successorMap, displayOptions()),
      efforts: valid.length ? valid : [...GEMINI_REASONING_EFFORTS]
    });
  };

  for (const alias of GEMINI_MODEL_ALIASES) {
    add(alias, GEMINI_REASONING_EFFORTS);
  }
  for (const model of catalog.models) {
    if (model.status === 'available' && !model.seeded && matchesActiveTier(model.accountTier)) {
      add(model.id, model.supportsThinking === false ? ['high'] : model.efforts, {
        candidateId: model.candidateId,
        label: model.label
      });
    }
  }
  for (const model of catalog.models) {
    if (model.status === 'available' && model.seeded && matchesActiveTier(model.accountTier)) {
      add(model.id, model.supportsThinking === false ? ['high'] : model.efforts, {
        candidateId: model.candidateId,
        label: model.label
      });
    }
  }
  for (const legacyId of LEGACY_RENDERED_IDS) {
    if (activeSlotTier && legacyTierFor(legacyId) !== activeSlotTier) continue;
    const entry = catalog.models.find(item => item.id === legacyId);
    add(legacyId, entry ? (entry.supportsThinking === false ? ['high'] : entry.efforts) : GEMINI_REASONING_EFFORTS, {
      candidateId: entry?.candidateId ?? `g4-${legacyId}`,
      label: geminiModelDisplayLabel(legacyId, catalog, successorMap, displayOptions())
    });
  }
  return choices;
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
  value: string
): void {
  const desired = choices.map(choice => {
    const node = el('option', '', choice.label) as HTMLOptionElement;
    node.value = choice.id;
    return node;
  });
  if (value && !choices.some(choice => choice.id === value)) {
    const extra = el('option', '', () => geminiModelDisplayLabel(value, catalog, successorMap, displayOptions())) as HTMLOptionElement;
    extra.value = value;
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
  const nextModel = (modelValue ?? modelSelect.value) || ordinaryDefaults.model || 'gemini-flagship';
  const matched = choices.find(choice => choice.id === nextModel);
  const supported = matched?.efforts ?? [...GEMINI_REASONING_EFFORTS];
  const rawEffort = effortValue ?? effortSelect.value;
  const nextEffort: ReasoningEffort = supported.includes(rawEffort as ReasoningEffort)
    ? (rawEffort as ReasoningEffort)
    : supported.includes('high')
      ? 'high'
      : supported[0] ?? 'high';

  syncSelect(modelSelect, choices, nextModel);
  syncSelect(
    effortSelect,
    supported.map(id => ({ id, label: () => effortLabel(id) })),
    nextEffort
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
    const modelId = knownGeminiModelId(observed.model) ?? observed.model;
    paintGeminiPair(modelId, observed.reasoningEffort ?? ordinaryDefaults.reasoningEffort);
  } else {
    paintGeminiPair(ordinaryDefaults.model, ordinaryDefaults.reasoningEffort);
  }
}

export function applyGeminiComposerSessionModel(scope: string | null, observation: ObservedSelection | null): void {
  if (!composerContext || composerContext.scope !== scope) {
    composerContext = { scope, observation, edited: false };
  } else if (observation && (!composerContext.observation || observation.observedAt >= composerContext.observation.observedAt)) {
    composerContext.observation = observation;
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

function paintComposerLabel(): void {
  const node = document.getElementById('geminiComposerModelLabel');
  if (!node) return;
  const { model, reasoningEffort } = geminiComposerSendModel();
  const modelText = () => geminiModelDisplayLabel(model, catalog, successorMap, displayOptions());
  const fullText = () => `${modelText()} · ${effortLabel(reasoningEffort)}`;
  node.replaceChildren(el('strong', '', modelText), uiText(() => ` · ${effortLabel(reasoningEffort)}`));
  ui(node, 'title', fullText);
  onComposerPaint?.();
}

function choicesSignature(choices: readonly GeminiChoiceItem[]): string {
  const modelSelect = document.getElementById('geminiComposerModel') as HTMLSelectElement | null;
  const effortSelect = document.getElementById('geminiComposerReasoning') as HTMLSelectElement | null;
  return JSON.stringify([
    catalog.state,
    catalog.observedAt,
    activeSlotId,
    activeSlotTier,
    successorMap,
    choices.map(item => [item.id, item.label(), item.efforts]),
    modelSelect?.value ?? '',
    effortSelect?.value ?? ''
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
    button.disabled = supported.length < 2;
    button.addEventListener('click', event => {
      event.stopPropagation();
      if (effortSelect.value === power) return;
      effortSelect.value = power;
      effortSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    effortOptions.append(button);
  }
}

function paintStatus(): void {
  paintComposerChoices();
  const error = () =>
    catalog.error?.startsWith('Model discovery timed out. ')
      ? t('Model discovery timed out. {0}', [t(catalog.error.slice('Model discovery timed out. '.length))])
      : t(catalog.error ?? '');
  const message = () =>
    catalog.state === 'pending'
      ? t(catalog.waiting ?? 'Reading your Gemini account’s model choices…')
      : catalog.error
        ? catalog.models.length
          ? t('Refresh failed. Previously observed choices remain available. {0}', [error()])
          : error()
        : catalog.state === 'ready' && catalog.observedAt
          ? t('Available in your Gemini account · checked {0}', [
              new Date(catalog.observedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
            ])
          : t('Pair a Gemini account to load live models.');

  for (const id of ['geminiModelStatus', 'geminiComposerModelStatus']) {
    const node = document.getElementById(id);
    if (node) {
      ui(node, 'textContent', message);
      if (id === 'geminiComposerModelStatus') {
        node.hidden = (catalog.state === 'ready' || catalog.state === 'unknown') && !catalog.error;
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
}
