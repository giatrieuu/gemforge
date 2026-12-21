/**
 * GemForge Unified Context & Memory Engine.
 *
 * Single source of truth for:
 * 1. Provider capability adapters (`gemini`, `chatgpt`, `agy` x `prime`, `worker`).
 * 2. Feature gates (`ui.unifiedContextEngine`, default `false` === exact 1.0.2 baseline).
 * 3. Adaptive Fast Path routing & intent-aware context budgeting.
 * 4. Content-addressed SHA-256 derived artifact cache (zero metadata-only freshness).
 * 5. Four-scope Shared Memory (Project / Session / Prime / Worker) & 6-direction Rotate Prime framing.
 * 6. Optional opt-in task model policy (`ui.smartModelRouting`, default `false`, local-first).
 * 7. Single-owner local telemetry (`Estimated`, strictly separated from `Reported` provider quotas).
 */

import type { AgentPlan } from '../shared/agent-plan.js';
import type { ChatModelCatalog } from '../shared/chat-models.js';
import { normalizeChatProvider, type ChatProvider } from '../shared/chat-provider.js';
import { normalizedToolOutcome, type ReasoningEffort, type SessionEvent } from '../shared/session.js';
import type { Capabilities, Config, InstantVerificationStatus, McpToolNeed, ModelRoutingRecommendation, TaskRoutingKind } from '../shared/types.js';
export type { InstantVerificationStatus, McpToolNeed, ModelRoutingRecommendation, TaskRoutingKind };
import type { ContextEngineUsageMetrics } from '../shared/usage.js';
import { GEMINI_RESUME_PREFIX_CHARS, MAX_CHATGPT_MESSAGE_CHARS } from '../shared/user-prompt.js';

// ---------------------------------------------------------------------------
// 1. Provider Capability Adapters & Feature Gates
// ---------------------------------------------------------------------------

export type ContextRole = 'prime' | 'worker';
export type ContextProtocolFraming = 'gemini_cos_mcp' | 'gemini_worker' | 'chatgpt_mcp' | 'chatgpt_worker' | 'agy_cli' | 'unsupported';

export interface ProviderContextAdapter {
  readonly provider: ChatProvider;
  readonly role: ContextRole;
  readonly supported: boolean;
  readonly supportsReadLedger: boolean;
  readonly supportsRangedReadLedger: boolean;
  readonly supportsInToolExecSummary: boolean;
  readonly supportsBridgeDocumentArchive: boolean;
  readonly supportsProjectEvidence: boolean;
  readonly supportsProjectMemory: boolean;
  readonly supportsSessionMemory: boolean;
  readonly protocolFraming: ContextProtocolFraming;
  readonly handoffMaxChars: number;
  readonly inlineAgentsMaxChars: number;
  readonly projectMemoryPromptMaxChars: number;
}

function makeAdapter(
  provider: ChatProvider,
  role: ContextRole,
  opts: Partial<Omit<ProviderContextAdapter, 'provider' | 'role'>>
): ProviderContextAdapter {
  const supported = opts.supported ?? true;
  const mcpCapable = supported && provider !== 'agy';
  return Object.freeze({
    provider,
    role,
    supported,
    supportsReadLedger: opts.supportsReadLedger ?? mcpCapable,
    supportsRangedReadLedger: opts.supportsRangedReadLedger ?? mcpCapable,
    supportsInToolExecSummary: opts.supportsInToolExecSummary ?? (mcpCapable && !(provider === 'gemini' && role === 'prime')),
    supportsBridgeDocumentArchive: opts.supportsBridgeDocumentArchive ?? (provider === 'gemini' && role === 'prime'),
    supportsProjectEvidence: opts.supportsProjectEvidence ?? mcpCapable,
    supportsProjectMemory: opts.supportsProjectMemory ?? supported,
    supportsSessionMemory: opts.supportsSessionMemory ?? supported,
    protocolFraming: opts.protocolFraming ?? 'unsupported',
    handoffMaxChars: opts.handoffMaxChars ?? 0,
    inlineAgentsMaxChars: opts.inlineAgentsMaxChars ?? (supported ? 3_000 : 0),
    projectMemoryPromptMaxChars: opts.projectMemoryPromptMaxChars ?? (role === 'worker' ? 1_500 : 3_000)
  });
}

const ADAPTER_TABLE: Record<ChatProvider, Record<ContextRole, ProviderContextAdapter>> = {
  gemini: {
    prime: makeAdapter('gemini', 'prime', { protocolFraming: 'gemini_cos_mcp', handoffMaxChars: GEMINI_RESUME_PREFIX_CHARS }),
    worker: makeAdapter('gemini', 'worker', { protocolFraming: 'gemini_worker' })
  },
  chatgpt: {
    prime: makeAdapter('chatgpt', 'prime', { protocolFraming: 'chatgpt_mcp', handoffMaxChars: MAX_CHATGPT_MESSAGE_CHARS - 16_000, inlineAgentsMaxChars: 6_000 }),
    worker: makeAdapter('chatgpt', 'worker', { protocolFraming: 'chatgpt_worker' })
  },
  agy: {
    prime: makeAdapter('agy', 'prime', { protocolFraming: 'agy_cli', handoffMaxChars: 24_000, projectMemoryPromptMaxChars: 2_500 }),
    worker: makeAdapter('agy', 'worker', { supported: false, projectMemoryPromptMaxChars: 0 })
  }
};

export function getProviderContextAdapter(provider: ChatProvider | string | null | undefined, role: ContextRole = 'prime'): ProviderContextAdapter {
  return ADAPTER_TABLE[normalizeChatProvider(provider)][role];
}

export const unifiedContextEngineEnabled = (config: Pick<Config, 'ui'>): boolean => config.ui.unifiedContextEngine === true;
export const sharedProjectEvidenceEnabled = (config: Pick<Config, 'ui'>): boolean =>
  config.ui.projectIntelligenceV1 === true || config.ui.unifiedContextEngine === true;
export const sharedArtifactCacheEnabled = (config: Pick<Config, 'ui'>): boolean => config.ui.unifiedContextEngine === true;

export function sharedReadLedgerEnabledFor(
  config: Pick<Config, 'ui'>,
  provider: ChatProvider | string | null | undefined,
  role: ContextRole = 'prime'
): { enabled: boolean; ranged: boolean; unifiedRecovery: boolean } {
  const adapter = getProviderContextAdapter(provider, role);
  if (!adapter.supported || !adapter.supportsReadLedger) return { enabled: false, ranged: false, unifiedRecovery: false };
  if (config.ui.unifiedContextEngine === true) return { enabled: true, ranged: adapter.supportsRangedReadLedger, unifiedRecovery: true };
  return { enabled: config.ui.geminiContextMode === true && adapter.provider === 'gemini', ranged: false, unifiedRecovery: false };
}

