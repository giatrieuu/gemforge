import { spokenAge } from '../shared/age.js';
import type { AgyStatusView } from '../shared/agy.js';
import type { ContextEngineUsageMetrics, ModelUsage } from '../shared/usage.js';
import type { ProviderUsage } from '../shared/provider-usage.js';

/**
 * The Core `usage` tool's answer (#482): what each provider reported, with its source and age,
 * kept apart from tokens counted from logs on this computer. Anything missing says Unknown / not reported.
 * Never reads cookies/tokens, never sends probe prompts, and never infers quota % from context bytes.
 */
// Days, weeks, months and years too: a provider report from last month never reads "720 h ago".
const ago = (time: number, now: number): string => spokenAge(time, now);
const iso = (time: number) => new Date(time).toISOString().replace(/\.\d{3}Z$/, 'Z');
const tokens = (value: number) => Math.round(value).toLocaleString('en-US');
const windowName = (seconds: number | null) => seconds === 604800 ? 'weekly' : seconds ? `${Math.round(seconds / 3600)}-hour` : '';

export interface UsageReportExtras {
  /** Cached AGY CLI status (`getCachedAgyStatus()`), never triggering an active network probe. */
  agy?: Pick<AgyStatusView, 'enabled' | 'state' | 'authenticated' | 'usage' | 'checkedAt'> | null;
  /** Local Unified Context Engine telemetry (`Estimated`, never mixed into `Reported` provider quotas). */
  contextEngine?: ContextEngineUsageMetrics | null;
}

