/**
 * Pure, deterministic safety-barrier and local replay-cost evaluator for Compact & Resume.
 *
 * Every token figure in this module is explicitly tagged `basis: 'local_estimated_replay'`
 * (local char/4 estimates accumulated across conversation turns) and NEVER claims or
 * represents a provider billing or quota percentage.
 */

export const COMPACTION_TOKEN_BASIS = 'local_estimated_replay' as const;
export type CompactionTokenBasis = typeof COMPACTION_TOKEN_BASIS;

export const DEFAULT_FIXED_COMPACTION_THRESHOLD = 400_000;
export const DEFAULT_ADAPTIVE_SOFT_THRESHOLD = 120_000;
export const ADAPTIVE_SAVINGS_OVERHEAD_MULTIPLIER = 2.5;
export const DEFAULT_PROJECTION_HORIZON_TURNS = 10;
export const DEFAULT_DELTA_TOKENS_PER_TURN = 8_000;
export const DEFAULT_BRIEF_TOKENS = 4_000;
export const DEFAULT_BOOTSTRAP_TOKENS = 3_000;

export interface CompactionSafetyState {
  /** Number of currently running MCP tool calls for this session/conversation. */
  runningToolCalls: number;
  /** Number of admitted, in-flight, or unknown-outcome Gemini DOM-to-MCP bridge calls. */
  pendingGeminiBridgeCalls: number;
  /** True when a provider tool-approval card is awaiting user action. */
  approvalCardWaiting: boolean;
  /** True when an open `ask_user_to_run` request is awaiting user action. */
  pendingUserActionRequest: boolean;
  /** True when unacknowledged brokered worker->prime messages are offerable. */
  hasOfferableAgentMessages: boolean;
  /** True when a worker revival/wake intent is in flight or unconfirmed. */
  hasWakingWorkerIntent: boolean;
  /** True when a Goal draft is currently being drafted or sent. */
  goalDraftBusy: boolean;
  /** True when a Goal step review is currently in flight. */
  reviewInFlight: boolean;
  /** True when a Compact & Resume continuation is already in flight. */
  continuationInFlight: boolean;
  /** True when a page navigation, rebind, or authority transition is in flight. */
  navigationOrAuthorityTransition: boolean;
}

export type CompactionBarrierName =
  | 'noRunningTools'
  | 'noPendingGeminiBridgeCalls'
  | 'noPendingApprovalCard'
  | 'noPendingUserActionRequest'
  | 'noUnconfirmedWorkerHandoff'
  | 'noActiveTransition';

export interface CompactionSafetyEvaluation {
  safeToAutoCompact: boolean;
  barriers: Record<CompactionBarrierName, boolean>;
  blockingReasons: string[];
}

/**
 * Evaluates all 6 fail-closed runtime safety barriers before allowing automatic compaction.
 * Any non-zero/non-finite in-flight count or active transition blocks auto-compaction.
 */
export function checkCompactionSafetyBarriers(input: CompactionSafetyState): CompactionSafetyEvaluation {
  const noRunningTools =
    typeof input.runningToolCalls === 'number' &&
    Number.isFinite(input.runningToolCalls) &&
    input.runningToolCalls === 0;
  const noPendingGeminiBridgeCalls =
    typeof input.pendingGeminiBridgeCalls === 'number' &&
    Number.isFinite(input.pendingGeminiBridgeCalls) &&
    input.pendingGeminiBridgeCalls === 0;
  const noPendingApprovalCard = input.approvalCardWaiting === false;
  const noPendingUserActionRequest = input.pendingUserActionRequest === false;
  const noUnconfirmedWorkerHandoff =
    input.hasOfferableAgentMessages === false && input.hasWakingWorkerIntent === false;
  const noActiveTransition =
    input.goalDraftBusy === false &&
    input.reviewInFlight === false &&
    input.continuationInFlight === false &&
    input.navigationOrAuthorityTransition === false;

  const barriers: Record<CompactionBarrierName, boolean> = {
    noRunningTools,
    noPendingGeminiBridgeCalls,
    noPendingApprovalCard,
    noPendingUserActionRequest,
    noUnconfirmedWorkerHandoff,
    noActiveTransition
  };

  const blockingReasons: string[] = [];
  if (!noRunningTools) {
    blockingReasons.push('noRunningTools: active MCP tool calls are still running');
  }
  if (!noPendingGeminiBridgeCalls) {
    blockingReasons.push('noPendingGeminiBridgeCalls: admitted, in-flight, or unknown-outcome Gemini MCP bridge calls exist');
  }
  if (!noPendingApprovalCard) {
    blockingReasons.push('noPendingApprovalCard: provider tool-approval card is awaiting user confirmation');
  }
  if (!noPendingUserActionRequest) {
    blockingReasons.push('noPendingUserActionRequest: open ask_user_to_run user action is still pending');
  }
  if (!noUnconfirmedWorkerHandoff) {
    blockingReasons.push('noUnconfirmedWorkerHandoff: unacknowledged worker messages or waking worker intent are pending');
  }
  if (!noActiveTransition) {
    blockingReasons.push('noActiveTransition: goal draft, step review, continuation, or navigation/authority transition is active');
  }

  return {
    safeToAutoCompact: blockingReasons.length === 0,
    barriers,
    blockingReasons
  };
}