export function sharedInToolExecSummaryEnabledFor(
  config: Pick<Config, 'ui'>,
  provider: ChatProvider | string | null | undefined,
  role: ContextRole = 'prime'
): boolean {
  if (config.ui.unifiedContextEngine !== true) return false;
  const adapter = getProviderContextAdapter(provider, role);
  return adapter.supported && adapter.supportsInToolExecSummary;
}

export function buildReadLedgerScopeKey(input: {
  projectId?: string | null;
  contextProjectEpoch?: string | number | null;
  projectLock?: boolean;
  rootSignature?: string | null;
}): string {
  return `${input.projectId ?? 'no-project'}|${String(input.contextProjectEpoch ?? 0)}|${input.projectLock === true ? 'lock1' : 'lock0'}|${input.rootSignature ?? ''}`;
}

// ---------------------------------------------------------------------------
// 2. Adaptive Fast Path Selector & Context Budgeting (Sections 3 & 5E)
// ---------------------------------------------------------------------------

export type EvidenceIntent = 'debug' | 'lookup' | 'dependency' | 'review' | 'inspect' | 'verification' | 'refactor' | 'handoff' | 'edit';
export type ContextFastPath =
  | 'direct_read'
  | 'validated_receipt'
  | 'compact_diff'
  | 'focused_range'
  | 'targeted_symbol'
  | 'grouped_retrieval'
  | 'adaptive_m9c'
  | 'controlled_recovery';

export function selectContextFastPath(input: {
  knownFilePath?: boolean;
  repeatedUnchanged?: boolean;
  smallKnownEdit?: boolean;
  singleFunctionOrRange?: boolean;
  exactSymbol?: boolean;
  multiFileDebug?: boolean;
  missingEvidence?: boolean;
}): ContextFastPath {
  if (input.missingEvidence) return 'controlled_recovery';
  if (input.repeatedUnchanged) return 'validated_receipt';
  if (input.smallKnownEdit) return 'compact_diff';
  if (input.singleFunctionOrRange) return 'focused_range';
  if (input.knownFilePath && !input.multiFileDebug && !input.exactSymbol) return 'direct_read';
  if (input.exactSymbol && !input.multiFileDebug) return 'targeted_symbol';
  if (input.multiFileDebug) return 'grouped_retrieval';
  return 'adaptive_m9c';
}

export interface AdaptiveContextBudget {
  readonly intent: EvidenceIntent;
  readonly role: ContextRole;
  readonly maxBytes: number;
  readonly radius: number;
  readonly seedLimit: number;
  readonly strategy: string;
}

const ADAPTIVE_PROFILES: Record<EvidenceIntent, [primeBytes: number, workerBytes: number, radius: number, seedLimit: number, strategy: string]> = {
  lookup: [28_672, 22_528, 10, 36, 'minimal-focused-lookup'],
  edit: [36_864, 28_672, 12, 40, 'symbol-and-direct-dependencies'],
  inspect: [40_960, 32_768, 12, 40, 'balanced-evidence-closure'],
  review: [40_960, 32_768, 12, 40, 'evidence-backed-review'],
  verification: [40_960, 32_768, 12, 40, 'verification-closure'],
  handoff: [36_864, 28_672, 10, 36, 'compact-handoff-evidence'],
  debug: [49_152, 36_864, 16, 44, 'evidence-driven-cross-file'],
  dependency: [49_152, 36_864, 16, 44, 'dependency-expansion'],
  refactor: [65_536, 49_152, 20, 48, 'tiered-broad-refactor']
};

export const LEGACY_DEFAULT_EVIDENCE_BYTES = 49_152;

export function resolveAdaptiveContextBudget(
  intent: EvidenceIntent,
  role: ContextRole = 'prime',
  explicitMaxBytes?: number,
  options: { adaptiveEnabled?: boolean; hasSymbol?: boolean } = {}
): AdaptiveContextBudget {
  const clamped =
    typeof explicitMaxBytes === 'number' && Number.isFinite(explicitMaxBytes)
      ? Math.max(512, Math.min(131_072, Math.floor(explicitMaxBytes)))
      : undefined;
  if (options.adaptiveEnabled === false) {
    return {
      intent,
      role,
      maxBytes: clamped ?? LEGACY_DEFAULT_EVIDENCE_BYTES,
      radius: options.hasSymbol ? 24 : 10,
      seedLimit: options.hasSymbol ? 30 : 40,
      strategy: 'legacy-m9c-fixed'
    };
  }
  const [primeBytes, workerBytes, baseRadius, baseSeed, baseStrategy] = ADAPTIVE_PROFILES[intent] ?? ADAPTIVE_PROFILES.inspect;
  const focusedSymbolLookup = intent === 'lookup' && options.hasSymbol === true;
  return {
    intent,
    role,
    maxBytes: clamped ?? (focusedSymbolLookup ? (role === 'worker' ? 12_288 : 16_384) : role === 'worker' ? workerBytes : primeBytes),
    radius: options.hasSymbol ? (focusedSymbolLookup ? 16 : Math.max(baseRadius, 18)) : baseRadius,
    seedLimit: focusedSymbolLookup ? 14 : baseSeed,
    strategy: focusedSymbolLookup ? 'focused-symbol-lookup' : baseStrategy
  };
}

// ---------------------------------------------------------------------------
// 3. Content-Addressed SHA-256 Derived Artifact Cache (Zero Thrashing)
// ---------------------------------------------------------------------------

export interface CachedImportBinding {
  name: string;
  imported: string;
  module: string;
  range: { start: number; end: number };
  reexport: boolean;
}

export interface ContentDerivedArtifact {
  readonly sha256: string;
  readonly ext: string;
  readonly byteLength: number;
  readonly text: string;
  readonly lines: readonly string[];
  lineCosts?: Float64Array;
  bindings?: readonly CachedImportBinding[];
  declarations?: ReadonlyMap<string, number[]>;
  outlines?: Map<number, string>;
  symbolSliceFactory?: unknown;
  approxBytes: number;
}

export interface ContentArtifactCacheStats {
  entries: number;
  approxBytes: number;
  hits: number;
  misses: number;
  evictions: number;
}

function estimateArtifactBytes(a: Omit<ContentDerivedArtifact, 'approxBytes'>): number {
  let total = a.text.length * 2 + a.lines.length * 16 + (a.lineCosts?.byteLength ?? 0);
  if (a.outlines) for (const v of a.outlines.values()) total += v.length * 2;
  return Math.max(256, total);
}

