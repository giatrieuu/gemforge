/**
 * Durable, slot-partitioned Gemini Web dynamic model catalog (`state/gemini-models.json`)
 * and symlink-safe DOM selector/phrase override loader (`gemini-dom-rules.json`).
 *
 * Zero coupling to `gemini-main-browser-owner.ts`: `slotId` is treated as an opaque
 * validated identifier (`string | null`), and refreshing one slot never wipes or
 * retires models discovered on other paired slots.
 */
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app } from 'electron';
import { z } from 'zod';
import type { GeminiAccountTier } from '../shared/gemini-account-routing.js';
import {
  MAX_GEMINI_NATIVE_MODES,
  parseGeminiNativeModelLabel,
  type GeminiNativeIdentity
} from '../shared/gemini-model-lifecycle.js';
import {
  defaultGeminiCatalogModels,
  GEMINI_REASONING_EFFORTS,
  geminiCatalogIdForIdentity,
  type GeminiCatalogModelOption,
  type GeminiCatalogModelStatus,
  type GeminiDomRules,
  type GeminiModelCatalog,
  type GeminiSlotModelObservation
} from '../shared/gemini-models.js';
import { REASONING_EFFORTS, type ReasoningEffort } from '../shared/session.js';
import { wakeBrowserWork } from './browser-wake.js';
import { readDurable, writeDurableSoon } from './durable.js';
import { logInfo, logWarn } from './logger.js';

export const MAX_GEMINI_DOM_RULES_BYTES = 32_768;
const DISCOVERY_TIMEOUT_MS = 120_000;
const SLOT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
const MODE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,120}$/;
const MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,79}$/;

const BENIGN_STOP_LABELS = new Set([
  'auto',
  'tự động',
  'tu dong',
  'default',
  'mặc định',
  'mac dinh'
]);

const FALLBACK_GEMINI_DOM_RULES: GeminiDomRules = {
  version: 1,
  modePicker: [
    '[data-test-id="bard-mode-menu-button"]',
    'bard-mode-switcher [data-test-id="bard-mode-menu-button"]',
    'bard-mode-switcher button[aria-haspopup="menu"]'
  ],
  modeMenu: [
    'gem-menu[data-test-id="gem-mode-menu"][role="menu"]',
    '[data-test-id="gem-mode-menu"][role="menu"]'
  ],
  modeOption: [
    'gem-menu-item[role="menuitemradio"][data-mode-id]',
    '[role="menuitemradio"][data-mode-id]'
  ],
  thinkingTrigger: [
    'gem-menu-item[value="thinking_level"]',
    'gem-menu[data-test-id="gem-mode-menu"] gem-menu-item[role="menuitem"]'
  ],
  chatModePill: [
    '[data-test-id="chat-mode-pill"]',
    '[data-test-id="composer-mode-chat"]',
    'input-area-v2 button[role="tab"][aria-selected]'
  ],
  taskModePill: [
    '[data-test-id="task-mode-pill"]',
    '[data-test-id="composer-mode-task"]',
    'input-area-v2 button[role="tab"]'
  ],
  chatModeLabels: ['Cuộc trò chuyện', 'Chat'],
  taskModeLabels: ['Nhiệm vụ', 'Tasks', 'Task'],
  taskContainer: [
    'task-execution-card',
    '[data-test-id="task-container"]',
    'model-response [data-test-id*="task"]',
    'async-task-view'
  ],
  taskBusyIndicator: [
    'task-execution-card [aria-busy="true"]',
    '[data-test-id="task-busy-indicator"]',
    'model-response [aria-busy="true"]',
    '.result-streaming'
  ],
  taskResultBody: [
    'task-execution-card .markdown',
    '[data-test-id="task-result-body"]',
    'message-content .markdown'
  ],
  quotaErrorPhrases: [
    "You've reached your limit",
    'You have reached your usage limit',
    'reached your Gemini',
    'quota exceeded',
    'try again later or switch to another model',
    'Bạn đã đạt đến giới hạn',
    'Đã đạt giới hạn sử dụng',
    'hết lượt sử dụng'
  ],
  unfulfilledErrorPhrases: [
    'I encountered an error doing what you asked. Could you try again?',
    "I'm having a hard time fulfilling your request. Can I help you with something else instead?",
    'Đã xảy ra lỗi khi thực hiện yêu cầu của bạn. Bạn thử lại nhé?',
    'Tôi đang gặp khó khăn khi thực hiện yêu cầu của bạn.'
  ]
};