export function usageReport(
  chatgpt: ModelUsage[],
  other: ProviderUsage,
  now: number,
  extras: UsageReportExtras = {}
): { text: string; structured: Record<string, unknown> } {
  const lines: string[] = [];
  const left = (row: ModelUsage) => row.resetAt !== null && row.resetAt <= now ? 'reset since this reading'
    : row.remaining !== null ? `${tokens(row.remaining)} remaining` : row.remainingPercent !== null ? `${Math.round(row.remainingPercent)}% remaining` : 'Unknown (not reported)';
  const resets = (row: ModelUsage) => row.resetAt && row.resetAt > now ? `, resets ${iso(row.resetAt)}` : '';
  // ChatGPT's page also reports Codex's windows (wham/usage); they never limit chat messages.
  // Gemini windows come from gemini.google.com/usage and belong to their own provider section.
  const gemini = chatgpt.filter(row => row.scope === 'gemini');
  const codex = chatgpt.filter(row => row.scope === 'codex');
  chatgpt = chatgpt.filter(row => row.scope !== 'codex' && row.scope !== 'gemini');
  const chatgptObservedAt = chatgpt.length ? Math.max(...chatgpt.map(row => row.observedAt)) : null;
  if (!chatgpt.length) {
    lines.push('ChatGPT Web & Desktop (shared OpenAI account pool): Unknown — limits not reported yet by the ChatGPT page (not inferred from bytes).');
  } else {
    lines.push(`ChatGPT Web & Desktop (shared OpenAI account pool; reported by ChatGPT, updated ${iso(chatgptObservedAt!)} / ${ago(chatgptObservedAt!, now)}):`);
    for (const row of chatgpt) {
      const name = row.model;
      lines.push(`- ${name}: ${left(row)}${resets(row)}`);
    }
  }
  if (codex.length) {
    const codexObservedAt = Math.max(...codex.map(row => row.observedAt));
    lines.push(`Codex (reported by ChatGPT, updated ${iso(codexObservedAt)} / ${ago(codexObservedAt, now)}; Codex usage, not ChatGPT chat messages):`);
    for (const row of codex) {
      const window = row.windowSeconds === 604800 ? 'weekly limit' : row.windowSeconds ? `${windowName(row.windowSeconds)} limit` : 'limit';
      lines.push(`- ${row.model === 'Codex' ? '' : `${row.model} `}${window}: ${left(row)}${resets(row)}`);
    }
  }
  if (gemini.length) {
    const geminiObservedAt = Math.max(...gemini.map(row => row.observedAt));
    lines.push(`Gemini (reported by gemini.google.com/usage, updated ${iso(geminiObservedAt)} / ${ago(geminiObservedAt, now)}):`);
    for (const row of gemini) {
      const window = row.windowSeconds === 604800 ? 'weekly limit' : row.windowSeconds ? `${windowName(row.windowSeconds)} limit` : 'limit';
      const expired = row.resetAt !== null && row.resetAt <= now;
      const detail = expired
        ? 'reset since this reading'
        : typeof row.usedPercent === 'number' && Number.isFinite(row.usedPercent) && row.remainingPercent !== null
          ? `${Math.round(row.usedPercent)}% used (${Math.round(row.remainingPercent)}% remaining)`
          : left(row);
      const geminiReset = expired
        ? ''
        : row.resetAt && row.resetAt > now
          ? `, resets ${iso(row.resetAt)}`
          : row.resetLabel
            ? `, ${row.resetLabel}`
            : '';
      lines.push(`- ${row.model} ${window}: ${detail}${geminiReset}`);
    }
  }
  const agy = extras.agy ?? null;
  if (agy && agy.enabled) {
    if (agy.usage.length > 0) {
      const agyAt = typeof agy.checkedAt === 'number' && agy.checkedAt > 0
        ? `, updated ${iso(agy.checkedAt)} / ${ago(agy.checkedAt, now)}`
        : '';
      lines.push(`AGY CLI (cached \`agy usage\`${agyAt}):`);
      for (const row of agy.usage) {
        const resetPart = row.resetsAt ? `, resets ${row.resetsAt}` : '';
        lines.push(`- ${row.group} (${row.pool} pool, ${row.window}): ${Math.round(row.remainingPct)}% remaining${resetPart}`);
      }
    } else {
      lines.push('AGY CLI limits: Unknown (no cached `agy usage` reading yet).');
    }
  }
  const ce = extras.contextEngine ?? null;
  if (ce && (ce.toolRounds > 0 || ce.contextBytesBefore > 0 || ce.cacheHits > 0)) {
    const savedPct = ce.contextBytesBefore > 0
      ? Math.round(((ce.contextBytesBefore - ce.contextBytesAfter) / ce.contextBytesBefore) * 1000) / 10
      : 0;
    const modelPart = ce.lastProvider || ce.lastModel
      ? `${ce.lastProvider ?? 'Unknown'} / ${ce.lastModel ?? 'Unknown'}${ce.lastEffort ? ` (${ce.lastEffort})` : ''}`
      : 'Unknown';
    const updatedPart = ce.updatedAt ? `, updated ${iso(ce.updatedAt)} / ${ago(ce.updatedAt, now)}` : '';
    const fpEntries = Object.entries(ce.fastPathCounts ?? {}).filter(([, n]) => n > 0);
    const fpPart = fpEntries.length ? `, fastPaths=${fpEntries.map(([k, n]) => `${k}:${n}`).join('+')}` : '';
    lines.push(
      `Context Engine (Estimated · local, not provider quota${updatedPart}): ` +
      `active=${modelPart}; context ${tokens(ce.contextBytesBefore)} B -> ${tokens(ce.contextBytesAfter)} B (${savedPct}% saved); ` +
      `est. tokens ${tokens(ce.estimatedTokensBefore)} -> ${tokens(ce.estimatedTokensAfter)}; ` +
      `tool rounds=${ce.toolRounds}, cache hits=${ce.cacheHits}, recoveries=${ce.recoveryCount}${fpPart}.`
    );
  }
  if (!other.enabled) lines.push('Other apps: reading Codex and Claude Code usage is switched off in Settings › Usage.');
  else {
    if (!other.codex) lines.push('Codex: no logs on this computer.');
    else {
      for (const limit of other.codex.limits) {
        lines.push(`Codex (reported by Codex, updated ${iso(limit.observedAt)} / ${ago(limit.observedAt, now)}${limit.plan ? `, plan ${limit.plan}` : ''}${limit.id !== 'codex' ? `, pool ${limit.id}` : ''}):`);
        for (const window of limit.windows) {
          const name = window.windowMinutes === 10080 ? 'weekly limit' : `${Math.round(window.windowMinutes / 60)}-hour limit`;
          const reset = window.resetsAt !== null && window.resetsAt <= now;
          lines.push(`- ${name}: ${reset ? 'reset since this reading' : `${Math.round(Math.max(0, 100 - window.usedPercent))}% remaining${window.resetsAt ? `, resets ${iso(window.resetsAt)}` : ''}`}`);
        }
        if (limit.reached) lines.push(`- limit reached: ${limit.reached.replace(/_/g, ' ')}`);
      }
      const days = other.codex.days;
      const today = days.at(-1);
      lines.push(`Codex tokens counted on this computer (estimated/local): ${tokens(today ? today.input + today.output : 0)} today, ${tokens(days.reduce((sum, day) => sum + day.input + day.output, 0))} in 7 days.`);
    }
    if (!other.claude) lines.push('Claude Code: no logs on this computer.');
    else {
      const total = (day: NonNullable<ProviderUsage['claude']>['days'][number]) =>
        day.models.reduce((sum, model) => sum + model.input + model.cacheWrite + model.cacheRead + model.output, 0);
      const days = other.claude.days;
      const today = days.at(-1);
      lines.push(`Claude Code tokens counted on this computer (estimated/local): ${tokens(today ? total(today) : 0)} today, ${tokens(days.reduce((sum, day) => sum + total(day), 0))} in 7 days.`);
      lines.push('Claude Code plan limits: Unknown (not reported; Claude Code shows them in its own /usage).');
    }
  }
  return {
    text: lines.join('\n'),
    structured: {
      readAt: now,
      chatgpt: {
        source: 'reported by ChatGPT',
        sharedPool: 'chatgpt_web_and_desktop',
        status: chatgpt.length ? 'reported' : 'unknown',
        observedAt: chatgptObservedAt,
        doubleCountAvoided: true,
        limits: chatgpt,
        codex
      },
      gemini: {
        source: 'reported by gemini.google.com/usage',
        status: gemini.length ? 'reported' : 'unknown',
        limits: gemini
      },
      ...(agy && agy.enabled ? {
        agy: {
          source: 'cached agy usage',
          status: agy.usage.length ? 'reported' : 'unknown',
          observedAt: agy.checkedAt ?? null,
          windows: agy.usage
        }
      } : {}),
      ...(ce ? {
        contextEngine: {
          status: 'estimated',
          ...ce
        }
      } : {}),
      otherApps: other.enabled ? 'on' : 'off',
      codex: other.codex,
      claude: other.claude
    }
  };
}
