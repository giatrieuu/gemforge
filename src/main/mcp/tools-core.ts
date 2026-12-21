import { toolDeclaration } from './tool-declarations.js';
import { extractStructuralOutline } from './outline.js';
import { buildProactiveErrorEvidence } from './error-evidence.js';
import { registerPlanTool } from './plan-tool.js';
import { registerUserRequestTools } from './user-request-tools.js';
import { currentGeminiDocumentChildAuthorized, currentGeminiDocumentRead, currentGeminiDocumentRequest, goalWorkerChat, imageExportCapable } from '../bridge.js';
import { getGeminiPrimeExecGuard } from './gemini-prime-exec-guard.js';
import { inboundIsLocalBridge, inboundProviderRequest } from './inbound.js';
import { exportImage, ImageExportError } from '../image-export.js';
import { awaitRequestCorrelation } from '../session/correlation.js';
import { announceSessionFinish, sessionFinishDeadline } from '../session/finish.js';
import { getConfig, effectiveCapabilities } from '../config.js';
import { retrieveProjectEvidence } from '../project-evidence.js';
import { restoreRangeWire } from '../project-evidence-codec.js';
import { isAdmissionsPaused } from '../admission-fence.js';
import { createHash } from 'node:crypto';
import { checkAutomaticSend } from '../send-check.js';
import { liveConnectorName } from './surfaces.js';
/**
 * The Core connector: reading, changing and running code on this PC.
 *
 * A no-query discovery returns every exposed schema here at once. Keep the surface
 * bounded and derive its count from the live declarations in surfaces.ts.
 *
 * The surface separates primitives from procedures: `exec_command` can run git, so `git`
 * is a skill rather than a tool; `read` can open a directory, a text file or an image,
 * because those are three shapes of one question. Anything that reads as "and also, for
 * this special case…" belongs in a skill over these primitives, not in a schema every
 * conversation pays for.
 */

import { rawPromises as fs } from '../rawfs.js';
import nodeFs from 'node:fs';
import nodePath from 'node:path';
import { z } from 'zod';
import { DEFAULT_READ_BYTES, MAX_READ_BYTES, formatBytes } from '../fsops.js';
import { BinaryReadError, listDirectoryLevel, readTextFile, statInfo, walkFiles } from '../codex/read-backend.js';
import { fsForRoot, localFs, type ProjectFs } from '../remote/project-fs.js';
import { remoteCommand, sshArgs, sshProgram } from '../remote/ssh.js';
import os from 'node:os';
import {
  VIEW_IMAGE_DESCRIPTION,
  VIEW_IMAGE_PATH_DESCRIPTION,
  ViewImageError,
  viewImage
} from '../codex/view-image.js';
import { logInfo, logWarn } from '../logger.js';
import { SandboxError, isAbsoluteVirtualPath, isNativeWindowsPath, resolvePath, strayVirtualPath } from '../sandbox.js';
import { currentWorkspace, learnWorkspace, primeWorkspace } from '../workspace.js';
import { getSessionProject } from '../projects.js';
import { acceptAgentMutation, captureWorkerGitPorcelainSnapshot, measureSleepingWorkers, prepareDirtyWorktreeNotices, spawnAgentWorkers } from '../agent-admission.js';
import { checkpointBeforePatch } from '../checkpoints/index.js';
import { isProjectMemoryVirtualPath, PROJECT_MEMORY_VIRTUAL_PATH, sanitizeProjectMemoryFile } from '../project-memory.js';
import { evaluateProjectLockCommands, projectLockEnabled } from '../project-lock.js';
import type { Capabilities, Root } from '../../shared/types.js';
import { commandHasSameArguments, evaluateCommandAllowlist } from '../../shared/command-allowlist.js';
import type { AgentInfo, FileChange, SessionSummary } from '../../shared/session.js';
import { REASONING_EFFORTS } from '../../shared/session.js';
import { normalizeChatProvider } from '../../shared/chat-provider.js';
import { GPT_WORKER_FINAL_INSTRUCTION } from '../../shared/worker-brief.js';
import { DEFAULT_EXCLUDES, MAX_CONTENT_FILE_BYTES, globToRegExp, search, searchOneFile, searchLineDigest, type SearchHit } from '../search.js';
import {
  ApplyPatchError,
  PatchParseError,
  executeApplyPatch,
  parsePatch,
  verifyApplyPatchArgs,
  type AppliedPatchDelta,
  type Hunk,
  type PatchPathResolver
} from '../codex/apply-patch/index.js';
import { approvalCardWaiting } from '../approval-wait.js';
import { geminiWorkerNoProgressForStatus } from '../gemini-worker-stall-status.js';
import { maybeParseApplyPatchForExec } from '../codex/apply-patch/invocation.js';
import { composeCommandBatch, parseCommandBatchSections } from '../codex/command-batch.js';
import { formatExecOutputForModel, newStreamOutput } from '../codex/exec-output.js';
import { DEFAULT_TRUNCATION_POLICY, EXEC_OUTPUT_CEILING_POLICY, unifiedExecManager } from '../codex/manager.js';
import {
  backgroundExecObligations,
  execOwnershipFailure,
  executionPrincipal,
  forgetExecOwner,
  MAX_UNREAD_EXEC_RESULTS_PER_CONVERSATION,
  noteExecAttended,
  noteExecOwner,
  runningIdenticalExec
} from '../codex/ownership.js';
import {
  UnifiedExecError,
  applyUnifiedExecEnv,
  execCommandResponseText,
  execCommandStructuredOutput,
  type ExecCommandToolOutput
} from '../codex/unified-exec.js';
import {
  DEFAULT_EXEC_YIELD_TIME_MS,
  DEFAULT_TTY,
  DEFAULT_WRITE_STDIN_YIELD_TIME_MS
} from '../codex/unified-exec-constants.js';
import { defaultUserShell, deriveExecArgs, getShellByModelProvidedPath, shlexJoin, withPosixPathPrefix } from '../codex/shell.js';
import {
  APPLY_PATCH_ARGUMENT_DESCRIPTION,
  APPLY_PATCH_DESCRIPTION,
  EXEC_COMMAND_CMD_DESCRIPTION,
  EXEC_COMMAND_CMDS_DESCRIPTION,
  EXEC_COMMAND_DESCRIPTION,
  EXEC_COMMAND_LOGIN_DESCRIPTION,
  EXEC_COMMAND_SHELL_DESCRIPTION,
  EXEC_COMMAND_TTY_DESCRIPTION,
  EXEC_COMMAND_WORKDIR_DESCRIPTION,
  EXEC_COMMAND_YIELD_TIME_DESCRIPTION,
  MAX_OUTPUT_TOKENS_DESCRIPTION,
  WRITE_STDIN_CHARS_DESCRIPTION,
  WRITE_STDIN_DESCRIPTION,
  WRITE_STDIN_SESSION_ID_DESCRIPTION,
  WRITE_STDIN_YIELD_TIME_DESCRIPTION
} from '../codex/tool-specs.js';
import { lineDelta } from '../diffstat.js';
import {
  benignExitNote,
  bindBundledRipgrep,
  execRecoveryHints,
  nonZeroExitIsBenign,
  normalizePowerShellOperators,
  normalizeShellCommand,
  repairPowerShellQuoting,
  execNotesText,
  withExecNotes
} from '../exec-hints.js';
import { childEnv } from '../exec.js';
import { locateRipgrep } from '../ripgrep.js';
import { ensureDevToolchain } from '../toolchain.js';
import {
  agentForCaller,
  agentFamiliesForCaller,
  agentInfoForOwnedConversation,
  completeWorkerGenerationClosureDurable,
  evaluateCallerBarrierStatus,
  fenceWorkerGenerationAdmission,
  getWorkerInFlightBridgeCallsCount,
  getWorkerUnknownOutcomeCount,
  hasOfferableAgentMessages,
  peekOfferableAgentMessages,
  reconcileAgentRequestOwners,
  rollbackUncommittedWorkerGenerationFence,
  PRIME_ID,
  primeOwnerSentence,
  isRequestOnlyCaller,
  NoChatError,
  requestWorkerBootstraps,
  requestWorkerRevivals,
  statusForCaller,
  stageFinishAgent,
  stageMessages,
  stagePrimeMessage,
  managedWorkerIsolationRequired,
  managedWorkerAllocationIdentity,
  swarmRunning,
  swarmState,
  waitForCallerWorkerEvent,
  type BarrierEvaluationResult,
  type Caller
} from '../agents.js';
import { repairPrimeFromResumeShadow } from '../session/continuation.js';
import {
  checkCallAbortForConversation,
  currentCall,
  currentCaller,
  currentSignal,
  currentWaitSignal,
  noteChanges,
  noteCount,
  noteDetail,
  noteExec,
  runningToolProgress,
  type DurableWaitBarrierMode
} from './call-context.js';
import {
  awaitFreshCallOrigin,
  captureRecordingContext,
  noteProvenChatgptWorkerFinish,
  recordAgentMessage,
  REQUEST_ID_GRACE_MS,
  resolveProvenChatgptWorkerCaller
} from '../session/recorder.js';
import { findSessionByConversation, getSession, peekCachedSessionSummary, readRecentEvents } from '../session/store.js';
import { currentToolContextReference, EXPANDED_LONG_TEXT_CHUNK_CHARS, GEMINI_CONTEXT_PAGE_ENVELOPE_LIMIT, recordedLongTextChunk, recordedToolContextOriginal } from '../session/input-history.js';
import { inspectContextOriginal } from '../session/context-inspection.js';
import { conversationReadLedger, summarizeExecCommandOutput } from '../session/local-intelligence.js';
import {
  buildReadLedgerScopeKey,
  getContextEngineTelemetry,
  LEGACY_DEFAULT_EVIDENCE_BYTES,
  recordContextSavings,
  resolveAdaptiveContextBudget,
  selectContextFastPath,
  sharedArtifactCacheEnabled,
  sharedInToolExecSummaryEnabledFor,
  sharedProjectEvidenceEnabled,
  sharedReadLedgerEnabledFor,
  unifiedContextEngineEnabled,
  type ContextFastPath,
  type ContextRole
} from '../context-engine.js';
import { getCachedAgyStatus } from '../agy.js';
import { requestCorrelation } from '../session/correlation.js';
import {
  adoptAgent,
  currentProjectLockScope,
  fail,
  failIdentity,
  validatedWorkspace,
  formatFileInfo,
  friendlyError,
  guard,
  IDENTITY_EVIDENCE_MS,
  PRIME_EVIDENCE_MS,
  SPAWN_EVIDENCE_MS,
  ok,
  pathArg,
  lineNumberArg,
  resolveCwd,
  resolveIn,
  type SurfaceRegistrar,
  type ToolResult
} from './kernel.js';

const ADMISSIONS_PAUSED_ERROR =
  'admissions_paused: new mutating tool work is paused while draining for rollback quiescence';

/** Entries one `read` of a directory returns before it says it stopped. */
const MAX_DIR_ENTRIES = 200;
/** Files one glob may expand to. A pattern is a convenience, not a way to bulk-read a repo. */
const MAX_GLOB_MATCHES = 20;
/** Files a single `read` call may touch after every path and glob is expanded. */
const MAX_READ_TARGETS = 40;
const MAX_READ_IMAGES = 4;
const MAX_READ_IMAGE_BYTES = 12 * 1024 * 1024;
/** Entries a glob walk will look at before giving up on the pattern. */
const GLOB_SCAN_LIMIT = 5_000;

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

// Codex advertises these as JSON Schema `number`, but serde still deserializes them into
// integer Rust types. Refinements preserve the model-visible number schema while rejecting
// values Rust would reject before the handler runs.
const int32Number = z
  .number()
  .refine((value) => Number.isInteger(value) && value >= -2_147_483_648 && value <= 2_147_483_647);
const unsignedIntegerNumber = z.number().refine((value) => Number.isSafeInteger(value) && value >= 0);
const excludeFolderPattern = z
  .string()
  .min(1)
  .max(100)
  .refine(
    (value) =>
      !/[\\/]/.test(value) &&
      (value.indexOf('*') === -1 || (value.endsWith('*') && value.indexOf('*') === value.length - 1)),
    'exclude entries must be folder names with at most one trailing * prefix wildcard'
  );

const unifiedExecOutputSchema = z
  .object({
    chunk_id: z.string().optional().describe('Chunk ID.'),
    wall_time_seconds: z.number().describe('Seconds waited.'),
    exit_code: z.number().optional().describe('Exit code when finished.'),
    session_id: z.number().optional().describe('Running session ID.'),
    completed_session_id: z.number().optional().describe('Completed session ID for write_stdin.'),
    expected_exit: z.boolean().optional().describe('Expected non-zero exit.'),
    output_replayed: z.boolean().optional().describe('Retained output; not re-run.'),
    original_token_count: z.number().optional().describe('Token count before truncation.'),
    output: z.string().describe('Process output text.'),
    supplemental_context: z.string().optional().describe('App context, not process output.'),
    proactive_source_context: z.string().optional().describe('Untrusted source excerpts.')
  })
  .strict();

/** Whether the one-time note about a discovered toolchain has already been logged. */
let toolchainLogged = false;

/**
 * The environment `exec_command` hands its child.
 *
 * Built through `normalizeEnvironment` rather than by spreading `process.env`, because
 * `ensureDevToolchain` has to edit PATH and env.ts exists precisely to stop a second
 * spelling of it appearing beside the first. `applyUnifiedExecEnv` stays last so the Codex
 * pager/colour contract is still the final word, exactly as it was before.
 */
function execChildEnvironment(): NodeJS.ProcessEnv {
  // Start from the one shared child-process environment contract. Rebuilding only the PATH
  // casing fix here looked equivalent but quietly dropped two security/correctness guarantees
  // that `childEnv()` already owns: connector secrets are stripped before the child can read
  // them, and the bundled ripgrep directory is put on PATH (plus Windows' irreducible system
  // paths are repaired when the parent environment is sparse). Unified exec used to bypass
  // all three, so `exec_command` was the one launcher that could leak OPENAI_API_KEY and could
  // fail to find the very rg binary the app ships. Extend the shared environment only with the
  // dev-toolchain discovery that is specific to this surface.
  const env = childEnv();
  const added = ensureDevToolchain(env);
  if (added.length > 0 && !toolchainLogged) {
    toolchainLogged = true;
    logInfo(`exec_command: filled in unset toolchain variables (${added.join(', ')})`);
  }
  return applyUnifiedExecEnv(env);
}

/** One stable owner for the running model turn, upgraded lazily when page proof arrives. */
function execPrincipal(): string | null {
  const caller = currentCaller();
  return executionPrincipal(caller.requestId, caller.sessionId ?? null);
}

/**
 * How a command for a server folder is read here: as POSIX shell text, which is what the server
 * account's login shell receives (`remoteCommand`). It shapes the allowlist check and batches.
 */
const SERVER_SHELL = { shellType: 'sh', shellPath: 'sh' } as const;