const domRuleEntrySchema = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine(value => !/[\r\n\x00-\x1f\x7f]/.test(value), 'Control characters are forbidden in DOM rules');

const domRuleListSchema = z.array(domRuleEntrySchema).min(1).max(32);

export const geminiDomRulesSchema = z
  .object({
    version: z.literal(1),
    modePicker: domRuleListSchema,
    modeMenu: domRuleListSchema,
    modeOption: domRuleListSchema,
    thinkingTrigger: domRuleListSchema,
    chatModePill: domRuleListSchema,
    taskModePill: domRuleListSchema,
    chatModeLabels: domRuleListSchema,
    taskModeLabels: domRuleListSchema,
    taskContainer: domRuleListSchema,
    taskBusyIndicator: domRuleListSchema,
    taskResultBody: domRuleListSchema,
    quotaErrorPhrases: domRuleListSchema,
    unfulfilledErrorPhrases: domRuleListSchema
  })
  .strict();

const geminiDomRulesOverrideSchema = z
  .object({
    version: z.literal(1),
    modePicker: domRuleListSchema.optional(),
    modeMenu: domRuleListSchema.optional(),
    modeOption: domRuleListSchema.optional(),
    thinkingTrigger: domRuleListSchema.optional(),
    chatModePill: domRuleListSchema.optional(),
    taskModePill: domRuleListSchema.optional(),
    chatModeLabels: domRuleListSchema.optional(),
    taskModeLabels: domRuleListSchema.optional(),
    taskContainer: domRuleListSchema.optional(),
    taskBusyIndicator: domRuleListSchema.optional(),
    taskResultBody: domRuleListSchema.optional(),
    quotaErrorPhrases: domRuleListSchema.optional(),
    unfulfilledErrorPhrases: domRuleListSchema.optional()
  })
  .strict();

const slotObservationSchema = z
  .object({
    status: z.enum(['available', 'disabled', 'retired']),
    modeId: z.string().regex(MODE_ID_PATTERN).nullable(),
    observedAt: z.number().finite().nonnegative(),
    supportsThinking: z.boolean().optional(),
    efforts: z.array(z.enum(REASONING_EFFORTS)).min(1).max(REASONING_EFFORTS.length).optional()
  })
  .strict();

const persistedModelSchema = z
  .object({
    id: z.string().regex(MODEL_ID_PATTERN),
    candidateId: z.string().min(1).max(80),
    modeId: z.string().regex(MODE_ID_PATTERN).nullable(),
    label: z.string().trim().min(1).max(80),
    generation: z.number().int().min(2).max(99).nullable(),
    nativeName: z.string().trim().min(1).max(80),
    accountTier: z.enum(['pro', 'ultra', 'education']),
    supportsThinking: z.boolean(),
    efforts: z.array(z.enum(REASONING_EFFORTS)).min(1).max(REASONING_EFFORTS.length),
    status: z.enum(['available', 'disabled', 'retired']),
    seeded: z.boolean().optional(),
    observedAt: z.number().finite().positive().nullable(),
    slots: z.record(z.string().regex(SLOT_ID_PATTERN), slotObservationSchema).optional()
  })
  .strict();

const persistedCatalogSchema = z
  .object({
    version: z.literal(1).optional(),
    observedAt: z.number().finite().positive(),
    models: z.array(persistedModelSchema).min(1).max(64)
  })
  .strict();

const progressSchema = z
  .object({
    nonce: z.string().uuid(),
    waiting: z.enum([
      'generating',
      'input_busy',
      'draft',
      'attachments',
      'composer_missing',
      'composer_hidden',
      'inspection_busy',
      'page_unreachable',
      'page_changed',
      'opening',
      'inspecting',
      'inspection_failed',
      'result_unconfirmed',
      'picker_unreadable'
    ])
  })
  .strict();

