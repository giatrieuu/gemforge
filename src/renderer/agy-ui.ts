/**
 * Renderer helper owning AGY CLI status cache, model dropdown population, `agy usage` quota
 * formatting, the composer AGY model popover, and the 1-click Tri-Provider `Rotate Prime (⇄)` menu.
 *
 * Keeps `main.ts` and `chat.ts` thin while enforcing one UI owner for AGY catalog/quota display.
 */

import {
  agyModelQuotaPool,
  agyModelRequiredEffort,
  agyModelSupportsEffort,
  isAgyModelEligible,
  normalizeAgyEffort,
  normalizeAgyMode,
  type AgyEffort,
  type AgyMode,
  type AgyModelOption,
  type AgyQuotaPool,
  type AgyStatusView,
  type AgyUsageWindow,
  type PrimeRotationRequest
} from '../shared/agy.js';
import { providerDisplayName, type ChatProvider } from '../shared/chat-provider.js';
import type { SessionSummary } from '../shared/session.js';
import type { AppState, Config } from '../shared/types.js';
import { formatChatGptCompactQuota, formatGeminiSlotCompactQuota, GEMINI_USAGE_STALE_MS } from './gemini-models.js';

let cachedStatus: AgyStatusView | null = null;
const listeners = new Set<(status: AgyStatusView | null) => void>();

export function getLastAgyStatus(): AgyStatusView | null {
  return cachedStatus;
}

export function setLastAgyStatus(next: AgyStatusView | null): void {
  cachedStatus = next;
  for (const listener of listeners) {
    try { listener(next); } catch { /* ignore */ }
  }
}

