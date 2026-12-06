/**
 * Shared contract for the local Antigravity CLI (`agy`) Prime & advisory adapter.
 *
 * `agy` runs as an isolated local subprocess (`--output-format stream-json --sandbox`) and never
 * touches paired Chrome profiles or browser companion proofs. Never invokes
 * `--dangerously-skip-permissions`.
 */

import type { ChatProvider } from './chat-provider.js';

export const AGY_EFFORTS = ['high', 'xhigh'] as const;
export type AgyEffort = (typeof AGY_EFFORTS)[number];

export const AGY_MODES = ['auto', 'plan'] as const;
export type AgyMode = (typeof AGY_MODES)[number];

export type AgyQuotaPool = 'gemini' | 'claude';

export type AgyReadinessState =
  | 'disabled'
  | 'missing_binary'
  | 'auth_required'
  | 'ready'
  | 'error';

export type AgyFailureReason =
  | 'disabled'
  | 'missing_binary'
  | 'auth_required'
  | 'permission_denied'
  | 'preset_unconfirmed'
  | 'project_lock_active'
  | 'project_not_found'
  | 'quota_exhausted'
  | 'timeout'
  | 'stopped'
  | 'transport_error';

export interface AgyModelOption {
  id: string;
  label: string;
  efforts?: string[];
}

export interface AgyUsageWindow {
  /** Raw group label from `agy usage` (e.g. `Gemini Models`, `Claude and GPT models`). */
  group: string;
  /** Normalized quota pool key (`gemini`, `claude`, or `other`). */
  pool: AgyQuotaPool | 'other';
  /** Window label (e.g. `Weekly Limit Remaining`, `Five Hour Limit Remaining`). */
  window: string;
  /** Integer percentage remaining (`0..100`). */
  remainingPct: number;
  /** ISO-8601 reset timestamp when reported by CLI. */
  resetsAt: string | null;
}

export interface AgyContainmentPolicy {
  mode: AgyMode;
  sandbox: true;
  slashCommandsDisabled: true;
}

export const AGY_CONTAINMENT_POLICY: AgyContainmentPolicy = Object.freeze({
  mode: 'plan',
  sandbox: true,
  slashCommandsDisabled: true
});

/** Redacted status view safe for both renderer IPC and loopback Control API (no user paths). */
export interface AgyStatusView {
  enabled: boolean;
  state: AgyReadinessState;
  binaryFound: boolean;
  version: string | null;
  authenticated: boolean | null;
  models: AgyModelOption[];
  /** Live quota windows returned by `agy usage` (empty when unavailable). */
  usage: AgyUsageWindow[];
  configuredModel: string | null;
  configuredEffort: AgyEffort;
  configuredMode: AgyMode;
  containment: AgyContainmentPolicy;
  activeRuns: number;
  checkedAt: number | null;
  detail: string | null;
}

export interface AgyRunRequest {
  /** Optional caller-supplied lowercase UUID for idempotent replay within this launch. */
  id?: string;
  prompt: string;
  projectId?: string | null;
  conversationId?: string | null;
  model?: string | null;
  effort?: AgyEffort;
  /** Execution mode (`plan` read-only or `auto` workspace edit + terminal sandbox). Defaults to `plan` on direct API runs; Prime sessions use `config.ui.agyMode` (`auto`). */
  mode?: AgyMode;
  timeoutMs?: number;
}

export interface AgyToolStep {
  stepIndex: number;
  name: string;
  state: 'ACTIVE' | 'DONE';
  durationSeconds: number | null;
  hasError: boolean;
  /** Redacted single-line target path, command, or query extracted from `tool_info` (for timeline & cross-provider handoffs). */
  detail?: string;
}

export interface AgyUsage {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
}

export interface AgyPresetInfo {
  model: string | null;
  effort: AgyEffort;
  mode?: AgyMode;
}

export interface AgyConfirmedPresetInfo extends AgyPresetInfo {
  permissionMode: string | null;
}

export interface AgyRunResult {
  runId: string;
  ok: boolean;
  status: 'completed' | 'stopped' | 'failed';
  reason: AgyFailureReason | null;
  conversationId: string | null;
  requestedPreset: AgyPresetInfo;
  confirmedPreset: AgyConfirmedPresetInfo;
  response: string;
  toolSteps: AgyToolStep[];
  usage: AgyUsage | null;
  durationMs: number;
  error: string | null;
}

export interface AgyStopResult {
  runId: string;
  found: boolean;
  stopped: boolean;
  status: 'stopped' | 'completed' | 'failed' | 'not_found';
}