const waitingReasons: Record<z.infer<typeof progressSchema>['waiting'], string> = {
  generating: 'Gemini is still generating. The running response is left untouched.',
  input_busy: 'Waiting for the current browser input operation to finish.',
  draft: 'An unsent browser draft is protected. Discovery needs an empty composer.',
  attachments: 'Browser attachments are protected. Discovery needs an empty composer.',
  composer_missing: 'Waiting for the Gemini composer to finish loading.',
  composer_hidden: 'The Gemini composer is hidden. Close native settings or dialogs to use this tab.',
  inspection_busy: 'The native Gemini model picker is already being inspected.',
  page_unreachable: 'The browser extension has not answered the Gemini readiness check.',
  page_changed: 'The discovery page changed or closed. Retry to start a new inspection.',
  opening: 'Opening a clean Gemini discovery tab. Existing chats are left untouched.',
  inspecting: 'Reading native Gemini model options and restoring the original selection.',
  inspection_failed: 'The Gemini model inspection did not complete.',
  result_unconfirmed: 'The Gemini model inspection returned without an accepted catalog.',
  picker_unreadable: 'The open Gemini page shows no readable model picker.'
};

const observedModeSchema = z
  .object({
    modeId: z.string().trim().regex(MODE_ID_PATTERN).nullable().optional(),
    label: z.string().min(1).max(160),
    candidateId: z.string().min(1).max(80).nullable().optional(),
    enabled: z.boolean().optional(),
    selected: z.boolean().optional(),
    supportsThinking: z.boolean().optional(),
    efforts: z.array(z.enum(REASONING_EFFORTS)).min(1).max(REASONING_EFFORTS.length).optional()
  })
  .strict();

const observationSchema = z
  .object({
    nonce: z.string().uuid().optional(),
    ok: z.boolean().optional(),
    state: z.enum(['open', 'closed', 'unreadable']).optional(),
    truncated: z.boolean().optional(),
    slotId: z.string().trim().regex(SLOT_ID_PATTERN).nullable().optional(),
    accountTier: z.enum(['pro', 'ultra', 'education']).nullable().optional(),
    supportsThinking: z.boolean().optional(),
    efforts: z.array(z.enum(REASONING_EFFORTS)).min(1).max(REASONING_EFFORTS.length).optional(),
    error: z.string().trim().min(1).max(160).optional(),
    modes: z.array(observedModeSchema).max(32).nullable().optional()
  })
  .strict();

export interface PendingGeminiModelRequest {
  nonce: string;
  expiresAt: number;
  allowOpen: boolean;
  slotId: string | null;
}

export interface ObserveGeminiModelsMeta {
  slotId?: string | null;
  accountTier?: GeminiAccountTier | null;
  passive?: boolean;
}

export interface ConfigureGeminiModelDiscoveryOptions {
  changed: () => void;
  wake?: (nonce: string, allowOpen: boolean, slotId: string | null) => Promise<void>;
  userDataDir?: string | null;
}

let lastProblem: string | null = null;
let catalog: GeminiModelCatalog = {
  state: 'unknown',
  requestedAt: null,
  observedAt: null,
  requestedSlotId: null,
  models: defaultGeminiCatalogModels()
};
let request: PendingGeminiModelRequest | null = null;
let deadline: ReturnType<typeof setTimeout> | null = null;
let launch: { nonce: string; allowOpen: boolean; slotId: string | null; work: Promise<void> } | null = null;
let changed = (): void => {};
let wake: ((nonce: string, allowOpen: boolean, slotId: string | null) => Promise<void>) | null = null;
let configuredUserDataDir: string | null = null;

function normalizeSlotId(slotId: string | null | undefined): string | null {
  if (typeof slotId !== 'string') return null;
  const trimmed = slotId.trim();
  return SLOT_ID_PATTERN.test(trimmed) ? trimmed : null;
}

function mergeMissingBaselineModels(models: GeminiCatalogModelOption[]): GeminiCatalogModelOption[] {
  const existingIds = new Set(models.map(item => item.id));
  const merged: GeminiCatalogModelOption[] = models.map(item => ({
    ...item,
    efforts: [...item.efforts],
    slots: item.slots ? { ...item.slots } : {}
  }));
  for (const seed of defaultGeminiCatalogModels()) {
    if (!existingIds.has(seed.id)) {
      merged.push(seed);
    }
  }
  return merged;
}