export function onAgyStatusUpdated(listener: (status: AgyStatusView | null) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function shortWindowLabel(windowLabel: string): string {
  const lower = windowLabel.toLowerCase();
  if (lower.includes('five hour') || lower.includes('5h') || lower.includes('5-hour')) return '5h';
  if (lower.includes('week')) return 'wk';
  if (lower.includes('day') || lower.includes('daily')) return '1d';
  return windowLabel.slice(0, 12);
}

function freshAgyUsage(status: AgyStatusView | null, now = Date.now()): readonly AgyUsageWindow[] {
  if (!status || !status.usage.length) return [];
  if (typeof status.checkedAt === 'number' && Number.isFinite(status.checkedAt) && now - status.checkedAt > GEMINI_USAGE_STALE_MS) {
    return [];
  }
  return status.usage.filter(row => {
    if (!row.resetsAt) return true;
    const resetMs = Date.parse(row.resetsAt);
    return !(Number.isFinite(resetMs) && resetMs <= now);
  });
}

/** Compact one-line summary for a specific pool (`gemini` or `claude`), e.g. `32% 5h · 74% wk`. */
export function formatPoolQuota(usage: readonly AgyUsageWindow[], pool: AgyQuotaPool, now = Date.now()): string {
  const rows = usage.filter(row => {
    if (row.pool !== pool) return false;
    if (!row.resetsAt) return true;
    const resetMs = Date.parse(row.resetsAt);
    return !(Number.isFinite(resetMs) && resetMs <= now);
  });
  if (rows.length === 0) return '';
  // Put shorter window (5h) before weekly so the tightest constraint reads first.
  const ordered = [...rows].sort((a, b) => {
    const aw = shortWindowLabel(a.window) === '5h' ? 0 : 1;
    const bw = shortWindowLabel(b.window) === '5h' ? 0 : 1;
    return aw - bw;
  });
  return ordered.map(row => `${row.remainingPct}% ${shortWindowLabel(row.window)}`).join(' · ');
}

/** Formats all reported `agy usage` pools into a compact human-readable badge line. */
export function formatAgyUsageLine(usage: readonly AgyUsageWindow[]): string {
  if (!usage.length) return '';
  const parts: string[] = [];
  const gem = formatPoolQuota(usage, 'gemini');
  const claude = formatPoolQuota(usage, 'claude');
  if (gem) parts.push(`Gemini: ${gem}`);
  if (claude) parts.push(`Claude/GPT: ${claude}`);
  return parts.join(' | ');
}

export function eligibleAgyModels(status: AgyStatusView | null): AgyModelOption[] {
  return (status?.models ?? []).filter(isAgyModelEligible);
}

/** Short display parts for the composer model summary button (matching Gemini/ChatGPT formatting). */
export function agyShortModelLabel(modelId: string | null | undefined, status: AgyStatusView | null, effort: AgyEffort): string {
  const raw = String(modelId ?? '').trim();
  const effortLabel = effort === 'xhigh' ? 'XHigh' : 'High';
  if (!raw) return `AGY · Default · ${effortLabel}`;
  const found = status?.models.find(m => m.id === raw || m.label === raw);
  const label = found?.label ?? raw;
  const resolvedId = found?.id ?? raw;
  const pinned = agyModelRequiredEffort(resolvedId);
  if (!agyModelSupportsEffort(resolvedId) || pinned || /\((?:high|xhigh|extra high)\)$/i.test(label)) {
    return `AGY · ${label}`;
  }
  return `AGY · ${label} · ${effortLabel}`;
}

function paintAgySummaryLabel(el: HTMLElement, modelId: string, status: AgyStatusView | null, effort: AgyEffort): void {
  const full = agyShortModelLabel(modelId, status, effort);
  el.title = full;
  const found = modelId ? status?.models.find(m => m.id === modelId || m.label === modelId) : undefined;
  const resolvedId = found?.id ?? modelId;
  const rawLabel = found?.label ?? (modelId || 'Default');
  const compact = rawLabel
    .replace(/^Gemini\s+/i, '')
    .replace(/^Claude\s+/i, '')
    .replace(/\s*\((High|XHigh|Extra high)\)\s*$/i, '')
    .trim() || rawLabel;
  const strong = document.createElement('strong');
  strong.textContent = compact;
  if (!agyModelSupportsEffort(resolvedId)) {
    el.replaceChildren(document.createTextNode('AGY · '), strong);
    return;
  }
  const pinned = agyModelRequiredEffort(resolvedId);
  const effortText = (pinned === 'xhigh' || (!pinned && effort === 'xhigh')) ? 'XHigh' : 'High';
  el.replaceChildren(document.createTextNode('AGY · '), strong, document.createTextNode(` · ${effortText}`));
}

function makeCheckIcon(): HTMLElement {
  const ico = document.createElement('i');
  ico.className = 'ico ph ph-check rotate-prime-check';
  ico.setAttribute('aria-hidden', 'true');
  return ico;
}

function appendHeading(parent: DocumentFragment, title: string, quota = ''): void {
  const h = document.createElement('div');
  h.className = 'rotate-prime-heading';
  const left = document.createElement('span');
  left.textContent = title;
  h.appendChild(left);
  if (quota) {
    const right = document.createElement('span');
    right.className = 'rotate-prime-heading-quota';
    right.textContent = quota;
    h.appendChild(right);
  }
  parent.appendChild(h);
}

function modelGroupName(model: AgyModelOption): 'Claude / GPT' | 'Gemini' | 'Orchestrator' {
  if (agyModelQuotaPool(model.id) === 'claude') return 'Claude / GPT';
  if (/orchestrator/i.test(model.id)) return 'Orchestrator';
  return 'Gemini';
}

/**
 * Populates the Settings `<select id="agyModel">` with eligible (`high`/`xhigh`) discovered models
 * grouped by quota pool, while preserving any previously saved custom slug when offline.
 */
export function populateAgyModelSelect(
  select: HTMLSelectElement,
  status: AgyStatusView | null,
  currentValue: string
): void {
  const wanted = currentValue.trim();
  const eligible = eligibleAgyModels(status);
  const frag = document.createDocumentFragment();

  const defOpt = document.createElement('option');
  defOpt.value = '';
  defOpt.textContent = 'Default AGY model';
  frag.appendChild(defOpt);

  const groups: Record<'Gemini' | 'Claude / GPT' | 'Orchestrator', AgyModelOption[]> = {
    'Gemini': [],
    'Claude / GPT': [],
    'Orchestrator': []
  };
  for (const model of eligible) {
    groups[modelGroupName(model)].push(model);
  }

  let matchedWanted = wanted === '';
  for (const groupLabel of ['Gemini', 'Claude / GPT', 'Orchestrator'] as const) {
    const list = groups[groupLabel];
    if (!list.length) continue;
    const og = document.createElement('optgroup');
    const pool: AgyQuotaPool = groupLabel === 'Claude / GPT' ? 'claude' : 'gemini';
    const quota = status ? formatPoolQuota(freshAgyUsage(status), pool) : '';
    og.label = quota ? `${groupLabel} (${quota})` : groupLabel;
    for (const model of list) {
      const opt = document.createElement('option');
      opt.value = model.id;
      opt.textContent = model.label;
      if (model.id === wanted || model.label === wanted) matchedWanted = true;
      og.appendChild(opt);
    }
    frag.appendChild(og);
  }

  if (wanted && !matchedWanted) {
    const custom = document.createElement('option');
    custom.value = wanted;
    custom.textContent = `${wanted} (saved)`;
    frag.appendChild(custom);
  }

  // Match canonical id when saved value was a human label.
  const canonical = eligible.find(m => m.id === wanted || m.label === wanted)?.id ?? wanted;
  const sigParts: string[] = [];
  for (const child of frag.children) {
    if (child.tagName === 'OPTGROUP') {
      const og = child as HTMLOptGroupElement;
      sigParts.push(`G:${og.label}`);
      for (const opt of og.children) {
        const o = opt as HTMLOptionElement;
        sigParts.push(`O:${o.value}=${o.textContent ?? ''}`);
      }
    } else if (child.tagName === 'OPTION') {
      const o = child as HTMLOptionElement;
      sigParts.push(`O:${o.value}=${o.textContent ?? ''}`);
    }
  }
  const nextSig = sigParts.join('\n');
  if (select.dataset.optionsSig !== nextSig) {
    select.dataset.optionsSig = nextSig;
    select.replaceChildren(frag);
  }
  if (select.value !== canonical && !(document.activeElement === select && select.dataset.edited === 'true')) {
    select.value = canonical;
  }
}

/** Paints the Settings status + usage lines for AGY. */
export function paintAgySettingsStatus(status: AgyStatusView | null, configuredModel?: string | null): void {
  const statusNode = document.getElementById('agyStatusText');
  const usageNode = document.getElementById('agyUsageText');
  const select = document.getElementById('agyModel') as HTMLSelectElement | null;
  if (!status) return;

  const eligibleCount = eligibleAgyModels(status).length;
  const bits = [`AGY: ${status.state}`];
  if (status.version) bits.push(`v${status.version}`);
  if (status.authenticated === true) bits.push(`${eligibleCount}/${status.models.length} models (High/XHigh)`);
  else if (status.authenticated === false) bits.push('auth required');
  bits.push(`${status.configuredMode}+sandbox · ${status.configuredEffort}`);
  if (status.detail && status.state !== 'ready') bits.push(status.detail);
  if (statusNode) statusNode.textContent = bits.join(' · ');

  if (usageNode) {
    const line = formatAgyUsageLine(freshAgyUsage(status));
    usageNode.textContent = line
      ? `Quota remaining — ${line} (single OS keyring login; switch via "agy" → /logout)`
      : 'Quota: click Check to read live usage from agy (single OS keyring login).';
  }

  if (select) {
    // Preserve intentional empty ("Default") or unsaved user selection instead of resurrecting stale server value.
    const desired = select.dataset.edited === 'true'
      ? select.value
      : (configuredModel !== undefined ? (configuredModel ?? '') : (status.configuredModel ?? ''));
    populateAgyModelSelect(select, status, desired);
  }
}

/** Paints the Composer AGY model & effort popover (`#agyModelMenu`). */
export function paintAgyComposerMenu(
  config: Config,
  status: AgyStatusView | null,
  onSelect: (model: string, effort: AgyEffort, keepOpen: boolean) => void
): void {
  const labelEl = document.getElementById('agyComposerModelLabel');
  const powerModelEl = document.getElementById('agyComposerPowerModel');
  const usageEl = document.getElementById('agyComposerUsage');
  const statusEl = document.getElementById('agyComposerModelStatus');
  const effortWrap = document.getElementById('agyComposerEffortChoices');
  const optionsWrap = document.getElementById('agyComposerModelOptions');

  const selectedModel = String(config.ui.agyModel ?? '').trim();
  const selectedEffort: AgyEffort = normalizeAgyEffort(config.ui.agyEffort);
  const selectedMode: AgyMode = normalizeAgyMode(config.ui.agyMode);

  if (labelEl) paintAgySummaryLabel(labelEl, selectedModel, status, selectedEffort);
  if (powerModelEl) {
    const desc = `${selectedModel || 'Default'} · ${selectedMode}+sandbox`;
    powerModelEl.textContent = desc;
    powerModelEl.title = desc;
  }

  if (usageEl) {
    const line = status ? formatAgyUsageLine(freshAgyUsage(status)) : '';
    usageEl.hidden = !line;
    usageEl.textContent = line;
  }

  if (statusEl) {
    if (config.ui.agyEnabled !== true) {
      statusEl.hidden = false;
      statusEl.textContent = 'Enable Antigravity CLI (AGY) in Settings → Models to run AGY turns.';
    } else if (status && status.state !== 'ready') {
      statusEl.hidden = false;
      statusEl.textContent = status.detail || `AGY status: ${status.state}`;
    } else if (!status) {
      statusEl.hidden = false;
      statusEl.textContent = 'Click refresh to load models and live quota from agy.';
    } else {
      statusEl.hidden = true;
      statusEl.textContent = '';
    }
  }

  const supportsEffort = agyModelSupportsEffort(selectedModel);
  const pinned = agyModelRequiredEffort(selectedModel);
  if (effortWrap) {
    const effortSig = JSON.stringify([selectedModel, selectedEffort, pinned, supportsEffort]);
    if (effortWrap.dataset.signature !== effortSig) {
      effortWrap.dataset.signature = effortSig;
      const frag = document.createDocumentFragment();
      for (const effort of ['high', 'xhigh'] as const) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn';
        btn.dataset.keepMenu = 'true';
        btn.textContent = effort === 'xhigh' ? 'Extra high' : 'High';
        btn.setAttribute('aria-pressed', String(supportsEffort && selectedEffort === effort));
        if (!supportsEffort) {
          btn.disabled = true;
          btn.title = `${selectedModel} manages its own reasoning effort`;
        } else if (pinned && pinned !== effort) {
          btn.disabled = true;
          btn.title = `${selectedModel} pins ${pinned} effort`;
        }
        btn.addEventListener('click', event => {
          event.stopPropagation();
          onSelect(selectedModel, effort, true);
        });
        frag.appendChild(btn);
      }
      effortWrap.replaceChildren(frag);
    }
    let hintEl = document.getElementById('agyComposerEffortHint') as HTMLParagraphElement | null;
    if (!supportsEffort) {
      if (!hintEl) {
        hintEl = document.createElement('p');
        hintEl.id = 'agyComposerEffortHint';
        hintEl.className = 'agy-effort-hint';
        effortWrap.after(hintEl);
      }
      const hintText = 'Auto effort — agy CLI rejects --effort on Orchestrator. Pick Carbon/Claude (High) or Neon/Hydrogen (High/XHigh) to set effort.';
      if (hintEl.textContent !== hintText) hintEl.textContent = hintText;
      hintEl.hidden = false;
    } else if (hintEl) {
      hintEl.hidden = true;
    }
  }

  if (optionsWrap) {
    const eligible = eligibleAgyModels(status);
    const agyUsage = freshAgyUsage(status);
    const geminiQuota = status ? formatPoolQuota(agyUsage, 'gemini') : '';
    const claudeQuota = status ? formatPoolQuota(agyUsage, 'claude') : '';
    const optSig = JSON.stringify([selectedModel, selectedEffort, geminiQuota, claudeQuota, eligible.map(m => [m.id, m.label])]);
    if (optionsWrap.dataset.signature === optSig) return;
    optionsWrap.dataset.signature = optSig;

    const frag = document.createDocumentFragment();
    const makeChoice = (id: string, title: string, badge: string, tooltip: string, active: boolean) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'rotate-prime-item';
      btn.setAttribute('aria-pressed', String(active));
      btn.title = tooltip;
      const left = document.createElement('span');
      left.className = 'rotate-prime-name';
      left.textContent = title;
      const tail = document.createElement('span');
      tail.className = 'rotate-prime-tail';
      if (badge) {
        const right = document.createElement('small');
        right.className = 'rotate-prime-meta';
        right.textContent = badge;
        tail.appendChild(right);
      }
      tail.appendChild(makeCheckIcon());
      btn.append(left, tail);
      btn.addEventListener('click', () => {
        const req = agyModelRequiredEffort(id);
        const nextEffort: AgyEffort = req === 'xhigh' ? 'xhigh' : req === 'high' ? 'high' : selectedEffort;
        onSelect(id, nextEffort, false);
      });
      return btn;
    };

    frag.appendChild(makeChoice('', 'Default AGY model', 'Default', 'Use default model configured in agy CLI', selectedModel === ''));

    // Group models by quota pool so quota displays ONCE per heading and full model names stay readable.
    const groups: Record<'Gemini' | 'Claude / GPT' | 'Orchestrator', AgyModelOption[]> = {
      'Gemini': [],
      'Claude / GPT': [],
      'Orchestrator': []
    };
    for (const model of eligible) {
      groups[modelGroupName(model)].push(model);
    }
    for (const groupLabel of ['Gemini', 'Claude / GPT', 'Orchestrator'] as const) {
      const list = groups[groupLabel];
      if (!list.length) continue;
      const pool: AgyQuotaPool = groupLabel === 'Claude / GPT' ? 'claude' : 'gemini';
      const quota = pool === 'claude' ? claudeQuota : geminiQuota;
      appendHeading(frag, groupLabel, quota);
      for (const model of list) {
        const req = agyModelRequiredEffort(model.id);
        const badge = req === 'xhigh' ? 'XHigh' : req === 'high' ? 'High' : '';
        const poolName = pool === 'claude' ? 'Claude/GPT' : 'Gemini';
        const tip = quota ? `${model.label} (${model.id}) — ${poolName}: ${quota}` : `${model.label} (${model.id})`;
        const active = selectedModel === model.id || selectedModel === model.label;
        frag.appendChild(makeChoice(model.id, model.label, badge, tip, active));
      }
    }

    optionsWrap.replaceChildren(frag);
  }
}