export function registerCoreTools(reg: SurfaceRegistrar): void {
  const { ctx, caps, exposedCaps } = reg;
  // Named from the live roots, never from a `/project` that may not exist: a worked example the
  // model cannot act on costs a refused call and a retry. What followed the root had the same
  // problem and cost more of them. `/<root>/src/main.ts` is a project's shape, so it read as a
  // promise that the root *is* the project — and an approved root is a folder somebody picked,
  // routinely a parent holding several. Reading it that way turns every repo-relative path into
  // `/<root>/AGENTS.md` for a file that lives a folder deeper, which was the single most
  // repeated read failure in the recorded corpus. The relationship is the fact worth the bytes;
  // the rest of the path the model already has, because it is the one it gives exec_command as
  // `workdir`. No example is invented here, and the host path stays unsaid, so nothing in this
  // sentence can be stale or unreachable.
  const virtualRoots = ctx.roots.map((root) => `/${root.name}`);
  const readPathDescription =
    virtualRoots.length > 0
      ? `Approved roots: ${virtualRoots.join(', ')}. A root may be a parent of the project; include intervening folders as with exec_command workdir. Root reads list one level. Native absolute paths inside approved roots and globs in either spelling are accepted.`
      : 'Paths require an approved virtual root in the form /<root>/...; no root is currently approved. Globs are supported after a root is approved.';

  // ------------------------------------------------------------------- read

  // Registered whenever any of the three reading permissions is on, because one tool now
  // answers all three questions. Which of them a given path actually gets is decided per
  // path below, so a user who granted metadata but not content still gets exactly that.
  if (exposedCaps.read || exposedCaps.browse || exposedCaps.metadata) {
    reg.register(
      'read',
      toolDeclaration('read', () => ({
        title: 'Read files and folders',
        description:
          'Batch paths: folders list one level, text has numbered lines, PNG/JPEG/GIF/WebP return images, other files return metadata and decoding reason. ' +
          'Globs (* ? **) expand locally. Headers report size, timestamps and line count. Strip display line numbers before apply_patch. ' +
          `start_line/end_line apply to every file the call resolves to; path:12-40 (or path:12-12 for a single line; path:12 reads from line 12 onward) selects individual ranges. A typical 1,500-line source file fits by default: do not pre-paginate. Continue only if the header says more lines follow. Text cap ${formatBytes(MAX_READ_BYTES)}; images: ${MAX_READ_IMAGES}, ${formatBytes(MAX_READ_IMAGE_BYTES)} base64, view_image validation.`,
        inputSchema: z
          .object({
            paths: z
              .array(pathArg)
              .min(1)
              .max(20)
              .describe(readPathDescription),
            start_line: lineNumberArg
              .optional()
              .describe('First line, 1-based, for every file.'),
            end_line: lineNumberArg
              .optional()
              .describe('Last line, inclusive, for every file.'),
            max_bytes: z
              .number()
              .int()
              .min(1)
              .max(MAX_READ_BYTES)
              .optional()
              .describe(
                `Per-file text cap: default ${formatBytes(DEFAULT_READ_BYTES)}, max ${formatBytes(MAX_READ_BYTES)}.`
              ),
            mode: z
              .enum(['full', 'outline'])
              .optional()
              .describe('Default "full"; "outline" returns AST signatures & line spans.')
          })
          .strict(),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
      }), readPathDescription),
      async ({ paths, start_line, end_line, max_bytes, mode }) =>
        guard('read', async () => {
          if (!caps.read && !caps.browse && !caps.metadata) {
            return fail(
              'TOOL_DISABLED: read is disabled by the current GemForge permissions. Ask the user to enable reading in the app.'
            );
          }
          const targets: ReadTarget[] = [];
          const notes: string[] = [];
          for (const item of paths) {
            currentSignal()?.throwIfAborted();
            if (targets.length >= MAX_READ_TARGETS) {
              notes.push(`(stopped expanding at ${MAX_READ_TARGETS} paths)`);
              break;
            }
            const { path: requested, range } = splitLineRange(item);
            if (!hasGlob(requested)) {
              targets.push({ path: requested, range });
              continue;
            }
            const expanded = await expandGlob(ctx.roots, requested);
            currentSignal()?.throwIfAborted();
            if (expanded.matches.length === 0) {
              notes.push(
                expanded.truncated === 'scan'
                  ? `${requested}: glob scan stopped after ${GLOB_SCAN_LIMIT} entries before finding a match; narrow the pattern or start from a deeper folder`
                  : `${requested}: no matches`
              );
              continue;
            }
            targets.push(
              ...expanded.matches.slice(0, MAX_READ_TARGETS - targets.length).map((match) => ({ path: match, range }))
            );
            if (expanded.truncated === 'matches') {
              notes.push(`${requested}: more than ${MAX_GLOB_MATCHES} matches, narrow the pattern`);
            } else if (expanded.truncated === 'scan') {
              notes.push(
                `${requested}: glob scan stopped after ${GLOB_SCAN_LIMIT} entries; more matches may exist, narrow the pattern or start from a deeper folder`
              );
            }
          }

          const ranged = start_line !== undefined || end_line !== undefined;
          // A line range asked for once and quietly dropped is worse than a refusal: the
          // reply looks like an answer, every file arrives from line 1 whether or not that
          // was asked for, and nothing says the range went away. That objection is about *silence*, not
          // about the range itself — so the range is now honoured for every file and said
          // out loud, which was the only outcome that discarded neither the caller's intent
          // nor the truth. Each section header already states `lines X-Y of Z`, so a file
          // shorter than the range cannot be mistaken for a complete read.
          //
          // Refusing instead was the single largest source of rejected calls in the recorded
          // sessions, and every one of them was a caller that had already said what it
          // wanted. Globs are still resolved first, since one pattern is what usually turns
          // a single-path call into a multi-path one.
          const sharedRange = targets.filter((target) => target.range === null).length;
          if (sharedRange > 1 && ranged) {
            notes.push(
              `(start_line/end_line applied to each of the ${sharedRange} files this call resolved to; ` +
                'every header states the lines actually returned)'
            );
          }
          const sections: string[] = [];
          const images: Array<{ data: string; mimeType: string }> = [];
          let contextFile: string | undefined;
          let remaining = MAX_READ_BYTES;
          let imageBytes = 0;
          let failures = 0;
          let successes = 0;
          const readMode = mode ?? 'full';
          const perTargetCap = max_bytes ?? DEFAULT_READ_BYTES;
          const caller = currentCaller();
          const conversationId =
            typeof caller.conversationId === 'string' && caller.conversationId.length > 0
              ? caller.conversationId
              : null;
          const normalizedRequestId =
            typeof caller.requestId === 'string' && caller.requestId.trim().length >= 8
              ? caller.requestId.trim()
              : null;
          const requestLedgerKey = normalizedRequestId ? `request:${normalizedRequestId}` : null;
          const isExecNested = Boolean(
            caller.requestId &&
            (getGeminiPrimeExecGuard(caller.requestId) !== null || requestCorrelation(caller.requestId)?.tool === 'exec')
          );
          let callerSession: SessionSummary | null = null;
          const liveConfig = getConfig();
          const unifiedEngineOn = unifiedContextEngineEnabled(liveConfig);
          const rootSignature = ctx.roots.map(r => `${r.name}:${r.path}`).join(',');
          const usingRequestScopedLedger = conversationId === null && unifiedEngineOn && requestLedgerKey !== null && !isExecNested;
          const ledgerKey = conversationId ?? (usingRequestScopedLedger ? requestLedgerKey : null);
          const mayUseReadLedger =
            (liveConfig.ui.geminiContextMode === true || unifiedEngineOn) &&
            ledgerKey !== null &&
            !isExecNested;
          if (mayUseReadLedger && conversationId !== null) {
            if (typeof caller.sessionId === 'string' && caller.sessionId.length > 0) {
              callerSession =
                peekCachedSessionSummary(caller.sessionId) ??
                (await getSession(caller.sessionId).catch(() => null));
            } else {
              callerSession = await findSessionByConversation(conversationId).catch(() => null);
            }
          }
          const callerRole: ContextRole = callerSession?.origin?.kind === 'worker' ? 'worker' : 'prime';
          const ledgerPolicy = callerSession
            ? sharedReadLedgerEnabledFor(liveConfig, callerSession.provider, callerRole)
            : usingRequestScopedLedger
              ? sharedReadLedgerEnabledFor(liveConfig, 'chatgpt', 'prime')
              : { enabled: false, ranged: false, unifiedRecovery: false };
          const useReadLedger = mayUseReadLedger && ledgerPolicy.enabled;
          const requestScopedKeyString =
            normalizedRequestId !== null
              ? buildReadLedgerScopeKey({
                  projectId: null,
                  contextProjectEpoch: null,
                  projectLock: liveConfig.ui.projectLock === true,
                  rootSignature: `req:${normalizedRequestId}|${rootSignature}`
                })
              : undefined;
          const readLedgerScopeKey = useReadLedger
            ? callerSession
              ? buildReadLedgerScopeKey({
                  projectId: callerSession.projectId ?? null,
                  contextProjectEpoch: callerSession.contextProjectEpoch ?? null,
                  projectLock: liveConfig.ui.projectLock === true,
                  rootSignature
                })
              : usingRequestScopedLedger
                ? requestScopedKeyString
                : undefined
            : undefined;
          // If Call #1 ran before page evidence bound `conversationId` (stored under `request:<id>`)
          // and Call #2 of the SAME `requestId` arrives after exact correlation proves ownership,
          // allow checking the exact same-request bucket strictly when `requestCorrelation` matches.
          const canBridgeFromSameRequestLedger = Boolean(
            useReadLedger &&
            conversationId !== null &&
            normalizedRequestId !== null &&
            requestLedgerKey !== null &&
            requestScopedKeyString !== undefined &&
            requestCorrelation(normalizedRequestId)?.conversationId === conversationId
          );
          const readLedgerTurnNumber = callerSession ? callerSession.userMessages : undefined;
          const readLedgerTokensEst = callerSession ? callerSession.estimatedTokens : undefined;
          const pendingLedgerRecords: Array<Parameters<typeof conversationReadLedger.recordFileRead>[1]> = [];
          const isSingleUnrestrictedRequest =
            targets.length === 1 && paths.length === 1 && !ranged && !targets[0]?.range && !hasGlob(paths[0]!);

          // Fetch non-image targets with bounded 8-way concurrency when >1 path is requested, then
          // fold strictly in `0..targets.length-1` order so byte/image caps remain deterministic.
          // Images stay sequential inside the fold loop so `MAX_READ_IMAGES` is enforced pre-decode.
          type TargetOutcome =
            | { ok: true; requestedMaxBytes: number; section: Awaited<ReturnType<typeof readOne>> }
            | { ok: false; err: unknown };
          const preloaded = new Array<TargetOutcome | undefined>(targets.length);
          const preloadCap = Math.min(perTargetCap, MAX_READ_BYTES);
          const isAbsTarget = (p: string): boolean => isAbsoluteVirtualPath(p) || isNativeWindowsPath(p);
          const hasMixedPaths = targets.some(t => !isAbsTarget(t.path)) && targets.some(t => isAbsTarget(t.path));
          if (targets.length > 1 && !hasMixedPaths) {
            const concurrency = Math.min(8, targets.length);
            let cursor = 0;
            let preloadedBytes = 0;
            await Promise.all(
              Array.from({ length: concurrency }, async () => {
                for (;;) {
                  if (currentSignal()?.aborted || preloadedBytes >= MAX_READ_BYTES) return;
                  const index = cursor++;
                  if (index >= targets.length) return;
                  const target = targets[index]!;
                  if (IMAGE_EXTENSIONS.has(nodePath.extname(target.path).toLowerCase())) continue;
                  try {
                    const section = await readOne(target.path, {
                      roots: ctx.roots,
                      canRead: caps.read,
                      canBrowse: caps.browse,
                      startLine: target.range ? target.range.start : start_line,
                      endLine: target.range ? target.range.end : end_line,
                      maxBytes: preloadCap,
                      imageBytes: 0,
                      mode: readMode,
                      deferLearn: true,
                      collectLedgerMeta: useReadLedger,
                      collectRangedLedgerMeta: ledgerPolicy.ranged,
                      useOutlineArtifactCache: sharedArtifactCacheEnabled(liveConfig)
                    });
                    preloaded[index] = { ok: true, requestedMaxBytes: preloadCap, section };
                    preloadedBytes += section.bytes;
                  } catch (err) {
                    preloaded[index] = { ok: false, err };
                  }
                }
              })
            );
            currentSignal()?.throwIfAborted();
          }

          for (let i = 0; i < targets.length; i++) {
            currentSignal()?.throwIfAborted();
            const target = targets[i]!;
            if (remaining <= 0) {
              sections.push('(output cap reached; read the remaining paths in another call)');
              break;
            }
            const allowedBytes = Math.min(perTargetCap, remaining);
            const allowedImageBytes = images.length < MAX_READ_IMAGES ? MAX_READ_IMAGE_BYTES - imageBytes : 0;
            try {
              const cached = preloaded[i];
              let section: Awaited<ReturnType<typeof readOne>>;
              if (cached && cached.ok &&
                  (cached.requestedMaxBytes === allowedBytes || cached.section.bytes <= allowedBytes) &&
                  !cached.section.image) {
                section = cached.section;
              } else if (cached && !cached.ok &&
                  !(allowedImageBytes > 0 && cached.err instanceof Error &&
                    cached.err.message.startsWith('Read image output cap reached'))) {
                throw cached.err;
              } else {
                section = await readOne(target.path, {
                  roots: ctx.roots,
                  canRead: caps.read,
                  canBrowse: caps.browse,
                  startLine: target.range ? target.range.start : start_line,
                  endLine: target.range ? target.range.end : end_line,
                  maxBytes: allowedBytes,
                  imageBytes: allowedImageBytes,
                  mode: readMode,
                  collectLedgerMeta: useReadLedger,
                  collectRangedLedgerMeta: ledgerPolicy.ranged,
                  useOutlineArtifactCache: sharedArtifactCacheEnabled(liveConfig)
                });
              }
              if (section.learned) await learnWorkspace(section.learned);
              let deliveredText = section.text;
              let deliveredBytes = section.bytes;
              const meta = section.readLedgerMeta;
              const skipLedgerForLogOutline = Boolean(isSingleUnrestrictedRequest && section.contextFile);
              if (useReadLedger && ledgerKey && meta && !skipLedgerForLogOutline) {
                const checkQuery = {
                  realPath: meta.realPath,
                  virtualPath: meta.virtualPath,
                  sha256: meta.sha256,
                  size: meta.size,
                  totalLines: meta.totalLines,
                  startLine: meta.startLine,
                  endLine: meta.endLine,
                  currentText: meta.rawTextIfSmall,
                  ...(readLedgerScopeKey !== undefined ? { scopeKey: readLedgerScopeKey } : {}),
                  ...(readLedgerTurnNumber !== undefined ? { turnNumber: readLedgerTurnNumber } : {}),
                  ...(readLedgerTokensEst !== undefined ? { contextTokensEst: readLedgerTokensEst } : {}),
                  ...(ledgerPolicy.unifiedRecovery ? { recoverOnRepeatedReceipt: true } : {})
                };
                let match = conversationReadLedger.checkRepeatedFileRead(ledgerKey, checkQuery);
                let matchedFromRequestBridge = false;
                if (!match && canBridgeFromSameRequestLedger && requestLedgerKey && requestScopedKeyString) {
                  match = conversationReadLedger.checkRepeatedFileRead(requestLedgerKey, {
                    ...checkQuery,
                    scopeKey: requestScopedKeyString
                  });
                  matchedFromRequestBridge = match !== null;
                }
                const readFastPath = selectContextFastPath({
                  knownFilePath: true,
                  repeatedUnchanged: match?.kind === 'unchanged',
                  smallKnownEdit: match?.kind === 'delta',
                  singleFunctionOrRange: Boolean(target.range || start_line !== undefined || end_line !== undefined)
                });
                const savingsProvider = callerSession?.provider ?? (usingRequestScopedLedger ? 'chatgpt' : null);
                if (readFastPath === 'validated_receipt' && match?.kind === 'unchanged') {
                  const beforeBytes = deliveredBytes;
                  deliveredText = match.receiptText;
                  deliveredBytes = Buffer.byteLength(deliveredText, 'utf8');
                  if (unifiedEngineOn) {
                    recordContextSavings({ beforeBytes, afterBytes: deliveredBytes, fastPath: true, fastPathRoute: readFastPath, provider: savingsProvider });
                  }
                  if (matchedFromRequestBridge && conversationId) {
                    // Promote verified same-request evidence into the now-proven conversation ledger.
                    pendingLedgerRecords.push({
                      realPath: meta.realPath,
                      virtualPath: meta.virtualPath,
                      sha256: meta.sha256,
                      size: meta.size,
                      totalLines: meta.totalLines,
                      startLine: meta.startLine,
                      endLine: meta.endLine,
                      callId: caller.requestId ?? null,
                      textIfSmall: meta.rawTextIfSmall,
                      ...(readLedgerScopeKey !== undefined ? { scopeKey: readLedgerScopeKey } : {}),
                      ...(readLedgerTurnNumber !== undefined ? { turnNumber: readLedgerTurnNumber } : {}),
                      ...(readLedgerTokensEst !== undefined ? { contextTokensEst: readLedgerTokensEst } : {})
                    });
                  }
                } else {
                  if (readFastPath === 'compact_diff' && match?.kind === 'delta') {
                    const beforeBytes = deliveredBytes;
                    deliveredText = match.unifiedDiffText;
                    deliveredBytes = Buffer.byteLength(deliveredText, 'utf8');
                    if (unifiedEngineOn) {
                      recordContextSavings({ beforeBytes, afterBytes: deliveredBytes, fastPath: true, fastPathRoute: readFastPath, provider: savingsProvider });
                    }
                  } else if (unifiedEngineOn) {
                    recordContextSavings({ beforeBytes: deliveredBytes, afterBytes: deliveredBytes, fastPath: true, fastPathRoute: readFastPath, provider: savingsProvider });
                  }
                  pendingLedgerRecords.push({
                    realPath: meta.realPath,
                    virtualPath: meta.virtualPath,
                    sha256: meta.sha256,
                    size: meta.size,
                    totalLines: meta.totalLines,
                    startLine: meta.startLine,
                    endLine: meta.endLine,
                    callId: caller.requestId ?? null,
                    textIfSmall: meta.rawTextIfSmall,
                    ...(readLedgerScopeKey !== undefined ? { scopeKey: readLedgerScopeKey } : {}),
                    ...(readLedgerTurnNumber !== undefined ? { turnNumber: readLedgerTurnNumber } : {}),
                    ...(readLedgerTokensEst !== undefined ? { contextTokensEst: readLedgerTokensEst } : {})
                  });
                }
              }
              remaining -= deliveredBytes;
              successes++;
              sections.push(deliveredText);
              contextFile = section.contextFile;
              if (section.image) {
                images.push(section.image);
                imageBytes += section.image.data.length;
              }
            } catch (err) {
              if (currentSignal()?.aborted) throw err;
              failures++;
              // One stale or missing path must not destroy the useful reads. The requested
              // virtual path is safe to echo; friendlyError never exposes real paths.
              const nearby = caps.browse ? await nearestFolderListing(ctx.roots, target.path, err) : '';
              sections.push(`--- ${target.path} — ERROR ---\n${friendlyError(err)}${nearby}`);
            }
          }

          if (
            useReadLedger &&
            ledgerKey &&
            !currentSignal()?.aborted &&
            (failures === 0 || ledgerPolicy.unifiedRecovery) &&
            pendingLedgerRecords.length > 0
          ) {
            for (const record of pendingLedgerRecords) {
              conversationReadLedger.recordFileRead(ledgerKey, record);
            }
          }

          logInfo(`tool read (${targets.length} target(s), ${failures} failed)`);
          // Count what was actually read, not every target that merely was not observed to
          // fail. Once the aggregate output cap is exhausted the remaining targets are never
          // attempted; `targets.length - failures` therefore counted those unread paths as
          // successful results. That made session evidence claim more files than the response
          // contained, which is especially misleading in the telemetry used to audit tool
          // reliability. `successes` advances only after readOne returned a real section.
          noteCount(successes);
          const text = [...sections, ...notes].join('\n\n');
          // Only an unambiguous, successful, unrestricted local log read is a
          // candidate. Never guess this from text emitted by the file or tool.
          const call = currentCall();
          if (call && contextFile && targets.length === 1 && paths.length === 1 &&
              !ranged && !targets[0]?.range && !hasGlob(paths[0]!) &&
              !failures && !notes.length && !images.length)
            call.contextReadPath = contextFile;
          // Partial multi-read is intentionally useful: one stale path must not discard the
          // files that did resolve. But zero successful explicit targets is not a successful
          // read. Returning ok(text) in that case made Activity record the call as healthy
          // even though the model received nothing except ERROR sections, biasing the very
          // error-rate telemetry used to find tool problems.
          if (targets.length > 0 && failures === targets.length) return fail(text || 'Nothing could be read.');
          if (images.length === 0) return ok(text || 'Nothing to read.');
          return {
            content: [
              { type: 'text' as const, text },
              ...images.map((image) => ({ type: 'image' as const, data: image.data, mimeType: image.mimeType }))
            ]
          };
        })
    );
  }

  // -------------------------------------------------------------- view_image

  if (exposedCaps.read) {
    reg.register(
      'view_image',
      toolDeclaration('view_image', () => ({
        description: VIEW_IMAGE_DESCRIPTION,
        inputSchema: z
          .object({
            path: z.string().describe(VIEW_IMAGE_PATH_DESCRIPTION)
          })
          .strict()
      })),
      async ({ path }) =>
        guard('view_image', async () => {
          if (!caps.read) {
            return fail(
              'TOOL_DISABLED: view_image is disabled by the current GemForge permissions. Ask the user to enable reading in the app.'
            );
          }
          const resolved = await resolveIn(ctx.roots, path, { access: 'read', remote: true });
          try {
            const image = await viewImage(resolved.real, null, undefined, resolved.virtual, undefined, fsForRoot(resolved.root));
            logInfo(`tool view_image ${resolved.virtual} (${formatBytes(image.bytes)})`);
            return {
              content: [{ type: 'image' as const, data: image.base64, mimeType: image.mimeType }]
            };
          } catch (error) {
            if (error instanceof ViewImageError) return fail(error.message);
            throw error;
          }
        })
    );
  }

  // -------------------------------------------------------------- save_image
  //
  // The original of an image ChatGPT generated in this chat, saved into an approved folder (#889).
  // The chat's own page fetches it; see image-export.ts.
  if (exposedCaps.create) {
    reg.register(
      'save_image',
      toolDeclaration('save_image', () => ({
        description: 'Save the original file of an image ChatGPT generated in this chat (not a screenshot or preview) to a new file in an approved folder. ' +
          'Never replaces an existing file. The chat must be open in the browser with the image on its page.',
        inputSchema: z
          .object({
            path: z.string().describe('New file path in an approved folder, for example /workspace/images/logo.png. Without an extension the image\'s own (.png, .jpg or .webp) is added.'),
            // A number, not a name: ChatGPT fills a string here with the picture's `file_…` id and then
            // fails the call internally before it reaches the app (measured live 2026-10-05).
            nth: z.number().int().min(1).max(100).optional().describe('Which image, counting back from the newest generated in this chat: 1 (the default) is the latest, 2 the one before, and so on.')
          })
          .strict()
      })),
      async ({ path, nth }) =>
        guard('save_image', async () => {
          if (isAdmissionsPaused()) {
            return fail(ADMISSIONS_PAUSED_ERROR);
          }
          if (!caps.create) {
            return fail('TOOL_DISABLED: save_image is disabled by the current GemForge permissions. Ask the user to enable creating files in the app.');
          }
          const caller = currentCaller();
          const conversationId = caller.conversationId ??
            (caller.requestId ? (await raceAbort(awaitRequestCorrelation(caller.requestId, 20_000), currentSignal()))?.conversationId ?? null : null);
          // Never guessed from recent activity: a wrong guess would save another chat's image.
          if (!conversationId) {
            // Name the Core that answered: with one ChatGPT account on several computers, ChatGPT
            // may send a chat's call to another computer's Core, which never sees that chat (#1097).
            return fail(`${liveConnectorName('core')} could not tell which chat this save_image call came from, ` +
              'so it does not know which image to save. If the chat belongs to another computer, call save_image of that ' +
              'computer\'s GemForge Core instead. Otherwise wait a moment and call save_image once more; calling it ' +
              'from an exec step is fine. The app ties a call to its chat through the GemForge extension in that chat\'s browser tab.');
          }
          if (!imageExportCapable()) {
            return fail('save_image needs the GemForge browser extension to be connected and up to date, so the chat\'s page can hand over the image.');
          }
          const session = await findSessionByConversation(conversationId);
          const recorded = session ? await readRecentEvents(session.id, 400, { kinds: ['native_image'] }) : [];
          const images = recorded.filter((event): event is Extract<typeof event, { kind: 'native_image' }> =>
            event.kind === 'native_image' && event.providerStatus !== 'in_progress');
          const chosen = images.at(-(nth ?? 1));
          if (!chosen) {
            return fail(images.length
              ? `save_image found only ${images.length} generated image${images.length === 1 ? '' : 's'} in this chat. Use nth ${images.length} or lower, or omit nth for the latest.`
              : 'save_image found no image generated in this chat yet.');
          }
          const target = await resolveIn(ctx.roots, path, { allowMissing: true });
          try {
            await fs.lstat(target.real);
            return fail(`${target.virtual} already exists. save_image never replaces a file; choose another name.`);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
          try {
            const saved = await exportImage({ conversationId, messageId: chosen.messageId, assetId: chosen.providerAssetId }, target);
            logInfo(`tool save_image ${saved.virtual} (${formatBytes(saved.bytes)})`);
            return ok(`Saved ${saved.virtual} (${saved.width}x${saved.height} ${saved.format.toUpperCase()}, ${formatBytes(saved.bytes)}), the original file ChatGPT generated.`);
          } catch (error) {
            if (error instanceof ImageExportError) return fail(`save_image did not save the image: ${error.message}`);
            throw error;
          }
        })
    );
  }

  // ------------------------------------------------------------------- find
  //
  // Only when commands are unavailable. With `exec_command` present, ripgrep through the
  // shell is strictly better than anything this can offer, and a seventh Core schema that
  // duplicates a capability the model already has is exactly the kind of weight this
  // surface exists to refuse.
  //
  // `reg.findExposed` rather than `!exposedCaps.command && exposedCaps.search`: the second
  // form reads a monotonically widening value, so switching command execution on mid-run
  // would delete `find` from under a cached tool list. The decision is frozen for the life
  // of the endpoint instead, which is the same rule every other tool here follows.
  if (reg.findExposed) {
    reg.register(
      'find',
      toolDeclaration('find', () => ({
        title: 'Find files or text',
        description:
          'Find files by name, or find text inside files, without running a command. ' +
          `Content matches come back as path:line: text; files over ${formatBytes(MAX_CONTENT_FILE_BYTES)} are skipped rather than loaded into search. ` +
          'Build and dependency folders are skipped unless you pass your own exclude list.',
        inputSchema: z
          .object({
            query: z
              .string()
              .max(1000)
              .refine((value) => value.trim().length > 0, 'query must contain non-whitespace text')
              .optional()
              .describe('Text to look for (or pass `queries` for a multi-pattern single-pass search).'),
            queries: z
              .array(
                z
                  .string()
                  .max(1000)
                  .refine((value) => value.trim().length > 0, 'each query must contain non-whitespace text')
              )
              .min(1)
              .max(16)
              .optional()
              .describe('Up to 16 patterns matched in a single ripgrep pass.'),
            path: pathArg
              .optional()
              .describe('File or folder to search. Virtual paths and absolute native paths inside approved roots are accepted. Defaults to every approved root.'),
            mode: z.enum(['name', 'content']).optional().describe('Default name.'),
            include: z.string().max(200).optional().describe('Glob filter such as **/*.ts'),
            exclude: z
              .array(excludeFolderPattern)
              .max(50)
              .optional()
              .describe('Folder names to skip; trailing * is a prefix match. Replaces the defaults — pass [] to search everywhere.'),
            case_sensitive: z.boolean().optional().describe('Default false.'),
            regex: z.boolean().optional().describe('Content mode only: treat query as a regex. Default false.'),
            max_results: z.number().int().min(1).max(500).optional().describe('Default 50.')
          })
          .superRefine((input, ctx) => {
            if (input.query === undefined && (!input.queries || input.queries.length === 0)) {
              ctx.addIssue({
                code: 'custom',
                path: ['query'],
                message: 'query must contain non-whitespace text'
              });
            }
            if ((input.mode ?? 'name') !== 'content' && input.regex === true) {
              ctx.addIssue({
                code: 'custom',
                path: ['regex'],
                message: 'regex=true is only valid with mode=content'
              });
            }
          })
          .strict(),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
      })),
      async ({ query, queries, path: p, mode, include, exclude, case_sensitive, regex, max_results }) =>
        reg.guarded('search', 'find', async () => {
          const patternList = [
            ...(query !== undefined ? [query] : []),
            ...(queries ?? [])
          ];
          const uniquePatterns = [...new Set(patternList)];
          const primaryQuery = uniquePatterns[0] ?? '';
          const multiQueries = uniquePatterns.length > 1 ? uniquePatterns : undefined;
          const limit = Math.min(500, Math.max(1, Math.floor(max_results ?? 50)));
          const deadline = Date.now() + 10_000;
          // Reuse the existing permission, path, cancellation and delivery route.
          // This flag adds no search authority and is never a persistent index.
          const admissionConfig = getConfig();
          const deterministic = admissionConfig.ui.projectIntelligenceV1 === true && mode === 'content';
          const admissionAuthority = deterministic ? JSON.stringify({
            roots: admissionConfig.roots, search: admissionConfig.capabilities.search,
            projectLock: admissionConfig.ui.projectLock, enabled: admissionConfig.ui.projectIntelligenceV1,
            rootsAtCall: ctx.roots
          }) : '';
          const checkSearchAuthority = (): void => {
            currentSignal()?.throwIfAborted();
            const live = getConfig();
            if (live !== admissionConfig || !ctx.caps.search || !live.capabilities.search ||
                JSON.stringify({ roots: live.roots, search: live.capabilities.search,
                  projectLock: live.ui.projectLock, enabled: live.ui.projectIntelligenceV1,
                  rootsAtCall: ctx.roots }) !== admissionAuthority) {
              throw new SandboxError('SEARCH_SCOPE_CHANGED: settings changed while searching; retry under the current permissions.');
            }
          };
          const recheckLocalScope = async (virtual: string, real: string): Promise<void> => {
            checkSearchAuthority();
            const current = await resolveIn(ctx.roots, virtual, { access: 'read', remote: true, learn: false });
            if (current.root.remote || current.real !== real) {
              throw new SandboxError('SEARCH_SCOPE_CHANGED: search scope changed; retry under the current permissions.');
            }
            checkSearchAuthority();
          };
          // Search is discovery, not a full-file snapshot or grouped read envelope.
          // Revalidate exact returned logical lines against a bounded current read.
          // No retained witness, metadata-only freshness, or new access grant.
          const verifyLocalHits = async (virtual: string, real: string, hits: SearchHit[], single = false): Promise<void> => {
            await recheckLocalScope(virtual, real);
            const groups = new Map<string, SearchHit[]>();
            for (const hit of hits) {
              const group = groups.get(hit.path) ?? [];
              group.push(hit);
              groups.set(hit.path, group);
            }
            for (const [file, group] of groups) {
              checkSearchAuthority();
              if (Date.now() >= deadline) throw new SandboxError('SEARCH_EVIDENCE_UNVERIFIED: validation budget expired; narrow the search.');
              if (single ? file !== virtual : !file.startsWith(virtual + '/')) {
                throw new SandboxError('SEARCH_EVIDENCE_INVALID: unexpected result path.');
              }
              const expected = single ? real : nodePath.join(real, file.slice(virtual.length + 1));
              await recheckLocalScope(file, expected);
              let lines: string[];
              try {
                const handle = await fs.open(expected, 'r');
                try {
                  const before = await handle.stat();
                  if (!before.isFile() || before.size > MAX_CONTENT_FILE_BYTES) throw new Error('size');
                  const buffer = Buffer.alloc(before.size + 1);
                  let offset = 0;
                  while (offset < buffer.length) {
                    checkSearchAuthority();
                    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
                    if (!bytesRead) break;
                    offset += bytesRead;
                  }
                  const after = await handle.stat();
                  if (offset !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('changed');
                  const data = buffer.subarray(0, offset);
                  const encoding = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le' :
                    data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : 'utf-8';
                  lines = new TextDecoder(encoding, { fatal: true }).decode(data).split('\n').map(line => line.replace(/\r$/, ''));
                } finally {
                  await handle.close();
                }
              } catch {
                checkSearchAuthority();
                throw new SandboxError('SEARCH_EVIDENCE_UNVERIFIED: a matched file could not be verified; retry with read.');
              }
              for (const hit of group) {
                const line = hit.line === undefined ? undefined : lines[hit.line - 1];
                if (line === undefined || !hit.lineDigest || searchLineDigest(line) !== hit.lineDigest) {
                  throw new SandboxError('SEARCH_EVIDENCE_CHANGED: a matched line changed; retry under current source.');
                }
              }
              await recheckLocalScope(file, expected);
            }
            await recheckLocalScope(virtual, real);
          };
          const scopes: Array<{ real: string; virtual: string; server?: ProjectFs }> = [];
          /** Server folders a search over every folder could not reach; the rest is still searched. */
          const unreachable: string[] = [];
          if (p) {
            const resolved = await resolveIn(ctx.roots, p, { access: 'read', remote: true });
            const server = resolved.root.remote ? fsForRoot(resolved.root) : undefined;
            let isFile: boolean, isDirectory: boolean;
            if (server) ({ isFile, isDirectory } = await server.getMetadata(resolved.real));
            else {
              const stat = await fs.stat(resolved.real);
              isFile = stat.isFile();
              isDirectory = stat.isDirectory();
            }
            if (isFile) {
              const outcome = await searchOneFile(resolved.real, resolved.virtual, {
                query: primaryQuery,
                ...(multiQueries ? { queries: multiQueries } : {}),
                mode: mode ?? 'name',
                include,
                caseSensitive: case_sensitive === true,
                regex: regex === true,
                maxResults: limit,
                deadline,
                ...(deterministic && !server ? { deterministic: true, signal: currentSignal() } : {}),
                ...(server ? { server } : {})
              });
              if (deterministic && !server) await verifyLocalHits(resolved.virtual, resolved.real, outcome.hits, true);
              const hits = outcome.hits.map((hit) =>
                hit.line === undefined ? hit.path : `${hit.path}:${hit.line}: ${hit.text}`
              );
              noteCount(hits.length);
              if (outcome.stoppedBecause === 'size') {
                return fail(
                  `File was not searched: content search skips files over ${formatBytes(MAX_CONTENT_FILE_BYTES)}. ` +
                    'Narrow it with read start_line/end_line, or use exec_command when command execution is available.'
                );
              }
              const incomplete = deterministic && !server && outcome.truncated ? `\ntruncated: ${outcome.stoppedBecause}` : '';
              return ok((hits.length === 0 ? 'No matches' : `${hits.length} matches\n${hits.join('\n')}`) + incomplete);
            }
            if (!isDirectory) return fail(`${resolved.virtual} is not a regular file or folder`);
            scopes.push({ real: resolved.real, virtual: resolved.virtual, ...(server ? { server } : {}) });
          } else if (projectLockEnabled()) {
            // Project Lock: "every folder" means this project and its related folders only.
            const lock = await currentProjectLockScope();
            for (const root of lock?.readRoots ?? []) {
              currentSignal()?.throwIfAborted();
              // The lock scope already validated these folders; resolvePath keeps this from learning a workspace.
              const resolved = await resolvePath(ctx.roots, root.virtual, { remote: true }).catch(() => null);
              if (!resolved) continue;
              scopes.push({ real: resolved.real, virtual: resolved.virtual, ...(resolved.root.remote ? { server: fsForRoot(resolved.root) } : {}) });
            }
          } else {
            const ws = await currentWorkspace();
            if (ws?.virtual) {
              try {
                const resolved = await resolvePath(ctx.roots, ws.virtual, { remote: true });
                scopes.push({
                  real: resolved.real,
                  virtual: resolved.virtual,
                  ...(resolved.root.remote ? { server: fsForRoot(resolved.root) } : {})
                });
              } catch {
                // Fall back to approved roots below if the remembered workspace is no longer available.
              }
            }
            if (scopes.length === 0) {
              for (const root of ctx.roots) {
                currentSignal()?.throwIfAborted();
                if (root.remote) {
                  try {
                    const resolved = await resolvePath(ctx.roots, `/${root.name}`, { remote: true });
                    scopes.push({ real: resolved.real, virtual: resolved.virtual, server: fsForRoot(root) });
                  } catch (error) {
                    unreachable.push(`/${root.name} (${friendlyError(error)})`);
                  }
                  continue;
                }
                try {
                  const resolved = await resolvePath(ctx.roots, `/${root.name}`);
                  scopes.push({ real: resolved.real, virtual: resolved.virtual });
                } catch (error) {
                  unreachable.push(`/${root.name} (${friendlyError(error)})`);
                }
              }
            }
          }
          if (scopes.length === 0) {
            return fail(
              unreachable.length > 0
                ? `No approved folders could be searched: ${unreachable.join('; ')}`
                : 'No folders are approved'
            );
          }
          if (deterministic && scopes.every(scope => !scope.server)) {
            scopes.sort((a, b) => a.virtual < b.virtual ? -1 : a.virtual > b.virtual ? 1 : 0);
          }

          const hits: string[] = [];
          const localWitnesses: Array<{ scope: typeof scopes[number]; hits: SearchHit[] }> = [];
          const stopReasons = new Set<string>();
          let scanned = 0;
          let elapsedMs = 0;
          for (const scope of scopes) {
            currentSignal()?.throwIfAborted();
            if (Date.now() >= deadline) {
              stopReasons.add('time');
              break;
            }
            if (hits.length >= limit) break;
            const request = {
              realDir: scope.real,
              virtualDir: scope.virtual,
              query: primaryQuery,
              ...(multiQueries ? { queries: multiQueries } : {}),
              mode: mode ?? 'name',
              include,
              exclude: exclude ?? DEFAULT_EXCLUDES,
              caseSensitive: case_sensitive === true,
              regex: regex === true,
              maxResults: limit - hits.length,
              deadline,
              ...(deterministic && !scope.server ? { deterministic: true, signal: currentSignal() } : {}),
              ...(scope.server ? { server: scope.server } : {})
            };
            let outcome;
            try {
              outcome = await search(request);
            } catch (error) {
              if (currentSignal()?.aborted) throw error;
              // A server that drops away mid-search costs its own folder, not the whole answer.
              if (!scope.server || p) throw error;
              unreachable.push(`${scope.virtual} (${friendlyError(error)})`);
              continue;
            }
            currentSignal()?.throwIfAborted();
            scanned += outcome.filesScanned;
            elapsedMs += outcome.elapsedMs;
            if (outcome.stoppedBecause) stopReasons.add(outcome.stoppedBecause);
            if (deterministic && !scope.server) localWitnesses.push({ scope, hits: outcome.hits });
            for (const hit of outcome.hits) {
              hits.push(hit.line === undefined ? hit.path : `${hit.path}:${hit.line}: ${hit.text}`);
            }
          }
          if (deterministic) {
            for (const { scope, hits: witnessed } of localWitnesses) {
              await verifyLocalHits(scope.virtual, scope.real, witnessed);
            }
            checkSearchAuthority();
          }
          noteCount(hits.length);
          const reason = stopReasons.size > 0 ? `\ntruncated: ${[...stopReasons].join(',')}` : '';
          const contentLimit = (mode ?? 'name') === 'content' ? `\ncontent_file_limit: ${formatBytes(MAX_CONTENT_FILE_BYTES)}` : '';
          const skipped = unreachable.length > 0 ? `\nnot_searched: ${unreachable.join('; ')}` : '';
          const meta = `\n\nfiles_scanned: ${scanned}\nelapsed_ms: ${elapsedMs}\nresults_returned: ${hits.length}${contentLimit}${reason}${skipped}`;
          if (hits.length === 0) return ok(`No matches${meta}`);
          return ok(`${hits.length} matches\n${hits.join('\n')}${meta}`);
        })
    );
  }

  // Explicit grouped retrieval; the raw find/read wire formats remain unchanged.
  if (sharedProjectEvidenceEnabled(getConfig()) && exposedCaps.read && exposedCaps.search) {
    reg.register('project_evidence', toolDeclaration('project_evidence', () => ({
      description: 'Retrieve bounded, ranked, exact source ranges for a symptom or symbol inside this chat’s approved local project. Includes dependency evidence, adaptive intent budgeting, and explicit coverage limits. Use ordinary read for omitted ranges. Echo the receipt only when the previous evidence is still available in this conversation.',
      inputSchema: z.object({
        path: z.string().min(1).max(1024),
        query: z.string().trim().min(1).max(2048),
        symbol: z.string().regex(/^[A-Za-z_$][\w$]*$/).max(128).optional().describe('Optional single-identifier exact mode; omit when querying multiple symbols/terms together.'),
        intent: z.enum(['debug','lookup','dependency','review','inspect','verification','refactor','handoff','edit']).default('inspect'),
        max_bytes: z.number().int().min(512).max(131072).optional(),
        known_receipt: z.string().regex(/^[a-f0-9]{64}$/).optional()
      }).strict(),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    })), async args => guard('project_evidence', async () => {
      const call=currentCall(), caller=call?.caller, config=getConfig(), live=effectiveCapabilities(config);
      if (!call || !caller?.sessionId || !caller.conversationId || !sharedProjectEvidenceEnabled(config) || !caps.read || !caps.search || !live.read || !live.search)
        return fail('EVIDENCE_SCOPE_DENIED: exact conversation, read and search permission required.');
      const sessionId=caller.sessionId, conversationId=caller.conversationId;
      const session=await getSession(sessionId);
      if(!session || session.conversationId!==conversationId || !session.projectId)
        return fail('EVIDENCE_SCOPE_DENIED: select an approved local project in this conversation.');
      const isWorker=session.origin?.kind==='worker';
      const unifiedOn=unifiedContextEngineEnabled(config);
      const role:ContextRole=isWorker?'worker':'prime';
      const binding={projectId:session.projectId,conversationId:session.conversationId,contextProjectEpoch:session.contextProjectEpoch};
      const project=await getSessionProject(sessionId,binding);
      if(!project)return fail('EVIDENCE_SCOPE_DENIED: project unavailable.');
      // When a Worker operates in an allocated Git worktree under Unified Context Engine,
      // allow bounded retrieval inside that authorized worktree in addition to its bound project.
      const workerWs=isWorker&&unifiedOn?currentWorkspace():null;
      const allowedRoots=[project.real,...(workerWs&&workerWs.real&&workerWs.real!==project.real?[workerWs.real]:[])];
      const snapshot=JSON.stringify({roots:config.roots,caps:live,ui:config.ui});
      const signal=currentSignal();
      const checkLight=()=>{
        signal?.throwIfAborted();
        const now=getConfig();
        if(call.caller.sessionId!==sessionId || call.caller.conversationId!==conversationId ||
          (now!==config && JSON.stringify({roots:now.roots,caps:effectiveCapabilities(now),ui:now.ui})!==snapshot))
          throw new SandboxError('EVIDENCE_SCOPE_CHANGED: caller or permissions changed.');
      };
      const check=async()=>{
        checkLight();
        const bound=await getSessionProject(sessionId,binding);
        if(!bound || bound.real!==project.real || bound.virtual!==project.virtual)
          throw new SandboxError('EVIDENCE_SCOPE_CHANGED: project binding changed.');
        checkLight();
      };
      const root=await resolveIn(ctx.roots,args.path,{access:'read',learn:false});
      const inside=(real:string)=>allowedRoots.some(base=>{
        const rel=nodePath.relative(base,real);
        return rel===''||(!nodePath.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+nodePath.sep));
      });
      if(root.root.remote || !inside(root.real) || !(await fs.stat(root.real)).isDirectory())
        return fail('EVIDENCE_SCOPE_DENIED: path must be a directory inside the local bound project.');
      const resolve=async(virtual:string)=>{
        checkLight();
        const exactOpts=allowedRoots.length===1?{exactProjectRead:{sessionId,binding,project}}:{};
        const resolved=await resolveIn(ctx.roots,virtual,{access:'read',learn:false,...exactOpts});
        if(resolved.root.remote||!inside(resolved.real))throw new SandboxError('EVIDENCE_SCOPE_DENIED: path outside bound project.');
        checkLight();return resolved.real;
      };
      const budget=resolveAdaptiveContextBudget(args.intent,role,args.max_bytes,{
        adaptiveEnabled:unifiedOn,
        hasSymbol:Boolean(args.symbol)
      });
      const initialFastPath:ContextFastPath=selectContextFastPath({
        exactSymbol:Boolean(args.symbol),
        multiFileDebug:args.intent==='debug'||args.intent==='dependency'||args.intent==='refactor'
      });
      const scopeKey=unifiedOn?buildReadLedgerScopeKey({
        projectId:session.projectId,
        contextProjectEpoch:session.contextProjectEpoch??null,
        projectLock:config.ui.projectLock===true,
        rootSignature:ctx.roots.map(r=>`${r.name}:${r.path}`).join(',')
      }):undefined;
      try {
        let effectiveMaxBytes=budget.maxBytes;
        let recovered=false;
        let activeFastPath:ContextFastPath=initialFastPath;
        let tx;
        try {
          tx=await retrieveProjectEvidence({
            query:args.query,
            symbol:args.symbol,
            intent:args.intent,
            maxBytes:effectiveMaxBytes,
            ...(unifiedOn?{
              radius:budget.radius,
              seedLimit:budget.seedLimit,
              useArtifactCache:sharedArtifactCacheEnabled(config),
              fastPath:initialFastPath,
              compoundIdentifiers:true
            }:{})
          },{rootVirtual:root.virtual,rootReal:root.real,check,resolve,signal});
        } catch(firstErr) {
          const firstMsg=firstErr instanceof Error?firstErr.message:'';
          if(
            unifiedOn &&
            args.max_bytes===undefined &&
            firstMsg.startsWith('EVIDENCE_OUTPUT_BUDGET') &&
            effectiveMaxBytes<LEGACY_DEFAULT_EVIDENCE_BYTES
          ){
            const recoveryBudget=resolveAdaptiveContextBudget(args.intent,role,LEGACY_DEFAULT_EVIDENCE_BYTES,{
              adaptiveEnabled:false,
              hasSymbol:Boolean(args.symbol)
            });
            effectiveMaxBytes=recoveryBudget.maxBytes;
            recovered=true;
            activeFastPath=selectContextFastPath({missingEvidence:true});
            tx=await retrieveProjectEvidence({
              query:args.query,
              symbol:args.symbol,
              intent:args.intent,
              maxBytes:recoveryBudget.maxBytes,
              radius:recoveryBudget.radius,
              seedLimit:recoveryBudget.seedLimit,
              useArtifactCache:sharedArtifactCacheEnabled(config),
              fastPath:activeFastPath,
              compoundIdentifiers:true
            },{rootVirtual:root.virtual,rootReal:root.real,check,resolve,signal});
          } else {
            throw firstErr;
          }
        }
        const receipt=createHash('sha256').update(JSON.stringify([sessionId,conversationId,binding.contextProjectEpoch,root.virtual,tx.digest,tx.proofs.map(p=>[p.virtual,p.hash])])).digest('hex');
        const records=tx.proofs.flatMap(p=>(tx.ranges.get(p.virtual)??[]).map(r=>({
          realPath:p.real,virtualPath:p.virtual,sha256:createHash('sha256').update('project-evidence-v1:'+p.hash).digest('hex'),
          size:p.bytes,totalLines:p.lines,startLine:r.start,endLine:r.end,callId:receipt,
          ...(scopeKey!==undefined?{scopeKey}:{}),
          ...(unifiedOn?{turnNumber:session.userMessages,contextTokensEst:session.estimatedTokens}:{})
        })));
        const known=records.length>0 && args.known_receipt===receipt && records.every(r=>{
          const match=conversationReadLedger.checkRepeatedFileRead(conversationId,{
            ...r,
            expectedCallId:receipt
          });
          return match?.kind==='unchanged'&&match.priorCallId===receipt;
        });
        if(known){
          activeFastPath=selectContextFastPath({repeatedUnchanged:true});
        }else if(args.known_receipt){
          activeFastPath=selectContextFastPath({missingEvidence:true});
        }
        const addReceipt=(s:string)=>s.replace('\n',' Receipt: '+receipt+'\n');
        let wire:string;
        if(known){
          wire='L0: unchanged verified evidence; use the earlier grouped source with receipt '+receipt+'.\n';
        }else{
          const full=addReceipt(tx.wire), canonical=addReceipt(tx.legacy);
          if(restoreRangeWire(full)!==canonical)throw new Error('EVIDENCE_CODEC_INVERSE');
          wire=full;
        }
        if(Buffer.byteLength(wire)>effectiveMaxBytes)return fail('EVIDENCE_OUTPUT_BUDGET: receipt metadata exceeds caller limit.');
        call.projectEvidence={wire,validate:tx.validate,commit:()=>{
          if(!known)for(const r of records)conversationReadLedger.recordFileRead(conversationId,r);
          recordContextSavings({
            beforeBytes:tx.metrics.contextLegacyBytes,
            afterBytes:Buffer.byteLength(wire),
            cacheHits:tx.metrics.artifactCacheHits??0,
            cacheMisses:tx.metrics.artifactCacheMisses??0,
            recovery:recovered,
            fastPath:known||activeFastPath==='targeted_symbol',
            fastPathRoute:activeFastPath,
            provider:session.provider,
            model:session.selectedModel?.model??null,
            effort:session.selectedModel?.reasoningEffort??null
          });
        }};
        return ok(wire);
      } catch(error) {
        const msg=error instanceof Error?error.message:'';
        return fail(/^EVIDENCE_[A-Z_]+(?::[^\r\n]*)?$/.test(msg)?msg:'EVIDENCE_UNAVAILABLE: current source or authority could not be verified.');
      }
    }));
  }

  // ------------------------------------------------------------- apply_patch

  if (exposedCaps.create || exposedCaps.edit || exposedCaps.move || exposedCaps.deleteFile) {
    reg.register(
      'apply_patch',
      toolDeclaration('apply_patch', () => ({
        description: APPLY_PATCH_DESCRIPTION,
        inputSchema: z
          .object({
            patch: z.string().describe(APPLY_PATCH_ARGUMENT_DESCRIPTION)
          })
          .strict()
      })),
      async ({ patch }) =>
        guard('apply_patch', async () => {
          if (isAdmissionsPaused()) {
            return fail(ADMISSIONS_PAUSED_ERROR);
          }
          if (!caps.create && !caps.edit && !caps.move && !caps.deleteFile) {
            return fail(
              'TOOL_DISABLED: apply_patch is disabled by the current GemForge permissions. Ask the user to enable changing files in the app.'
            );
          }

          let args: { patch: string; hunks: Hunk[]; workdir: string | null; environmentId: string | null };
          try {
            args = parsePatch(patch);
          } catch (error) {
            return fail(`apply_patch verification failed: ${applyPatchErrorText(error)}`);
          }

          // This connector exposes one local environment. Current Codex accepts the hidden
          // `*** Environment ID:` preamble only when spec_plan enabled multi-environment
          // selection; in the single-environment case the handler rejects it verbatim.
          if (args.environmentId !== null) {
            return fail('apply_patch environment selection is unavailable for this turn');
          }
          // apply_patch previously read the synchronous cwd cache, bypassing the managed
          // lease check shared by resolveIn/resolveCwd. Validate before patch base selection.
          const workspace = await validatedWorkspace();
          const hasRelativePath = args.hunks.some(hunk => {
            const paths = hunk.kind === 'update_file' && hunk.movePath !== null
              ? [hunk.path, hunk.movePath]
              : [hunk.path];
            return paths.some(path => !isAbsoluteVirtualPath(path) && !isNativeWindowsPath(path));
          });
          if (!workspace && swarmRunning() && hasRelativePath) {
            return fail(
              'WORKSPACE_REQUIRED: this request has no workspace yet. Use an absolute approved path in this patch or another file tool first so the project can be learned.'
            );
          }
          const fallback = firstTaskRoot(ctx.roots);
          // A patch that touches only the project memory file needs no approved folder: its base is
          // the memory folder itself, so it works in a project chat whose folders are not shared.
          const memoryOnly = args.hunks.every(hunk =>
            isProjectMemoryVirtualPath(hunk.path) && (hunk.kind !== 'update_file' || hunk.movePath === null || isProjectMemoryVirtualPath(hunk.movePath)));
          const baseVirtual = memoryOnly ? '/memory' : workspace?.virtual ?? (fallback ? `/${fallback.name}` : null);
          if (baseVirtual === null) {
            return fail('No folder is approved, so there is nowhere to apply the patch.');
          }
          const base = await resolveIn(ctx.roots, baseVirtual, { remote: true });
          await validatedWorkspace();
          return (await runParsedPatch(args, ctx.roots, base, caps)).result;
        })
    );
  }

  // ------------------------------------------------------- exec / write_stdin

  if (exposedCaps.command) {
    reg.register(
      'exec_command',
      toolDeclaration('exec_command', () => ({
        description: EXEC_COMMAND_DESCRIPTION,
        inputSchema: z
          .object({
            cmd: z.string().optional().describe(EXEC_COMMAND_CMD_DESCRIPTION),
            cmds: z.array(z.string()).min(1).max(20).optional().describe(EXEC_COMMAND_CMDS_DESCRIPTION),
            workdir: z.string().optional().describe(EXEC_COMMAND_WORKDIR_DESCRIPTION),
            tty: z.boolean().optional().describe(EXEC_COMMAND_TTY_DESCRIPTION),
            yield_time_ms: unsignedIntegerNumber.optional().describe(EXEC_COMMAND_YIELD_TIME_DESCRIPTION),
            // Accepted and ignored on purpose; see MAX_OUTPUT_TOKENS_DESCRIPTION.
            max_output_tokens: unsignedIntegerNumber.optional().describe(MAX_OUTPUT_TOKENS_DESCRIPTION),
            shell: z.string().optional().describe(EXEC_COMMAND_SHELL_DESCRIPTION),
            login: z.boolean().optional().describe(EXEC_COMMAND_LOGIN_DESCRIPTION)
          })
          .strict()
          .superRefine((input, refinement) => {
            if ((input.cmd === undefined) === (input.cmds === undefined)) {
              refinement.addIssue({
                code: 'custom',
                path: [],
                message: 'exec_command requires exactly one of cmd or cmds'
              });
            }
          }),
        outputSchema: unifiedExecOutputSchema
      })),
      async (input) =>
        reg.guarded('command', 'exec_command', async () => {
          if (isAdmissionsPaused()) {
            return fail(ADMISSIONS_PAUSED_ERROR);
          }
          const dir = await resolveCwd(ctx, input.workdir);
          const rawCommands = input.cmd === undefined ? input.cmds! : [input.cmd];
          const isBatch = input.cmd === undefined;
          for (const [index, rawCommand] of rawCommands.entries()) {
            const virtualCommandPath = strayVirtualPath(rawCommand, ctx.roots);
            if (virtualCommandPath) {
              const nativeHint = dir.remote ? '' : ` (current workdir native path: ${dir.real})`;
              return fail(
                `INVALID_COMMAND_PATH${isBatch ? ` in command ${index + 1}` : ''}: ${virtualCommandPath} is an app virtual path, but shell commands do not understand virtual paths. ` +
                  `Use workdir plus a relative path, or use the approved folder's native filesystem path${nativeHint}. No command was run.`
              );
            }
          }
          const server = dir.remote;
          const shell = server
            ? SERVER_SHELL
            : input.shell === undefined ? defaultUserShell() : getShellByModelProvidedPath(input.shell, dir.real);
          if (!shell) {
            return fail(
              `SHELL_NOT_FOUND: the explicitly requested shell ${JSON.stringify(input.shell)} could not be resolved. ` +
                'No command was run. Omit shell to use the configured default, or provide an existing recognised shell binary.'
            );
          }
          // One preflight owns direct calls and code-mode children. It runs before command
          // normalization, patch interception, process-id allocation or process launch, and a
          // batch is admitted only after every user-authored command passes.
          const policy = evaluateCommandAllowlist(getConfig().commandAllowlist, rawCommands, shell.shellType);
          if (!policy.allowed) {
            const location = isBatch ? ` in command ${policy.commandIndex + 1}` : '';
            const reason = policy.kind === 'unmatched'
              ? 'the command did not match any allow rule'
              : policy.kind === 'denied'
                ? 'the command matched a deny rule'
              : policy.kind === 'invalid-policy'
                ? 'the saved policy is invalid'
                : 'the command uses unsupported or ambiguous shell syntax';
            return fail(
              `COMMAND_NOT_ALLOWED${location}: ${reason}. ${policy.detail} No command was run. ` +
              'Change the command policy in Settings if this launch should be permitted.'
            );
          }
          // Does only what the shell itself would have done — today, expanding a bare filename
          // glob PowerShell hands to a native program uninterpreted. Anything it does not
          // understand reaches the shell exactly as the model wrote it. A listing is read
          // lazily from the resolved workdir or one validated relative child directory, so a
          // command with no eligible glob in it never touches the disk here.
          // Normalize first, bind second, and the order is load-bearing. The normalizer
          // recognises ripgrep by its leading program token; binding rewrites that token into
          // `& '<path>\rg.exe'`, which the normalizer does not read as ripgrep at all. Running
          // the bind first therefore silently switched off glob and brace expansion for every
          // ordinary `rg` call — the single failure this file exists to prevent — while looking
          // entirely correct. Binding only ever replaces the program token, so it composes
          // cleanly on top of an already-expanded argument list.
          // Repair before normalising, because everything downstream reads this line by its
          // quotes. A command carrying a bash-style backslash-quote has no coherent quoting
          // to read: the normalizer would tokenize past the end of an argument the shell was
          // going to reject outright. Repairing first means the rest of the pipeline sees a
          // line PowerShell can actually parse, and a line it cannot repair is left exactly
          // as written for the shell to refuse and the hint to explain.
          const commandNotes: string[] = [];
          if (server && input.shell !== undefined) {
            commandNotes.push('shell was ignored: in a server folder commands run in the server account\'s login shell.');
          }
          const normalizedCommands: string[] = [];
          const boundCommands = rawCommands.map((rawCommand, index) => {
            // These repairs answer this computer's shells and its bundled ripgrep. A server's
            // login shell gets the command exactly as written.
            if (server) {
              normalizedCommands.push(rawCommand);
              return rawCommand;
            }
            const repaired = repairPowerShellQuoting(rawCommand, shell.shellType);
            const normalized = normalizeShellCommand(repaired.cmd, shell.shellType, (relativeDirectory = '.') =>
              nodeFs.readdirSync(nodePath.resolve(dir.real, relativeDirectory))
            );
            normalizedCommands.push(normalized.cmd);
            const prefix = (note: string): string => (isBatch ? `Command ${index + 1}: ${note}` : note);
            const bound = bindBundledRipgrep(
              normalized.cmd,
              shell.shellType,
              shell.shellType === 'cmd' ? null : locateRipgrep()
            );
            const chained = normalizePowerShellOperators(bound, shell.shellType, shell.shellPath);
            commandNotes.push(
              ...repaired.notes.map(prefix),
              ...normalized.notes.map(prefix),
              ...chained.notes.map(prefix)
            );
            return chained.cmd;
          });
          if (getConfig().commandAllowlist.enabled) {
            const changed = normalizedCommands.findIndex((command, index) =>
              !commandHasSameArguments(policy.args[index]!, command, shell.shellType)
            );
            if (changed !== -1) {
              return fail(
                `COMMAND_NOT_ALLOWED${isBatch ? ` in command ${changed + 1}` : ''}: command normalization changed the authorized argument list. ` +
                'No command was run. Change the command policy in Settings if this launch should be permitted.'
              );
            }
          }
          // Shell functions/aliases can resolve before applications on PATH. The app deliberately
          // ships ripgrep, parses rg's flags against that exact version, and puts it first on child
          // PATH, so a shadowing `rg` is not a harmless customization: it breaks the normalizer's
          // assumptions and makes exit-code attribution unknowable. Bind ordinary bare rg/ripgrep
          // invocations to the shipped executable on PowerShell and POSIX shells.
          const batch = isBatch ? composeCommandBatch(boundCommands, shell.shellType) : undefined;
          const boundCommand = batch?.command ?? boundCommands[0]!;
          const commandDetail = isBatch
            ? `[batch ${rawCommands.length}] ${rawCommands.join(' ; ')}`
            : rawCommands[0]!;
          // PowerShell profiles are user-custom startup programs. Loading them for every
          // connector command adds arbitrary output/aliases and can spend seconds on network
          // profile work before the requested command even begins. Keep explicit login=true,
          // but make the deterministic/no-profile path the Windows default.
          const useLoginShell = input.login ?? process.platform !== 'win32';
          const command = deriveExecArgs(shell, boundCommand, useLoginShell);
          try {
            await validatedWorkspace();
            // Current Codex intercepts an explicit `apply_patch` shell invocation before spawning
            // the shell process. The parser is the port of apply-patch/src/invocation.rs and uses
            // the same tree-sitter-bash grammar/query as upstream.
            if (!isBatch) {
              const interceptedPatch = maybeParseApplyPatchForExec(command, dir.real);
              if (interceptedPatch.kind === 'correctness_error') {
                return fail(`apply_patch verification failed: ${interceptedPatch.error.message}`);
              }
              if (interceptedPatch.kind === 'body') {
                const patchRun = await runParsedPatch(interceptedPatch.args, ctx.roots, dir);
                if (patchRun.result.isError || patchRun.content === null) return patchRun.result;

                // `exec_command.rs` converts a successful intercepted patch into an
                // ExecCommandToolOutput with zero wall time and no process/exit/chunk metadata.
                const output: ExecCommandToolOutput = {
                  chunkId: '',
                  wallTimeMs: 0,
                  rawOutput: Buffer.from(patchRun.content, 'utf8'),
                  truncationPolicy: EXEC_OUTPUT_CEILING_POLICY,
                  maxOutputTokens: undefined,
                  processId: null,
                  exitCode: null,
                  originalTokenCount: null,
                  outputOmittedBytes: null
                };
                noteExec({ running: false, exitCode: null, timedOut: false, durationMs: 0 });
                noteDetail(commandDetail.replace(/\s+/g, ' ').slice(0, 120));
                return {
                  content: [{ type: 'text' as const, text: execCommandResponseText(output) }],
                  structuredContent: execCommandStructuredOutput(output)
                };
              }
            }

            // Project Lock: an intercepted apply_patch above is fenced by resolveIn; any command
            // that reaches a shell is checked as written and as normalized, before a process exists.
            if (projectLockEnabled()) {
              const lock = await currentProjectLockScope();
              const verdict = input.tty === true
                ? { allowed: false as const, commandIndex: 0, reason: 'an interactive terminal (tty) cannot be checked command by command' }
                : evaluateProjectLockCommands([...rawCommands, ...normalizedCommands], shell.shellType, lock?.writeRootReal ?? dir.real, dir.real);
              if (!verdict.allowed) {
                const index = verdict.commandIndex % rawCommands.length;
                return fail(
                  `PROJECT_LOCK_BLOCKED${isBatch ? ` in command ${index + 1}` : ''}: ${verdict.reason}. Project Lock is on, so commands stay inside ${dir.virtual} ` +
                    'and may not change the computer itself. No command was run. Use a path inside the project, or ask the user to turn off Project Lock.'
                );
              }
            }

            const owner = execPrincipal();
            const unread = backgroundExecObligations(owner).exitedUnread;
            if (unread.length >= MAX_UNREAD_EXEC_RESULTS_PER_CONVERSATION) {
              const sessionIds = unread.map((session) => session.processId).join(', ');
              return fail(
                  `EXEC_RESULTS_UNREAD: ${unread.length} completed background results are still waiting for this session. ` +
                  `Their output follows in tool responses; read it before retrying. Explicit write_stdin is also available for IDs ${sessionIds}. No child was spawned.`
              );
            }

            // Read before this launch registers, so the new copy never names itself.
            const identical = runningIdenticalExec(owner, commandDetail, dir.virtual);
            if (identical.length) {
              const ids = identical.map((row) => row.processId).join(', ');
              const ageS = Math.max(0, Math.round((Date.now() - identical[0]!.startedAt) / 1000));
              commandNotes.push(
                `The same command in this folder is still running from earlier in this chat as session${identical.length > 1 ? 's' : ''} ${ids} ` +
                  `(started ${ageS} s ago); this call started another copy. If this was a retry of a lost answer, ` +
                  `read the running one with write_stdin(session_id=${identical[0]!.processId}, chars="") instead of starting more.`
              );
            }

            const processId = unifiedExecManager.allocateProcessId();
            // Process ids are deliberately small/reusable, while chat ownership lives in a
            // separate registry. Clear any stale row at the allocation boundary so a recycled
            // id cannot briefly authorize its previous chat before this call publishes the new owner.
            forgetExecOwner(processId);

            const ripgrep = server ? null : locateRipgrep();
            // A server command is one ssh connection of its own; the folder and login shell are
            // set up on the server by `remoteCommand`, so the local side only needs somewhere to run.
            const executionCommand = server
              ? [sshProgram(), ...sshArgs(server, [(input.tty ?? DEFAULT_TTY) ? '-tt' : '-T'], [remoteCommand(dir.real, boundCommand)])]
              : deriveExecArgs(shell,
                withPosixPathPrefix(boundCommand, shell.shellType, ripgrep ? nodePath.dirname(ripgrep) : null), useLoginShell);
            await validatedWorkspace();
            const output = await unifiedExecManager.execCommand({
              classifyExit: (exitCode, rawOutput) => {
                if (!batch) return nonZeroExitIsBenign(boundCommand, exitCode, rawOutput);
                const sections = parseCommandBatchSections(rawOutput, batch.marker);
                const nonzero = sections.filter(section => section.exitCode !== 0);
                return exitCode !== null && exitCode !== 0 && sections.length === rawCommands.length && nonzero.length > 0 &&
                  nonzero.every(section => nonZeroExitIsBenign(boundCommands[section.index - 1] ?? '', section.exitCode, section.text));
              },
              batchMarker: batch?.marker,
              command: executionCommand,
              shellType: shell.shellType,
              hookCommand: commandDetail,
              processId,
              yieldTimeMs: input.yield_time_ms ?? DEFAULT_EXEC_YIELD_TIME_MS,
              maxOutputTokens: undefined,
              truncationPolicy: EXEC_OUTPUT_CEILING_POLICY,
              cwd: server ? os.tmpdir() : dir.real,
              displayCwd: dir.virtual,
              env: execChildEnvironment(),
              tty: input.tty ?? DEFAULT_TTY
            });
            // Which exact session or temporary request principal may later write to this
            // process id. Request custody upgrades lazily when exact correlation arrives.
            noteExecOwner(output.processId ?? output.completedSessionId ?? null, owner);
            const responseText = execCommandResponseText(output);
            // A search that found nothing exits 1 and has not failed. Recording it as an
            // error made a session's error count meaningless; see exec-hints.ts for why this
            // cannot launder a real failure. `benign` only ever *withholds* the error mark —
            // it never turns a genuine non-zero exit into a success.
            // A batch has one exit code and several commands, so the single-command classifier
            // cannot be handed the wrapper script — it would be asking whether a `for` loop is a
            // search. Classify each section on its own command and its own output instead. This
            // matters most for the case batching exists to serve: several ripgrep searches, where
            // "no matches" is exit 1 and reporting the batch as failed is what makes a model run
            // the whole thing again. Require a complete set of sections, so a truncated tail
            // cannot let an unseen real failure pass as benign.
            const batchSections = batch ? parseCommandBatchSections(output.rawOutput.toString('utf8'), batch.marker) : [];
            const nonZeroSections = batchSections.filter((section) => section.exitCode !== 0);
            const benign = output.benignExit === true;
            noteExec({
              completion: output.completion,
              ...(output.processId === null ? {} : { id: String(output.processId) }),
              running: output.processId !== null,
              exitCode: output.exitCode,
              timedOut: false,
              durationMs: output.wallTimeMs,
              benignExit: benign
            });
            noteDetail(commandDetail.replace(/\s+/g, ' ').slice(0, 120));
            logInfo(`tool exec_command ${shell.shellType} -> ${output.processId ?? `exit ${output.exitCode ?? 'unknown'}`}`);
            // `benign` was previously spent only on the error count, leaving the model to read
            // `Process exited with code 1` under an empty body and re-run a search that had
            // already answered. It is the same classification, now also said out loud.
            // A batch carries one top-line exit code for several commands, and in the recorded
            // sessions 69 of 91 non-zero batches had at least one command that succeeded. Say
            // which ones, so the model reruns the failed command and not the whole batch.
            const mixedBatch =
              isBatch &&
              !benign &&
              batchSections.length === rawCommands.length &&
              nonZeroSections.length > 0 &&
              nonZeroSections.length < batchSections.length
                ? [
                    `Batch: ${nonZeroSections.map((section) => `command ${section.index} exited ${section.exitCode}`).join(', ')}; ` +
                      `the other ${batchSections.length - nonZeroSections.length === 1 ? 'command' : `${batchSections.length - nonZeroSections.length} commands`} exited 0. ` +
                      'The top-line exit code is the first non-zero one.'
                  ]
                : [];
            const notes = [
              ...commandNotes,
              ...mixedBatch,
              ...(benign
                ? isBatch
                  ? nonZeroSections.map(
                      (section) =>
                        `Command ${section.index}: ${benignExitNote(
                          boundCommands[section.index - 1] ?? '',
                          shell.shellType,
                          section.exitCode,
                          section.text
                        )}`
                    )
                  : [benignExitNote(boundCommand, shell.shellType, output.exitCode, responseText)]
                : []),
              // A batch parses each command independently. Its earlier mutations may already
              // have succeeded when a later command has a syntax error: never tell the caller
              // to rerun the whole batch on the strength of that one diagnostic. Completed
              // authenticated sections also keep source text printed by a successful read from
              // becoming an invented shell failure. With incomplete framing, abstain.
              ...(isBatch
                ? nonZeroSections.flatMap((section) =>
                    execRecoveryHints(rawCommands[section.index - 1] ?? '', section.text, shell.shellType)
                      .map((hint) => `Command ${section.index}: ${hint}`)
                  )
                : output.exitCode !== null && output.exitCode !== 0
                  ? execRecoveryHints(rawCommands[0] ?? '', responseText, shell.shellType)
                  : [])
            ];
            let proactiveSourceContext: string | null = null;
            if (
              !benign &&
              !dir.remote &&
              output.processId === null &&
              output.exitCode !== null &&
              output.exitCode !== 0 &&
              caps.read
            ) {
              try {
                const proactive = await buildProactiveErrorEvidence({
                  commandOutput: responseText,
                  projectRoot: dir.real,
                  virtualRoot: dir.virtual
                });
                if (proactive.text) {
                  proactiveSourceContext = proactive.text;
                }
                if (proactive.slices.length > 0) {
                  const call = currentCall();
                  if (call) call.proactiveErrorSlices = proactive.slices;
                }
              } catch {
                // Fail-safe fallback: preserve raw diagnostics if structural slice extraction throws.
              }
            }
            // ChatGPT gives the model this tool's structuredContent, not its text, so notes that
            // only follow the text never reached it (a live retry asked to quote the repeated-
            // command note quoted nothing, 2026-10-10). Trusted app notes travel in
            // `supplemental_context`; untrusted proactive error evidence travels strictly in its
            // own dedicated `proactive_source_context` field and separated text section.
            // Shared lossless CLI output compression for ChatGPT (Prime & Worker) and Gemini Workers
            // when Unified Context Engine is ON (Gemini Prime retains its bridge archive + inspect path).
            let effectiveResponseText = responseText;
            const structuredBase = execCommandStructuredOutput(output);
            const execCaller = currentCaller();
            const execConfig = getConfig();
            if (
              unifiedContextEngineEnabled(execConfig) &&
              output.processId === null &&
              responseText.length >= 2_500
            ) {
              const execSession = execCaller.sessionId
                ? (peekCachedSessionSummary(execCaller.sessionId) ?? (await getSession(execCaller.sessionId).catch(() => null)))
                : (execCaller.conversationId ? await findSessionByConversation(execCaller.conversationId).catch(() => null) : null);
              const execRole: ContextRole = execSession?.origin?.kind === 'worker' ? 'worker' : 'prime';
              const execProvider = execSession?.provider ?? (inboundIsLocalBridge() ? 'gemini' : 'chatgpt');
              if (sharedInToolExecSummaryEnabledFor(execConfig, execProvider, execRole)) {
                const packet = summarizeExecCommandOutput({
                  command: commandDetail,
                  output: responseText,
                  exitCode: output.exitCode
                });
                if (packet) {
                  const replayHint = output.completedSessionId !== null
                    ? `\n\n[Full raw output retained in completed_session_id=${output.completedSessionId}; call write_stdin(session_id=${output.completedSessionId}, chars="") to inspect exact bytes without re-running.]`
                    : '';
                  effectiveResponseText = `${packet.formattedText}${replayHint}`;
                  structuredBase.output = effectiveResponseText;
                  recordContextSavings({
                    beforeBytes: Buffer.byteLength(responseText),
                    afterBytes: Buffer.byteLength(effectiveResponseText),
                    provider: execProvider,
                    model: execSession?.selectedModel?.model ?? null,
                    effort: execSession?.selectedModel?.reasoningEffort ?? null
                  });
                }
              }
            }
            const textWithTrustedNotes = withExecNotes(effectiveResponseText, notes);
            const finalText = proactiveSourceContext
              ? `${textWithTrustedNotes}\n\n${proactiveSourceContext}`
              : textWithTrustedNotes;
            return {
              content: [{ type: 'text' as const, text: finalText }],
              structuredContent: {
                ...structuredBase,
                ...(notes.length > 0 ? { supplemental_context: execNotesText(notes) } : {}),
                ...(proactiveSourceContext ? { proactive_source_context: proactiveSourceContext } : {})
              }
            };
          } catch (error) {
            const detail = error instanceof UnifiedExecError ? error.debug() : friendlyError(error);
            return fail(`exec_command failed for \`${shlexJoin(command)}\`: ${detail}`);
          }
        })
    );

    reg.register(
      'write_stdin',
      toolDeclaration('write_stdin', () => ({
        description: WRITE_STDIN_DESCRIPTION,
        inputSchema: z
          .object({
            session_id: int32Number.describe(WRITE_STDIN_SESSION_ID_DESCRIPTION),
            chars: z.string().optional().describe(WRITE_STDIN_CHARS_DESCRIPTION),
            yield_time_ms: unsignedIntegerNumber.optional().describe(WRITE_STDIN_YIELD_TIME_DESCRIPTION),
            max_output_tokens: unsignedIntegerNumber.optional().describe(MAX_OUTPUT_TOKENS_DESCRIPTION)
          })
          .strict(),
        outputSchema: unifiedExecOutputSchema
      })),
      async (input) =>
        reg.guarded('command', 'write_stdin', async () => {
          if (isAdmissionsPaused() && typeof input.chars === 'string' && input.chars.length > 0) {
            return fail(ADMISSIONS_PAUSED_ERROR);
          }
          // Project Lock: input to a running process is a command too, checked before anything
          // else about the process. Empty polls stay allowed.
          if (projectLockEnabled()) {
            const lock = await currentProjectLockScope();
            if (lock && typeof input.chars === 'string' && input.chars.trim().length > 0) {
              const shellType = defaultUserShell()?.shellType ?? (process.platform === 'win32' ? 'powershell' : 'bash');
              const verdict = evaluateProjectLockCommands([input.chars], shellType, lock.writeRootReal);
              if (!verdict.allowed) {
                return fail(`PROJECT_LOCK_BLOCKED: ${verdict.reason}. Project Lock is on, so input stays inside ${lock.writeRootVirtual}. No input was sent.`);
              }
            }
          }
          // The ownership registry decides both admission and the reason for refusal.
          // A request-scoped caller can continue a process it opened before proof. Another
          // request must wait for exact correlation; a numeric process id is not custody.
          let asking = execPrincipal();
          let denied = execOwnershipFailure(input.session_id, asking);
          if (denied === 'unidentified') {
            const caller = currentCaller();
            if (caller.requestId) {
              // A later turn in the same chat can reach Core before the page reports this
              // request-id mate. Wait only for that exact correlation, then re-run the same
              // ownership check; the numeric session id never becomes authority by itself.
              await raceAbort(
                awaitFreshCallOrigin(
                  'write_stdin',
                  currentCall()?.startedAt ?? Date.now(),
                  IDENTITY_EVIDENCE_MS,
                  { exact: true, requestId: caller.requestId }
                ),
                currentSignal()
              );
              asking = execPrincipal();
              denied = execOwnershipFailure(input.session_id, asking);
            }
          }
          if (denied) {
            const reason = {
              unavailable: 'EXEC_SESSION_UNAVAILABLE: This process id is not available to this call in the running app. Check the original exec_command response and earlier results for its exit/output before deciding what remains; do not rerun the command solely because its id is unavailable.',
              anonymous: 'EXEC_SESSION_ANONYMOUS: This process was launched without proven chat identity. An identified chat cannot adopt it. Check the original command and its saved output; retrying from this identified chat cannot change its ownership.',
              unidentified: 'EXEC_CALLER_UNIDENTIFIED: The current request has not been proven to own this process, so it cannot access it yet. After exact identity recovers, retry this same session_id once; do not launch a replacement command.',
              'different-owner': 'EXEC_SESSION_OWNER_MISMATCH: This process belongs to a different local session. Only its owning session can poll it or send input; use a process id returned to this session.'
            }[denied];
            const message = `write_stdin failed for session ${input.session_id}: ${reason} No input was sent and no output was read. This refusal concerns this process id, not Read-only mode or permission to edit files or launch other authorized work.`;
            return denied === 'unidentified' ? failIdentity(message) : fail(message);
          }
          // A worker can keep an interactive shell running after its Git worktree has been
          // replaced. Verify the exact current allocation before forwarding even empty polls:
          // stdin may execute writes in the shell's now user-owned directory.
          await validatedWorkspace();
          // Both sides of the wait. An empty poll blocks for seconds by design, and a caller
          // sitting in one is attending its session rather than neglecting it.
          noteExecAttended(input.session_id);
          try {
            const output = await unifiedExecManager.writeStdin({
              processId: input.session_id,
              input: input.chars ?? '',
              yieldTimeMs: input.yield_time_ms ?? DEFAULT_WRITE_STDIN_YIELD_TIME_MS,
              maxOutputTokens: undefined,
              truncationPolicy: EXEC_OUTPUT_CEILING_POLICY
            });
            noteExecAttended(input.session_id);
            noteExec({
              ...(output.processId === null ? {} : { id: String(output.processId) }),
              running: output.processId !== null,
              exitCode: output.exitCode,
              timedOut: false,
              benignExit: output.benignExit,
              durationMs: output.wallTimeMs
            });
            logInfo(`tool write_stdin ${input.session_id} (${(input.chars ?? '').length} chars)`);
            return {
              content: [{ type: 'text' as const, text: execCommandResponseText(output) }],
              structuredContent: execCommandStructuredOutput(output)
            };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const retry =
              error instanceof UnifiedExecError && error.kind === 'write_to_stdin'
                ? ` Retry this same session_id (${input.session_id}); do not replace it with a new command.`
                : '';
            return fail(`write_stdin failed: ${message}${retry}`);
          }
        })
    );
  }

  // A step for the person (#1695): offered with the command tools, and also in Read-only mode,
  // which turns those off: it runs nothing, and the person's own terminal is theirs.
  // Kept registered once offered (ToolContext.exposedUserRequests); the handler refuses while off.
  if (ctx.exposedUserRequests ?? ((exposedCaps.command || (ctx.readOnly && getConfig().capabilities.command)) && reg.sessionToolsExposed)) {
    registerUserRequestTools(reg);
  }

  // ------------------------------------------------------- plan and finish

  // The original document stays in its owning durable session across Compact
  // & Resume. No caller-supplied path or session id; request correlation must
  // prove the CURRENT top-level Gemini conversation before and after reading.
  if (exposedCaps.read && reg.sessionToolsExposed) reg.register('read_session_document', toolDeclaration('read_session_document', () => ({
    description: 'Read a chunk of a cited long-text attachment or archived tool output in this Gemini session; follow nextOffset until null.',
    inputSchema: z.object({ attachment_id: z.string().uuid(), offset: z.number().int().min(0).max(8 * 1024 * 1024).default(0) }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  })), async ({ attachment_id, offset }) => guard('read_session_document', async () => {
    if (!caps.read || !reg.sessionToolsLive || !getConfig().sessions.record) return fail('TOOL_DISABLED: original document reading is disabled');
    const caller = currentCaller();
    const proof = caller.requestId ? requestCorrelation(caller.requestId) : null;
    const execNested = proof?.tool === 'exec' && getGeminiPrimeExecGuard(caller.requestId) !== null;
    if (!caller.conversationId || !caller.sessionId || !proof || proof.conversationId !== caller.conversationId ||
        proof.sessionId !== caller.sessionId || (!execNested && proof.tool !== 'read_session_document') || !inboundIsLocalBridge())
      return failIdentity('Exact admitted local bridge request proof is required');
    const current = async () => {
      const session = await findSessionByConversation(caller.conversationId!, { requireUnique: true });
      return !!session && session.id === caller.sessionId && session.conversationId === caller.conversationId &&
        session.provider === 'gemini' && session.origin?.kind !== 'worker' && session.origin?.kind !== 'helper' &&
        !goalWorkerChat(caller.conversationId!) && (execNested
          ? await currentGeminiDocumentChildAuthorized(caller.requestId!, caller.conversationId!,
              caller.sessionId!, 'read_session_document', { attachment_id, offset })
          : currentGeminiDocumentRead(caller.requestId, caller.conversationId!,
              caller.sessionId!, attachment_id, offset));
    };
    if (!await current()) return failIdentity('Only the current owning Gemini Prime may read its original documents');
    const scoped = await currentToolContextReference(caller.sessionId, attachment_id);
    const result = await recordedLongTextChunk(caller.sessionId, attachment_id, offset, EXPANDED_LONG_TEXT_CHUNK_CHARS,
      getConfig().ui.geminiContextMode === true ? GEMINI_CONTEXT_PAGE_ENVELOPE_LIMIT : undefined);
    if (!await current()) return failIdentity('Session changed while reading its document');
    if (!result) return fail('Original document unavailable in this session, or invalid offset');
    const serialized = JSON.stringify(result);
    if (scoped?.contextScope && scoped.sha256 === result.sha256 && currentCall())
      currentCall()!.scopedContextResult = serialized;
    if (scoped?.contextScope?.shieldedOriginal === true && scoped.sha256 === result.sha256 && currentCall())
      currentCall()!.shieldedContextResult = serialized;
    return { content: [{ type: 'text' as const, text: serialized }] };
  }));

  if (exposedCaps.read && reg.sessionToolsExposed && getConfig().ui.geminiContextMode === true)
    reg.register('inspect_session_document', toolDeclaration('inspect_session_document', () => ({
      description: 'Inspect a cited, archived G2 document in your current Gemini Prime project. Outline returns exact excerpts; search accepts 1-4 keywords and follows nextOffset. An incomplete scan is not evidence of absence. No caller-supplied paths or session IDs.',
      inputSchema: z.object({
        attachment_id: z.string().uuid(),
        mode: z.enum(['outline', 'search']),
        queries: z.array(z.string().min(1).max(160)).min(1).max(4).optional(),
        offset: z.number().int().min(0).max(8 * 1024 * 1024).optional(),
        case_sensitive: z.boolean().optional()
      }).strict().refine(args => args.mode === 'outline'
        ? args.queries === undefined && args.offset === undefined && args.case_sensitive === undefined
        : args.queries !== undefined && args.queries.every(term => term.trim().length > 0),
        'Outline takes only attachment_id/mode; search requires nonempty queries.'),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    })), async args => guard('inspect_session_document', async () => {
      if (!caps.read || !reg.sessionToolsLive || !getConfig().sessions.record || getConfig().ui.geminiContextMode !== true)
        return fail('TOOL_DISABLED: Context Mode inspection is disabled');
      const caller = currentCaller();
      const proof = caller.requestId ? requestCorrelation(caller.requestId) : null;
      const execNested = proof?.tool === 'exec' && getGeminiPrimeExecGuard(caller.requestId) !== null;
      if (!caller.conversationId || !caller.sessionId || !proof || proof.conversationId !== caller.conversationId ||
          proof.sessionId !== caller.sessionId || (!execNested && proof.tool !== 'inspect_session_document') || !inboundIsLocalBridge())
        return failIdentity('Exact admitted local bridge request proof is required');
      const current = async () => {
        const session = await findSessionByConversation(caller.conversationId!, { requireUnique: true });
        return !!session?.projectId && session.id === caller.sessionId && session.conversationId === caller.conversationId &&
          session.provider === 'gemini' && session.origin?.kind !== 'worker' && session.origin?.kind !== 'helper' &&
          !goalWorkerChat(caller.conversationId!) && (execNested
            ? await currentGeminiDocumentChildAuthorized(caller.requestId!, caller.conversationId!,
                caller.sessionId!, 'inspect_session_document', args)
            : currentGeminiDocumentRequest(caller.requestId, caller.conversationId!,
                caller.sessionId!, 'inspect_session_document', args));
      };
      if (!await current()) return failIdentity('Only the current owning Gemini Prime may inspect its project documents');
      const scoped = await currentToolContextReference(caller.sessionId, args.attachment_id);
      const original = await recordedToolContextOriginal(caller.sessionId, args.attachment_id);
      if (!original || !await current()) return fail('Original document unavailable in this project or authority changed');
      const inspection = inspectContextOriginal(original, args.mode === 'outline' ? { mode: 'outline' } :
        { mode: 'search', queries: args.queries!, offset: args.offset, caseSensitive: args.case_sensitive },
        undefined, value => Buffer.byteLength(JSON.stringify({ result: JSON.stringify(value) }), 'utf8') + 512);
      if (!await current()) return failIdentity('Session changed while inspecting its document');
      if ('error' in inspection) return fail(`Document inspection failed: ${inspection.error}`);
      const serialized = JSON.stringify(inspection);
      if (scoped?.contextScope && scoped.sha256 === inspection.sha256 && currentCall())
        currentCall()!.scopedContextResult = serialized;
      if (scoped?.contextScope?.shieldedOriginal === true && scoped.sha256 === inspection.sha256 && currentCall())
        currentCall()!.shieldedContextResult = serialized;
      return { content: [{ type: 'text' as const, text: serialized }] };
    }));

  if (reg.sessionToolsExposed) {
    registerPlanTool(reg);
  }
  if (reg.ctx.exposedFinishTool ?? getConfig().ui.finishTool === true) {
    reg.register('session_finish', toolDeclaration('session_finish', () => ({
      description: 'Only when explicitly requested by a user prompt, with any model. Call near actual completion, after implementing the requested work. Receives queued instructions; complete and verify them before calling again. Do not use for progress updates or queue collection. While HELD with no work remaining, call to wait. Each call waits at most 25 seconds.',
      inputSchema: z.object({ summary: z.string().min(1).max(1000) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    })), async ({ summary }) => {
      if (!getConfig().ui.finishTool) return { content: [{ type: 'text' as const, text: 'RELEASED: The user disabled finish hold. You may write your final answer.' }] };
      const caller = currentCaller();
      if (!caller.sessionId || !caller.conversationId) return failIdentity('Exact session identity is required');
      if (goalWorkerChat(caller.conversationId)) return fail('Session finish hold is not applicable to workers or decision helpers. Workers report with agents action=finish; decision helpers answer normally.');
      const deadline = sessionFinishDeadline(currentCall()?.startedAt ?? Date.now());
      return guard('session_finish', async () => ({ content: [{ type: 'text', text: await announceSessionFinish(caller.sessionId!, summary, deadline) }] }));
    });
  }


  // ----------------------------------------------------------------- usage

  // #482: read-only, so the person can ask for their usage from the chat. Each figure names its
  // source and age; Codex and Claude Code are read only while Settings › Usage allows it. Like
  // `read`, offered only while a reading permission is on.
  if (exposedCaps.read || exposedCaps.browse || exposedCaps.metadata) reg.register('usage', toolDeclaration('usage', () => ({
    title: 'Usage and limits',
    description: 'Only when the user asks about their usage, limits or quota. Read-only: ChatGPT\'s and Codex\'s reported limits, and tokens counted from Codex\'s and Claude Code\'s local logs, each with source and age. Report missing figures as not reported; never estimate.',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  })), async () => guard('usage', async () => {
    await ensureGeminiUsageLoaded();
    const cachedAgy = getConfig().ui.agyEnabled === true ? getCachedAgyStatus() : null;
    const report = usageReport(
      [...reportedUsageLimits(), ...reportedGeminiUsageLimits()],
      await readProviderUsage(),
      Date.now(),
      { agy: cachedAgy, contextEngine: getContextEngineTelemetry() }
    );
    return { content: [{ type: 'text', text: report.text }], structuredContent: report.structured };
  }));


  // ----------------------------------------------------------------- agents

  if (reg.agentToolsExposed) registerAgentsTool(reg);
}

/** Races an async wait against an optional AbortSignal, cleaning up the listener on settle. */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      promise.catch(() => undefined);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}


// ---------------------------------------------------------------------------
// agents
// ---------------------------------------------------------------------------

/**
 * One tool, four actions, registered only while multi-agent mode is on. Fresh installs enable
 * it; existing configs keep their stored choice, so a user who has it off never sees this schema.
 *
 * Caller identity comes from transport/page evidence, never model arguments. When permitted,
 * an unresolved request can own a provisional prime family. The same broker later attaches it
 * to the real session's frontend, preserving every worker and any existing fleets. Workers
 * retain their app-proven conversation binding. run_id selects an owned family, not a role.
 *
 * Every result here also carries `structuredContent`. The text half is what the model should
 * act on and is kept to a sentence or two; ids, states and counts are machine state and belong
 * in a shape the caller can read without parsing English.
 */
const GEMINI_PRIME_STATUS_AUTO_WAIT_MS = 45_000;
const SLEEPING_RESULT_COMPACT_THRESHOLD = 1_200;
const SLEEPING_RESULT_PREVIEW_CHARS = 600;
const DEFAULT_BARRIER_TIMEOUT_MS = 300_000;
const DEFAULT_DURABLE_WAIT_FAST_PATH_MS = 5_000;
const DEFAULT_BARRIER_COALESCE_MS = 750;
const MAX_SYNC_BARRIER_WAIT_MS = 120_000;
const AGENT_UUID_RE =
  /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
const agentBarrierTimeoutMs = z
  .number()
  .refine(
    (value) => Number.isInteger(value) && value >= 0 && value <= 1_800_000,
    'timeout must be an integer between 0 and 1800000'
  );

function barrierWaitBudget(timeoutMs: number) {
  // Start counting at the wait boundary, after accepting any spawn/message mutation.
  const deadlineAt = Date.now() + timeoutMs;
  const call = currentCall();
  const durableCapable = call?.durableWaitBarrierCapable === true;
  if (durableCapable) {
    const rawFast = call?.durableWaitFastPathMs;
    const baseFast = typeof rawFast === 'number' && Number.isFinite(rawFast) && rawFast >= 0
      ? Math.floor(rawFast)
      : DEFAULT_DURABLE_WAIT_FAST_PATH_MS;
    return { canSuspend: timeoutMs > baseFast, fastPathMs: Math.min(timeoutMs, baseFast), deadlineAt };
  }
  return { canSuspend: false, fastPathMs: Math.min(timeoutMs, MAX_SYNC_BARRIER_WAIT_MS), deadlineAt };
}

function barrierSummaryLine(evaluation: BarrierEvaluationResult, waitedMs: number): string {
  const parts: string[] = [];
  if (evaluation.reason === 'invalid_targets') {
    parts.push('Worker wait incomplete. Check the target IDs for this run.');
    if (evaluation.urgentWorkers.length) parts.push(`Urgent action required for ${evaluation.urgentWorkers.join(', ')}.`);
  } else if (evaluation.reason === 'urgent_action_required') {
    parts.push(`Urgent action required for ${evaluation.urgentWorkers.join(', ') || 'worker(s)'}.`);
  } else if (evaluation.ready) {
    parts.push(`Barrier (${evaluation.mode}) satisfied (${evaluation.reason}) after ${waitedMs}ms.`);
  } else {
    parts.push(`Barrier (${evaluation.mode}) still waiting after ${waitedMs}ms (${evaluation.pendingWorkers.join(', ') || 'pending'}).`);
  }
  if (evaluation.verifiedTerminalWorkers.length > 0) {
    parts.push(`Verified terminal: ${evaluation.verifiedTerminalWorkers.join(', ')}.`);
  }
  if (evaluation.parkedBySilenceWorkers.length > 0) {
    parts.push(`Parked by silence (not verified terminal): ${evaluation.parkedBySilenceWorkers.join(', ')}.`);
  }
  if (evaluation.missingTargets.length > 0) {
    parts.push(`Unknown target(s): ${evaluation.missingTargets.join(', ')}.`);
  }
  return parts.join(' ');
}

function sliceSurrogateSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0 && end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!) && /[\uDC00-\uDFFF]/.test(text[end]!)) {
    end--;
  }
  return text.slice(0, end);
}