export async function restoreGeminiModels(): Promise<void> {
  const saved = persistedCatalogSchema.safeParse(await readDurable('gemini-models'));
  if (!saved.success || request || catalog.state !== 'unknown') return;
  const models = saved.data.models;
  if (
    new Set(models.map(model => model.id)).size !== models.length ||
    models.some(model => new Set(model.efforts).size !== model.efforts.length)
  ) {
    return;
  }
  catalog = {
    state: 'ready',
    requestedAt: null,
    observedAt: saved.data.observedAt,
    requestedSlotId: null,
    models: mergeMissingBaselineModels(models)
  };
}

function failed(error: string): void {
  catalog = {
    ...catalog,
    state: catalog.observedAt !== null ? 'ready' : 'unavailable',
    waiting: undefined,
    error
  };
}

export function configureGeminiModelDiscovery(options: ConfigureGeminiModelDiscoveryOptions): void {
  changed = options.changed;
  wake = options.wake ?? null;
  if (options.userDataDir !== undefined) {
    configuredUserDataDir = options.userDataDir;
  }
}

function scheduleDeadline(at: number): void {
  if (deadline) clearTimeout(deadline);
  deadline = setTimeout(() => {
    deadline = null;
    expire();
    changed();
    wakeBrowserWork();
  }, Math.max(0, at - Date.now()));
  deadline.unref?.();
}

function expire(): void {
  if (request && Date.now() >= request.expiresAt) {
    logInfo(`gemini model discovery expired id=${request.nonce}`);
    request = null;
    failed(
      `Gemini model discovery timed out. ${
        lastProblem ??
        catalog.waiting ??
        'Check the paired Gemini browser profile and signed-in page, then retry.'
      }`
    );
  }
}

export function getGeminiModels(): GeminiModelCatalog {
  expire();
  return structuredClone(catalog);
}

export function requestGeminiModels(
  allowOpen = true,
  slotId: string | null = null
): GeminiModelCatalog {
  expire();
  const normalizedSlot = normalizeSlotId(slotId);
  if (!request) {
    const now = Date.now();
    request = {
      nonce: randomUUID(),
      expiresAt: now + DISCOVERY_TIMEOUT_MS,
      allowOpen,
      slotId: normalizedSlot
    };
    logInfo(`gemini model discovery requested id=${request.nonce} slot=${normalizedSlot ?? 'default'}`);
    lastProblem = null;
    catalog = {
      ...catalog,
      state: 'pending',
      requestedAt: now,
      requestedSlotId: normalizedSlot,
      waiting: undefined,
      error: undefined
    };
    scheduleDeadline(request.expiresAt);
    changed();
    wakeBrowserWork();
  } else {
    const promotedOpen = allowOpen && !request.allowOpen;
    const retargetedSlot = normalizedSlot !== null && request.slotId !== normalizedSlot;
    if (promotedOpen || retargetedSlot) {
      if (promotedOpen) request.allowOpen = true;
      if (retargetedSlot) request.slotId = normalizedSlot;
      request.expiresAt = Date.now() + DISCOVERY_TIMEOUT_MS;
      catalog = { ...catalog, requestedSlotId: request.slotId };
      scheduleDeadline(request.expiresAt);
      changed();
      wakeBrowserWork();
    }
  }
  return getGeminiModels();
}

export async function startGeminiModelDiscovery(
  allowOpen = true,
  slotId: string | null = null
): Promise<GeminiModelCatalog> {
  const normalizedSlot = normalizeSlotId(slotId);
  if (!allowOpen && catalog.state !== 'unknown' && normalizedSlot === null) {
    return getGeminiModels();
  }
  requestGeminiModels(allowOpen, normalizedSlot);
  const nonce = request!.nonce;
  if (
    !launch ||
    launch.nonce !== nonce ||
    (request!.allowOpen && !launch.allowOpen) ||
    request!.slotId !== launch.slotId
  ) {
    const previous = launch?.nonce === nonce ? launch.work : null;
    const attempt = {
      nonce,
      allowOpen: request!.allowOpen,
      slotId: request!.slotId,
      work: Promise.resolve()
    };
    const work = (async () => {
      try {
        if (previous) await previous;
        if (request?.nonce !== nonce) return;
        if (!wake) throw new Error('Gemini model discovery is not ready');
        await wake(nonce, attempt.allowOpen, attempt.slotId);
        logInfo(`gemini model discovery browser wake dispatched id=${nonce}`);
      } catch (error) {
        if (request?.nonce !== nonce) return;
        request = null;
        if (deadline) clearTimeout(deadline);
        deadline = null;
        failed(`${(error as Error).message}. Retry Gemini model discovery.`.slice(0, 240));
        changed();
        wakeBrowserWork();
      }
    })();
    attempt.work = work;
    launch = attempt;
    void work.finally(() => {
      if (launch === attempt) launch = null;
    });
  }
  await Promise.resolve();
  return getGeminiModels();
}

