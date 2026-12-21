import { currentLanguage, ui, t, tn } from './i18n.js';
import type { Config } from '../shared/types.js';
import type { ChatProvider } from '../shared/chat-provider.js';
import { normalizeChatProvider } from '../shared/chat-provider.js';
import type { SessionSummary, ReasoningEffort } from '../shared/session.js';
import type { ModelUsage } from '../shared/usage.js';
import { isProModel } from '../shared/chat-models.js';
import { spokenAge } from '../shared/age.js';

/**
 * A short token count in the interface language. Some locales
 * (German, for one) do not abbreviate thousands in compact notation, which turned the chip
 * into "6992 / 533.333"; those fall back to a translated thousands unit.
 */
export function compactTokens(value: number, language: string): string {
  const compact = new Intl.NumberFormat(language, { notation: 'compact', maximumFractionDigits: 0 }).format(value);
  if (value < 10_000 || value >= 1_000_000 || /[^\d\s.,\u00a0\u202f']/.test(compact)) return compact;
  return t('{0}K', [new Intl.NumberFormat(language, { maximumFractionDigits: 0 }).format(Math.round(value / 1000))]);
}

export interface ProviderQuotaRow {
  readonly label: string;
  readonly value: string;
  readonly detail?: string;
}

export interface ProviderQuotaView {
  readonly title: string;
  readonly rows: readonly ProviderQuotaRow[];
  readonly tooltipLine: string;
  readonly note: string;
}

let cachedReportedLimits: ModelUsage[] = [];
let lastPaintArgs: {
  session: SessionSummary | null;
  config: Config;
  composer: { model: string; reasoningEffort: ReasoningEffort } | null;
  provider: ChatProvider;
} | null = null;

/** Passively syncs reported provider limits already fetched by Usage UI (zero polling, zero network calls). */
export function syncContextMeterUsageLimits(limits: readonly ModelUsage[]): void {
  cachedReportedLimits = [...limits];
  if (lastPaintArgs) {
    paintContextMeter(lastPaintArgs.session, lastPaintArgs.config, lastPaintArgs.composer, lastPaintArgs.provider);
  }
}

function formatLimitEntryValue(entry: ModelUsage, now: number, language: string): { value: string; detail: string } {
  const expired = entry.resetAt !== null && entry.resetAt <= now;
  const staleAfter = entry.scope === 'gemini' ? 30 * 60_000 : 10 * 60_000;
  const stale = expired || now - entry.observedAt > staleAfter;
  const updated = spokenAge(entry.observedAt, now);
  const resetText = expired
    ? 'Reset passed'
    : entry.resetAt
      ? `Resets ${new Date(entry.resetAt).toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' })}`
      : entry.resetLabel || 'Reset not reported';
  if (stale) {
    return { value: 'Refresh needed', detail: `Updated ${updated} · ${resetText}` };
  }
  const value = entry.scope === 'gemini' && typeof entry.usedPercent === 'number' && Number.isFinite(entry.usedPercent) && entry.remainingPercent !== null
    ? `${Math.round(entry.remainingPercent)}% left (${Math.round(entry.usedPercent)}% used)`
    : entry.remaining !== null
      ? `${entry.remaining.toLocaleString(language)} left`
      : entry.remainingPercent !== null
        ? `${Math.round(entry.remainingPercent)}% left`
        : 'Unknown';
  return { value, detail: `Updated ${updated} · ${resetText}` };
}

/**
 * Pure formatter separating provider-reported quota from local context estimates.
 * - Never infers quota from context bytes or estimated tokens.
 * - Never merges or double-counts ChatGPT Web/Desktop (`scope === 'model'`) with Codex (`scope === 'codex'`).
 */
export function formatProviderQuotaView(
  provider: ChatProvider,
  limits: readonly ModelUsage[],
  now = Date.now(),
  language = 'en-US'
): ProviderQuotaView {
  if (provider === 'gemini') {
    const gem = limits.filter(row => row.scope === 'gemini');
    if (!gem.length) {
      return {
        title: 'Gemini Quota · reported',
        rows: [
          { label: '5h window', value: 'Unknown' },
          { label: 'Weekly', value: 'Unknown' }
        ],
        tooltipLine: 'Gemini Quota: 5h — Unknown · Weekly: Unknown',
        note: 'Reported by gemini.google.com/usage · never inferred from context.'
      };
    }
    const rows: ProviderQuotaRow[] = gem.slice(0, 4).map(entry => {
      const win = entry.windowSeconds === 604800 ? 'Weekly' : entry.windowSeconds ? `${Math.round(entry.windowSeconds / 3600)}h` : 'Current';
      const formatted = formatLimitEntryValue(entry, now, language);
      return { label: `${entry.model} (${win})`, value: formatted.value, detail: formatted.detail };
    });
    const summary = rows.slice(0, 2).map(r => `${r.label}: ${r.value}`).join(' · ');
    return {
      title: 'Gemini Quota · reported',
      rows,
      tooltipLine: `Gemini Quota: ${summary}`,
      note: 'Reported by gemini.google.com/usage · never inferred from context.'
    };
  }

  if (provider === 'agy') {
    return {
      title: 'AGY Quota · cached',
      rows: [{ label: 'Pool', value: 'See Usage / AGY menu' }],
      tooltipLine: 'AGY Quota: see Usage tab (cached agy usage)',
      note: 'Cached from agy usage · never inferred from context.'
    };
  }

  // ChatGPT: strictly `scope === 'model'` for shared Web & Desktop account pool.
  // Never merge `scope === 'codex'` into ChatGPT Web/Desktop pool!
  const chatModels = limits.filter(row => row.scope === 'model');
  const codexRows = limits.filter(row => row.scope === 'codex');
  const fiveHour = chatModels.find(row => row.windowSeconds !== null && row.windowSeconds > 0 && row.windowSeconds <= 86_400)
    ?? chatModels.find(row => row.windowSeconds === null);
  const weekly = chatModels.find(row => row.windowSeconds === 604_800);

  const h5 = fiveHour ? formatLimitEntryValue(fiveHour, now, language) : { value: 'Unknown', detail: undefined };
  const wk = weekly ? formatLimitEntryValue(weekly, now, language) : { value: 'Unknown', detail: undefined };
  const rows: ProviderQuotaRow[] = [
    { label: '5h', value: h5.value, ...(h5.detail ? { detail: h5.detail } : {}) },
    { label: 'Weekly', value: wk.value, ...(wk.detail ? { detail: wk.detail } : {}) }
  ];
  if (codexRows.length > 0) {
    const firstCodex = formatLimitEntryValue(codexRows[0]!, now, language);
    rows.push({ label: 'Codex (separate)', value: firstCodex.value, detail: firstCodex.detail });
  }
  return {
    title: 'GPT Usage · reported',
    rows,
    tooltipLine: `GPT Usage: 5h — ${h5.value} · Weekly: ${wk.value}`,
    note: 'Reported by ChatGPT (shared Web & Desktop pool; Codex kept separate) · never inferred from context.'
  };
}

/** Recorder estimates, never a claim about the provider's exact context window or account quota. */
export function paintContextMeter(
  session: SessionSummary | null,
  config: Config,
  composer: { model: string; reasoningEffort: ReasoningEffort } | null = null,
  provider?: ChatProvider
): void {
  const button = document.getElementById('contextMeterButton');
  const panel = document.getElementById('contextMeterInfo');
  const arc = document.getElementById('contextMeterArc');
  if (!button || !panel || !arc) return;
  const resolvedProvider = normalizeChatProvider(provider ?? session?.provider ?? config.ui.newChatProvider);
  lastPaintArgs = { session, config, composer, provider: resolvedProvider };

  const used = Math.max(0, session?.contextTokens ?? 0);
  // The picker owns the next send choice; the recording may still describe the
  // preceding turn (or not exist yet in a new chat).
  const observed = session?.selectedModel;
  const selection = composer ?? (observed?.conversationId === session?.conversationId ? observed : null);
  const pro = isProModel(selection?.model, selection?.reasoningEffort);
  // What the ring fills toward, as the ChatGPT page's meter does: the compaction point while
  // automatic compaction acts on it, else the size the app warns about. Neither is the model's
  // own context limit or account quota (#1806).
  const auto = config.compaction.auto && config.compaction.autoTokens > 0;
  const limit = auto ? config.compaction.autoTokens : config.sessions.limitTokens;
  const percent = limit > 0 ? Math.min(100, Math.round(used / limit * 100)) : 0;
  arc.setAttribute('stroke-dasharray', `${pro ? 0 : percent * 0.377} 37.7`);
  const tokens = () => new Intl.NumberFormat(currentLanguage()).format(used);
  const root = document.getElementById('contextMeter')!;
  const values = root.dataset.display === 'values';
  const compact = document.getElementById('contextMeterCompact');
  const short = (value: number) => compactTokens(value, currentLanguage());
  const counts = () => pro ? short(used) : `${short(used)} / ${short(limit)}`;
  if (compact) {
    ui(compact, 'textContent', () => values || pro ? `${t('Context')}: ${counts()}` : `${t('Context')}: ${percent}%`);
  }

  const quotaView = formatProviderQuotaView(resolvedProvider, cachedReportedLimits, Date.now(), currentLanguage());
  const description = () => [
    `${t('Context')}: ${pro ? t('{0} tokens (local estimate)', [tokens()]) : `${percent}% (${t('local estimate')})`}`,
    pro
      ? t('{0} tokens used in this chat', [tokens()])
      : auto
        ? tn('{0} / {1} token · {2}% of the compaction point', '{0} / {1} tokens · {2}% of the compaction point', limit, [tokens(), new Intl.NumberFormat(currentLanguage()).format(limit), percent])
        : tn('{0} / {1} token · {2}% of the large-chat warning', '{0} / {1} tokens · {2}% of the large-chat warning', limit, [tokens(), new Intl.NumberFormat(currentLanguage()).format(limit), percent]),
    quotaView.tooltipLine
  ].join('\n');

  // One fact per row: the estimate, the limit from Settings, the share, and when compaction starts.
  ui(document.getElementById('contextTokens')!, 'textContent', () => short(used));
  const limitRow = document.getElementById('contextLimit');
  const limitLabel = document.getElementById('contextLimitLabel');
  if (limitRow) {
    limitRow.hidden = pro || auto;
    if (limitLabel) limitLabel.hidden = limitRow.hidden;
    ui(limitRow, 'textContent', () => short(limit));
  }
  ui(document.getElementById('contextPercent')!, 'textContent', () => pro ? '—' : `${percent}%`);
  ui(document.getElementById('contextThreshold')!, 'textContent', () => pro ? t('Auto-compaction off for Pro') : config.compaction.auto ? short(config.compaction.autoTokens) : t('Off'));

  // Separate provider-reported quota rows inside popover (never inferred from local context).
  const quotaTitle = document.getElementById('contextQuotaTitle');
  const quotaData = document.getElementById('contextQuotaData');
  const quotaNote = document.getElementById('contextQuotaNote');
  if (quotaTitle) quotaTitle.textContent = quotaView.title;
  if (quotaData) {
    quotaData.replaceChildren();
    for (const row of quotaView.rows) {
      const dt = document.createElement('dt');
      dt.textContent = row.label;
      const dd = document.createElement('dd');
      dd.textContent = row.value;
      if (row.detail) dd.title = row.detail;
      quotaData.append(dt, dd);
    }
  }
  if (quotaNote) quotaNote.textContent = quotaView.note;

  const progress = panel.querySelector<HTMLElement>('.context-progress')!;
  progress.hidden = pro;
  progress.style.setProperty('--context-used', `${percent}%`);
  progress.setAttribute('aria-valuenow', String(percent));
  const display = document.getElementById('contextDisplay') as HTMLButtonElement;
  ui(display.querySelector('span')!, 'textContent', () => values ? t('Show percentage') : t('Show token values'));
  display.onclick = () => {
    root.dataset.display = values ? 'percent' : 'values';
    paintContextMeter(session, config, composer, resolvedProvider);
  };
  ui(button, 'title', description);
  ui(button, 'aria-label', () => description().replaceAll('\n', '. '));
}

export function initContextMeter(): void {
  const root = document.getElementById('contextMeter');
  const button = document.getElementById('contextMeterButton');
  if (!root || !button) return;
  const close = () => { root.classList.remove('pinned'); button.setAttribute('aria-expanded', 'false'); };
  button.setAttribute('aria-haspopup', 'dialog');
  button.addEventListener('click', () => {
    const open = root.classList.toggle('pinned');
    button.setAttribute('aria-expanded', String(open));
    // Read cached limits once on explicit user open (fresh: false -> 0 network/polling calls).
    if (open) {
      void window.api?.getUsageLimits?.({ fresh: false })
        .then(reply => { if (reply?.ok && Array.isArray(reply.data.limits)) syncContextMeterUsageLimits(reply.data.limits); })
        .catch(() => undefined);
    }
  });
  document.addEventListener('click', event => { if (event.target instanceof Node && !root.contains(event.target)) close(); });
  root.addEventListener('keydown', event => { if (event.key === 'Escape') { close(); button.focus(); event.stopPropagation(); } });
  for (const id of ['compactSession', 'cancelCompaction', 'resumeLastSummary']) {
    document.getElementById(id)?.addEventListener('click', () => { close(); button.focus(); });
  }
}