export interface PrimeRotationRequest {
  provider: ChatProvider;
  /** Target paired Gemini account slot id when `provider === 'gemini'`. */
  geminiSlotId?: string | null;
  /** Optional model id/label override for the destination provider. */
  model?: string | null;
  /** Optional reasoning effort override for the destination provider. */
  reasoningEffort?: string | null;
  /** Optional AGY execution mode override when `provider === 'agy'`. */
  agyMode?: AgyMode;
  /** Whether to immediately send the local-history handoff bootstrap turn when rotating to `agy` (default `true`). */
  autoResume?: boolean;
  /** Trigger provenance. */
  reason?: 'manual' | 'quota_failover' | 'auto_compaction';
}

export interface PrimeRotationResult {
  sessionId: string;
  fromProvider: ChatProvider;
  toProvider: ChatProvider;
  handoffId: string;
  /** True when the replacement turn was launched immediately (`agy`) or queued for browser claim (`gemini`/`chatgpt`). */
  dispatched: boolean;
  targetSlotId?: string | null;
  targetModel?: string | null;
  targetEffort?: string | null;
}

export const AGY_CONVERSATION_PREFIX = 'agy-';
export const AGY_PENDING_CONVERSATION_PREFIX = 'agy-pending-';

export function isAgyConversationId(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.startsWith(AGY_CONVERSATION_PREFIX) && value.length > AGY_CONVERSATION_PREFIX.length;
}

export function isPendingAgyConversationId(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.startsWith(AGY_PENDING_CONVERSATION_PREFIX);
}

/**
 * Prefixes a raw `agy` CLI conversation id with `agy-` while keeping it strictly within
 * `/^[0-9a-z-]{8,64}$/i` so it satisfies all session/control-API invariants and can never
 * collide with ChatGPT UUIDs or 16-hex Gemini conversation ids.
 */
export function toAgyConversationId(rawId: string): string {
  const clean = String(rawId ?? '').trim().toLowerCase().replace(/[^0-9a-z-]/g, '-');
  if (clean.startsWith(AGY_CONVERSATION_PREFIX)) return clean.slice(0, 64);
  return `${AGY_CONVERSATION_PREFIX}${clean}`.slice(0, 64);
}

export function fromAgyConversationId(conversationId: string | null | undefined): string | null {
  if (typeof conversationId !== 'string' || !conversationId) return null;
  if (conversationId.startsWith(AGY_PENDING_CONVERSATION_PREFIX)) return null;
  if (conversationId.startsWith(AGY_CONVERSATION_PREFIX)) {
    const raw = conversationId.slice(AGY_CONVERSATION_PREFIX.length).trim();
    return raw || null;
  }
  return null;
}

export function isAgyEffort(value: unknown): value is AgyEffort {
  return value === 'high' || value === 'xhigh';
}

export function normalizeAgyEffort(value: unknown): AgyEffort {
  return value === 'xhigh' ? 'xhigh' : 'high';
}

export function isAgyMode(value: unknown): value is AgyMode {
  return value === 'auto' || value === 'plan';
}

export function normalizeAgyMode(value: unknown): AgyMode {
  return value === 'plan' ? 'plan' : 'auto';
}

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;
const ORCHESTRATOR_MODEL_RE = /(?:^|-)orchestrator(?:$|-)/i;

/** Returns the pinned effort if the AGY model slug carries a suffix, otherwise `null`. */
export function agyModelRequiredEffort(modelId: string | null | undefined): string | null {
  if (!modelId) return null;
  const match = EFFORT_SUFFIX_RE.exec(modelId.trim());
  return match ? match[1]!.toLowerCase() : null;
}

/** False for fixed-policy models (e.g. `gemini-pro-orchestrator*`) where `agy` CLI rejects `--effort`. */
export function agyModelSupportsEffort(modelId: string | null | undefined): boolean {
  if (!modelId) return true;
  return !ORCHESTRATOR_MODEL_RE.test(modelId.trim());
}

/** True when a discovered AGY model meets GemForge's `high` / `xhigh` reasoning floor. */
export function isAgyModelEligible(model: Pick<AgyModelOption, 'id'>): boolean {
  const suffix = agyModelRequiredEffort(model.id);
  return suffix === null || suffix === 'high' || suffix === 'xhigh';
}

/** Classifies an AGY model id into its independent quota pool (`claude` vs `gemini`). */
export function agyModelQuotaPool(modelId: string | null | undefined): AgyQuotaPool {
  const id = String(modelId ?? '').trim().toLowerCase();
  if (/^(?:claude|gpt|openai|o[134])[-_]/i.test(id)) return 'claude';
  return 'gemini';
}