export function pendingGeminiModelRequest(): PendingGeminiModelRequest | null {
  expire();
  return request ? { ...request } : null;
}

function isBenignStopLabel(label: string): boolean {
  const cleaned = label.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  const stripped = cleaned.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd');
  return BENIGN_STOP_LABELS.has(cleaned) || BENIGN_STOP_LABELS.has(stripped);
}

function aggregateStatusFromSlots(
  slots: Record<string, GeminiSlotModelObservation>,
  fallback: GeminiCatalogModelStatus
): GeminiCatalogModelStatus {
  const values = Object.values(slots);
  if (values.length === 0) return fallback;
  if (values.some(entry => entry.status === 'available')) return 'available';
  if (values.some(entry => entry.status === 'disabled')) return 'disabled';
  return 'retired';
}

function discoveryErrorMessage(code: string | undefined): string {
  if (code === 'picker_unavailable') {
    return 'Gemini\'s native model picker could not be read. Check the loaded Gemini page in the paired browser, close dialogs, then retry.';
  }
  if (code === 'restore_failed') {
    return 'The original Gemini model selection could not be restored. Check the native picker before retrying.';
  }
  if (code === 'picker_close_failed') {
    return 'The native Gemini model picker did not close. Close it before retrying.';
  }
  return 'Gemini model choices could not be confirmed. Check the native picker in the paired browser, then retry.';
}