/**
 * Bounded LRU cache keyed strictly by `${sha256}:${ext}` of freshly read authorized bytes.
 * Only selected/loaded/outlined files are cached (never bulk non-matching scan files).
 */
export class ContentArtifactCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly entries = new Map<string, ContentDerivedArtifact>();
  private totalBytes = 0;
  private hitCount = 0;
  private missCount = 0;
  private evictionCount = 0;

  constructor(options: { maxEntries?: number; maxBytes?: number } = {}) {
    this.maxEntries = Math.max(16, Math.floor(options.maxEntries ?? 512));
    this.maxBytes = Math.max(256 * 1024, Math.floor(options.maxBytes ?? 24 * 1024 * 1024));
  }

  private keyOf(sha256: string, ext: string): string {
    return `${sha256}:${ext.toLowerCase()}`;
  }

  private evictUntil(reserve: number, skipKey?: string): void {
    while (this.entries.size > (skipKey ? 1 : 0) && (this.entries.size >= this.maxEntries || this.totalBytes + reserve > this.maxBytes)) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined || oldestKey === skipKey) break;
      const oldest = this.entries.get(oldestKey);
      if (oldest) this.totalBytes -= oldest.approxBytes;
      this.entries.delete(oldestKey);
      this.evictionCount++;
    }
  }

  get(sha256: string, ext: string): ContentDerivedArtifact | null {
    if (!sha256) return null;
    const key = this.keyOf(sha256, ext);
    const hit = this.entries.get(key);
    if (!hit) {
      this.missCount++;
      return null;
    }
    this.hitCount++;
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit;
  }

  put(artifact: Omit<ContentDerivedArtifact, 'approxBytes'>): ContentDerivedArtifact {
    if (artifact.byteLength > 2 * 1024 * 1024) return { ...artifact, approxBytes: artifact.byteLength * 2 };
    const key = this.keyOf(artifact.sha256, artifact.ext);
    const existing = this.entries.get(key);
    if (existing) {
      this.totalBytes -= existing.approxBytes;
      this.entries.delete(key);
    }
    const approxBytes = estimateArtifactBytes(artifact);
    const stored: ContentDerivedArtifact = { ...artifact, approxBytes };
    if (approxBytes > this.maxBytes) return stored;
    this.evictUntil(approxBytes);
    this.entries.set(key, stored);
    this.totalBytes += approxBytes;
    return stored;
  }

  refreshWeight(artifact: ContentDerivedArtifact): void {
    const key = this.keyOf(artifact.sha256, artifact.ext);
    const stored = this.entries.get(key);
    if (stored !== artifact) return;
    const nextApprox = estimateArtifactBytes(stored);
    this.totalBytes = Math.max(0, this.totalBytes - stored.approxBytes + nextApprox);
    stored.approxBytes = nextApprox;
    this.evictUntil(0, key);
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
    this.hitCount = 0;
    this.missCount = 0;
    this.evictionCount = 0;
  }

  stats(): ContentArtifactCacheStats {
    return { entries: this.entries.size, approxBytes: this.totalBytes, hits: this.hitCount, misses: this.missCount, evictions: this.evictionCount };
  }
}

export const contentArtifactCache = new ContentArtifactCache();
export const clearContentArtifactCache = (): void => contentArtifactCache.clear();

// ---------------------------------------------------------------------------
// 4. Four-Scope Shared Memory & Rotate Prime Handoff Framing
// ---------------------------------------------------------------------------

export type MemoryScope = 'project' | 'session' | 'prime' | 'worker';
export interface MemoryProvenance {
  readonly scope: MemoryScope;
  readonly source: string;
  readonly sessionId?: string | null;
  readonly projectId?: string | null;
  readonly revision?: string | null;
  readonly observedSeq?: number;
  readonly observedAt?: number;
  readonly invalidationRule: string;
}
export interface SessionModifiedFileFact {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
  readonly edits: number;
  readonly op: 'created' | 'deleted' | 'modified';
  readonly lastSeq: number;
  readonly provenance: MemoryProvenance;
}
export interface SessionVerificationFact {
  readonly command: string;
  readonly outcome: string;
  readonly exitCode: number | null;
  readonly detail: string;
  readonly seq: number;
  readonly revision: string | null;
  readonly staleAfterEdit: boolean;
  readonly invalidatedByPath?: string;
  readonly provenance: MemoryProvenance;
}
export interface SessionWorkerResultFact {
  readonly workerId: string;
  readonly summary: string;
  readonly seq: number;
  readonly delivery: string;
  readonly provenance: MemoryProvenance;
}
export interface SessionMemorySnapshot {
  readonly scope: 'session';
  readonly sessionId: string;
  readonly projectId: string | null;
  readonly gitRevision: string | null;
  readonly lastEditSeq: number;
  readonly modifiedFiles: readonly SessionModifiedFileFact[];
  readonly verifications: readonly SessionVerificationFact[];
  readonly confirmedWorkerResults: readonly SessionWorkerResultFact[];
  readonly planStepCounts: { total: number; completed: number; inProgress: number; pending: number };
}

const VERIFICATION_CMD_RE =
  /\b(?:tsc|typecheck|vitest|jest|mocha|pytest|playwright|cypress|eslint|lint|build|electron-vite|vite|webpack|rollup|smoke|package|test|cargo\s+(?:test|check|build)|go\s+(?:test|vet|build)|(?:npm|pnpm|yarn)\s+(?:test|run\s+(?:test|build|lint|check|typecheck|smoke)|build|lint|typecheck))\b/i;

const compactLine = (value: string, max = 180): string => {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
};