export type CompactionReplayPolicy = 'continuous' | 'fixed' | 'adaptive' | 'task_bound';

export interface ReplayTrajectoryInput {
  totalTurns: number;
  initialTokens: number;
  avgDeltaPerTurn: number;
  briefTokens: number;
  bootstrapTokens: number;
  /** Threshold for `fixed` compaction (and hard ceiling for `adaptive`). Defaults to 400,000. */
  fixedThreshold?: number;
  /** Minimum local context tokens before `adaptive` considers compacting at a phase boundary. Defaults to 120,000. */
  adaptiveSoftThreshold?: number;
  /** 1-based turn numbers at which a clean phase/task boundary occurs (after turn t finishes). */
  phaseBoundaryTurns?: readonly number[];
}

export interface ReplayPolicyResult {
  policy: CompactionReplayPolicy;
  compactions: number;
  cumulativeReplayTokensEst: number;
  peakContextTokensEst: number;
  savingsVsContinuousRatio: number;
  savingsVsFixedRatio: number;
  basis: CompactionTokenBasis;
}

export interface CompactionReplayEvaluation {
  basis: CompactionTokenBasis;
  policies: ReplayPolicyResult[];
  byPolicy: Record<CompactionReplayPolicy, ReplayPolicyResult>;
  recommendedPolicy: CompactionReplayPolicy;
  rationale: string;
}