export interface GeminiSlotChoice {
  id: string;
  label?: string;
  tier: string;
  valid: boolean;
  active?: boolean;
}

/** Paints the 1-click Tri-Provider `Rotate Prime (⇄)` popover (`#rotatePrimeMenu`). */
export function paintRotatePrimeMenu(
  session: SessionSummary | null,
  appState: AppState | null,
  status: AgyStatusView | null,
  geminiSlots: readonly GeminiSlotChoice[],
  busy: boolean,
  onRotate: (target: PrimeRotationRequest) => void
): void {
  const menu = document.getElementById('rotatePrimeMenu') as HTMLDetailsElement | null;
  const labelEl = document.getElementById('rotatePrimeLabel');
  const optionsEl = document.getElementById('rotatePrimeOptions');
  const noteEl = document.getElementById('rotatePrimeStatus');
  if (!menu || !optionsEl) return;

  const isTopLevel = Boolean(
    session &&
    session.conversationId &&
    session.origin?.kind !== 'worker' &&
    session.origin?.kind !== 'helper'
  );
  menu.hidden = !isTopLevel;
  if (!isTopLevel || !session) {
    menu.open = false;
    return;
  }

  const currentProvider: ChatProvider = session.provider === 'gemini' ? 'gemini' : session.provider === 'agy' ? 'agy' : 'chatgpt';
  const currentName = providerDisplayName(currentProvider);
  const summaryEl = menu.querySelector('summary');
  if (summaryEl) {
    summaryEl.setAttribute('aria-label', busy ? 'Rotate Prime: rotating' : `Rotate Prime: ${currentName}`);
  }
  if (labelEl) {
    labelEl.textContent = busy ? 'Rotating…' : currentName;
    labelEl.title = `Rotate Prime (${currentName})`;
  }

  const validSlots = geminiSlots.filter(s => s.valid);
  const slotQuotas = validSlots.map(slot => ({
    slot,
    quota: formatGeminiSlotCompactQuota(slot.id, slot.tier)
  }));
  const chatGptQuota = formatChatGptCompactQuota();
  const chatReady = Boolean(appState?.bridge?.present || appState?.status?.state === 'connected');
  const agyEnabled = appState?.config?.ui?.agyEnabled === true;
  const agyReady = agyEnabled && status?.state === 'ready' && status.authenticated === true;
  const agyUsage = freshAgyUsage(status);
  const claudeQuota = status ? formatPoolQuota(agyUsage, 'claude') : '';
  const geminiQuota = status ? formatPoolQuota(agyUsage, 'gemini') : '';
  const agyMode: AgyMode = normalizeAgyMode(appState?.config?.ui?.agyMode);
  const eligible = eligibleAgyModels(status);

  const rotateSig = JSON.stringify([
    session.id,
    currentProvider,
    session.selectedModel?.model ?? null,
    busy,
    chatReady,
    agyEnabled,
    status?.state ?? null,
    status?.detail ?? null,
    agyMode,
    claudeQuota,
    geminiQuota,
    chatGptQuota.badge,
    chatGptQuota.tooltip,
    slotQuotas.map(({ slot, quota }) => [slot.id, slot.label ?? '', slot.tier, Boolean(slot.active), quota.badge, quota.tooltip]),
    eligible.map(m => [m.id, m.label])
  ]);
  if (optionsEl.dataset.signature === rotateSig) {
    if (noteEl && !busy) {
      noteEl.textContent = 'Moves via local-history handoff (keeps project, plan, history & workers).';
    }
    return;
  }
  optionsEl.dataset.signature = rotateSig;

  const frag = document.createDocumentFragment();
  const addItem = (
    title: string,
    meta: string,
    disabled: boolean,
    isCurrent: boolean,
    handler: () => void,
    isStatusRow = false,
    tooltip = ''
  ) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = isStatusRow ? 'rotate-prime-item is-status' : 'rotate-prime-item';
    btn.disabled = busy || disabled;
    btn.title = tooltip
      ? `${title}${meta ? ` · ${meta}` : ''} — ${tooltip}`
      : (meta ? `${title} — ${meta}` : title);
    if (isCurrent) btn.setAttribute('aria-current', 'true');
    const left = document.createElement('span');
    left.className = 'rotate-prime-name';
    left.textContent = title;
    const tail = document.createElement('span');
    tail.className = 'rotate-prime-tail';
    if (meta) {
      const right = document.createElement('small');
      right.className = 'rotate-prime-meta';
      right.textContent = meta;
      tail.appendChild(right);
    }
    if (!isStatusRow) tail.appendChild(makeCheckIcon());
    btn.append(left, tail);
    btn.addEventListener('click', () => {
      menu.open = false;
      handler();
    });
    frag.appendChild(btn);
  };

  // 1. Gemini Web paired slots
  appendHeading(frag, 'Gemini Web');
  if (slotQuotas.length === 0) {
    addItem('No paired Gemini account', 'Pair in Settings → Browser', true, false, () => {}, true);
  } else {
    for (const { slot, quota } of slotQuotas) {
      const name = slot.label?.trim() || slot.id;
      const tierTag = slot.tier.toUpperCase();
      const isCur = currentProvider === 'gemini' && Boolean(slot.active);
      const meta = [tierTag, quota.badge, isCur ? 'fresh chat' : ''].filter(Boolean).join(' · ');
      addItem(
        name,
        meta,
        false,
        isCur,
        () => onRotate({ provider: 'gemini', geminiSlotId: slot.id, reason: 'manual' }),
        false,
        quota.tooltip
      );
    }
  }

  // 2. ChatGPT Web
  appendHeading(frag, 'ChatGPT Web');
  const chatBaseMeta = currentProvider === 'chatgpt'
    ? 'Fresh handoff'
    : (chatReady ? 'Ready' : 'Connect browser');
  const chatMeta = chatGptQuota.badge ? `${chatGptQuota.badge} · ${chatBaseMeta}` : chatBaseMeta;
  addItem(
    'ChatGPT Web',
    chatMeta,
    false,
    currentProvider === 'chatgpt',
    () => onRotate({ provider: 'chatgpt', reason: 'manual' }),
    false,
    chatGptQuota.tooltip
  );

  // 3. AGY CLI (split by independent quota pool; quota printed ONCE per heading)
  if (!agyEnabled) {
    appendHeading(frag, `AGY CLI (${agyMode})`);
    addItem('AGY is disabled', 'Enable in Settings → Models', true, false, () => {}, true);
  } else if (status && status.state !== 'ready') {
    appendHeading(frag, `AGY CLI (${agyMode})`);
    addItem(`AGY: ${status.state}`, status.detail || 'Check Settings → Models', true, false, () => {}, true);
  } else {
    const claudeModels = eligible.filter(m => agyModelQuotaPool(m.id) === 'claude');
    const geminiModels = eligible.filter(m => agyModelQuotaPool(m.id) === 'gemini');

    if (claudeModels.length > 0) {
      appendHeading(frag, `AGY · Claude/GPT (${agyMode})`, claudeQuota);
      const topClaude = claudeModels.find(m => m.id === 'claude-opus-5-5-high') ?? claudeModels[0]!;
      const altClaude = claudeModels.find(m => m.id !== topClaude.id);
      for (const cm of [topClaude, ...(altClaude ? [altClaude] : [])]) {
        const eff: AgyEffort = agyModelRequiredEffort(cm.id) === 'xhigh' ? 'xhigh' : 'high';
        addItem(
          cm.label,
          eff === 'xhigh' ? 'XHigh' : 'High',
          !agyReady && status !== null,
          currentProvider === 'agy' && session.selectedModel?.model === cm.id,
          () => onRotate({ provider: 'agy', model: cm.id, reasoningEffort: eff, agyMode, autoResume: true, reason: 'manual' })
        );
      }
    }

    if (geminiModels.length > 0) {
      appendHeading(frag, `AGY · Gemini (${agyMode})`, geminiQuota);
      const picks = [
        geminiModels.find(m => m.id === 'gemini-4-neon-xhigh'),
        geminiModels.find(m => m.id === 'gemini-4-neon-high'),
        geminiModels.find(m => m.id === 'gemini-4-carbon-high')
      ].filter((item, idx, arr): item is AgyModelOption => Boolean(item) && arr.indexOf(item) === idx);
      const list = picks.length ? picks : geminiModels.slice(0, 2);
      for (const gm of list) {
        const eff: AgyEffort = agyModelRequiredEffort(gm.id) === 'xhigh' ? 'xhigh' : 'high';
        addItem(
          gm.label,
          eff === 'xhigh' ? 'XHigh' : 'High',
          !agyReady && status !== null,
          currentProvider === 'agy' && session.selectedModel?.model === gm.id,
          () => onRotate({ provider: 'agy', model: gm.id, reasoningEffort: eff, agyMode, autoResume: true, reason: 'manual' })
        );
      }
    }

    if (eligible.length === 0) {
      appendHeading(frag, `AGY CLI (${agyMode})`);
      addItem(
        'Default AGY model',
        status ? 'Ready' : 'Checking…',
        false,
        currentProvider === 'agy',
        () => onRotate({ provider: 'agy', agyMode, autoResume: true, reason: 'manual' })
      );
    }
  }

  optionsEl.replaceChildren(frag);
  if (noteEl && !busy) {
    noteEl.textContent = 'Moves via local-history handoff (keeps project, plan, history & workers).';
  }
}