export function extractSessionMemorySnapshot(input: {
  sessionId: string;
  projectId: string | null;
  events: readonly SessionEvent[];
  plan?: AgentPlan | null;
  gitRevision?: string | null;
}): SessionMemorySnapshot {
  const { sessionId, projectId, events, plan, gitRevision = null } = input;
  const prov = (source: string, observedSeq: number, observedAt: number, invalidationRule: string, rev = true): MemoryProvenance => ({
    scope: 'session',
    source,
    sessionId,
    projectId,
    ...(rev ? { revision: gitRevision } : {}),
    observedSeq,
    observedAt,
    invalidationRule
  });
  const filesMap = new Map<string, { added: number; removed: number; edits: number; op: 'created' | 'deleted' | 'modified'; lastSeq: number; lastTime: number }>();
  const rawChecks: Array<{ cmdKey: string; command: string; outcome: string; exitCode: number | null; detail: string; seq: number; time: number }> = [];
  const workerResults: SessionWorkerResultFact[] = [];
  let lastEditSeq = 0;

  for (const event of events) {
    if (event.kind === 'tool_call' && !event.call.nested) {
      const { call } = event;
      const outcome = normalizedToolOutcome(call) ?? 'unknown';
      if (outcome === 'ok' && call.changes?.length) {
        for (const change of call.changes) {
          const prev = filesMap.get(change.path);
          const op: 'created' | 'deleted' | 'modified' =
            call.summary.kind === 'delete' ? 'deleted' : call.summary.kind === 'create' && (!prev || prev.op === 'deleted') ? 'created' : 'modified';
          filesMap.set(change.path, {
            added: (prev?.added ?? 0) + change.added,
            removed: (prev?.removed ?? 0) + change.removed,
            edits: (prev?.edits ?? 0) + 1,
            op,
            lastSeq: event.seq,
            lastTime: event.time
          });
          if (event.seq > lastEditSeq) lastEditSeq = event.seq;
        }
      }
      if (call.tool === 'exec_command' || call.summary.kind === 'run') {
        const title = compactLine(call.summary.title, 140);
        const cmdKey = title.replace(/^(?:Ran|Command failed|Started)\s+/i, '').toLowerCase();
        if (cmdKey && VERIFICATION_CMD_RE.test(cmdKey)) {
          rawChecks.push({
            cmdKey,
            command: title,
            outcome,
            exitCode: typeof call.process?.exitCode === 'number' ? call.process.exitCode : null,
            detail: compactLine(call.summary.detail ?? call.summary.metric ?? '', 120),
            seq: event.seq,
            time: event.time
          });
        }
      }
    } else if (event.kind === 'agent_message' && event.to === 'prime' && event.from !== 'prime' && (event.delivery === 'sent' || event.delivery === 'delivered')) {
      const summary = compactLine(event.message.text, 220);
      if (summary) {
        workerResults.push({
          workerId: event.from,
          summary,
          seq: event.seq,
          delivery: event.delivery,
          provenance: prov(`agent_message:${event.messageId}`, event.seq, event.time, 'superseded_by_later_worker_report_or_edit', false)
        });
      }
    }
  }

  const modifiedFiles: SessionModifiedFileFact[] = [...filesMap.entries()]
    .sort((a, b) => a[1].lastSeq - b[1].lastSeq)
    .map(([filePath, info]) => ({
      path: filePath,
      added: info.added,
      removed: info.removed,
      edits: info.edits,
      op: info.op,
      lastSeq: info.lastSeq,
      provenance: prov(`tool_call:seq:${info.lastSeq}`, info.lastSeq, info.lastTime, 'reverify_file_content_on_read')
    }));

  const latestChecks = new Map<string, SessionVerificationFact>();
  for (const check of rawChecks) {
    const laterEdit = modifiedFiles.find(f => f.lastSeq > check.seq);
    latestChecks.delete(check.cmdKey);
    latestChecks.set(check.cmdKey, {
      command: check.command,
      outcome: check.outcome,
      exitCode: check.exitCode,
      detail: check.detail,
      seq: check.seq,
      revision: gitRevision,
      staleAfterEdit: Boolean(laterEdit),
      ...(laterEdit ? { invalidatedByPath: laterEdit.path } : {}),
      provenance: prov(`exec_command:seq:${check.seq}`, check.seq, check.time, 'invalidated_on_any_subsequent_file_edit')
    });
  }

  const steps = plan?.plan ?? [];
  return {
    scope: 'session',
    sessionId,
    projectId,
    gitRevision,
    lastEditSeq,
    modifiedFiles,
    verifications: [...latestChecks.values()].slice(-10),
    confirmedWorkerResults: workerResults.slice(-8),
    planStepCounts: {
      total: steps.length,
      completed: steps.filter(s => s.status === 'completed').length,
      inProgress: steps.filter(s => s.status === 'in_progress').length,
      pending: steps.filter(s => s.status !== 'completed' && s.status !== 'in_progress').length
    }
  };
}

export function formatSessionMemoryVerificationLines(snapshot: SessionMemorySnapshot): string[] {
  return snapshot.verifications.map(v => {
    const mark = v.outcome === 'ok' ? '✓' : `✕ ${v.outcome}`;
    const exitTag = v.exitCode !== null ? ` (exit ${v.exitCode})` : '';
    const revTag = v.revision ? ` @${v.revision.slice(0, 8)}` : '';
    const freshness = v.staleAfterEdit
      ? ` [STALE: ${v.invalidatedByPath ?? 'file'} edited later — re-run before claiming PASS]`
      : ' [valid on current session edits]';
    return `- ${mark} ${v.command}${exitTag}${revTag}${v.detail ? ` — ${v.detail}` : ''}${freshness}`;
  });
}

export interface ScopedWorkerContextInput {
  readonly objective: string;
  readonly sharedContext?: string | null;
  readonly assignedPaths?: readonly string[];
  readonly constraints?: readonly string[];
  readonly verifiedEvidenceRefs?: readonly string[];
  readonly maxChars?: number;
}

export function buildScopedWorkerContext(input: ScopedWorkerContextInput): string {
  const cap = Math.max(400, Math.min(4_000, Math.floor(input.maxChars ?? 3_200)));
  const sections: string[] = [];
  if (input.sharedContext?.trim()) sections.push(input.sharedContext.trim());
  if (input.assignedPaths?.length) sections.push(`Assigned paths: ${input.assignedPaths.slice(0, 16).join(', ')}`);
  if (input.constraints?.length) sections.push(`Constraints:\n${input.constraints.slice(0, 6).map(c => `- ${compactLine(c, 180)}`).join('\n')}`);
  if (input.verifiedEvidenceRefs?.length) {
    sections.push(`Verified evidence refs (re-verify on disk before editing):\n${input.verifiedEvidenceRefs.slice(0, 8).map(r => `- ${compactLine(r, 180)}`).join('\n')}`);
  }
  sections.push(`Objective: ${input.objective.trim()}`);
  const joined = sections.join('\n\n');
  return joined.length <= cap ? joined : `${joined.slice(0, cap - 24).trimEnd()}\n[…worker context capped]`;
}

export interface HandoffAdapterPolicy {
  readonly targetProvider: ChatProvider;
  readonly prefixCeilingChars: number;
  readonly protocolBootstrapLine: string | null;
  readonly receiptInvalidationRule: string;
}