async function isGeminiSessionCaller(caller: Caller): Promise<boolean> {
  const sessionId = currentCall()?.caller.sessionId ?? null;
  if (sessionId) {
    const session = await getSession(sessionId).catch(() => null);
    if (session) return session.provider === 'gemini';
  }
  if (caller.conversationId) {
    const session = await findSessionByConversation(caller.conversationId, { requireUnique: true }).catch(() => null);
    if (session) return session.provider === 'gemini';
  }
  return false;
}

function registerAgentsTool(reg: SurfaceRegistrar): void {
  reg.register(
    'agents',
    toolDeclaration('agents', () => ({
      title: 'Multi-agent run',
      description:
        'Runs workers as separate ChatGPT chats, not ChatGPT’s own in-conversation subagents. Without model/reasoning_effort, saved app defaults apply; they are set only for a user’s explicit request. A suitable sleeping worker is reused with message, not respawned. ' +
        'message: prime↔worker. Reports arrive with tool results, not by restarting an idle prime. ' +
        'status: your active, sleeping/revivable and terminal workers, incl. parked families, and pending reports; one call before a final answer collects them. Repeated polling adds nothing. finish: records the report, then normally sleeps.',
      inputSchema: z.object({
        action: z.enum(['spawn', 'message', 'status', 'finish', 'wait']),
        run_id: z
          .string()
          .refine((value) => AGENT_UUID_RE.test(value), 'Invalid UUID')
          .optional()
          .describe('Select your returned worker family when status lists several; never grants another caller’s workers.'),
        context: z
          .string()
          .max(4000)
          .optional()
          .describe(
            'spawn: shared instructions prepended to every task, e.g. repo, conventions, edit limits and validation.'
          ),
        workers: z
          .array(
            z.object({
              label: z.string().max(60).optional().describe('Name its job in 1-3 words, e.g. "Tests"; shown to the user.'),
              provider: z.enum(['chatgpt', 'gemini']).optional(),
              task: z
                .string()
                .min(1)
                .max(4000)
                .describe(
                  'This worker\'s job: objective, relevant files, constraints and expected handoff.'
                ),
              model: z
                .string()
                .max(80)
                .optional()
                .describe(
                  'ChatGPT: observed model ID. Gemini native mode: neon/hydrogen, carbon, available argon, gemini-flagship/gemini-fast, or slot-observed Education ID. Unavailable models refused before Send.'
                ),
              reasoning_effort: z
                .enum(REASONING_EFFORTS)
                .optional()
                .describe(
                  'Only for an effort the user asked for; app settings supply the default. Selects reasoning only, never a model.'
                )
            }).strict()
          )
          .min(1)
          .max(8)
          .optional()
          .describe(
            'spawn: fresh workers; status lists sleeping workers that message can revive instead.'
          ),
        messages: z
          .array(
            z.object({
              to: z.string().min(1).max(40),
              text: z.string().min(1).max(4000),
              label: z.string().trim().min(1).max(60).optional().describe('New job name when waking.'),
              urgent: z.boolean().optional()
            }).strict()
          )
          .min(1)
          .max(16)
          .optional()
          .describe(
            'message: atomic batch for several recipients in one call.'
          ),
        to: z
          .string()
          .min(1)
          .max(40)
          .optional()
          .describe('message: one recipient; messaging a sleeping worker wakes it.'),
        target_run_id: z
          .string()
          .min(1)
          .max(36)
          .optional()
          .describe('message: existing prime run id; prime-only, no worker/status access.'),
        text: z.string().min(1).max(4000).optional(),
        result: z
          .string()
          .min(1)
          .max(4000)
          .optional()
          .describe(
            'finish: factual handoff under RESULT / CHANGES / VALIDATION / BLOCKERS.'
          ),
        wait_ms: z
          .number()
          .int()
          .min(0)
          .max(120_000)
          .optional()
          .describe('Wait up to ms for a worker report or state change.'),
        targets: z
          .array(z.string().refine((value) => value.trim().length >= 1 && value.length <= 40, 'target id must be 1-40 nonblank chars'))
          .refine((value) => value.length >= 1 && value.length <= 16, 'targets must have 1-16 entries')
          .optional(),
        mode: z.enum(['any', 'all_targets', 'all_terminal']).optional(),
        timeout_ms: agentBarrierTimeoutMs.optional(),
        urgent_preempt: z.boolean().optional(),
        wait_mode: z.enum(['none', 'any', 'all_terminal']).optional(),
        wait_timeout_ms: agentBarrierTimeoutMs.optional(),
        urgent: z.boolean().optional()
      })
      .superRefine((input, ctx) => {
        const reject = (
          field:
            | 'context'
            | 'workers'
            | 'messages'
            | 'to'
            | 'target_run_id'
            | 'text'
            | 'result'
            | 'wait_ms'
            | 'targets'
            | 'mode'
            | 'timeout_ms'
            | 'urgent_preempt'
            | 'wait_mode'
            | 'wait_timeout_ms'
            | 'urgent',
          message: string
        ): void => {
          if (input[field] !== undefined) ctx.addIssue({ code: 'custom', path: [field], message });
        };
        if (input.action !== 'spawn') {
          reject('context', 'context is only valid with action=spawn');
          reject('workers', 'workers is only valid with action=spawn');
        }
        if (input.action !== 'message') {
          reject('messages', 'messages is only valid with action=message');
          reject('to', 'to is only valid with action=message');
          reject('target_run_id', 'target_run_id is only valid with action=message');
          reject('text', 'text is only valid with action=message');
          reject('urgent', 'urgent is only valid with action=message');
        }
        if (input.action !== 'finish') reject('result', 'result is only valid with action=finish');
        if (input.action !== 'wait') {
          reject('targets', 'targets is only valid with action=wait');
          reject('mode', 'mode is only valid with action=wait');
          reject('timeout_ms', 'timeout_ms is only valid with action=wait');
          reject('urgent_preempt', 'urgent_preempt is only valid with action=wait');
        }
        if (input.action !== 'spawn' && input.action !== 'message') {
          reject('wait_mode', 'wait_mode is only valid with action=spawn or action=message');
          reject('wait_timeout_ms', 'wait_timeout_ms is only valid with action=spawn or action=message');
        }
        if (input.action === 'finish' || input.action === 'wait') {
          reject('wait_ms', `wait_ms is not valid with action=${input.action}`);
        }
      })
      .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    })),
    async (input) => {
      // One clock for one MCP call. The dispatcher owns startedAt and the recorder later uses
      // that exact value to consume any page request reserved while proving caller identity.
      // Taking a second Date.now() here made callerNow reserve evidence under one timestamp
      // and recordToolCall look for it under another, leaving the first request permanently
      // reserved until TTL and breaking the very next worker control call.
      const startedAt = currentCall()?.startedAt ?? Date.now();
      return guard('agents', async () => {
        if (!reg.agentToolsLive) return reg.featureDisabled('Multi-agent mode', 'Multi-agent mode (experimental)');
        if (isAdmissionsPaused() && (input.action === 'spawn' || input.action === 'message')) {
          return fail(ADMISSIONS_PAUSED_ERROR);
        }

        if (input.action === 'spawn') {
          if (!input.workers) return fail('agents action=spawn requires workers.');
          // Reserve under exact chat proof or the permitted transport request, atomically.
          // The request remains the reachable prime before browser attachment; later proof
          // changes its frontend projection without recreating workers or replaying spawn.
          const spawnCaller = await callerNow(startedAt, { exact: true, runId: input.run_id });
          // A stale managed worker whose family and ordinary retired-worker TTL have expired
          // must not bootstrap a new prime family to regain local mutation authority. Session
          // origin and durable managed tombstones are denial-only, not adoption credentials.
          if (await managedWorkerIsolationRequired(spawnCaller) && !managedWorkerAllocationIdentity(spawnCaller)) {
            return fail('WORKTREE_OWNER_UNAVAILABLE: a retired worker cannot create a prime run after its isolated checkout owner was lost.');
          }
          const { created, becamePrime, runId, defaultNotes, isolationNotes } = await spawnAgentWorkers({
            workers: input.workers,
            context: input.context ?? null,
            caller: spawnCaller
          }, async () => {
            const sessionId = currentCall()?.caller.sessionId;
            return (sessionId ? await getSessionProject(sessionId) : null) ??
              primeWorkspace(currentCaller().conversationId) ?? currentWorkspace();
          }, () => !reg.ctx.readOnly && reg.caps.command && reg.caps.create && reg.caps.edit);
          if (currentCall()) currentCall()!.caller.runId = runId;
          // Browser tabs are a publication side effect, never part of planning. They become
          // visible only after the exact broker revision above is durable.
          requestWorkerBootstraps(created.map((worker) => worker.id), runId);
          await adoptAgent(PRIME_ID);
          let displayedCreated: AgentInfo[] = created;
          let postWaitAgents: AgentInfo[] | null = null;
          const buildSpawnPrefix = (
            shownWorkers: AgentInfo[],
            latestAgents: AgentInfo[] | null
          ): { text: string; structuredContent: Record<string, unknown> } => {
            const invited = shownWorkers.filter((worker) => worker.state === 'invited');
            const createdIds = new Set(shownWorkers.map((worker) => worker.id));
            const reusableSleepers = (latestAgents ?? swarmState(runId).agents).filter((worker) =>
              worker.role === 'worker' && !createdIds.has(worker.id) &&
              worker.state === 'sleeping' && worker.revivable && worker.affinityReusable !== false
            );
            return {
              text:
                (becamePrime ? primeOwnerSentence(currentCaller(), runId) : '') +
                `${shownWorkers.length} worker(s) matched: ${shownWorkers.map((info) => `${info.id} (${info.label}, ${info.state}${info.model ? `, model ${info.model}` : ''}${info.reasoningEffort ? `, reasoning ${info.reasoningEffort}` : ''})`).join(', ')}. ` +
                (invited.length > 0 ? 'New worker chats are opening with their briefs already in them. ' : '') +
                (defaultNotes?.length ? `${defaultNotes.join(' ')} ` : '') +
                (isolationNotes.length ? `${isolationNotes.join(' ')} ` : '') +
                (reusableSleepers.length > 0
                  ? `Reusable sleeping worker(s) already in this run: ${reusableSleepers.map((worker) => `${worker.id} (${worker.label})`).join(', ')}; wake with action=message for related follow-up work. `
                  : '') +
                // A request-owned run answers only that request (#1841): no promise of later results.
                (becamePrime && isRequestOnlyCaller(currentCaller())
                  ? 'Do not wait for its results in a later, separate request; they cannot arrive there.'
                  : 'Carry on with your own work — results and ' +
                    'messages arrive at the end of later tool results, so there is nothing to wait for and never anything ' +
                    'to poll. A short correction with action=message while a worker is still going is far cheaper than ' +
                    'the alternative.'),
              structuredContent: {
                action: 'spawn',
                run_id: runId,
                self: PRIME_ID,
                became_prime: becamePrime,
                workers: shownWorkers.map((info) => ({
                  id: info.id,
                  label: info.label,
                  state: info.state,
                  provider: info.provider ?? 'chatgpt',
                  model: info.model,
                  reasoning_effort: info.reasoningEffort
                }))
              }
            };
          };

          if (input.wait_mode === 'any' || input.wait_mode === 'all_terminal') {
            const mode: DurableWaitBarrierMode = input.wait_mode;
            const targets = created.map((worker) => worker.id);
            const timeoutMs = input.wait_timeout_ms ?? DEFAULT_BARRIER_TIMEOUT_MS;
            const { canSuspend, fastPathMs, deadlineAt } = barrierWaitBudget(timeoutMs);
            const waitCaller: Caller = { ...spawnCaller, runId };
            const checkInFlight = (convId: string): number => runningToolProgress(convId)?.count ?? 0;
            const waitOutcome = await waitForCallerWorkerEvent(waitCaller, fastPathMs, currentWaitSignal(), {
              mode,
              targets,
              urgentPreempt: true,
              coalesceMs: DEFAULT_BARRIER_COALESCE_MS,
              checkApprovalWaiting: approvalCardWaiting,
              checkInFlightTools: checkInFlight
            });
            await measureSleepingWorkers(waitCaller);
            try {
              const postStatus = statusForCaller(waitCaller);
              postWaitAgents = postStatus.state.agents;
              const byId = new Map(postWaitAgents.map((worker) => [worker.id, worker]));
              displayedCreated = created.map((worker) => byId.get(worker.id) ?? worker);
            } catch {
              // Run may have ended while waiting; retain the created snapshot.
            }
            const evaluation = evaluateCallerBarrierStatus(
              waitCaller,
              { mode, targets, urgentPreempt: true },
              approvalCardWaiting,
              checkInFlight
            );
            const prefix = buildSpawnPrefix(displayedCreated, postWaitAgents);
            if (evaluation.reason === 'waiting' && canSuspend && Date.now() < deadlineAt && waitOutcome.reason !== 'aborted') {
              const call = currentCall();
              if (call) {
                call.durableBarrierDirective = {
                  action: 'spawn',
                  runId,
                  mode,
                  targets,
                  timeoutMs,
                  deadlineAt,
                  coalesceMs: DEFAULT_BARRIER_COALESCE_MS,
                  urgentPreempt: true,
                  prefixText: prefix.text,
                  prefixStructured: prefix.structuredContent
                };
              }
              return {
                content: [{ type: 'text' as const, text: prefix.text }],
                structuredContent: {
                  ...prefix.structuredContent,
                  wait_mode: mode,
                  barrier_ready: false,
                  suspended: true
                }
              };
            }
            const peeked = peekOfferableAgentMessages(waitCaller);
            const summary = barrierSummaryLine(evaluation, waitOutcome.waitedMs);
            return {
              content: [{ type: 'text' as const, text: `${prefix.text}\n\n${summary}` }],
              structuredContent: {
                ...prefix.structuredContent,
                wait_mode: mode,
                barrier_ready: evaluation.ready,
                barrier_reason: evaluation.reason,
                missing_targets: evaluation.missingTargets,
                waited_ms: waitOutcome.waitedMs,
                urgent_workers: evaluation.urgentWorkers,
                settled_workers: evaluation.settledWorkers,
                verified_terminal_workers: evaluation.verifiedTerminalWorkers,
                parked_by_silence_workers: evaluation.parkedBySilenceWorkers,
                pending_workers: evaluation.pendingWorkers,
                pending_reports: peeked.map((message) => ({
                  id: message.id,
                  from: message.from,
                  urgent: message.urgent === true,
                  preview: message.text.slice(0, 300)
                }))
              }
            };
          }

          if (input.wait_ms && input.wait_ms > 0) {
            const waitCaller: Caller = { ...spawnCaller, runId };
            await waitForCallerWorkerEvent(waitCaller, input.wait_ms, currentWaitSignal());
            await measureSleepingWorkers(waitCaller);
            try {
              const postStatus = statusForCaller(waitCaller);
              postWaitAgents = postStatus.state.agents;
              const byId = new Map(postWaitAgents.map((worker) => [worker.id, worker]));
              displayedCreated = created.map((worker) => byId.get(worker.id) ?? worker);
            } catch {
              // Run may have ended while waiting; retain the created snapshot.
            }
          }
          const prefix = buildSpawnPrefix(displayedCreated, postWaitAgents);
          return {
            content: [{ type: 'text' as const, text: prefix.text }],
            structuredContent: prefix.structuredContent
          };
        }

        if (input.action === 'message') {
          if (input.target_run_id) {
            if (input.messages?.length) {
              return fail('agents action=message with target_run_id takes one text message, not messages[].');
            }
            if (input.to && input.to !== PRIME_ID) {
              return fail('agents action=message with target_run_id can address only the destination prime.');
            }
            if (!input.text) {
              return fail('agents action=message with target_run_id requires text.');
            }
            const caller = await callerNow(startedAt, { runId: input.run_id, member: true });
            const staged = stagePrimeMessage(caller, input.target_run_id, input.text, { urgent: input.urgent === true });
            await acceptAgentMutation(staged,
              'The prime message could not cross its durable acceptance barrier. Nothing was queued; retry the same message request.',
              'TARGET_RUN_UNAVAILABLE: the destination prime family changed before acceptance. Nothing was queued.');
            if (currentCall()) currentCall()!.caller.runId = staged.sourceRunId;
            await recordAgentMessage(staged.message, 'sent', caller.conversationId);
            const prefixText =
              `Queued for prime family ${staged.targetRunId}. The recipient can reply with target_run_id=${staged.sourceRunId}.`;
            const prefixStructured: Record<string, unknown> = {
              action: 'message',
              run_id: staged.sourceRunId,
              target_run_id: staged.targetRunId,
              queued: [{ to: PRIME_ID }]
            };
            if (input.wait_mode === 'any' || input.wait_mode === 'all_terminal') {
              const mode: DurableWaitBarrierMode = input.wait_mode;
              const timeoutMs = input.wait_timeout_ms ?? DEFAULT_BARRIER_TIMEOUT_MS;
              const { canSuspend, fastPathMs, deadlineAt } = barrierWaitBudget(timeoutMs);
              const waitCaller: Caller = { ...caller, runId: staged.sourceRunId };
              const checkInFlight = (convId: string): number => runningToolProgress(convId)?.count ?? 0;
              const waitOutcome = await waitForCallerWorkerEvent(waitCaller, fastPathMs, currentWaitSignal(), {
                mode,
                urgentPreempt: true,
                coalesceMs: DEFAULT_BARRIER_COALESCE_MS,
                checkApprovalWaiting: approvalCardWaiting,
                checkInFlightTools: checkInFlight
              });
              const evaluation = evaluateCallerBarrierStatus(
                waitCaller,
                { mode, urgentPreempt: true },
                approvalCardWaiting,
                checkInFlight
              );
              if (evaluation.reason === 'waiting' && canSuspend && Date.now() < deadlineAt && waitOutcome.reason !== 'aborted') {
                const call = currentCall();
                if (call) {
                  call.durableBarrierDirective = {
                    action: 'message',
                    runId: staged.sourceRunId,
                    mode,
                    targets: evaluation.targetIds,
                    timeoutMs,
                    deadlineAt,
                    coalesceMs: DEFAULT_BARRIER_COALESCE_MS,
                    urgentPreempt: true,
                    prefixText,
                    prefixStructured
                  };
                }
                return {
                  content: [{ type: 'text' as const, text: prefixText }],
                  structuredContent: { ...prefixStructured, wait_mode: mode, barrier_ready: false, suspended: true }
                };
              }
              return {
                content: [{ type: 'text' as const, text: `${prefixText}\n\n${barrierSummaryLine(evaluation, waitOutcome.waitedMs)}` }],
                structuredContent: {
                  ...prefixStructured,
                  wait_mode: mode,
                  barrier_ready: evaluation.ready,
                  barrier_reason: evaluation.reason,
                  missing_targets: evaluation.missingTargets,
                  waited_ms: waitOutcome.waitedMs
                }
              };
            }
            if (input.wait_ms && input.wait_ms > 0) {
              await waitForCallerWorkerEvent({ ...caller, runId: staged.sourceRunId }, input.wait_ms, currentWaitSignal());
            }
            return {
              content: [{ type: 'text' as const, text: prefixText }],
              structuredContent: prefixStructured
            };
          }

          // Two spellings of one operation. A single message is the common case and stays a
          // pair of scalars; `messages` is the same thing in bulk. Both in one call is a
          // request whose intended order nobody can read, so it is refused rather than
          // guessed at.
          const batch = (input.messages ?? []).map((item) => ({
            ...item,
            ...(item.urgent === true || input.urgent === true ? { urgent: true } : {})
          }));
          const single = input.to && input.text
            ? [{ to: input.to, text: input.text, ...(input.urgent === true ? { urgent: true } : {}) }]
            : [];
          if (batch.length > 0 && single.length > 0) {
            return fail('agents action=message takes either to+text or messages, not both.');
          }
          const items = batch.length > 0 ? batch : single;
          if (items.length === 0) return fail('agents action=message requires to and text, or a messages array.');
          // Before any slot is reserved: a sleeping worker whose chat has since crossed the
          // context ceiling is not revivable, and this is the call that would otherwise wake it.
          const caller = await callerNow(startedAt, { runId: input.run_id, member: true });
          const dirtyNotice = await prepareDirtyWorktreeNotices(caller, items);
          const effectiveItems = dirtyNotice.items;
          // #1794: a message to a worker is a send the app makes by itself, so the person's send
          // check sees each one first. One held message holds the whole call: nothing is queued.
          if (getConfig().ui.sendCheckUrl) {
            // Unique or none: a chat current on two sessions must not hand the check another session's project.
            const source = caller.conversationId ? await findSessionByConversation(caller.conversationId, { requireUnique: true }) : null;
            for (const item of effectiveItems) {
              if (item.to === PRIME_ID) continue;
              currentSignal()?.throwIfAborted();
              const id = createHash('sha256').update(`${caller.conversationId}:${item.to}:${item.text}`).digest('hex').slice(0, 32);
              const verdict = await raceAbort(
                checkAutomaticSend({ kind: 'worker-message', id, attempt: 1, text: item.text,
                  chat: { session: source?.id ?? null, project: source?.projectId ?? null, worker: item.to } }),
                currentSignal()
              );
              if (!verdict.allowed) {
                return fail(verdict.answered
                  ? `The person's send check held this message to ${item.to}${verdict.reason ? `: ${verdict.reason}` : ''}. Nothing was queued.`
                  : `The person's send check did not answer about this message to ${item.to}. Nothing was queued.`);
              }
            }
          }
          await measureSleepingWorkers(caller);
          // One call, one identity resolution, one all-or-nothing delivery: a prime
          // redirecting its whole run cannot end up with two of its three messages sent.
          const staged = stageMessages(caller, effectiveItems);
          await acceptAgentMutation(staged,
            'The agent message could not cross its durable acceptance barrier. Nothing was queued; retry the same message request.');
          dirtyNotice.commit();
          const sent = staged.messages;
          const woken = staged.waking;
          // Reopening a sleeping worker's chat is a browser side effect, so it happens only
          // after the broker revision that reserved its slot is durable — exactly as a spawn's
          // tabs do. Nothing has been typed into that chat yet at this point.
          const runId = staged.runId;
          if (currentCall()) currentCall()!.caller.runId = runId;
          if (woken.length > 0 && runId) requestWorkerRevivals(woken, runId);
          for (const message of sent) await recordAgentMessage(message, 'sent', caller.conversationId);
          let waitedSummary = '';
          const baseText = () =>
            `Queued for ${[...new Set(sent.map((message) => message.to))].join(', ')}.` +
            (woken.length > 0
              ? ` Waking ${woken.join(', ')} in ${woken.length === 1 ? 'the same chat' : 'their existing chats'}.`
              : '') +
            waitedSummary;
          const baseStructured: Record<string, unknown> = {
            action: 'message',
            run_id: runId,
            queued: sent.map((message) => ({ to: message.to, ...(message.urgent === true ? { urgent: true } : {}) })),
            waking: woken
          };

          if (input.wait_mode === 'any' || input.wait_mode === 'all_terminal') {
            const mode: DurableWaitBarrierMode = input.wait_mode;
            const workerTargets = [...new Set(sent.map((message) => message.to).filter((id) => id !== PRIME_ID))];
            const timeoutMs = input.wait_timeout_ms ?? DEFAULT_BARRIER_TIMEOUT_MS;
            const { canSuspend, fastPathMs, deadlineAt } = barrierWaitBudget(timeoutMs);
            const waitCaller: Caller = { ...caller, runId };
            const checkInFlight = (convId: string): number => runningToolProgress(convId)?.count ?? 0;
            const waitOutcome = await waitForCallerWorkerEvent(waitCaller, fastPathMs, currentWaitSignal(), {
              mode,
              targets: workerTargets.length > 0 ? workerTargets : undefined,
              urgentPreempt: true,
              coalesceMs: DEFAULT_BARRIER_COALESCE_MS,
              checkApprovalWaiting: approvalCardWaiting,
              checkInFlightTools: checkInFlight
            });
            await measureSleepingWorkers(waitCaller);
            try {
              const postStatus = statusForCaller(waitCaller);
              const targetsSet = new Set(sent.map((message) => message.to));
              const updated = postStatus.state.agents.filter((info) => targetsSet.has(info.id));
              if (updated.length > 0) {
                waitedSummary = ` Current state: ${updated.map((info) => `${info.id} (${info.state})`).join(', ')}.`;
              }
            } catch {
              // Run may have ended while waiting.
            }
            const evaluation = evaluateCallerBarrierStatus(
              waitCaller,
              { mode, targets: workerTargets.length > 0 ? workerTargets : undefined, urgentPreempt: true },
              approvalCardWaiting,
              checkInFlight
            );
            const prefixText = baseText();
            if (evaluation.reason === 'waiting' && canSuspend && Date.now() < deadlineAt && waitOutcome.reason !== 'aborted') {
              const call = currentCall();
              if (call) {
                call.durableBarrierDirective = {
                  action: 'message',
                  runId,
                  mode,
                  targets: workerTargets.length > 0 ? workerTargets : evaluation.targetIds,
                  timeoutMs,
                  deadlineAt,
                  coalesceMs: DEFAULT_BARRIER_COALESCE_MS,
                  urgentPreempt: true,
                  prefixText,
                  prefixStructured: baseStructured
                };
              }
              return {
                content: [{ type: 'text' as const, text: prefixText }],
                structuredContent: {
                  ...baseStructured,
                  wait_mode: mode,
                  barrier_ready: false,
                  suspended: true
                }
              };
            }
            const peeked = peekOfferableAgentMessages(waitCaller);
            const summary = barrierSummaryLine(evaluation, waitOutcome.waitedMs);
            return {
              content: [{ type: 'text' as const, text: `${prefixText}\n\n${summary}` }],
              structuredContent: {
                ...baseStructured,
                wait_mode: mode,
                barrier_ready: evaluation.ready,
                barrier_reason: evaluation.reason,
                missing_targets: evaluation.missingTargets,
                waited_ms: waitOutcome.waitedMs,
                urgent_workers: evaluation.urgentWorkers,
                settled_workers: evaluation.settledWorkers,
                verified_terminal_workers: evaluation.verifiedTerminalWorkers,
                parked_by_silence_workers: evaluation.parkedBySilenceWorkers,
                pending_workers: evaluation.pendingWorkers,
                pending_reports: peeked.map((message) => ({
                  id: message.id,
                  from: message.from,
                  urgent: message.urgent === true,
                  preview: message.text.slice(0, 300)
                }))
              }
            };
          }

          if (input.wait_ms && input.wait_ms > 0) {
            const waitCaller: Caller = { ...caller, runId };
            await waitForCallerWorkerEvent(waitCaller, input.wait_ms, currentWaitSignal());
            await measureSleepingWorkers(waitCaller);
            try {
              const postStatus = statusForCaller(waitCaller);
              const targets = new Set(sent.map((message) => message.to));
              const updated = postStatus.state.agents.filter((info) => targets.has(info.id));
              if (updated.length > 0) {
                waitedSummary = ` Current state: ${updated.map((info) => `${info.id} (${info.state})`).join(', ')}.`;
              }
            } catch {
              // Run may have ended while waiting.
            }
          }
          return {
            content: [{ type: 'text' as const, text: baseText() }],
            structuredContent: baseStructured
          };
        }

        if (input.action === 'finish') {
          if (!input.result) {
            return fail(
              'agents action=finish requires result: the report the prime reads in your place — what you changed, what you verified and what is left. Send it as result and call finish again.'
            );
          }
          const finishCaller = await callerNow(startedAt, { runId: input.run_id, member: true, isFinish: true });
          const finishConvId = finishCaller.conversationId;
          const preFenceInfo = finishConvId ? agentInfoForOwnedConversation(finishConvId) : null;
          const canApplyFence = preFenceInfo?.role === 'worker';
          const prevGenerationState = preFenceInfo?.generationState ?? 'open';
          const prevGenerationFenced = preFenceInfo?.generationFenced === true;
          const fenceResult = canApplyFence && finishConvId
            ? fenceWorkerGenerationAdmission(finishConvId, preFenceInfo?.assignmentSeq)
            : null;
          const closureCountsFor = (convId: string | null | undefined) => {
            if (!convId) return { inFlightToolCount: 0, unknownOutcomeCount: 0 };
            const currentReqId = currentCall()?.caller.requestId ?? undefined;
            const otherRunning = Math.max(0, (runningToolProgress(convId)?.count ?? 0) - 1);
            const inFlightBridge = getWorkerInFlightBridgeCallsCount(convId, currentReqId);
            return {
              inFlightToolCount: otherRunning + inFlightBridge,
              unknownOutcomeCount: getWorkerUnknownOutcomeCount(convId)
            };
          };
          const initialClosureCounts = closureCountsFor(finishConvId);
          let staged: ReturnType<typeof stageFinishAgent>;
          try {
            staged = stageFinishAgent(finishCaller, input.result, initialClosureCounts);
            if (!staged.repeat) {
              await acceptAgentMutation(staged,
                'The worker finish could not cross its durable acceptance barrier. Nothing was published; retry the same finish result.');
            }
          } catch (error) {
            if (fenceResult?.fenced && finishConvId && !prevGenerationFenced) {
              rollbackUncommittedWorkerGenerationFence(
                finishConvId,
                fenceResult.assignmentSeq,
                prevGenerationState,
                prevGenerationFenced
              );
            }
            throw error;
          }
          const { info, report, repeat } = staged;
          if (!repeat && info.conversationId && info.finishReceiptId && report) {
            const provenFinish = currentCall()?.provenWorkerTurnFinish;
            if (provenFinish && provenFinish.conversationId === info.conversationId && currentCaller().requestId) {
              noteProvenChatgptWorkerFinish(provenFinish.conversationId, provenFinish.turnId, currentCaller().requestId!);
            }
            const finalClosureCounts = closureCountsFor(info.conversationId);
            const closed = await completeWorkerGenerationClosureDurable({
              conversationId: info.conversationId,
              assignmentSeq: info.assignmentSeq ?? 1,
              inFlightAdmittedCount: finalClosureCounts.inFlightToolCount,
              unknownOutcomeCount: finalClosureCounts.unknownOutcomeCount,
              finishReceiptId: info.finishReceiptId,
              reportId: report.id
            });
            if (!closed.verifiedTerminal) {
              logWarn(
                `multi-agent: worker ${info.id} generation closure not yet verified_terminal (${closed.reason}); leaving generation fenced/closing`
              );
            }
          }
          if (!repeat && info.state === 'sleeping') await captureWorkerGitPorcelainSnapshot(info);
          if (report) await recordAgentMessage(report, 'sent', info.conversationId);
          const closeInstruction = normalizeChatProvider(info.provider) === 'chatgpt'
            ? GPT_WORKER_FINAL_INSTRUCTION : 'Stop working and stop calling tools.';
          // A retry is answered as a retry. Repeating "marked finished" would read as a
          // second finish and invite the model to keep going until it gets a different
          // answer, which is how one lost result became a queue of identical reports.
          return {
            content: [
              {
                type: 'text' as const,
                text: repeat
                  ? `${info.id} was already ${info.state}; the previous result was already recorded for the prime, so nothing was ` +
                    'queued again. This acknowledgment does not confirm delivery to the prime. ' + closeInstruction
                  : info.state === 'finished'
                    ? `${info.id} is finished. Your result was recorded for the prime. This acknowledgment does not confirm delivery to the prime. This chat has also reached its context ` +
                      'limit, so there will be no more tool work in it. ' + closeInstruction
                    : `${info.id} reported and is now asleep but remains reusable. Your result was recorded for the prime. ` +
                      'This acknowledgment does not confirm delivery to the prime. Your worker slot is free. ' + closeInstruction + ' For related follow-up work the ' +
                      'prime should wake this same chat with agents action=message before spawning a replacement.'
              }
            ],
            structuredContent: { action: 'finish', self: info.id, state: info.state, repeat }
          };
        }

        if (input.action === 'wait') {
          const caller = await callerNow(startedAt, { runId: input.run_id });
          await measureSleepingWorkers(caller);
          let status = statusForCaller(caller);
          const families = agentFamiliesForCaller(caller);
          if (!status.self && !families.length && isRequestOnlyCaller(caller)) throw new NoChatError();
          if (!status.self) {
            const missing = [...new Set(input.targets?.map(id => id.trim()))];
            return {
              content: [{
                type: 'text' as const,
                text: families.length
                  ? 'Select one of your worker families with run_id.'
                  : missing.length ? `Worker wait incomplete. Unknown target(s): ${missing.join(', ')}.`
                    : 'No workers or retained worker history belong to this caller.'
              }],
              structuredContent: {
                action: 'wait',
                run_id: null,
                self: null,
                ready: missing.length === 0,
                reason: missing.length ? 'invalid_targets' : 'no_targets',
                ...(missing.length ? { missing_targets: missing } : {}),
                agents: [],
                ...(families.length > 1 ? { available_runs: families } : {})
              }
            };
          }
          const mode: DurableWaitBarrierMode =
            input.mode ?? (input.targets && input.targets.length > 0 ? 'all_targets' : 'all_terminal');
          const requestedTargets = input.targets && input.targets.length > 0
            ? [...new Set(input.targets.map((id) => id.trim()).filter(Boolean))]
            : status.state.agents.filter((info) => info.role === 'worker').map((info) => info.id);
          const timeoutMs = input.timeout_ms ?? DEFAULT_BARRIER_TIMEOUT_MS;
          const urgentPreempt = input.urgent_preempt !== false;
          const { canSuspend, fastPathMs, deadlineAt } = barrierWaitBudget(timeoutMs);
          const waitCaller: Caller = { ...caller, ...(status.runId ? { runId: status.runId } : {}) };
          const checkInFlight = (convId: string): number => runningToolProgress(convId)?.count ?? 0;
          const waitOutcome = await waitForCallerWorkerEvent(waitCaller, fastPathMs, currentSignal(), {
            mode,
            targets: requestedTargets.length > 0 ? requestedTargets : undefined,
            urgentPreempt,
            coalesceMs: DEFAULT_BARRIER_COALESCE_MS,
            checkApprovalWaiting: approvalCardWaiting,
            checkInFlightTools: checkInFlight
          });
          await measureSleepingWorkers(waitCaller);
          try {
            status = statusForCaller(waitCaller);
          } catch {
            // Run may have ended while waiting; keep last observed snapshot.
          }
          const evaluation = evaluateCallerBarrierStatus(
            waitCaller,
            { mode, targets: requestedTargets.length > 0 ? requestedTargets : undefined, urgentPreempt },
            approvalCardWaiting,
            checkInFlight
          );
          if (evaluation.reason === 'waiting' && canSuspend && Date.now() < deadlineAt && waitOutcome.reason !== 'aborted') {
            const call = currentCall();
            if (call) {
              call.durableBarrierDirective = {
                action: 'wait',
                runId: status.runId ?? '',
                mode,
                targets: requestedTargets,
                timeoutMs,
                deadlineAt,
                coalesceMs: DEFAULT_BARRIER_COALESCE_MS,
                urgentPreempt
              };
            }
            return {
              content: [{
                type: 'text' as const,
                text: `Waiting on worker barrier (${mode}) for ${requestedTargets.join(', ') || 'workers'}.`
              }],
              structuredContent: {
                action: 'wait',
                run_id: status.runId,
                self: status.self?.id ?? null,
                mode,
                targets: requestedTargets,
                ready: false,
                suspended: true
              }
            };
          }
          const peeked = peekOfferableAgentMessages(waitCaller);
          const summary = barrierSummaryLine(evaluation, waitOutcome.waitedMs);
          const workerLines = status.state.agents
            .filter((info) => info.role === 'worker')
            .map((info) =>
              `${info.id}  ${info.state}` +
              (info.terminalClassification ? ` [${info.terminalClassification}]` : '') +
              (info.conversationId && approvalCardWaiting(info.conversationId) ? ' [approval waiting]' : '') +
              (info.result ? `: ${info.result.slice(0, 300)}` : '')
            )
            .join('\n');
          return {
            content: [{
              type: 'text' as const,
              text: workerLines ? `${summary}\n${workerLines}` : summary
            }],
            structuredContent: {
              action: 'wait',
              run_id: status.runId,
              self: status.self?.id ?? null,
              mode,
              targets: requestedTargets,
              ready: evaluation.ready,
              reason: evaluation.reason,
              waited_ms: waitOutcome.waitedMs,
              urgent_workers: evaluation.urgentWorkers,
              settled_workers: evaluation.settledWorkers,
              verified_terminal_workers: evaluation.verifiedTerminalWorkers,
              parked_by_silence_workers: evaluation.parkedBySilenceWorkers,
              pending_workers: evaluation.pendingWorkers,
              missing_targets: evaluation.missingTargets,
              pending_reports: peeked.map((message) => ({
                id: message.id,
                from: message.from,
                urgent: message.urgent === true,
                preview: message.text.slice(0, 300)
              })),
              agents: status.state.agents.map((info) => ({
                id: info.id,
                role: info.role,
                label: info.label,
                state: info.state,
                assignment_seq: info.assignmentSeq ?? null,
                generation_state: info.generationState ?? null,
                terminal_classification: info.terminalClassification ?? null,
                needs_user_approval: info.role !== 'prime' && Boolean(info.conversationId) && approvalCardWaiting(info.conversationId!),
                result: info.result ?? null
              }))
            }
          };
        }

        // Status describes only this exact caller's family. No family is a normal empty
        // result, independent of whether another prime has workers; discovery grants no role.
        const caller = await callerNow(startedAt, { runId: input.run_id });
        await measureSleepingWorkers(caller);
        let status = statusForCaller(caller);
        const busyWorkers = status.state.agents.filter(
          (info) => info.role === 'worker' && (info.state === 'active' || info.state === 'invited' || info.state === 'waking')
        );
        const allBusyAwaitingApproval =
          busyWorkers.length > 0 &&
          busyWorkers.every((info) => Boolean(info.conversationId) && approvalCardWaiting(info.conversationId!));
        const effectiveWaitMs =
          input.wait_ms !== undefined
            ? input.wait_ms
            : status.self?.id === PRIME_ID &&
                busyWorkers.length > 0 &&
                !allBusyAwaitingApproval &&
                !hasOfferableAgentMessages(caller) &&
                await isGeminiSessionCaller(caller)
              ? GEMINI_PRIME_STATUS_AUTO_WAIT_MS
              : 0;
        if (effectiveWaitMs > 0) {
          await waitForCallerWorkerEvent(caller, effectiveWaitMs, currentSignal());
          await measureSleepingWorkers(caller);
          status = statusForCaller(caller);
        }
        const me = status.self;
        const state = status.state;
        const families = agentFamiliesForCaller(caller);
        const familyNotice = families.length > 1
          ? `\n\nYour worker families: ${families.map(family => `${family.run_id} (${family.running ? 'active' : 'retained'})`).join(', ')}. Use run_id to select a family; worker names are local to that family.`
          : '';
        // Without a chat, an empty answer would send the caller to spawn a run it could never reach (#1841).
        if (!me && !families.length && isRequestOnlyCaller(caller)) throw new NoChatError();
        if (!me) return {
          content: [{ type: 'text' as const, text: families.length
            ? `Select one of your worker families with run_id.${familyNotice}`
            : 'No workers or retained worker history belong to this caller. Use agents action=spawn if the task needs workers.' }],
          structuredContent: { action: 'status', run_id: null, self: null, agents: [], free_worker_slots: status.freeWorkerSlots,
            ...(families.length > 1 ? { available_runs: families } : {}) }
        };
        const failed = state.agents.filter((info) => info.state === 'failed');
        // The word the model reads here is the whole answer to "may I use this worker again".
        // A sleeping worker is not a spent one, and calling it finished in this table is what
        // sends a prime off to spawn a fourth chat for work its first worker already knows the
        // background to.
        const shown = (info: { state: string; revivable: boolean }): string =>
          info.state === 'sleeping'
            ? info.revivable
              ? 'sleeping (reusable; wake with action=message)'
              : 'sleeping'
            : info.state === 'waking'
              ? 'waking (your message is being delivered to its chat)'
              : info.state === 'finished'
                ? 'finished (not reusable)'
              : info.state;
        const asleep = state.agents.filter((info) => info.state === 'sleeping' && info.revivable);
        const slots = status.freeWorkerSlots;
        // ChatGPT's own "allow this app?" card stops a worker until the person answers it. Read
        // as just "active", the prime decided the runtime was stuck instead of telling the person
        // a click was needed (VM, 2026-10-17).
        const needsApproval = (info: { role: string; conversationId: string | null }): boolean =>
          info.role !== 'prime' && !!info.conversationId && approvalCardWaiting(info.conversationId);
        const awaitingUser = state.agents.filter(needsApproval);
        // Diagnostic only: exact caller-scoped worker identities, committed Gemini revival
        // receipt, and a matching durable turn with recorded provider no-progress. No worker
        // mutation, no browser action, no retry, and no inference from pending alone.
        const geminiNoProgress = me.id === PRIME_ID
          ? await geminiWorkerNoProgressForStatus(state.agents)
          : [];
        const allWorkerMessagesDelivered = !hasOfferableAgentMessages(caller) && me.pending === 0;
        return {
          content: [
            {
              type: 'text' as const,
              text:
                `You are ${me.id}.\n` +
                state.agents
                  .map(
                    (info) =>
                      `${info.id}  ${info.role}  ${shown(info)}${needsApproval(info) ? ', needs the user to answer a tool approval in its chat' : ''}  waiting ${info.pending}  ${info.label}` +
                      (info.model ? `  model ${info.model}` : '') +
                      (info.reasoningEffort ? `  reasoning ${info.reasoningEffort}` : '') +
                      (info.result
                        ? `\n    ${info.state === 'failed' ? 'failure' : info.state === 'finished' ? 'result' : 'latest result'}: ${info.result.slice(0, 300)}`
                        : '')
                  )
                  .join('\n') +
                (me.id === PRIME_ID
                  ? `\n\n${slots} of your worker slots ${slots === 1 ? 'is' : 'are'} free.` +
                    (asleep.length > 0
                      ? ` REUSE FIRST: ${asleep.map((info) => info.id).join(', ')} ${asleep.length === 1 ? 'is' : 'are'} asleep and ` +
                        'can be woken with agents action=message, in the chat they already have and with everything ' +
                        'they learned there still in it. For related follow-up work, do this before action=spawn' +
                        (slots === 0 ? ', once a slot frees up.' : '.')
                      : '')
                  : '') +
                // Said in words as well as in the table: a failed worker will not report, and
                // waiting for it is the mistake this line prevents.
                (failed.length > 0
                  ? `\n\n${failed.map((info) => info.id).join(', ')} will not report. Do that work yourself or wake ` +
                    'another worker; do not wait for them.'
                  : '') +
                (awaitingUser.length > 0
                  ? `\n\n${awaitingUser.map((info) => info.id).join(', ')} ${awaitingUser.length === 1 ? 'waits' : 'wait'} for the user to allow or deny a tool call in ${awaitingUser.length === 1 ? 'its own chat' : 'their own chats'} ` +
                    'and continue only after the user answers, in the app or in the browser. If you are waiting for them, tell the user.'
                  : '') +
                (geminiNoProgress.length > 0
                  ? '\n\nGemini stalled turns (read-only evidence; do not replay):\n' +
                    geminiNoProgress.map(alert => `${alert.worker_id}: ${alert.explanation}`).join('\n')
                  : '') +
                // A status check is a glance, not a stopping point. Without this the table reads
                // like an answer to hand back to the user, and a prime that has just looked at its
                // workers stops mid-run to report what it saw.
                familyNotice + '\n\nThis is the current stats, keep working.'
            }
          ],
          structuredContent: {
            action: 'status',
            run_id: status.runId,
            self: me.id,
            free_worker_slots: slots,
            ...(geminiNoProgress.length > 0 ? { gemini_no_progress: geminiNoProgress } : {}),
            ...(families.length > 1 ? { available_runs: families } : {}),
            agents: state.agents.map((info) => {
              const compactSleepingResult =
                info.state === 'sleeping' &&
                typeof info.result === 'string' &&
                info.result.length > SLEEPING_RESULT_COMPACT_THRESHOLD &&
                allWorkerMessagesDelivered &&
                info.pending === 0;
              return {
                id: info.id,
                role: info.role,
                label: info.label,
                model: info.model,
                reasoning_effort: info.reasoningEffort,
                state: info.state,
                revivable: info.revivable,
                waiting: info.pending,
                needs_user_approval: needsApproval(info),
                result: compactSleepingResult ? `${sliceSurrogateSafe(info.result!, SLEEPING_RESULT_PREVIEW_CHARS)}…` : (info.result ?? null),
                ...(compactSleepingResult ? { result_chars: info.result!.length, result_truncated: true as const } : {})
              };
            })
          }
        };
      });
    }
  );
}

