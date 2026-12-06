/**
 * Shared contract for the local Antigravity CLI (`agy`) adapter (`G5 §11.2–11.6`).
 *
 * Kept deliberately separate from `CHAT_PROVIDERS` (`['chatgpt', 'gemini']` native browser
 * surfaces): a CLI subprocess has its own execution identity, preset proof, and containment
 * policy (`--mode plan --sandbox --disable-slash-commands`) and never simulates browser proofs.
 */

export const AGY_EFFORTS = ['high', 'xhigh'] as const;
export type AgyEffort = (typeof AGY_EFFORTS)[number];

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

export interface AgyContainmentPolicy {
  mode: 'plan';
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
  configuredModel: string | null;
  configuredEffort: AgyEffort;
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
  timeoutMs?: number;
}

export interface AgyToolStep {
  stepIndex: number;
  name: string;
  state: 'ACTIVE' | 'DONE';
  durationSeconds: number | null;
  hasError: boolean;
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

export function isAgyEffort(value: unknown): value is AgyEffort {
  return value === 'high' || value === 'xhigh';
}

export function normalizeAgyEffort(value: unknown): AgyEffort {
  return value === 'xhigh' ? 'xhigh' : 'high';
}