export function resolveHandoffAdapterPolicy(
  targetProvider: ChatProvider | string | null | undefined,
  options: { paidGeminiSlot?: boolean; paidGeminiCeilingChars?: number } = {}
): HandoffAdapterPolicy {
  const provider = normalizeChatProvider(targetProvider);
  const adapter = getProviderContextAdapter(provider, 'prime');
  return {
    targetProvider: provider,
    prefixCeilingChars: provider === 'gemini' ? (options.paidGeminiSlot ? (options.paidGeminiCeilingChars ?? 24_000) : GEMINI_RESUME_PREFIX_CHARS) : adapter.handoffMaxChars,
    protocolBootstrapLine:
      provider === 'gemini'
        ? '# GemForge MCP protocol: emit one fenced ```json {"cos_mcp":true,"surface":"core|desktop|plugins","name":"...","arguments":{...}}``` block and end the turn; tool output returns as a ```cos-mcp-result``` user turn.'
        : provider === 'chatgpt'
          ? '# GemForge Core MCP: use your connected GemForge Core tools (`read`, `project_evidence`, `apply_patch`, `exec_command`, `update_plan`, `agents`) directly.'
          : '# GemForge AGY Prime: continue directly in this workspace using local tools; spawn Chrome workers via the scoped worker helper when multi-agent is active.',
    receiptInvalidationRule:
      '- Prior provider read/evidence receipts were invalidated by compaction or Prime rotation: never assume unseen file contents or earlier receipts without fresh `read` or `project_evidence`.'
  };
}

// ---------------------------------------------------------------------------
// 5. Optional Opt-In Task Routing Policy & Fail-Closed Instant Verification
// ---------------------------------------------------------------------------