export function observeGeminiModels(
  raw: unknown,
  meta?: ObserveGeminiModelsMeta
): boolean {
  expire();

  const pendingProgress = progressSchema.safeParse(raw);
  if (pendingProgress.success) {
    if (!request || pendingProgress.data.nonce !== request.nonce) return false;
    const waiting = waitingReasons[pendingProgress.data.waiting];
    if (!['opening', 'inspecting'].includes(pendingProgress.data.waiting)) {
      lastProblem = waiting;
    }
    if (catalog.waiting !== waiting) {
      catalog = { ...catalog, waiting };
      logInfo(`gemini model discovery waiting id=${request.nonce} reason=${pendingProgress.data.waiting}`);
      changed();
    }
    return true;
  }

  const parsed = observationSchema.safeParse(raw);
  if (!parsed.success) return false;
  const data = parsed.data;

  // Nonce-bearing reports must strictly match the active discovery request.
  if (data.nonce !== undefined) {
    if (!request || data.nonce !== request.nonce) return false;
  } else if (request && meta?.passive !== true && meta === undefined && data.slotId === undefined && data.accountTier === undefined) {
    return false;
  }

  const normalizedSlot = normalizeSlotId(meta?.slotId ?? data.slotId ?? request?.slotId ?? null);
  const accountTier: GeminiAccountTier =
    meta?.accountTier ??
    data.accountTier ??
    (normalizedSlot && /^ultra(?:$|[-:])/i.test(normalizedSlot) ? 'ultra' : 'pro');
  // Education entitlements belong to an authenticated exact account slot, not
  // to a guessed tier or an unscoped discovery from a different browser.
  if (accountTier === 'education' && (!normalizedSlot || meta?.accountTier !== 'education' || meta.slotId !== normalizedSlot)) return false;
  const slotKey = normalizedSlot ?? `tier:${accountTier}`;

  const rawModes = data.modes ?? [];
  const truncated = data.truncated === true || rawModes.length > MAX_GEMINI_NATIVE_MODES;
  const explicitOk =
    typeof data.ok === 'boolean'
      ? data.ok && (data.state === undefined || data.state === 'open') && !data.error
      : data.state !== undefined
        ? data.state === 'open' && !data.error
        : !data.error && Array.isArray(data.modes);

  type ParsedModeItem = {
    identity: GeminiNativeIdentity;
    modeId: string | null;
    enabled: boolean;
    supportsThinking?: boolean;
    efforts?: ReasoningEffort[];
  };

  const validModes: ParsedModeItem[] = [];
  const seenCandidates = new Set<string>();
  let malformedMode = false;

  if (Array.isArray(data.modes)) {
    for (const item of rawModes.slice(0, MAX_GEMINI_NATIVE_MODES)) {
      if (item.efforts && new Set(item.efforts).size !== item.efforts.length) {
        return false;
      }
      const identity = parseGeminiNativeModelLabel(item.label);
      if (!identity) {
        if (!isBenignStopLabel(item.label)) malformedMode = true;
        continue;
      }
      if (item.candidateId && item.candidateId !== identity.candidateId) {
        return false;
      }
      if (seenCandidates.has(identity.candidateId)) {
        // Ambiguous duplicate model rows in the same menu never mutate the catalog.
        return false;
      }
      seenCandidates.add(identity.candidateId);
      validModes.push({
        identity,
        modeId: item.modeId ?? null,
        enabled: item.enabled !== false,
        supportsThinking: item.supportsThinking,
        efforts: item.efforts
      });
    }
  }

  if (data.efforts && new Set(data.efforts).size !== data.efforts.length) {
    return false;
  }

  const settlesRequest =
    request !== null &&
    (data.nonce === request.nonce ||
      (data.nonce === undefined &&
        meta?.passive !== true &&
        (request.slotId === null || request.slotId === normalizedSlot)));

  const ok = explicitOk && validModes.length > 0 && !malformedMode;

  if (!ok) {
    if (!settlesRequest) return false;
    logInfo(
      `gemini model discovery failed id=${request!.nonce} slot=${slotKey} error=${data.error ?? 'unconfirmed'}`
    );
    failed(discoveryErrorMessage(data.error));
    request = null;
    if (deadline) clearTimeout(deadline);
    deadline = null;
    changed();
    wakeBrowserWork();
    return true;
  }

  const now = Date.now();
  const nextModels: GeminiCatalogModelOption[] = catalog.models.map(item => ({
    ...item,
    efforts: [...item.efforts],
    slots: item.slots ? structuredClone(item.slots) : {}
  }));
  const seenModelIds = new Set<string>();

  for (const mode of validModes) {
    const id = geminiCatalogIdForIdentity(accountTier, mode.identity);
    seenModelIds.add(id);
    const label =
      mode.identity.generation !== null
        ? `${mode.identity.generation} ${mode.identity.nativeName}`
        : mode.identity.nativeName;
    const slotStatus: GeminiCatalogModelStatus = mode.enabled ? 'available' : 'disabled';
    const existingIndex = nextModels.findIndex(entry => entry.id === id);
    const observedThinking = mode.supportsThinking ?? data.supportsThinking;
    const observedEfforts = mode.efforts ?? data.efforts;
    const slotObservation = {
      ...(observedThinking === undefined ? {} : { supportsThinking: observedThinking }),
      ...(observedEfforts === undefined ? {} : { efforts: [...observedEfforts] })
    };

    if (existingIndex >= 0) {
      const existing = nextModels[existingIndex]!;
      const nextSlots: Record<string, GeminiSlotModelObservation> = {
        ...(existing.slots ?? {}),
        [slotKey]: {
          status: slotStatus,
          modeId: mode.modeId ?? existing.slots?.[slotKey]?.modeId ?? null,
          observedAt: now,
          ...slotObservation
        }
      };
      nextModels[existingIndex] = {
        ...existing,
        candidateId: mode.identity.candidateId,
        modeId: mode.modeId ?? existing.modeId,
        label,
        generation: mode.identity.generation,
        nativeName: mode.identity.nativeName,
        accountTier,
        supportsThinking:
          mode.supportsThinking ?? data.supportsThinking ?? existing.supportsThinking,
        efforts: mode.efforts
          ? [...mode.efforts]
          : data.efforts
            ? [...data.efforts]
            : [...existing.efforts],
        seeded: false,
        observedAt: now,
        slots: nextSlots,
        status: aggregateStatusFromSlots(nextSlots, slotStatus)
      };
    } else {
      const nextSlots: Record<string, GeminiSlotModelObservation> = {
        [slotKey]: {
          status: slotStatus,
          modeId: mode.modeId,
          observedAt: now,
          ...slotObservation
        }
      };
      nextModels.push({
        id,
        candidateId: mode.identity.candidateId,
        modeId: mode.modeId,
        label,
        generation: mode.identity.generation,
        nativeName: mode.identity.nativeName,
        accountTier,
        supportsThinking: mode.supportsThinking ?? data.supportsThinking ?? true,
        efforts: mode.efforts
          ? [...mode.efforts]
          : data.efforts
            ? [...data.efforts]
            : [...GEMINI_REASONING_EFFORTS],
        status: slotStatus,
        seeded: false,
        observedAt: now,
        slots: nextSlots
      });
    }
  }

  // Retire missing modes ONLY for this exact `slotKey` when `!truncated && ok && modes.length > 0`.
  if (!truncated && ok && validModes.length > 0) {
    for (let i = 0; i < nextModels.length; i++) {
      const entry = nextModels[i]!;
      if (seenModelIds.has(entry.id)) continue;

      const entrySlots = entry.slots ?? {};
      if (Object.prototype.hasOwnProperty.call(entrySlots, slotKey)) {
        const updatedSlots: Record<string, GeminiSlotModelObservation> = {
          ...entrySlots,
          [slotKey]: {
            ...entrySlots[slotKey]!,
            status: 'retired',
            observedAt: now
          }
        };
        nextModels[i] = {
          ...entry,
          seeded: false,
          slots: updatedSlots,
          status: aggregateStatusFromSlots(updatedSlots, 'retired')
        };
      } else if (
        entry.accountTier === accountTier &&
        entry.seeded === true &&
        Object.keys(entrySlots).length === 0
      ) {
        const updatedSlots: Record<string, GeminiSlotModelObservation> = {
          [slotKey]: {
            status: 'retired',
            modeId: entry.modeId,
            observedAt: now
          }
        };
        nextModels[i] = {
          ...entry,
          seeded: false,
          slots: updatedSlots,
          status: 'retired'
        };
      }
    }
  }

  logInfo(
    `gemini model discovery observed slot=${slotKey} tier=${accountTier} modes=${validModes.length} truncated=${truncated}`
  );

  if (settlesRequest) {
    request = null;
    if (deadline) clearTimeout(deadline);
    deadline = null;
  }

  catalog = {
    state: 'ready',
    requestedAt: request ? catalog.requestedAt : null,
    requestedSlotId: request ? request.slotId : null,
    observedAt: now,
    models: nextModels,
    waiting: request ? catalog.waiting : undefined,
    error: undefined
  };

  writeDurableSoon('gemini-models', {
    version: 1,
    observedAt: now,
    models: nextModels
  });
  changed();
  wakeBrowserWork();
  return true;
}

