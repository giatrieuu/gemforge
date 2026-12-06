/**
 * Renderer helper owning AGY CLI status cache, model dropdown population, `agy usage` quota
 * formatting, the composer AGY model popover, and the 1-click Tri-Provider `Rotate Prime (⇄)` menu.
 *
 * Keeps `main.ts` and `chat.ts` thin while enforcing one UI owner for AGY catalog/quota display.
 */

import {
  agyModelQuotaPool,
  agyModelRequiredEffort,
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

/** Compact one-line summary for a specific pool (`gemini` or `claude`), e.g. `32% 5h · 74% wk`. */
export function formatPoolQuota(usage: readonly AgyUsageWindow[], pool: AgyQuotaPool): string {
  const rows = usage.filter(row => row.pool === pool);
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
  return parts.join('  |  ');
}

export function eligibleAgyModels(status: AgyStatusView | null): AgyModelOption[] {
  return (status?.models ?? []).filter(isAgyModelEligible);
}

/** Friendly short display label for the composer model button. */
export function agyShortModelLabel(modelId: string | null | undefined, status: AgyStatusView | null, effort: AgyEffort): string {
  const raw = String(modelId ?? '').trim();
  if (!raw) return `AGY · Default (${effort === 'xhigh' ? 'XHigh' : 'High'})`;
  const found = status?.models.find(m => m.id === raw || m.label === raw);
  const label = found?.label ?? raw;
  return `AGY · ${label}`;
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
    const quota = status ? formatPoolQuota(status.usage, pool) : '';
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

  select.replaceChildren(frag);
  // Match canonical id when saved value was a human label.
  const canonical = eligible.find(m => m.id === wanted || m.label === wanted)?.id ?? wanted;
  select.value = canonical;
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
    const line = formatAgyUsageLine(status.usage);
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
  onSelect: (model: string, effort: AgyEffort) => void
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
  const shortLabel = agyShortModelLabel(selectedModel, status, selectedEffort);

  if (labelEl) labelEl.textContent = shortLabel;
  if (powerModelEl) powerModelEl.textContent = `${selectedModel || 'Default'} · ${selectedMode}+sandbox`;

  if (usageEl) {
    const line = status ? formatAgyUsageLine(status.usage) : '';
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

  const pinned = agyModelRequiredEffort(selectedModel);
  if (effortWrap) {
    const frag = document.createDocumentFragment();
    for (const effort of ['high', 'xhigh'] as const) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn';
      btn.dataset.keepMenu = 'true';
      btn.textContent = effort === 'xhigh' ? 'Extra high' : 'High';
      btn.setAttribute('aria-pressed', String(selectedEffort === effort));
      if (pinned && pinned !== effort) {
        btn.disabled = true;
        btn.title = `${selectedModel} pins ${pinned} effort`;
      }
      btn.addEventListener('click', () => onSelect(selectedModel, effort));
      frag.appendChild(btn);
    }
    effortWrap.replaceChildren(frag);
  }

  if (optionsWrap) {
    const frag = document.createDocumentFragment();
    const eligible = eligibleAgyModels(status);

    const makeChoice = (id: string, title: string, meta: string, active: boolean) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'rotate-prime-item';
      btn.setAttribute('aria-pressed', String(active));
      const left = document.createElement('span');
      left.className = 'rotate-prime-name';
      left.textContent = title;
      const right = document.createElement('small');
      right.className = 'rotate-prime-meta';
      right.textContent = meta;
      btn.append(left, right);
      btn.addEventListener('click', () => {
        const req = agyModelRequiredEffort(id);
        const nextEffort: AgyEffort = req === 'xhigh' ? 'xhigh' : req === 'high' ? 'high' : selectedEffort;
        onSelect(id, nextEffort);
      });
      return btn;
    };

    frag.appendChild(makeChoice('', 'Default AGY model', 'Account default', selectedModel === ''));

    for (const model of eligible) {
      const pool = agyModelQuotaPool(model.id);
      const q = status ? formatPoolQuota(status.usage, pool) : '';
      const poolTag = pool === 'claude' ? 'Claude' : 'Gemini';
      const meta = q ? `${poolTag} · ${q}` : poolTag;
      const active = selectedModel === model.id || selectedModel === model.label;
      frag.appendChild(makeChoice(model.id, model.label, meta, active));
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
  if (labelEl) {
    labelEl.textContent = busy ? 'Rotating…' : providerDisplayName(currentProvider);
  }

  const frag = document.createDocumentFragment();
  const addHeading = (text: string) => {
    const h = document.createElement('div');
    h.className = 'rotate-prime-heading';
    h.textContent = text;
    frag.appendChild(h);
  };
  const addItem = (
    title: string,
    meta: string,
    disabled: boolean,
    isCurrent: boolean,
    handler: () => void
  ) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'rotate-prime-item';
    btn.disabled = busy || disabled;
    if (isCurrent) btn.setAttribute('aria-current', 'true');
    const left = document.createElement('span');
    left.className = 'rotate-prime-name';
    left.textContent = title;
    const right = document.createElement('small');
    right.className = 'rotate-prime-meta';
    right.textContent = meta;
    btn.append(left, right);
    btn.addEventListener('click', () => {
      menu.open = false;
      handler();
    });
    frag.appendChild(btn);
  };

  // 1. Gemini Web paired slots
  addHeading('Gemini Web (Chrome profile)');
  const validSlots = geminiSlots.filter(s => s.valid);
  if (validSlots.length === 0) {
    addItem('No paired Gemini account', 'Pair in Settings', true, false, () => {});
  } else {
    for (const slot of validSlots) {
      const name = slot.label?.trim() || slot.id;
      const meta = `${slot.tier.toUpperCase()}${slot.active ? ' · active' : ''}`;
      const isCur = currentProvider === 'gemini' && Boolean(slot.active);
      addItem(
        `Gemini · ${name}`,
        isCur ? `${meta} (fresh chat)` : meta,
        false,
        isCur,
        () => onRotate({ provider: 'gemini', geminiSlotId: slot.id, reason: 'manual' })
      );
    }
  }

  // 2. ChatGPT Web
  addHeading('ChatGPT Web (Chrome profile)');
  const chatReady = Boolean(appState?.bridge.present || appState?.status.state === 'connected');
  addItem(
    'ChatGPT Web',
    currentProvider === 'chatgpt'
      ? 'Current · fresh local handoff'
      : (chatReady ? 'Ready' : 'Connect browser'),
    false,
    currentProvider === 'chatgpt',
    () => onRotate({ provider: 'chatgpt', reason: 'manual' })
  );

  // 3. AGY CLI (split by independent quota pool: Claude/GPT vs Gemini)
  const agyEnabled = appState?.config.ui.agyEnabled === true;
  const agyReady = agyEnabled && status?.state === 'ready' && status.authenticated === true;
  const claudeQuota = status ? formatPoolQuota(status.usage, 'claude') : '';
  const geminiQuota = status ? formatPoolQuota(status.usage, 'gemini') : '';
  const agyMode: AgyMode = normalizeAgyMode(appState?.config.ui.agyMode);

  addHeading(`AGY CLI (${agyMode}+sandbox)`);
  if (!agyEnabled) {
    addItem('AGY is disabled', 'Enable in Settings → Models', true, false, () => {});
  } else if (status && status.state !== 'ready') {
    addItem(`AGY: ${status.state}`, status.detail || 'Check Settings → Models', true, false, () => {});
  } else {
    const eligible = eligibleAgyModels(status);
    const claudeModels = eligible.filter(m => agyModelQuotaPool(m.id) === 'claude');
    const geminiModels = eligible.filter(m => agyModelQuotaPool(m.id) === 'gemini');

    if (claudeModels.length > 0) {
      const topClaude = claudeModels.find(m => m.id === 'claude-opus-5-5-high') ?? claudeModels[0]!;
      const altClaude = claudeModels.find(m => m.id !== topClaude.id);
      const effort: AgyEffort = agyModelRequiredEffort(topClaude.id) === 'xhigh' ? 'xhigh' : 'high';
      addItem(
        `AGY · ${topClaude.label}`,
        claudeQuota ? `Claude · ${claudeQuota}` : 'Claude pool',
        !agyReady && status !== null,
        currentProvider === 'agy' && session.selectedModel?.model === topClaude.id,
        () => onRotate({ provider: 'agy', model: topClaude.id, reasoningEffort: effort, agyMode, autoResume: true, reason: 'manual' })
      );
      if (altClaude) {
        const altEff: AgyEffort = agyModelRequiredEffort(altClaude.id) === 'xhigh' ? 'xhigh' : 'high';
        addItem(
          `AGY · ${altClaude.label}`,
          claudeQuota ? `Claude · ${claudeQuota}` : 'Claude pool',
          !agyReady && status !== null,
          currentProvider === 'agy' && session.selectedModel?.model === altClaude.id,
          () => onRotate({ provider: 'agy', model: altClaude.id, reasoningEffort: altEff, agyMode, autoResume: true, reason: 'manual' })
        );
      }
    }

    if (geminiModels.length > 0) {
      const picks = [
        geminiModels.find(m => m.id === 'gemini-4-neon-xhigh'),
        geminiModels.find(m => m.id === 'gemini-4-neon-high'),
        geminiModels.find(m => m.id === 'gemini-4-carbon-high')
      ].filter((item, idx, arr): item is AgyModelOption => Boolean(item) && arr.indexOf(item) === idx);
      const list = picks.length ? picks : geminiModels.slice(0, 2);
      for (const gm of list) {
        const eff: AgyEffort = agyModelRequiredEffort(gm.id) === 'xhigh' ? 'xhigh' : 'high';
        addItem(
          `AGY · ${gm.label}`,
          geminiQuota ? `Gemini · ${geminiQuota}` : 'Gemini pool',
          !agyReady && status !== null,
          currentProvider === 'agy' && session.selectedModel?.model === gm.id,
          () => onRotate({ provider: 'agy', model: gm.id, reasoningEffort: eff, agyMode, autoResume: true, reason: 'manual' })
        );
      }
    }

    if (eligible.length === 0) {
      addItem(
        'AGY · Default model',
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