const normFamily = (label: string | null | undefined): string =>
  (label ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * Pure deterministic local classifier for composer drafts (0 LLM calls).
 * Defaults conservatively to `regular_coding` so ambiguous tasks never suggest Instant.
 */
export function classifyTaskKindLocal(
  text: string,
  options: { hasProject?: boolean; requiresMcpTools?: boolean } = {}
): TaskRoutingKind {
  const s = text.trim();
  if (!s) return 'regular_coding';
  const low = s.toLowerCase();
  if (/\b(architect|architecture|redesign|migration|system design|roadmap|security audit|kiến trúc|thiết kế hệ thống)\b/.test(low) || s.length > 900) {
    return 'architecture';
  }
  if (/\b(debug|root cause|stack trace|race condition|crash|regression|failing test|lỗi|truy vết|fix bug)\b/.test(low)) {
    return 'complex_debug';
  }
  if (/\b(edit|patch|implement|refactor|write code|create file|update file|sửa code|viết code|thêm tính năng)\b/.test(low)) {
    return 'regular_coding';
  }
  if (!options.requiresMcpTools && s.length <= 360) {
    if (/\b(classify|categorize|label|tag this|phân loại)\b/.test(low)) return 'classification';
    if (/\b(summarize|summary|tl;?dr|tóm tắt)\b/.test(low)) return 'simple_summary';
    if (/\b(explain|what does|how does|giải thích)\b/.test(low)) return 'simple_explanation';
  }
  return options.hasProject ? 'regular_coding' : 'simple_explanation';
}

export interface McpNeedAssessment {
  /** Whether workspace permissions/settings make MCP tools available at all. */
  readonly mcpCapable: boolean;
  /** Whether the task itself requires MCP tools ('required' | 'unlikely' | 'unknown'). */
  readonly mcpNeed: McpToolNeed;
  /** Short machine-auditable reasons explaining the classification. */
  readonly reasons: readonly string[];
}

/**
 * Separates MCP capability (what permissions are enabled) from actual task MCP need
 * (whether the prompt/role/project requires files, terminal, worker delegation, or browser/MCP tools).
 * Never assumes `requiresMcpTools = false` when uncertain: ambiguous cases return `unknown`.
 */
export function assessMcpNeedLocal(input: {
  draftText?: string;
  taskKind?: TaskRoutingKind;
  role?: ContextRole;
  hasProject?: boolean;
  capabilities?: Partial<Capabilities> | null;
  readOnly?: boolean;
  workerDelegation?: boolean;
  explicitRequiresMcp?: boolean;
}): McpNeedAssessment {
  const caps = input.capabilities ?? null;
  const anyReadCap = Boolean(caps?.browse || caps?.search || caps?.read || caps?.metadata || caps?.screen || caps?.clipboardRead);
  const anyWriteOrExecCap = Boolean(!input.readOnly && (caps?.create || caps?.edit || caps?.move || caps?.deleteFile || caps?.command || caps?.control || caps?.clipboardWrite));
  const mcpCapable = caps === null ? Boolean(input.hasProject) : (anyReadCap || anyWriteOrExecCap);
  const reasons: string[] = [];

  if (input.explicitRequiresMcp === true) {
    return { mcpCapable: true, mcpNeed: 'required', reasons: ['explicit_mcp_required'] };
  }
  if (input.role === 'worker' || input.workerDelegation === true) {
    return { mcpCapable: true, mcpNeed: 'required', reasons: ['worker_delegation'] };
  }

  const text = (input.draftText ?? '').trim();
  const low = text.toLowerCase();

  // Direct operational signals: file paths/ops, terminal/exec, git/tests, MCP/plugins/browser, workers.
  const hasPathCue = /(?:^|[\s`'"])(?:[a-z]:\\|\/(?:src|tests|docs|scripts|outputs|project)\/|\.\.?\/|[a-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|html|css|py|rs|go|yml|yaml|toml|sh|ps1|exe))\b/i.test(text);
  const hasFileOpCue = /\b(read file|edit file|create file|delete file|move file|rename file|apply_patch|patch|diff|grep|ripgrep|search codebase|inspect file|check file|open file|project_evidence|đọc file|sửa file|tạo file|xóa file|tìm trong source|kiểm tra code)\b/i.test(low);
  const hasExecCue = /\b(exec_command|terminal|powershell|bash|shell|npm |pnpm |yarn |vitest|jest|pytest|tsc\b|build|compile|run test|git status|git diff|git commit|chạy test|chạy lệnh|biên dịch)\b/i.test(low);
  const hasWorkerOrMcpCue = /\b(mcp|agents\.spawn|spawn worker|sub-?agent|delegate|browser|screenshot|click|dom|chrome|plugin|desktop automation|computer use|gọi worker|chụp màn hình)\b/i.test(low);

  if (hasPathCue) reasons.push('file_path_cue');
  if (hasFileOpCue) reasons.push('file_operation_cue');
  if (hasExecCue) reasons.push('terminal_or_exec_cue');
  if (hasWorkerOrMcpCue) reasons.push('worker_or_mcp_cue');

  if (reasons.length > 0) {
    return { mcpCapable, mcpNeed: 'required', reasons };
  }

  // Empty draft with no explicit task kind or MCP override: cannot know what the user will ask -> unknown!
  if (!text && input.explicitRequiresMcp === undefined) {
    return { mcpCapable, mcpNeed: 'unknown', reasons: ['empty_draft'] };
  }

  if (input.taskKind === 'regular_coding' || input.taskKind === 'complex_debug' || input.taskKind === 'architecture') {
    reasons.push(`task_kind:${input.taskKind}`);
    return { mcpCapable, mcpNeed: input.hasProject || mcpCapable ? 'required' : 'unknown', reasons };
  }

  if (input.explicitRequiresMcp === false) {
    return { mcpCapable, mcpNeed: 'unlikely', reasons: ['explicit_non_mcp'] };
  }

  if (!text) {
    return { mcpCapable, mcpNeed: 'unknown', reasons: ['empty_draft'] };
  }

  const simpleKind =
    input.taskKind === 'classification' ||
    input.taskKind === 'simple_summary' ||
    input.taskKind === 'simple_explanation';

  // If a project is open AND MCP tools are enabled, ambiguous references ("this", "này", "project", "repo", "hàm", "code")
  // may still require reading local files -> return 'unknown' instead of guessing 'unlikely'!
  const ambiguousWorkspaceRef = /\b(this|these|above|project|repo|codebase|workspace|function|class|module|error|bug|này|dự án|mã nguồn|hàm|lỗi)\b/i.test(low);
  if (input.hasProject && mcpCapable && ambiguousWorkspaceRef) {
    return { mcpCapable, mcpNeed: 'unknown', reasons: ['open_project_ambiguous_reference'] };
  }

  if (simpleKind && !ambiguousWorkspaceRef && text.length <= 360) {
    return { mcpCapable, mcpNeed: 'unlikely', reasons: [`simple_text:${input.taskKind}`] };
  }

  return { mcpCapable, mcpNeed: 'unknown', reasons: ['uncertain_task_scope'] };
}

/**
 * Fail-closed verification of a ChatGPT `(model, effort)` pair against the observed catalog.
 * Specifically prevents silent upward rounding from Instant (`none`) to Light (`low`) or Medium
 * when the selected model family (e.g. `GPT-6.2 Sol` / `gpt-6.2-sol-wm`) does not expose `none`.
 */
export function verifyChatModelEffortInCatalog(
  modelId: string | null | undefined,
  effort: ReasoningEffort | null | undefined,
  catalog: ChatModelCatalog | null | undefined
): { ok: true; status: InstantVerificationStatus; modelLabel: string | null } | { ok: false; status: 'unverified' | 'unavailable'; reason: string } {
  if (effort !== 'none') {
    return { ok: true, status: 'unverified', modelLabel: null };
  }
  const catalogReady = catalog?.state === 'ready' && catalog.models.length > 0;
  if (!catalogReady) {
    return {
      ok: false,
      status: 'unverified',
      reason: 'Instant (effort: none) is UNVERIFIED because the ChatGPT model catalog has not been observed yet. Refusing silent fallback to Light/Medium.'
    };
  }
  const selectedNorm = (modelId ?? '').trim().toLowerCase();
  if (!selectedNorm) {
    const instantModels = catalog!.models.filter(m => m.efforts.includes('none'));
    if (instantModels.length === 1) {
      return { ok: true, status: 'verified', modelLabel: instantModels[0]!.label };
    }
    return {
      ok: false,
      status: instantModels.length === 0 ? 'unavailable' : 'unverified',
      reason: 'Instant (effort: none) requires an explicitly verified Instant-capable model; refusing ambiguous automatic selection.'
    };
  }
  const entry = catalog!.models.find(
    m =>
      m.id.toLowerCase() === selectedNorm ||
      (m.aliases?.some(a => a.toLowerCase() === selectedNorm) ?? false) ||
      normFamily(m.label) === normFamily(modelId)
  );
  if (!entry) {
    return {
      ok: false,
      status: 'unverified',
      reason: `ChatGPT model "${modelId}" is not in the observed catalog (UNVERIFIED for Instant). Refusing silent fallback.`
    };
  }
  if (!entry.efforts.includes('none')) {
    return {
      ok: false,
      status: 'unavailable',
      reason: `${entry.label} (${entry.id}) does not offer Instant (effort: none; observed: ${entry.efforts.join('/')}). Refusing silent fallback to Light/Medium.`
    };
  }
  return { ok: true, status: 'verified', modelLabel: entry.label };
}

/**
 * Pure local opt-in policy over the live observed ChatModelCatalog (zero hardcoded brittle slugs).
 * Invariants:
 * - Always prefers zero-LLM local resolution first.
 * - Disabled by default (`optIn !== true` -> keeps user's chosen model/effort untouched).
 * - Never silently downgrades a user-locked Prime model/effort or falls back to Light (`low`) / Medium.
 * - Verifies EXACT model family + identity + `effort: 'none'`: never treats `GPT-6.2` (`gpt-6-2-instant`)
 *   as `GPT-6.2 Sol` Instant when `GPT-6.2 Sol` (`gpt-6.2-sol-wm`) only exposes `low/medium/high/xhigh`.
 * - Explicitly refuses Instant (`effort: 'none'`) for MCP tool-calling, Workers, complex debug, or architecture.
 */
export function recommendModelForTask(input: {
  optIn: boolean;
  taskKind: TaskRoutingKind;
  role: ContextRole;
  localSolvable?: boolean;
  requiresMcpTools?: boolean;
  mcpCapable?: boolean;
  mcpNeed?: McpToolNeed;
  userSelectedModel?: string | null;
  userSelectedEffort?: ReasoningEffort | null;
  catalog?: ChatModelCatalog | null;
}): ModelRoutingRecommendation {
  const mcpNeed: McpToolNeed = input.mcpNeed
    ?? (input.requiresMcpTools === true || input.role === 'worker'
      ? 'required'
      : input.requiresMcpTools === false
        ? 'unlikely'
        : 'unknown');
  const mcpCapable = input.mcpCapable ?? (mcpNeed === 'required');

  if (input.localSolvable) {
    return {
      action: 'local_only',
      modelId: null,
      modelLabel: null,
      effort: null,
      reason: 'Task is deterministically solvable locally (0 AI token cost).',
      instantAvailableOnCatalog: false,
      instantVerificationStatus: 'unverified',
      matchedFamily: null,
      mcpCapable,
      mcpNeed
    };
  }
  const catalogReady = input.catalog?.state === 'ready' && input.catalog.models.length > 0;
  const models = catalogReady ? input.catalog!.models : [];
  const selectedNorm = (input.userSelectedModel ?? '').trim().toLowerCase();
  const selectedEntry = selectedNorm
    ? models.find(
        m =>
          m.id.toLowerCase() === selectedNorm ||
          (m.aliases?.some(a => a.toLowerCase() === selectedNorm) ?? false) ||
          normFamily(m.label) === normFamily(input.userSelectedModel)
      ) ?? null
    : null;
  const selectedFamily = selectedEntry ? normFamily(selectedEntry.label) : null;

  // Verify exact family match for Instant (`effort: 'none'`): NEVER infer across distinct families
  // or silently fall back to Light (`low`) / Medium (`medium`).
  const sameFamilyInstant = selectedEntry
    ? (selectedEntry.efforts.includes('none')
        ? selectedEntry
        : models.find(m => normFamily(m.label) === selectedFamily && m.efforts.includes('none')) ?? null)
    : null;
  const explicitInstantEntries = models.filter(m => m.efforts.includes('none'));
  const sameFamilyInstantVerified = sameFamilyInstant !== null;
  const instantStatus: InstantVerificationStatus = !catalogReady
    ? 'unverified'
    : selectedEntry
      ? (sameFamilyInstantVerified ? 'verified' : 'unavailable')
      : explicitInstantEntries.length === 1
        ? 'verified'
        : 'unverified';

  if (!input.optIn) {
    return {
      action: 'keep_user_selection',
      modelId: input.userSelectedModel ?? null,
      modelLabel: selectedEntry?.label ?? null,
      effort: input.userSelectedEffort ?? null,
      reason: 'Smart model routing is OFF (opt-in); preserving user-selected model and effort.',
      instantAvailableOnCatalog: sameFamilyInstantVerified,
      instantVerificationStatus: instantStatus,
      matchedFamily: selectedEntry?.label ?? null,
      mcpCapable,
      mcpNeed
    };
  }

  const simpleKind =
    input.taskKind === 'classification' ||
    input.taskKind === 'simple_summary' ||
    input.taskKind === 'simple_explanation';

  if (simpleKind) {
    if (mcpNeed === 'required' || input.role === 'worker') {
      return {
        action: 'unsupported_for_instant',
        modelId: input.userSelectedModel ?? null,
        modelLabel: selectedEntry?.label ?? null,
        effort: input.userSelectedEffort ?? null,
        reason: 'Task requires MCP tools or Worker delegation; Instant may auto-escalate/consume shared workspace quota, keeping user model.',
        instantAvailableOnCatalog: sameFamilyInstantVerified,
        instantVerificationStatus: 'unverified',
        matchedFamily: selectedEntry?.label ?? null,
        mcpCapable,
        mcpNeed: 'required'
      };
    }
    if (mcpNeed === 'unknown') {
      return {
        action: 'keep_user_selection',
        modelId: input.userSelectedModel ?? null,
        modelLabel: selectedEntry?.label ?? null,
        effort: input.userSelectedEffort ?? null,
        reason: 'MCP tool need is uncertain (unknown); keeping user-selected model and reasoning without downgrading.',
        instantAvailableOnCatalog: sameFamilyInstantVerified,
        instantVerificationStatus: 'unverified',
        matchedFamily: selectedEntry?.label ?? null,
        mcpCapable,
        mcpNeed: 'unknown'
      };
    }
    if (!catalogReady) {
      return {
        action: 'unsupported_for_instant',
        modelId: input.userSelectedModel ?? null,
        modelLabel: null,
        effort: input.userSelectedEffort ?? null,
        reason: 'Model catalog is not observed/ready (UNVERIFIED); refusing to guess or fallback.',
        instantAvailableOnCatalog: false,
        instantVerificationStatus: 'unverified',
        matchedFamily: null,
        mcpCapable,
        mcpNeed
      };
    }
    if (selectedEntry && !sameFamilyInstant) {
      return {
        action: 'unsupported_for_instant',
        modelId: input.userSelectedModel ?? null,
        modelLabel: selectedEntry.label,
        effort: input.userSelectedEffort ?? null,
        reason: `${selectedEntry.label} (${selectedEntry.id}) does not offer Instant (effort: none; observed: ${selectedEntry.efforts.join('/')}); refusing silent fallback to Light/Medium or a different family.`,
        instantAvailableOnCatalog: false,
        instantVerificationStatus: 'unavailable',
        matchedFamily: selectedEntry.label,
        mcpCapable,
        mcpNeed
      };
    }
    const targetInstant = sameFamilyInstant ?? (explicitInstantEntries.length === 1 ? explicitInstantEntries[0]! : null);
    if (!targetInstant) {
      return {
        action: 'unsupported_for_instant',
        modelId: input.userSelectedModel ?? null,
        modelLabel: selectedEntry?.label ?? null,
        effort: input.userSelectedEffort ?? null,
        reason: 'No unambiguous verified Instant (effort: none) lane matches the active model family; refusing silent fallback.',
        instantAvailableOnCatalog: false,
        instantVerificationStatus: explicitInstantEntries.length === 0 ? 'unavailable' : 'unverified',
        matchedFamily: selectedEntry?.label ?? null,
        mcpCapable,
        mcpNeed
      };
    }
    return {
      action: 'suggest_instant',
      modelId: targetInstant.id,
      modelLabel: targetInstant.label,
      effort: 'none',
      reason: `Verified ${targetInstant.label} (${targetInstant.id}) Instant lane eligible for simple non-MCP text task (${input.taskKind}).`,
      instantAvailableOnCatalog: true,
      instantVerificationStatus: 'verified',
      matchedFamily: targetInstant.label,
      mcpCapable,
      mcpNeed
    };
  }

  if (input.taskKind === 'regular_coding' && input.role === 'worker' && selectedEntry?.efforts.includes('medium')) {
    return {
      action: 'suggest_balanced',
      modelId: selectedEntry.id,
      modelLabel: selectedEntry.label,
      effort: 'medium',
      reason: `Balanced medium-effort lane (${selectedEntry.label} Medium) suitable for regular coding worker task.`,
      instantAvailableOnCatalog: sameFamilyInstantVerified,
      instantVerificationStatus: instantStatus,
      matchedFamily: selectedEntry.label,
      mcpCapable,
      mcpNeed
    };
  }

  return {
    action: 'keep_user_selection',
    modelId: input.userSelectedModel ?? null,
    modelLabel: selectedEntry?.label ?? null,
    effort: input.userSelectedEffort ?? null,
    reason: `Preserving user-selected high-quality model/effort for ${input.taskKind}.`,
    instantAvailableOnCatalog: sameFamilyInstantVerified,
    instantVerificationStatus: instantStatus,
    matchedFamily: selectedEntry?.label ?? null,
    mcpCapable,
    mcpNeed
  };
}

/**
 * Single runtime entry point bridging live Config (`ui.smartModelRouting`, `capabilities`, `readOnly`),
 * live `ChatModelCatalog`, local draft & MCP-need assessment, and `recommendModelForTask()`.
 */
export function evaluateSmartModelRouting(input: {
  config: (Pick<Config, 'ui'> & Partial<Pick<Config, 'capabilities' | 'readOnly'>>) | null | undefined;
  catalog: ChatModelCatalog | null | undefined;
  draftText?: string;
  taskKind?: TaskRoutingKind;
  role?: ContextRole;
  localSolvable?: boolean;
  requiresMcpTools?: boolean;
  hasProject?: boolean;
  workerDelegation?: boolean;
  userSelectedModel?: string | null;
  userSelectedEffort?: ReasoningEffort | null;
}): ModelRoutingRecommendation {
  const role = input.role ?? 'prime';
  const prelimAssessment = assessMcpNeedLocal({
    draftText: input.draftText,
    taskKind: input.taskKind,
    role,
    hasProject: input.hasProject,
    capabilities: input.config?.capabilities ?? null,
    readOnly: input.config?.readOnly,
    workerDelegation: input.workerDelegation,
    explicitRequiresMcp: input.requiresMcpTools
  });
  const taskKind = input.taskKind ?? classifyTaskKindLocal(input.draftText ?? '', {
    hasProject: input.hasProject,
    requiresMcpTools: prelimAssessment.mcpNeed === 'required'
  });
  const finalAssessment = input.taskKind
    ? prelimAssessment
    : assessMcpNeedLocal({
        draftText: input.draftText,
        taskKind,
        role,
        hasProject: input.hasProject,
        capabilities: input.config?.capabilities ?? null,
        readOnly: input.config?.readOnly,
        workerDelegation: input.workerDelegation,
        explicitRequiresMcp: input.requiresMcpTools
      });
  return recommendModelForTask({
    optIn: input.config?.ui.smartModelRouting === true,
    taskKind,
    role,
    localSolvable: input.localSolvable,
    mcpCapable: finalAssessment.mcpCapable,
    mcpNeed: finalAssessment.mcpNeed,
    userSelectedModel: input.userSelectedModel ?? input.config?.ui.defaultChatModel ?? null,
    userSelectedEffort: input.userSelectedEffort ?? (input.config?.ui.defaultChatReasoning as ReasoningEffort | undefined) ?? null,
    catalog: input.catalog
  });
}

// ---------------------------------------------------------------------------
// 6. Single-Owner Local Context Telemetry (Section 7 — Estimated, Never Quota)
// ---------------------------------------------------------------------------

let telemetryState: ContextEngineUsageMetrics = {
  basis: 'estimated_local',
  contextBytesBefore: 0,
  contextBytesAfter: 0,
  estimatedTokensBefore: 0,
  estimatedTokensAfter: 0,
  toolRounds: 0,
  cacheHits: 0,
  cacheMisses: 0,
  recoveryCount: 0,
  fastPathHits: 0,
  fastPathCounts: {},
  lastProvider: null,
  lastModel: null,
  lastEffort: null,
  updatedAt: null
};

export function recordContextSavings(sample: {
  beforeBytes: number;
  afterBytes: number;
  toolRound?: boolean;
  cacheHits?: number;
  cacheMisses?: number;
  recovery?: boolean;
  fastPath?: boolean;
  fastPathRoute?: ContextFastPath | null;
  provider?: ChatProvider | null;
  model?: string | null;
  effort?: string | null;
}): void {
  const before = Math.max(0, Math.floor(sample.beforeBytes));
  const after = Math.max(0, Math.floor(sample.afterBytes));
  const nextCounts = { ...(telemetryState.fastPathCounts ?? {}) };
  if (sample.fastPathRoute) {
    nextCounts[sample.fastPathRoute] = (nextCounts[sample.fastPathRoute] ?? 0) + 1;
  }
  telemetryState = {
    basis: 'estimated_local',
    contextBytesBefore: telemetryState.contextBytesBefore + before,
    contextBytesAfter: telemetryState.contextBytesAfter + after,
    estimatedTokensBefore: Math.ceil((telemetryState.contextBytesBefore + before) / 4),
    estimatedTokensAfter: Math.ceil((telemetryState.contextBytesAfter + after) / 4),
    toolRounds: telemetryState.toolRounds + (sample.toolRound === false ? 0 : 1),
    cacheHits: telemetryState.cacheHits + Math.max(0, Math.floor(sample.cacheHits ?? 0)),
    cacheMisses: telemetryState.cacheMisses + Math.max(0, Math.floor(sample.cacheMisses ?? 0)),
    recoveryCount: telemetryState.recoveryCount + (sample.recovery ? 1 : 0),
    fastPathHits: telemetryState.fastPathHits + (sample.fastPath || sample.fastPathRoute ? 1 : 0),
    fastPathCounts: nextCounts,
    lastProvider: sample.provider ?? telemetryState.lastProvider,
    lastModel: sample.model ?? telemetryState.lastModel,
    lastEffort: sample.effort ?? telemetryState.lastEffort,
    updatedAt: Date.now()
  };
}

export function getContextEngineTelemetry(): ContextEngineUsageMetrics {
  const cache = contentArtifactCache.stats();
  return {
    ...telemetryState,
    fastPathCounts: { ...(telemetryState.fastPathCounts ?? {}) },
    cacheHits: Math.max(telemetryState.cacheHits, cache.hits),
    cacheMisses: Math.max(telemetryState.cacheMisses, cache.misses)
  };
}

export function resetContextEngineTelemetry(): void {
  telemetryState = {
    basis: 'estimated_local',
    contextBytesBefore: 0,
    contextBytesAfter: 0,
    estimatedTokensBefore: 0,
    estimatedTokensAfter: 0,
    toolRounds: 0,
    cacheHits: 0,
    cacheMisses: 0,
    recoveryCount: 0,
    fastPathHits: 0,
    fastPathCounts: {},
    lastProvider: null,
    lastModel: null,
    lastEffort: null,
    updatedAt: null
  };
}