function safeReadBoundedJsonFile(
  filePath: string,
  parentDirToVerify?: string | null
): { status: 'missing' } | { status: 'invalid'; reason: string } | { status: 'ok'; value: unknown } {
  try {
    if (parentDirToVerify) {
      const dirStat = lstatSync(parentDirToVerify);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        return { status: 'invalid', reason: 'parent_not_real_directory' };
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { status: 'missing' };
    return { status: 'invalid', reason: code ?? 'parent_stat_failed' };
  }

  let stat;
  try {
    stat = lstatSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { status: 'missing' };
    return { status: 'invalid', reason: code ?? 'stat_failed' };
  }

  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { status: 'invalid', reason: stat.isSymbolicLink() ? 'symlink_rejected' : 'not_regular_file' };
  }
  if (stat.size <= 0 || stat.size > MAX_GEMINI_DOM_RULES_BYTES) {
    return { status: 'invalid', reason: 'size_out_of_bounds' };
  }

  try {
    const raw = readFileSync(filePath, 'utf8');
    if (Buffer.byteLength(raw, 'utf8') > MAX_GEMINI_DOM_RULES_BYTES) {
      return { status: 'invalid', reason: 'size_out_of_bounds' };
    }
    return { status: 'ok', value: JSON.parse(raw) as unknown };
  } catch {
    return { status: 'invalid', reason: 'json_parse_failed' };
  }
}