function nonNegativeFinite(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function positiveFinite(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function roundRatio(baseline: number, value: number): number {
  if (baseline <= 0) return 0;
  return Math.round(((baseline - value) / baseline) * 10_000) / 10_000;
}

interface PolicySimulation {
  policy: CompactionReplayPolicy;
  compactions: number;
  cumulativeReplayTokensEst: number;
  peakContextTokensEst: number;
}

function simulatePolicy(
  policy: CompactionReplayPolicy,
  params: {
    totalTurns: number;
    initialTokens: number;
    avgDeltaPerTurn: number;
    briefTokens: number;
    bootstrapTokens: number;
    fixedThreshold: number;
    adaptiveSoftThreshold: number;
    boundaries: ReadonlySet<number>;
  }
): PolicySimulation {
  const {
    totalTurns,
    initialTokens,
    avgDeltaPerTurn,
    briefTokens,
    bootstrapTokens,
    fixedThreshold,
    adaptiveSoftThreshold,
    boundaries
  } = params;
  const resetContext = briefTokens + bootstrapTokens;
  const compactionOverhead = briefTokens + bootstrapTokens;

  let context = initialTokens;
  let cumulativeReplay = 0;
  let peakContext = totalTurns > 0 ? initialTokens : 0;
  let compactions = 0;

  for (let turn = 1; turn <= totalTurns; turn++) {
    context += avgDeltaPerTurn;
    cumulativeReplay += context;
    if (context > peakContext) peakContext = context;

    if (turn >= totalTurns) continue;
    const remainingTurns = totalTurns - turn;

    let shouldCompact = false;
    if (policy === 'fixed') {
      shouldCompact = context >= fixedThreshold;
    } else if (policy === 'adaptive') {
      if (context >= fixedThreshold) {
        shouldCompact = true;
      } else if (boundaries.has(turn) && context >= adaptiveSoftThreshold) {
        const projectedRemainingSavings = remainingTurns * Math.max(0, context - resetContext);
        const minRequiredSavings = ADAPTIVE_SAVINGS_OVERHEAD_MULTIPLIER * Math.max(1, compactionOverhead);
        shouldCompact = projectedRemainingSavings >= minRequiredSavings;
      }
    } else if (policy === 'task_bound') {
      shouldCompact = boundaries.has(turn);
    }

    if (shouldCompact) {
      compactions += 1;
      cumulativeReplay += compactionOverhead;
      context = resetContext;
      if (context > peakContext) peakContext = context;
    }
  }

  return {
    policy,
    compactions,
    cumulativeReplayTokensEst: Math.round(cumulativeReplay),
    peakContextTokensEst: Math.round(peakContext)
  };
}

const POLICY_TIE_BREAK_ORDER: Record<CompactionReplayPolicy, number> = {
  continuous: 0,
  adaptive: 1,
  fixed: 2,
  task_bound: 3
};

/**
 * Simulates cumulative local estimated replay tokens (`Σ contextTokens_t`) across all 4
 * compaction policies (`continuous`, `fixed`, `adaptive`, `task_bound`).
 */
export function evaluateCompactionReplayPolicies(input: ReplayTrajectoryInput): CompactionReplayEvaluation {
  const totalTurns = Math.max(0, Math.floor(nonNegativeFinite(input.totalTurns, 0)));
  const initialTokens = nonNegativeFinite(input.initialTokens, 0);
  const avgDeltaPerTurn = nonNegativeFinite(input.avgDeltaPerTurn, 0);
  const briefTokens = nonNegativeFinite(input.briefTokens, 0);
  const bootstrapTokens = nonNegativeFinite(input.bootstrapTokens, 0);
  const fixedThreshold = positiveFinite(input.fixedThreshold, DEFAULT_FIXED_COMPACTION_THRESHOLD);
  const adaptiveSoftThreshold = positiveFinite(input.adaptiveSoftThreshold, DEFAULT_ADAPTIVE_SOFT_THRESHOLD);
  const boundaries = new Set<number>();
  for (const rawTurn of input.phaseBoundaryTurns ?? []) {
    if (typeof rawTurn !== 'number' || !Number.isFinite(rawTurn)) continue;
    const turn = Math.floor(rawTurn);
    if (turn >= 1 && turn < totalTurns) boundaries.add(turn);
  }

  const params = {
    totalTurns,
    initialTokens,
    avgDeltaPerTurn,
    briefTokens,
    bootstrapTokens,
    fixedThreshold,
    adaptiveSoftThreshold,
    boundaries
  };

  const simContinuous = simulatePolicy('continuous', params);
  const simFixed = simulatePolicy('fixed', params);
  const simAdaptive = simulatePolicy('adaptive', params);
  const simTaskBound = simulatePolicy('task_bound', params);

  const rawList = [simContinuous, simFixed, simAdaptive, simTaskBound];
  const policies: ReplayPolicyResult[] = rawList.map(sim => ({
    policy: sim.policy,
    compactions: sim.compactions,
    cumulativeReplayTokensEst: sim.cumulativeReplayTokensEst,
    peakContextTokensEst: sim.peakContextTokensEst,
    savingsVsContinuousRatio: roundRatio(simContinuous.cumulativeReplayTokensEst, sim.cumulativeReplayTokensEst),
    savingsVsFixedRatio: roundRatio(simFixed.cumulativeReplayTokensEst, sim.cumulativeReplayTokensEst),
    basis: COMPACTION_TOKEN_BASIS
  }));

  const byPolicy: Record<CompactionReplayPolicy, ReplayPolicyResult> = {
    continuous: policies[0]!,
    fixed: policies[1]!,
    adaptive: policies[2]!,
    task_bound: policies[3]!
  };

  // Prefer the lowest cumulative local replay cost; if `adaptive` is within 2% of `task_bound`
  // while causing strictly fewer compactions, prefer `adaptive` to avoid unnecessary resets.
  const sorted = [...policies].sort((a, b) =>
    a.cumulativeReplayTokensEst - b.cumulativeReplayTokensEst ||
    a.compactions - b.compactions ||
    POLICY_TIE_BREAK_ORDER[a.policy] - POLICY_TIE_BREAK_ORDER[b.policy]
  );
  let winner = sorted[0]!;
  if (
    winner.policy === 'task_bound' &&
    byPolicy.adaptive.compactions < byPolicy.task_bound.compactions &&
    byPolicy.task_bound.cumulativeReplayTokensEst > 0 &&
    (byPolicy.adaptive.cumulativeReplayTokensEst - byPolicy.task_bound.cumulativeReplayTokensEst) /
      byPolicy.task_bound.cumulativeReplayTokensEst <= 0.02
  ) {
    winner = byPolicy.adaptive;
  }

  const pctVsContinuous = Math.round(winner.savingsVsContinuousRatio * 1000) / 10;
  const pctVsFixed = Math.round(winner.savingsVsFixedRatio * 1000) / 10;
  const rationale =
    winner.policy === 'continuous'
      ? `Continuous stays optimal over ${totalTurns} turns (~${winner.cumulativeReplayTokensEst.toLocaleString('en-US')} local estimated replay tokens, 0 compactions); compaction overhead is not yet justified.`
      : `Policy '${winner.policy}' minimizes local estimated replay tokens (~${winner.cumulativeReplayTokensEst.toLocaleString('en-US')} tokens across ${winner.compactions} compaction${winner.compactions === 1 ? '' : 's'}, saving ${pctVsContinuous}% vs continuous and ${pctVsFixed}% vs fixed on a local_estimated_replay basis — not provider quota %).`;

  return {
    basis: COMPACTION_TOKEN_BASIS,
    policies,
    byPolicy,
    recommendedPolicy: winner.policy,
    rationale
  };
}

export interface CompactionAdvisoryInput {
  safety: CompactionSafetyState;
  /** Current local estimated context tokens in the active chat. */
  currentContextTokens: number;
  /** Average local estimated tokens added per turn. Defaults to 8,000. */
  avgDeltaPerTurn?: number;
  /** Estimated local brief size in tokens. Defaults to 4,000. */
  briefTokens?: number;
  /** Estimated resume bootstrap framing in tokens. Defaults to 3,000. */
  bootstrapTokens?: number;
  /** Soft threshold for clean phase-boundary compaction. Defaults to 120,000. */
  adaptiveSoftThreshold?: number;
  /** Hard auto-compaction threshold. Defaults to 400,000. */
  fixedThreshold?: number;
  /** True when the session is currently at a clean phase or task boundary. */
  atPhaseBoundary?: boolean;
  /** Forward projection horizon in turns. Defaults to 10. */
  horizonTurns?: number;
}

export interface CompactionAdvisory {
  safeToAutoCompact: boolean;
  blockingReasons: string[];
  shouldRecommendCompact: boolean;
  reason: string;
  projectedNext10TurnsReplayEst: number;
  projectedAfterCompactReplayEst: number;
  estimatedLocalSavingsPct: number;
  basis: CompactionTokenBasis;
}

/**
 * Combines live 6-barrier safety evaluation with a forward local replay projection
 * into an actionable compaction advisory.
 */
export function adviseSessionCompaction(input: CompactionAdvisoryInput): CompactionAdvisory {
  const safetyEval = checkCompactionSafetyBarriers(input.safety);
  const current = nonNegativeFinite(input.currentContextTokens, 0);
  const delta = nonNegativeFinite(input.avgDeltaPerTurn, DEFAULT_DELTA_TOKENS_PER_TURN);
  const brief = nonNegativeFinite(input.briefTokens, DEFAULT_BRIEF_TOKENS);
  const bootstrap = nonNegativeFinite(input.bootstrapTokens, DEFAULT_BOOTSTRAP_TOKENS);
  const softThreshold = positiveFinite(input.adaptiveSoftThreshold, DEFAULT_ADAPTIVE_SOFT_THRESHOLD);
  const hardThreshold = Math.max(softThreshold, positiveFinite(input.fixedThreshold, DEFAULT_FIXED_COMPACTION_THRESHOLD));
  const horizon = Math.max(1, Math.floor(positiveFinite(input.horizonTurns, DEFAULT_PROJECTION_HORIZON_TURNS)));

  const resetContext = brief + bootstrap;
  const compactionOverhead = brief + bootstrap;
  const triangularDelta = (delta * horizon * (horizon + 1)) / 2;

  const projectedNext10TurnsReplayEst = Math.round(horizon * current + triangularDelta);
  const projectedAfterCompactReplayEst = Math.round(compactionOverhead + horizon * resetContext + triangularDelta);

  const netSavings = projectedNext10TurnsReplayEst - projectedAfterCompactReplayEst;
  const estimatedLocalSavingsPct =
    projectedNext10TurnsReplayEst > 0
      ? Math.round((netSavings / projectedNext10TurnsReplayEst) * 1000) / 10
      : 0;

  const grossSavings = horizon * Math.max(0, current - resetContext);
  const breakevenMet =
    grossSavings >= ADAPTIVE_SAVINGS_OVERHEAD_MULTIPLIER * Math.max(1, compactionOverhead) &&
    projectedAfterCompactReplayEst < projectedNext10TurnsReplayEst;

  let shouldRecommendCompact = false;
  let reason: string;

  if (current >= hardThreshold) {
    shouldRecommendCompact = true;
    reason = safetyEval.safeToAutoCompact
      ? `Context (~${Math.round(current).toLocaleString('en-US')} local estimated tokens) reached the hard threshold (${Math.round(hardThreshold).toLocaleString('en-US')}); compacting saves ~${estimatedLocalSavingsPct}% local estimated replay over the next ${horizon} turns.`
      : `Context (~${Math.round(current).toLocaleString('en-US')} local estimated tokens) reached the hard threshold (${Math.round(hardThreshold).toLocaleString('en-US')}), but auto-compaction is blocked until safety barriers clear (${safetyEval.blockingReasons.length} active).`;
  } else if (current >= softThreshold && input.atPhaseBoundary === true && breakevenMet) {
    shouldRecommendCompact = true;
    reason = safetyEval.safeToAutoCompact
      ? `Clean phase boundary above ${Math.round(softThreshold).toLocaleString('en-US')} local estimated tokens: compacting saves ~${estimatedLocalSavingsPct}% local estimated replay (>= ${ADAPTIVE_SAVINGS_OVERHEAD_MULTIPLIER}x overhead) over the next ${horizon} turns.`
      : `Clean phase boundary above ${Math.round(softThreshold).toLocaleString('en-US')} local estimated tokens (~${estimatedLocalSavingsPct}% projected local replay savings), but auto-compaction is blocked until safety barriers clear (${safetyEval.blockingReasons.length} active).`;
  } else if (current >= softThreshold && input.atPhaseBoundary !== true) {
    shouldRecommendCompact = false;
    reason = `Context (~${Math.round(current).toLocaleString('en-US')} local estimated tokens) exceeds the soft threshold, but waiting for a clean phase boundary before compacting (~${estimatedLocalSavingsPct}% projected local replay savings).`;
  } else if (current >= softThreshold && !breakevenMet) {
    shouldRecommendCompact = false;
    reason = `Projected local estimated replay savings (~${estimatedLocalSavingsPct}%) over the next ${horizon} turns do not yet exceed ${ADAPTIVE_SAVINGS_OVERHEAD_MULTIPLIER}x compaction overhead.`;
  } else {
    shouldRecommendCompact = false;
    reason = `Context (~${Math.round(current).toLocaleString('en-US')} local estimated tokens) is below the ${Math.round(softThreshold).toLocaleString('en-US')} adaptive soft threshold; no compaction needed yet.`;
  }

  return {
    safeToAutoCompact: safetyEval.safeToAutoCompact,
    blockingReasons: safetyEval.blockingReasons,
    shouldRecommendCompact,
    reason,
    projectedNext10TurnsReplayEst,
    projectedAfterCompactReplayEst,
    estimatedLocalSavingsPct,
    basis: COMPACTION_TOKEN_BASIS
  };
}