/**
 * Who is making this `agents` call, established for this call alone.
 *
 * The prime holds no credential by design, and the dispatcher deliberately hands ordinary
 * tool calls no authority from "the only chat that has been active lately" — that is not
 * proof that the chat made this call, and stale page state once authenticated prime calls as
 * worker-1. So identity is proven here per call by joining ChatGPT's inbound MCP HTTP
 * `x-request-id` to the same request id reported from one concrete conversation's message
 * model. The page evidence may arrive just before or just after the MCP request; the id, not
 * timing, is the join. If its exact mate never appears, the broker refuses the operation.
 * Missing request-id evidence never falls back to a visible row, active/generating chat,
 * agent key, or recent browser state.
 *
 * The proven identity is then adopted for the rest of the call, so this result is recorded
 * against the right agent and carries the right inbox.
 */
async function callerNow(
  startedAt: number,
  options: { exact?: boolean; runId?: string; member?: boolean; isFinish?: boolean } = {}
): Promise<Caller> {
  const base = currentCaller();
  // `exact` marks the one action that binds a run: spawn. It is the call whose refusal the
  // model cannot absorb, so it gets the longer ceiling; member actions (`finish`, `message`)
  // may arrive after an earlier tool call already spent `IDENTITY_EVIDENCE_MS` on the same
  // `x-request-id`, so let them observe the remaining `REQUEST_ID_GRACE_MS` window without
  // inflating timeouts beyond the existing recorder grace.
  const window = base.requestId
    ? options.exact
      ? SPAWN_EVIDENCE_MS
      : options.member
        ? REQUEST_ID_GRACE_MS
        : IDENTITY_EVIDENCE_MS
    : PRIME_EVIDENCE_MS;
  const allowRequest = Boolean(base.requestId && (currentCall()?.allowUnattributed ?? getConfig().multiAgent.allowUnattributedCalls));
  const requestOwnsTarget = !options.member || agentFamiliesForCaller(base).length > 0;
  let resolved =
    base.conversationId ??
    requestCorrelation(base.requestId)?.conversationId ??
    (allowRequest && requestOwnsTarget ? null : await raceAbort(
      awaitFreshCallOrigin('agents', startedAt, window, {
        ...options,
        // ChatGPT's own id for this request, when it sent one. It names the conversation
        // outright, so two workers calling at the same moment are no longer a hard case.
        requestId: base.requestId
      }),
      currentSignal()
    ));
  let provenWorkerSessionId: string | null = null;
  if (!resolved && options.member && base.requestId && inboundProviderRequest() && !inboundIsLocalBridge()) {
    const callRef = currentCall();
    if (callRef && !callRef.recordingContext) {
      callRef.recordingContext = captureRecordingContext(Date.now(), {
        provider: 'chatgpt',
        allowPostIngressPageProof: true
      });
    }
    const proven = resolveProvenChatgptWorkerCaller(
      base.requestId,
      callRef?.recordingContext,
      (conversationId) => agentInfoForOwnedConversation(conversationId),
      { isFinish: options.isFinish === true }
    );
    if (proven) {
      resolved = proven.conversationId;
      provenWorkerSessionId = proven.sessionId;
      if (callRef && options.isFinish) {
        callRef.provenWorkerTurnFinish = { conversationId: proven.conversationId, turnId: proven.turnId };
      }
      logInfo(
        `request attribution: ${base.requestId} -> active worker conversation ${proven.conversationId}; ` +
          'verified single-active ChatGPT worker turn with fresh page proof'
      );
    }
  }
  const caller: Caller = {
    ...base,
    conversationId: resolved,
    ...(provenWorkerSessionId ? { sessionId: provenWorkerSessionId } : {}),
    runId: options.runId
  };
  const call = currentCall();
  if (call) call.caller.runId = options.runId;
  if (resolved) {
    const call = currentCall();
    if (call) {
      call.caller.conversationId = resolved;
      if (provenWorkerSessionId && !call.caller.sessionId) call.caller.sessionId = provenWorkerSessionId;
      checkCallAbortForConversation(call, resolved);
      currentSignal()?.throwIfAborted();
    }
    const proof = requestCorrelation(base.requestId);
    if (proof?.conversationId === resolved) {
      caller.sessionId = proof.sessionId;
      if (call) call.caller.sessionId = proof.sessionId;
    }
    // A pre-fix Compact & Resume can leave this exact app-opened replacement chat with its own
    // shadow session while the reusable-worker run is still bound to the source chat. Repair
    // only that durably-proven historical failure before membership is evaluated; unrelated
    // conversations still hit AGENTS_BUSY exactly as before.
    await repairPrimeFromResumeShadow(resolved);
  }
  if (!resolved && !allowRequest) {
    logWarn(
      base.requestId
        ? `agents caller not identified: no page evidence matched HTTP request ${base.requestId.slice(0, 20)}…`
        : 'agents caller not identified: this MCP request carried no request id and page evidence was insufficient'
    );
  }
  await reconcileAgentRequestOwners();
  await adoptAgent(agentForCaller(caller));
  return caller;
}