function bundledDomRulesCandidates(explicitResourcesDir?: string | null): string[] {
  const candidates: string[] = [];
  if (explicitResourcesDir) {
    candidates.push(path.join(explicitResourcesDir, 'gemini-dom-rules.json'));
  }
  try {
    if (app?.isPackaged === true && process.resourcesPath) {
      candidates.push(path.join(process.resourcesPath, 'gemini-dom-rules.json'));
      candidates.push(path.join(process.resourcesPath, 'resources', 'gemini-dom-rules.json'));
    }
  } catch {
    // Ignore when running outside Electron.
  }
  try {
    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(path.resolve(moduleDir, '../../resources/gemini-dom-rules.json'));
  } catch {
    // Ignore if import.meta.url cannot resolve to a local path.
  }
  try {
    if (app?.getAppPath) {
      candidates.push(path.join(app.getAppPath(), 'resources', 'gemini-dom-rules.json'));
    }
  } catch {
    // Ignore when Electron app is unavailable.
  }
  candidates.push(path.join(process.cwd(), 'resources', 'gemini-dom-rules.json'));
  return [...new Set(candidates)];
}

function loadDefaultGeminiDomRules(explicitResourcesDir?: string | null): GeminiDomRules {
  for (const candidate of bundledDomRulesCandidates(explicitResourcesDir)) {
    const read = safeReadBoundedJsonFile(candidate);
    if (read.status !== 'ok') continue;
    const validated = geminiDomRulesSchema.safeParse(read.value);
    if (validated.success) {
      return validated.data;
    }
  }
  return structuredClone(FALLBACK_GEMINI_DOM_RULES);
}

function resolveUserDataDir(
  options?: string | { userDataDir?: string | null; resourcesDir?: string | null } | null
): string | null {
  if (typeof options === 'string') return options.trim() || null;
  if (options && typeof options === 'object' && options.userDataDir !== undefined) {
    return options.userDataDir?.trim() || null;
  }
  if (configuredUserDataDir) return configuredUserDataDir;
  try {
    return app?.getPath?.('userData') || null;
  } catch {
    return null;
  }
}

/**
 * Load validated Gemini DOM rules from `<userData>/gemini-dom-rules.json`
 * (symlink-safe `lstatSync`, `size <= 32768`, strict Zod validation), falling
 * back cleanly to `resources/gemini-dom-rules.json` on missing or invalid overrides.
 */
export function getGeminiDomRules(
  options?: string | { userDataDir?: string | null; resourcesDir?: string | null } | null
): GeminiDomRules {
  const resourcesDir =
    options && typeof options === 'object' ? (options.resourcesDir ?? null) : null;
  const defaults = loadDefaultGeminiDomRules(resourcesDir);
  const userDataDir = resolveUserDataDir(options);
  if (!userDataDir) return structuredClone(defaults);

  const overridePath = path.join(userDataDir, 'gemini-dom-rules.json');
  const read = safeReadBoundedJsonFile(overridePath, userDataDir);
  if (read.status === 'missing') {
    return structuredClone(defaults);
  }
  if (read.status === 'invalid') {
    logWarn(`ignoring invalid gemini-dom-rules.json override (${read.reason})`);
    return structuredClone(defaults);
  }

  const validated = geminiDomRulesOverrideSchema.safeParse(read.value);
  if (!validated.success) {
    logWarn('ignoring invalid gemini-dom-rules.json override (schema_validation_failed)');
    return structuredClone(defaults);
  }

  return structuredClone({
    ...defaults,
    ...validated.data
  });
}

export function resetGeminiModelsForTests(): void {
  if (deadline) clearTimeout(deadline);
  deadline = null;
  launch = null;
  request = null;
  lastProblem = null;
  configuredUserDataDir = null;
  changed = () => {};
  wake = null;
  catalog = {
    state: 'unknown',
    requestedAt: null,
    observedAt: null,
    requestedSlotId: null,
    models: defaultGeminiCatalogModels()
  };
}