// ---------------------------------------------------------------------------
// apply_patch adapter helpers
// ---------------------------------------------------------------------------

function applyPatchErrorText(error: unknown, includeSourceContext = false): string {
  if (error instanceof ApplyPatchError && includeSourceContext && error.sourceContext) {
    return `${error.message}\n\n${error.sourceContext}`;
  }
  return error instanceof PatchParseError || error instanceof ApplyPatchError ? error.message : friendlyError(error);
}

interface ParsedPatchRun {
  result: ToolResult;
  content: string | null;
  exitCode: number | null;
}

/** Existing bytes kept so a failed model-facing patch can restore its pre-call state. */
interface PatchRollbackSnapshot {
  virtual: string;
  bytes: Buffer | null;
}

/** Keep the connector's atomicity promise bounded even when many large files are patched. */
const MAX_PATCH_ROLLBACK_BYTES = 64 * 1024 * 1024;

async function readOptionalPatchBytes(real: string, projectFs: ProjectFs): Promise<Buffer | null> {
  try {
    if (projectFs !== localFs) {
      const metadata = await projectFs.getMetadata(real);
      if (metadata.isSymlink || !metadata.isFile) throw new Error('apply_patch target changed from a file before execution');
      return await projectFs.readFile(real);
    }
    const stat = await fs.lstat(real);
    if (!stat.isFile()) throw new Error('apply_patch target changed from a file before execution');
    return await fs.readFile(real);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function capturePatchRollbackSnapshots(resolution: PatchResolution): Promise<Map<string, PatchRollbackSnapshot>> {
  const snapshots = new Map<string, PatchRollbackSnapshot>();
  let total = 0;
  for (const [real, virtual] of resolution.virtualPaths) {
    const bytes = await readOptionalPatchBytes(real, resolution.fs);
    total += bytes?.length ?? 0;
    if (total > MAX_PATCH_ROLLBACK_BYTES) {
      throw new Error(
        `apply_patch touches more than ${formatBytes(MAX_PATCH_ROLLBACK_BYTES)} of existing file data; split it into smaller patches so atomic rollback stays bounded.`
      );
    }
    snapshots.set(real, { virtual, bytes });
  }
  return snapshots;
}

function samePatchState(left: Buffer | null, right: Buffer | null): boolean {
  if (left === null || right === null) return left === right;
  return left.equals(right);
}

function expectedPatchStates(
  snapshots: ReadonlyMap<string, PatchRollbackSnapshot>,
  delta: AppliedPatchDelta
): Map<string, Buffer | null> {
  const expected = new Map<string, Buffer | null>();
  for (const [real, snapshot] of snapshots) expected.set(real, snapshot.bytes);
  for (const { path: real, change } of delta.changes) {
    if (change.kind === 'add') {
      expected.set(real, Buffer.from(change.content, 'utf8'));
    } else if (change.kind === 'delete') {
      expected.set(real, null);
    } else if (change.movePath === null) {
      expected.set(real, Buffer.from(change.newContent, 'utf8'));
    } else {
      expected.set(real, null);
      expected.set(change.movePath, Buffer.from(change.newContent, 'utf8'));
    }
  }
  return expected;
}

/**
 * Best-effort transaction rollback for the connector's stronger contract around raw Codex.
 *
 * Only a path still equal to the state recorded in the runtime delta is rewritten. If another
 * process changed it concurrently, leave that user's newer data alone and report rollback as
 * incomplete instead of "restoring" over an identity we can no longer prove belongs to us.
 */
async function rollbackFailedPatch(
  snapshots: Map<string, PatchRollbackSnapshot>,
  delta: AppliedPatchDelta,
  projectFs: ProjectFs
): Promise<{ complete: boolean; note: string }> {
  const expected = expectedPatchStates(snapshots, delta);
  const problems: string[] = [];

  for (const [real, snapshot] of snapshots) {
    let current: Buffer | null;
    try {
      current = await readOptionalPatchBytes(real, projectFs);
    } catch {
      problems.push(`${snapshot.virtual}: could not inspect current state`);
      continue;
    }
    if (samePatchState(current, snapshot.bytes)) continue;
    const patchState = expected.get(real) ?? null;
    if (!samePatchState(current, patchState)) {
      problems.push(`${snapshot.virtual}: changed outside the recorded patch state`);
      continue;
    }
    try {
      if (projectFs !== localFs) {
        if (snapshot.bytes === null) await projectFs.remove(real, { recursive: false, force: true });
        else await projectFs.writeFile(real, snapshot.bytes);
      } else if (snapshot.bytes === null) await fs.rm(real, { force: true });
      else await fs.writeFile(real, snapshot.bytes);
    } catch {
      problems.push(`${snapshot.virtual}: restore failed`);
    }
  }

  // Prove the final state rather than assuming successful write/remove calls meant restoration.
  for (const [real, snapshot] of snapshots) {
    try {
      if (!samePatchState(await readOptionalPatchBytes(real, projectFs), snapshot.bytes)) {
        if (!problems.some((problem) => problem.startsWith(`${snapshot.virtual}:`))) {
          problems.push(`${snapshot.virtual}: restore verification failed`);
        }
      }
    } catch {
      if (!problems.some((problem) => problem.startsWith(`${snapshot.virtual}:`))) {
        problems.push(`${snapshot.virtual}: restore verification failed`);
      }
    }
  }

  if (problems.length === 0) {
    delta.changes.splice(0);
    delta.exact = true;
    return { complete: true, note: 'All file changes from this failed patch were rolled back.' };
  }
  delta.exact = false;
  return { complete: false, note: `WARNING: failed patch rollback was incomplete: ${problems.join('; ')}` };
}

/** Shared execution path for the standalone tool and exec_command's upstream apply_patch intercept. */
async function runParsedPatch(
  args: { patch: string; hunks: Hunk[]; workdir: string | null; environmentId: string | null },
  roots: readonly Root[],
  base: { real: string; virtual: string },
  caps?: Capabilities
): Promise<ParsedPatchRun> {
  if (caps !== undefined) {
    // Product permission gates around the otherwise ported Codex patch runtime. exec_command's
    // interception deliberately omits this extra gate because command execution already grants
    // shell-equivalent mutation ability, matching Codex's shell-tool interception path.
    const denial = patchCapabilityDenial(args.hunks, caps);
    if (denial !== null) return { result: fail(denial), content: null, exitCode: null };
  }

  // `invocation.rs` turns `cd foo && apply_patch ...` into `args.workdir = "foo"`. Resolve that
  // once against the selected exec environment, then clear it before handing the already-effective
  // cwd to the verifier/runtime. The patch text itself never contains this shell-level workdir.
  let effectiveBase = base;
  let effectiveArgs = args;
  if (args.workdir !== null) {
    try {
      // Preserve the shell gate from `cd dir && apply_patch`: interception must not execute a
      // patch that the submitted shell command would never have reached. The cwd must already
      // exist and be a directory; patch-created parents apply only to paths *inside* it.
      const workdir = await resolveIn(roots, args.workdir, { base: base.virtual, remote: true });
      effectiveBase = workdir;
      const isDirectory = workdir.root.remote
        ? (await fsForRoot(workdir.root).getMetadata(workdir.real)).isDirectory
        : (await fs.stat(workdir.real)).isDirectory();
      if (!isDirectory) {
        return { result: fail('apply_patch workdir must be an existing folder'), content: null, exitCode: null };
      }
    } catch (error) {
      return { result: fail(friendlyError(error)), content: null, exitCode: null };
    }
    effectiveArgs = { ...args, workdir: null };
  }

  // Every path the patch names is resolved through the connector environment up front, and the
  // synchronous resolver handed into the Codex port reads that table back.
  let resolution: PatchResolution;
  try {
    resolution = await resolvePatchPaths(roots, effectiveBase.virtual, effectiveArgs.hunks);
  } catch (error) {
    return { result: fail(friendlyError(error)), content: null, exitCode: null };
  }
  if (caps !== undefined) {
    try {
      const denial = await patchEffectCapabilityDenial(effectiveArgs.hunks, caps, resolution.resolve, resolution.fs);
      if (denial !== null) return { result: fail(denial), content: null, exitCode: null };
    } catch (error) {
      return { result: fail(friendlyError(error)), content: null, exitCode: null };
    }
  }
  // Upstream's default update mode splits on LF only: lines outside a hunk keep their CR while
  // the hunk's context and new lines lose it, so one edit leaves a CRLF file with mixed endings
  // (and a context-only move under Move alone would rewrite bytes). Keep each file's own endings.
  const patchUpdateMode = 'preserve_line_endings';

  try {
    await verifyApplyPatchArgs(
      effectiveArgs,
      effectiveBase.real,
      patchUpdateMode,
      resolution.resolve,
      resolution.fs
    );
  } catch (error) {
    return {
      result: fail(`apply_patch verification failed: ${safePatchOutput(applyPatchErrorText(error, caps?.read === true), resolution)}`),
      content: null,
      exitCode: null
    };
  }

  let rollbackSnapshots: Map<string, PatchRollbackSnapshot> | null = null;
  if (caps !== undefined) {
    try {
      rollbackSnapshots = await capturePatchRollbackSnapshots(resolution);
    } catch (error) {
      return { result: fail(friendlyError(error)), content: null, exitCode: null };
    }
  }

  await checkpointBeforePatch([...resolution.virtualPaths.keys()]);
  // Project memory is written by the patch runtime like any file, then held to its own rules
  // (size, NUL, secrets) by the one owner of those rules. Keep what was there to put it back.
  const memoryBefore = new Map<string, string | null>();
  for (const [real, virtual] of resolution.virtualPaths) {
    if (virtual === PROJECT_MEMORY_VIRTUAL_PATH) memoryBefore.set(real, await fs.readFile(real, 'utf8').catch(() => null));
  }
  const execution = await executeApplyPatch({
    patch: effectiveArgs.patch,
    cwd: effectiveBase.real,
    updateFileMode: patchUpdateMode,
    resolvePath: resolution.resolve,
    fs: resolution.fs
  });
  let rollbackNote = '';
  if (execution.exitCode !== 0 && rollbackSnapshots !== null) {
    const rollback = await rollbackFailedPatch(rollbackSnapshots, execution.delta, resolution.fs);
    rollbackNote = rollback.note;
  }
  const stdout = safePatchOutput(execution.stdout, resolution);
  const stderr = safePatchOutput(`${execution.stderr}${rollbackNote ? `${execution.stderr.endsWith('\n') || execution.stderr === '' ? '' : '\n'}${rollbackNote}\n` : ''}`, resolution);
  const aggregatedOutput = `${stdout}${stderr}`;
  const content = formatExecOutputForModel(
    {
      exitCode: execution.exitCode,
      stdout: newStreamOutput(stdout),
      stderr: newStreamOutput(stderr),
      aggregatedOutput: newStreamOutput(aggregatedOutput),
      durationMs: execution.durationMs,
      timedOut: false
    },
    DEFAULT_TRUNCATION_POLICY
  );

  const recordedChanges = patchFileChanges(execution.delta, resolution.virtualPaths);
  noteChanges(recordedChanges.map(entry => entry.change), execution.exitCode === 0 && execution.delta.exact
    ? recordedChanges.map(({ before, after }) => ({ before, after })) : undefined);
  logInfo(`tool apply_patch (${execution.delta.changes.length} file(s), exit ${execution.exitCode})`);
  const memoryNotes: string[] = [];
  for (const [real, previous] of memoryBefore) {
    try {
      if ((await sanitizeProjectMemoryFile(real, previous)).redacted) memoryNotes.push(`Secrets were redacted from ${PROJECT_MEMORY_VIRTUAL_PATH}.`);
    } catch (error) {
      const message = `${friendlyError(error)} ${PROJECT_MEMORY_VIRTUAL_PATH} was put back${resolution.virtualPaths.size > 1 ? '; the other files in this patch were applied' : ''}.`;
      return { result: fail(`${content}\n${message}`), content: null, exitCode: execution.exitCode };
    }
  }
  const finalContent = memoryNotes.length ? `${content}\n${memoryNotes.join('\n')}` : content;
  return {
    result: execution.exitCode === 0 ? ok(finalContent) : fail(finalContent),
    content: finalContent,
    exitCode: execution.exitCode
  };
}

/** Product permission gates around the otherwise ported Codex patch runtime. */
function patchCapabilityDenial(hunks: readonly Hunk[], caps: Capabilities): string | null {
  for (const hunk of hunks) {
    if (hunk.kind === 'add_file') {
      if (!caps.create) return 'TOOL_DISABLED: this patch adds a file but Create files and folders is disabled.';
      continue;
    }
    if (hunk.kind === 'delete_file') {
      if (!caps.deleteFile) return 'TOOL_DISABLED: this patch deletes a file but Delete files is disabled.';
      continue;
    }

    // Current Codex rejects an entirely empty Update hunk, including a move-only one. A rename
    // can still be expressed with a context-only chunk (` old` == `new`), so distinguish that
    // no-op content check from a real rewrite and preserve this app's separate Move permission.
    const contentChange =
      hunk.movePath === null ||
      hunk.chunks.some(
        (chunk) =>
          chunk.oldLines.length !== chunk.newLines.length ||
          chunk.oldLines.some((line, index) => line !== chunk.newLines[index])
      );
    if (contentChange && !caps.edit) {
      return 'TOOL_DISABLED: this patch updates a file but Edit files is disabled.';
    }
    if (hunk.movePath !== null && !caps.move) {
      return 'TOOL_DISABLED: this patch moves a file but Move / rename is disabled.';
    }
  }
  return null;
}

/**
 * Permission checks whose answer depends on the filesystem effect rather than patch syntax.
 *
 * Codex intentionally lets `Add File` replace an existing regular file and lets a move replace
 * an occupied destination. Those are useful patch semantics, but in this product they are edits
 * to existing data, not "create" or pure "move" effects. Require Edit in addition to the syntax
 * permission before handing such a patch to the runtime.
 */
async function patchEffectCapabilityDenial(
  hunks: readonly Hunk[],
  caps: Capabilities,
  resolve: PatchPathResolver,
  projectFs: ProjectFs
): Promise<string | null> {
  const exists = async (target: string): Promise<boolean> => {
    try {
      // A server folder never resolves a dangling link, so following links there loses nothing.
      if (projectFs === localFs) await fs.lstat(target);
      else await projectFs.getMetadata(target);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  };
  const samePath = (left: string, right: string): boolean =>
    projectFs === localFs && process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;

  for (const hunk of hunks) {
    if (hunk.kind === 'add_file') {
      if (!caps.edit && (await exists(resolve(hunk.path, '')))) {
        return 'TOOL_DISABLED: this patch replaces an existing file but Edit files is disabled.';
      }
      continue;
    }
    if (hunk.kind !== 'update_file' || hunk.movePath === null || caps.edit) continue;
    const source = resolve(hunk.path, '');
    const destination = resolve(hunk.movePath, '');
    if (!samePath(source, destination) && (await exists(destination))) {
      return 'TOOL_DISABLED: this patch replaces an existing move destination but Edit files is disabled.';
    }
  }
  return null;
}

interface PatchResolution {
  resolve: PatchPathResolver;
  /** Real path -> safe virtual path, used only for recorder change evidence. */
  virtualPaths: Map<string, string>;
  /** Exact model-visible/real spellings that must never be echoed back as native paths. */
  displayRewrites: Map<string, string>;
  /** Where every path of the patch lives: this computer, or the one server folder (#1469). */
  fs: ProjectFs;
}

function safePatchOutput(text: string, resolution: PatchResolution): string {
  let safe = text;
  const rewrites = [...resolution.displayRewrites].sort(([a], [b]) => b.length - a.length);
  for (const [from, to] of rewrites) {
    if (from === '' || from === to || !safe.includes(from)) continue;
    safe = safe.split(from).join(to);
  }
  return safe;
}

/**
 * Resolves every spelling before the Codex verifier/runtime sees it.
 *
 * Codex normally does `cwd.join(path)`. This connector must retain its approved-root boundary,
 * so the synchronous resolver handed into the port reads a table that was produced by the same
 * sandbox path resolver every other filesystem tool uses.
 */
async function resolvePatchPaths(
  roots: readonly Root[],
  baseVirtual: string,
  hunks: readonly Hunk[]
): Promise<PatchResolution> {
  const realBySpelling = new Map<string, string>();
  const virtualPaths = new Map<string, string>();
  const displayRewrites = new Map<string, string>();
  // The Codex verifier/runtime is sequential: a later hunk may legally read a path an earlier
  // Add/Move created, or may deliberately fail because an earlier Delete/Move removed it. Path
  // resolution has to model that same presence state instead of consulting only pre-patch disk.
  const pendingPresence = new Map<string, boolean>();
  const pathKey = (real: string): string => (process.platform === 'win32' ? real.toLowerCase() : real);
  const touchedRoots = new Map<string, Root>();

  const add = async (spelledPath: string, requireExisting: boolean): Promise<string> => {
    // First resolve the sandbox identity without requiring the leaf to exist. This gives later
    // hunks a stable real key even when the path exists only in the patch's simulated state.
    let resolved = await resolveIn(roots, spelledPath, { base: baseVirtual, allowMissing: true, remote: true });
    const state = pendingPresence.get(pathKey(resolved.real));
    // An untouched initial Update/Delete keeps the old strict Not-found behaviour. Once an
    // earlier hunk has established presence/absence, the verifier owns the sequential verdict.
    if (requireExisting && state === undefined) {
      try {
        await fsForRoot(resolved.root).getMetadata(resolved.real);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          throw new SandboxError(`Not found: ${resolved.virtual}`);
        }
        resolved = await resolveIn(roots, spelledPath, { base: baseVirtual, allowMissing: false, remote: true });
      }
    }
    touchedRoots.set(resolved.root.name, resolved.root);
    realBySpelling.set(spelledPath, resolved.real);
    virtualPaths.set(resolved.real, resolved.virtual);
    displayRewrites.set(resolved.real, resolved.virtual);
    if (isNativeWindowsPath(spelledPath)) displayRewrites.set(spelledPath, resolved.virtual);
    return resolved.real;
  };

  for (const hunk of hunks) {
    if (hunk.kind === 'add_file') {
      const target = await add(hunk.path, false);
      pendingPresence.set(pathKey(target), true);
      continue;
    }
    if (hunk.kind === 'delete_file') {
      const target = await add(hunk.path, true);
      pendingPresence.set(pathKey(target), false);
      continue;
    }

    const source = await add(hunk.path, true);
    if (hunk.movePath === null) {
      pendingPresence.set(pathKey(source), true);
      continue;
    }
    const destination = await add(hunk.movePath, false);
    pendingPresence.set(pathKey(source), false);
    pendingPresence.set(pathKey(destination), true);
  }

  // One patch is applied through one file system. A server folder's files are reached over its
  // own SFTP session, so a patch there stays inside that folder; mixing it with any other folder
  // would need two file systems and two rollbacks that could not succeed or fail together.
  const remote = [...touchedRoots.values()].find(root => root.remote);
  if (remote && touchedRoots.size > 1) {
    throw new SandboxError(
      `This patch changes files in /${remote.name}, a folder on a server, and in another folder. A patch can change files in one server folder at a time; split it into one patch per folder.`
    );
  }

  const resolve: PatchPathResolver = (spelledPath) => {
    const resolved = realBySpelling.get(spelledPath);
    if (resolved === undefined) {
      throw new SandboxError(`Patch path was not validated before use: ${spelledPath}`);
    }
    return resolved;
  };
  return { resolve, virtualPaths, displayRewrites, fs: remote ? fsForRoot(remote) : localFs };
}

function patchFileChanges(delta: AppliedPatchDelta, virtualPaths: ReadonlyMap<string, string>): Array<{ change: FileChange; before: string; after: string }> {
  return delta.changes.map(({ path, change }) => {
    let realPath = path;
    let before: string;
    let after: string;
    if (change.kind === 'add') {
      before = change.overwrittenContent ?? '';
      after = change.content;
    } else if (change.kind === 'delete') {
      before = change.content;
      after = '';
    } else {
      realPath = change.movePath ?? path;
      before = change.oldContent;
      after = change.newContent;
    }
    const counts = lineDelta(before, after);
    return {
      change: {
        path: virtualPaths.get(realPath) ?? '[unresolved patch path]',
        added: counts.added,
        removed: counts.removed,
        approximate: counts.approximate || !delta.exact
      },
      before,
      after
    };
  });
}

// ---------------------------------------------------------------------------
// read helpers
// ---------------------------------------------------------------------------

function hasGlob(path: string): boolean {
  return path.includes('*') || path.includes('?');
}

/**
 * Expands a glob to real virtual paths, bounded twice over.
 *
 * Bounded on the walk (`GLOB_SCAN_LIMIT`) so a pattern rooted at a huge tree cannot spend
 * minutes, and bounded on the result (`MAX_GLOB_MATCHES`) so a pattern cannot quietly turn
 * one call into a bulk read of a repository. Both bounds are reported rather than silently
 * applied — a truncated expansion the model does not know about is worse than no expansion.
 */
async function expandGlob(
  roots: Parameters<typeof resolvePath>[0],
  pattern: string
): Promise<{ matches: string[]; truncated: 'matches' | 'scan' | null }> {
  const normalised = process.platform === 'win32' ? pattern.replace(/\\/g, '/') : pattern;
  const segments = normalised.split('/');
  const baseSegments: string[] = [];
  for (const segment of segments) {
    if (hasGlob(segment)) break;
    baseSegments.push(segment);
  }
  // A leading wildcard is workspace-relative. Substituting `/` here silently changed
  // `*.ts` into an absolute virtual-root lookup and made every learned workspace useless.
  const base = baseSegments.join('/') || (normalised.startsWith('/') ? '/' : '');
  const rest = segments.slice(baseSegments.length).join('/');
  if (!rest) return { matches: [normalised], truncated: null };

  const resolved = await resolveIn(roots, base, { access: 'read', remote: true });
  const projectFs = fsForRoot(resolved.root);
  const info = await statInfo(resolved.real, resolved.virtual, { scanContent: false, fs: projectFs });
  if (info.type !== 'directory') throw new SandboxError(`${resolved.virtual} is not a folder, so it cannot be globbed`);

  // `**` walks with Codex's bounded breadth-first walk; a single-level pattern needs one
  // directory read and nothing more.
  const matcher = globToRegExp(rest, false);
  const prefixLength = resolved.virtual.length + 1;
  let candidates: string[];
  let scanTruncated = false;
  if (rest.includes('**')) {
    let seenMatches = 0;
    const walked = await walkFiles(resolved.real, resolved.virtual, {
      maxEntries: GLOB_SCAN_LIMIT,
      exclude: DEFAULT_EXCLUDES,
      fs: projectFs,
      shouldStop: (virtualFile) => matcher.test(virtualFile.slice(prefixLength)) && ++seenMatches > MAX_GLOB_MATCHES
    });
    candidates = walked.files;
    scanTruncated = walked.truncated;
  } else {
    const listed = await listDirectoryLevel(resolved.real, resolved.virtual, GLOB_SCAN_LIMIT, false, projectFs);
    candidates = listed.entries.filter((entry) => entry.type === 'file').map((entry) => entry.virtualPath);
    scanTruncated = listed.truncated;
  }

  const matches: string[] = [];
  for (const candidate of candidates) {
    if (!matcher.test(candidate.slice(prefixLength))) continue;
    // Truncation means there is an actual omitted match, not merely that the result landed
    // exactly on the cap. Returning `matches` as soon as the 20th item was added made a folder
    // with exactly 20 matches claim "more than 20 matches" and sent the model narrowing a query
    // that had already been answered completely.
    if (matches.length >= MAX_GLOB_MATCHES) return { matches, truncated: 'matches' };
    matches.push(candidate);
  }
  return { matches, truncated: scanTruncated ? 'scan' : null };
}

interface ReadOneOptions {
  roots: Parameters<typeof resolvePath>[0];
  canRead: boolean;
  canBrowse: boolean;
  startLine?: number;
  endLine?: number;
  maxBytes: number;
  imageBytes: number;
  mode?: 'full' | 'outline';
  deferLearn?: boolean;
  collectLedgerMeta?: boolean;
  collectRangedLedgerMeta?: boolean;
  useOutlineArtifactCache?: boolean;
}

interface ReadOneLedgerMeta {
  realPath: string;
  virtualPath: string;
  sha256: string;
  size: number;
  totalLines: number | null;
  startLine: number;
  endLine: number;
  rawTextIfSmall?: string;
}

interface ReadTarget {
  path: string;
  /** A range the caller attached to this one path, or null for the call-wide range. */
  range: { start: number; end: number | undefined } | null;
}

/**
 * Reads a `path:12-40` or `path:12` suffix off one requested path.
 *
 * It is the spelling a model reaches for when it wants several ranges of one file in one
 * call, and the sandbox used to refuse it as a colon in a path — five calls across the 50 most
 * recent recorded sessions, each carrying three or four ranges of the same file. Only a suffix
 * after the last separator counts, so a `C:\\...` drive letter is never read as a range, and
 * a range that runs backwards is left on the path for the sandbox to refuse as before.
 */
function splitLineRange(requested: string): { path: string; range: ReadTarget['range'] } {
  const match = /^(.*[^\\/:]):(\d{1,9})(?:-(\d{1,9})?)?$/.exec(requested);
  if (!match) return { path: requested, range: null };
  const start = Number(match[2]);
  const end = match[3] === undefined || match[3] === '' ? undefined : Number(match[3]);
  if (start < 1 || (end !== undefined && end < start)) return { path: requested, range: null };
  return { path: match[1]!, range: { start, end } };
}

/** How many entries a not-found error lists from the nearest folder that does exist. */
const MISSING_PATH_LISTING = 40;

/**
 * For a path that does not exist, the nearest folder above it that does, listed.
 *
 * "Not found" alone sends the model into a listing call it could have been spared: in the 50
 * most recent recorded sessions the single most repeated read failure was a repository file
 * guessed one folder too high, followed by a read of the folder to see what was there. Listing
 * the nearest existing ancestor answers that follow-up in the same reply. It walks up through
 * the sandbox one level at a time and says nothing unless a folder resolved.
 */
async function nearestFolderListing(roots: Root[], requested: string, err: unknown): Promise<string> {
  if (!(err instanceof SandboxError) || !err.message.startsWith('Not found:')) return '';
  const meant = await pathUnderNamedRoot(roots, requested);
  if (meant) return `\nDid you mean ${meant}? It exists under the approved root of that name.`;
  let candidate = requested;
  for (let depth = 0; depth < 8; depth++) {
    const parent = candidate.replace(/[\\/]+[^\\/]+[\\/]*$/, '');
    if (parent === candidate || parent === '' || /^[A-Za-z]:$/.test(parent)) return '';
    candidate = parent;
    let resolved;
    try {
      resolved = await resolveIn(roots, candidate, { access: 'read', remote: true });
    } catch (error) {
      if (error instanceof SandboxError && error.message.startsWith('Not found:')) continue;
      return '';
    }
    try {
      const { entries, truncated } = await listDirectoryLevel(resolved.real, resolved.virtual, MISSING_PATH_LISTING, false, fsForRoot(resolved.root));
      const names = entries.map((entry) => `${entry.type === 'directory' ? 'd' : 'f'} ${entry.name}`);
      const more = truncated ? `, …` : '';
      return `\nThe nearest existing folder is ${resolved.virtual}${
        entries.length === 0 ? ', and it is empty.' : `; it contains: ${names.join(', ')}${more}`
      }`;
    } catch {
      return '';
    }
  }
  return '';
}

/**
 * A missing path that names another approved root further down, where the rest exists.
 *
 * Live 2026-10-12: with roots `/downloads` and `/voxelcraft`, a model read
 * `/downloads/.Dev-projects/voxelcraft/shared/adventure.ts`, the project's disk path under the
 * wrong root. The listing that followed showed the user's Downloads folder, unrelated to the
 * project, instead of the file it was after.
 */
async function pathUnderNamedRoot(roots: Root[], requested: string): Promise<string | null> {
  const segments = requested.split(/[\\/]+/).filter(Boolean);
  for (let index = 1; index < segments.length - 1; index++) {
    const root = roots.find(entry => entry.name.toLowerCase() === segments[index]!.toLowerCase());
    if (!root) continue;
    const candidate = `/${[root.name, ...segments.slice(index + 1)].join('/')}`;
    try {
      return (await resolveIn(roots, candidate, { access: 'read', remote: true })).virtual;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * One path, one section of output, and the byte cost of producing it.
 *
 * The three result shapes are decided here rather than by an action argument, because from
 * the caller's side they are one question — what is at this path — and asking a model to
 * pick the right verb for a path it has not looked at yet is how `read_file` on a directory
 * became a routine error.
 */
async function readOne(
  requested: string,
  options: ReadOneOptions
): Promise<{
  text: string;
  bytes: number;
  image?: { data: string; mimeType: string };
  contextFile?: string;
  readLedgerMeta?: ReadOneLedgerMeta;
  learned?: Awaited<ReturnType<typeof resolveIn>>;
}> {
  // The virtual root itself: a model that has not looked yet naturally starts at "/", and "Path
  // is empty" left it guessing the names. The shared folders are what "/" contains.
  if (typeof requested === 'string' && (process.platform === 'win32' ? /^[/\\]+$/ : /^\/+$/).test(requested.trim())) {
    if (!options.canBrowse) {
      return { text: `--- / ---\nTOOL_DISABLED: listing folders needs the Browse folders permission.`, bytes: 0 };
    }
    const text = options.roots.length === 0
      ? '--- / — no folders are shared yet ---'
      : `--- / — ${options.roots.length} entr${options.roots.length === 1 ? 'y' : 'ies'}, one level ---\n${options.roots.map(root => `d ${root.name}`).join('\n')}`;
    return { text, bytes: Buffer.byteLength(text, 'utf8') };
  }
  const resolved = await resolveIn(options.roots, requested, { access: 'read', remote: true, learn: !options.deferLearn });
  // Match resolveIn: never learn synthetic roots (`/user-skills/...`, `/memory/MEMORY.md`) as a workspace.
  const learned = options.deferLearn && options.roots.includes(resolved.root) &&
      (isAbsoluteVirtualPath(requested) || isNativeWindowsPath(requested))
    ? { learned: resolved }
    : {};
  const projectFs = fsForRoot(resolved.root);
  const info = await statInfo(resolved.real, resolved.virtual, { scanContent: !options.canRead, fs: projectFs });

  if (info.type === 'directory') {
    if (!options.canBrowse) {
      return { text: `--- ${resolved.virtual} ---\nTOOL_DISABLED: listing folders needs the Browse folders permission.`, bytes: 0, ...learned };
    }
    const { entries, truncated } = await listDirectoryLevel(resolved.real, resolved.virtual, MAX_DIR_ENTRIES, true, projectFs);
    const prefixLength = resolved.virtual.length + 1;
    const body = entries
      .map((entry) => {
        const kind = entry.type === 'directory' ? 'd' : entry.type === 'file' ? 'f' : '?';
        const size = entry.bytes === null ? '' : `  ${formatBytes(entry.bytes)}`;
        return `${kind} ${entry.virtualPath.slice(prefixLength)}${size}`;
      })
      .join('\n');
    const note = truncated
      ? `\n(stopped at ${MAX_DIR_ENTRIES} entries — read a subfolder, or use a glob such as ${resolved.virtual}/**/*.ts)`
      : '';
    const text =
      entries.length === 0
        ? `--- ${resolved.virtual} — empty folder ---`
        : `--- ${resolved.virtual} — ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}, one level ---\n${body}${note}`;
    return { text, bytes: Buffer.byteLength(text, 'utf8'), ...learned };
  }

  if (info.type !== 'file') {
    const text = `--- ${resolved.virtual} ---\n${formatFileInfo(info)}\nNot a regular file, so there is nothing to read.`;
    return { text, bytes: Buffer.byteLength(text, 'utf8'), ...learned };
  }

  if (!options.canRead) {
    // Metadata without content is a real answer when the user granted exactly that, and it
    // is strictly better than refusing the path outright.
    const text = `--- ${resolved.virtual} ---\n${formatFileInfo(info)}\n(file contents need the Read files permission)`;
    return { text, bytes: Buffer.byteLength(text, 'utf8'), ...learned };
  }

  const extension = nodePath.extname(resolved.virtual).toLowerCase();
  if (IMAGE_EXTENSIONS.has(extension)) {
    // The same loader `view_image` uses, so an image opened through either tool is validated and
    // decoded identically. `view_image` still exists in its own right: it is Codex's tool, with
    // Codex's name, schema and errors, and this branch is only `read` continuing to answer "what
    // is at this path" for a path that happens to be a picture.
    // Text and image representations have separate aggregate bounds. An ordinary screenshot
    // must not fail solely because it is larger than the text budget. Still charge base64,
    // not just compressed file bytes, and refuse an exhausted image batch before decoding.
    if (options.imageBytes <= 0) throw new Error('Read image output cap reached; read remaining images in another call or use view_image.');
    const image = await viewImage(resolved.real, null, undefined, resolved.virtual, undefined, projectFs);
    logInfo(`tool read image ${resolved.virtual} (${formatBytes(image.bytes)})`);
    const text = `--- ${resolved.virtual} — ${formatBytes(image.bytes)} ${image.mimeType} ---`;
    if (image.base64.length > options.imageBytes) {
      throw new Error(
        `Read image output cap reached (${formatBytes(MAX_READ_IMAGE_BYTES)} base64 per call); read remaining images in another call or use view_image.`
      );
    }
    return {
      text,
      bytes: Buffer.byteLength(text, 'utf8'),
      image: { data: image.base64, mimeType: image.mimeType },
      ...learned
    };
  }

  if (info.binary) {
    // Never dumped as base64. A model that asked to read a .dll wanted to know what it is,
    // and several megabytes of base64 answers a question nobody asked at ruinous cost.
    const text =
      `--- ${resolved.virtual} ---\n${formatFileInfo(info)}\n` +
      'Binary file, so its bytes are not returned. Use exec_command if you need to inspect or convert it.';
    return { text, bytes: Buffer.byteLength(text, 'utf8'), ...learned };
  }

  const wantOutline = options.mode === 'outline' && options.startLine === undefined && options.endLine === undefined;
  const wantFullFileHash =
    !resolved.root.remote &&
    info.bytes <= 2 * 1024 * 1024 &&
    (options.collectLedgerMeta === true || (wantOutline && options.useOutlineArtifactCache === true));
  let result;
  try {
    result = await readTextFile(resolved.real, {
      startLine: options.startLine,
      endLine: options.endLine,
      maxBytes: wantOutline ? MAX_READ_BYTES : options.maxBytes,
      fs: projectFs,
      hashFullFile: wantFullFileHash
    });
  } catch (error) {
    if (!(error instanceof BinaryReadError)) throw error;
    info.binary = true;
    const text =
      `--- ${resolved.virtual} ---\n${formatFileInfo(info)}\n` +
      'Binary file, so its bytes are not returned. Use exec_command if you need to inspect or convert it.';
    return { text, bytes: Buffer.byteLength(text, 'utf8'), ...learned };
  }
  if (wantOutline) {
    const outlineMaxChars = Math.min(16_000, Math.max(512, options.maxBytes));
    const outlineSha =
      options.useOutlineArtifactCache === true && !resolved.root.remote && !result.truncated
        ? (result.fileSha256 ?? createHash('sha256').update(result.text, 'utf8').digest('hex'))
        : undefined;
    const outlineBody = extractStructuralOutline(result.text, resolved.virtual, outlineMaxChars, info.bytes, outlineSha);
    const totalLabel = result.totalLines === null ? '' : `${result.totalLines} lines, `;
    const truncNote = result.truncated ? `\n(file exceeded ${formatBytes(MAX_READ_BYTES)} outline scan cap; tail symbols omitted)` : '';
    const header = `--- ${resolved.virtual} — outline (${totalLabel}${formatBytes(info.bytes)}, modified ${info.modified}) ---`;
    const text = `${header}\n${outlineBody}${truncNote}`;
    noteDetail('outline');
    return { text, bytes: Buffer.byteLength(text, 'utf8'), ...learned };
  }
  if (result.lastLine >= result.firstLine) noteDetail(`lines ${result.firstLine}–${result.lastLine}`);
  /*
   * How long is this file?
   *
   * That is the question the header's line count exists to answer, and it used to go unanswered
   * on exactly the reads that needed it: a range read stopped at `end_line`, so `totalLines` was
   * null and the header said `lines 600-750` with no denominator. The caller could see what it
   * had and not what it was a part of — which is how "600-750" gets mistaken for a whole file,
   * and how a follow-up read gets aimed at a line that does not exist.
   *
   * `info.lines` is no help here: `readOne` calls `statInfo` with `scanContent: !canRead`, so in
   * the ordinary read path the content scan is skipped and `info.lines` is null. The total now
   * comes from the read itself, which counts on past the range (see `MAX_LINE_COUNT_BYTES`).
   *
   * So a total is missing in one case only — a range inside a file too big to be worth counting —
   * and the header then states the range plainly rather than inventing a denominator.
   */
  const numbered = boundedNumberedRead(
    result.text,
    result.firstLine,
    result.lastLine >= result.firstLine,
    options.maxBytes
  );
  const visibleLastLine = numbered.lastLine;
  const range =
    visibleLastLine < result.firstLine
      ? result.totalLines === null
        ? 'no lines in that range'
        : `no lines in that range; the file has ${result.totalLines}`
      : result.totalLines === null
        ? `lines ${result.firstLine}-${visibleLastLine}`
        : `lines ${result.firstLine}-${visibleLastLine} of ${result.totalLines}`;
  const note = result.truncated || numbered.truncated
    ? `\n(output cap reached; continue from line ${visibleLastLine + 1} or raise max_bytes up to ${MAX_READ_BYTES})`
    : result.hasMore
      ? `\n(more lines follow — continue from line ${visibleLastLine + 1})`
      : '';
  const header = `--- ${resolved.virtual} — ${range}, ${formatBytes(info.bytes)}, modified ${info.modified} ---`;
  const text = `${header}${numbered.text === '' && visibleLastLine < result.firstLine ? '' : `\n${numbered.text}`}${note}`;
  let readLedgerMeta: ReadOneLedgerMeta | undefined;
  const isFullFile =
    !note &&
    result.firstLine === 1 &&
    result.totalLines !== null &&
    result.totalLines === visibleLastLine;
  const eligibleFullLedger =
    options.collectLedgerMeta === true &&
    !resolved.root.remote &&
    isFullFile &&
    visibleLastLine >= result.firstLine &&
    info.bytes <= 2 * 1024 * 1024;
  const eligibleRangedLedger =
    !eligibleFullLedger &&
    options.collectLedgerMeta === true &&
    options.collectRangedLedgerMeta === true &&
    !resolved.root.remote &&
    visibleLastLine >= result.firstLine &&
    info.bytes <= 2 * 1024 * 1024;
  if (eligibleFullLedger) {
    const sha256 = result.fileSha256 ?? createHash('sha256').update(result.text, 'utf8').digest('hex');
    readLedgerMeta = {
      realPath: resolved.real,
      virtualPath: resolved.virtual,
      sha256,
      size: info.bytes,
      totalLines: result.totalLines,
      startLine: result.firstLine,
      endLine: visibleLastLine,
      ...(result.text.length <= 128 * 1024 ? { rawTextIfSmall: result.text } : {})
    };
  } else if (eligibleRangedLedger && result.fileSha256) {
    // Exact raw-byte SHA-256 computed in the SAME streamed pass by readTextFile (zero extra disk read!).
    readLedgerMeta = {
      realPath: resolved.real,
      virtualPath: resolved.virtual,
      sha256: result.fileSha256,
      size: info.bytes,
      totalLines: result.totalLines,
      startLine: result.firstLine,
      endLine: visibleLastLine
    };
  }
  return {
    text,
    ...(!resolved.root.remote && /\.(?:log|out|err)$/i.test(resolved.virtual) && !note && result.firstLine === 1 &&
      result.totalLines !== null && result.totalLines === visibleLastLine
      ? { contextFile: resolved.real } : {}),
    ...(readLedgerMeta ? { readLedgerMeta } : {}),
    // Charge the aggregate call budget for what is actually serialized, including headers and
    // line-number prefixes. Counting only raw file bytes let thousands of short lines amplify a
    // nominal 512 KiB cap into a multi-megabyte MCP response.
    bytes: Buffer.byteLength(text, 'utf8'),
    ...learned
  };
}

/**
 * Adds the model-visible line-number prefix without letting that metadata amplify a bounded
 * file slice into an unbounded MCP result. `readTextFile` caps raw decoded bytes; a file made of
 * hundreds of thousands of empty/tiny lines can add several extra megabytes of decimal prefixes
 * afterwards. Spend the same budget on the numbered representation too. A real empty logical
 * line is represented by `N\t`; `hasLine=false` is the only case that renders no row.
 */
function boundedNumberedRead(
  text: string,
  firstLine: number,
  hasLine: boolean,
  maxBytes: number
): { text: string; lastLine: number; truncated: boolean } {
  if (!hasLine) return { text: '', lastLine: firstLine - 1, truncated: false };
  const lines = text.split('\n');
  const kept: string[] = [];
  let bytes = 0;
  for (let index = 0; index < lines.length; index++) {
    const rendered = `${firstLine + index}\t${lines[index] ?? ''}`;
    const cost = Buffer.byteLength(rendered, 'utf8') + (kept.length === 0 ? 0 : 1);
    // Always return the first logical line. The backend already guaranteed that raw line fits
    // the requested budget; the small line-number prefix must not turn that into an empty-page
    // retry loop.
    if (kept.length > 0 && bytes + cost > maxBytes) break;
    kept.push(rendered);
    bytes += cost;
  }
  return {
    text: kept.join('\n'),
    lastLine: firstLine + kept.length - 1,
    truncated: kept.length < lines.length
  };
}

export type { ToolResult };
import { firstTaskRoot } from '../skill-access.js';
import { ensureGeminiUsageLoaded, reportedGeminiUsageLimits, reportedUsageLimits } from '../session/usage.js';
import { readProviderUsage } from '../provider-usage.js';
import { usageReport } from '../usage-tool.js';
