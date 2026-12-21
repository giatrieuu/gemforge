import { AsyncResource } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { CODE_MODE_WORKER_SOURCE } from './code-mode-worker.js';
import type { ToolContent, ToolResult } from './kernel.js';
import { validateImageBytes, MAX_VIEW_IMAGE_BYTES } from '../codex/view-image.js';
import { logWarn } from '../logger.js';

export const CODE_MODE_LIMITS = Object.freeze({
  codeChars: 64_000, cpuMs: 2_000, wallMs: 60_000, memoryBytes: 32 * 1024 * 1024,
  calls: 32, concurrentCalls: 8, argumentBytes: 1024 * 1024, resultBytes: 12 * 1024 * 1024,
  totalResultBytes: 32 * 1024 * 1024, outputBytes: 12 * 1024 * 1024, outputItems: 32,
  textBytes: 40_000, images: 4, activeRuns: 4
});
export const codeModeSchema = z.object({ code: z.string().min(1).max(CODE_MODE_LIMITS.codeChars)
  .describe('Raw JavaScript source with top-level await. Emit results with text(...) or image(...).') }).strict();
export type CodeModeTool = { name: string; description: string };

export type CodeModeStepStatus = 'admitted' | 'completed' | 'failed' | 'cancelled' | 'unknown_outcome';

export interface CodeModeStepRecord {
  seq: number;
  tool: string;
  argsHash: string;
  status: CodeModeStepStatus;
  startedAt: number;
  endedAt?: number;
  error?: string;
}

export interface CodeModeStepJournal {
  recordStepStart(step: CodeModeStepRecord): Promise<void> | void;
  recordStepEnd(step: CodeModeStepRecord): Promise<void> | void;
  getSteps?(): readonly CodeModeStepRecord[];
}

export type CodeModeOptions = {
  windowsDesktop?: boolean;
  surface?: import('./surfaces.js').SurfaceId;
  allowedTools?: ReadonlySet<string> | readonly string[];
  signal?: AbortSignal;
  /** Optional bounded wait (ms) for already-dispatched child calls to drain before exec returns. */
  drainPendingMs?: number;
  /** Propagate abort to cancelable in-flight child calls when exec stops early (e.g. read-only Gemini Prime exec). */
  abortChildrenOnStop?: boolean;
  onStepStart?: (step: CodeModeStepRecord) => Promise<void> | void;
  onStepEnd?: (step: CodeModeStepRecord) => Promise<void> | void;
  stepJournal?: CodeModeStepJournal;
};
const requireRuntime = createRequire(typeof __filename === 'string' ? __filename : import.meta.url);
const IDLE_TTL_MS = 60_000;
let activeRuns = 0;
let nextJobId = 1;
let idleWorker: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let idleCleanup: (() => void) | null = null;
let workerSpawnCount = 0;
let warmReuses = 0;

function clearIdleSlot(): Worker | null {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const w = idleWorker;
  idleWorker = null;
  const detach = idleCleanup;
  idleCleanup = null;
  detach?.();
  return w;
}

function parkIdleWorker(worker: Worker): boolean {
  if (idleWorker !== null) return false;
  const drop = () => {
    if (idleWorker !== worker) return;
    clearIdleSlot();
  };
  worker.on('error', drop);
  worker.on('exit', drop);
  idleCleanup = () => {
    worker.off('error', drop);
    worker.off('exit', drop);
  };
  idleWorker = worker;
  worker.unref();
  idleTimer = setTimeout(() => { void disposeCodeModePool(); }, IDLE_TTL_MS);
  idleTimer.unref();
  return true;
}

function acquireWorker(): Worker {
  const cached = clearIdleSlot();
  if (cached) {
    warmReuses++;
    cached.ref();
    return cached;
  }
  workerSpawnCount++;
  return new Worker(CODE_MODE_WORKER_SOURCE, {
    eval: true,
    workerData: {
      coreModule: requireRuntime.resolve('quickjs-emscripten-core'),
      wasmModule: requireRuntime.resolve('@jitl/quickjs-wasmfile-release-sync')
    },
    resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 }
  });
}

/** Terminate the single warm idle QuickJS worker thread (if any). Safe to call repeatedly. */
export async function disposeCodeModePool(): Promise<void> {
  const w = clearIdleSlot();
  if (w) {
    await w.terminate().catch(() => {});
  }
}

/** Read-only observability counters for the 1-slot warm QuickJS worker pool. */
export function getCodeModePoolStats(): { hasIdleWorker: boolean; workerSpawnCount: number; warmReuses: number } {
  return { hasIdleWorker: idleWorker !== null, workerSpawnCount, warmReuses };
}

/** Decode before emitting through the same image authority as view_image. Never fetch a URL. */
async function emittedImage(value: unknown): Promise<ToolContent> {
  let data: unknown, mime: unknown;
  if (typeof value === 'string' || (value && typeof value === 'object' && 'image_url' in value)) {
    const url = typeof value === 'string' ? value : (value as { image_url: unknown }).image_url;
    if (typeof url !== 'string') throw new Error('IMAGE_INVALID');
    const match = /^data:([^;,]+);base64,([A-Za-z0-9+/]*={0,2})$/.exec(url);
    if (!match) throw new Error('IMAGE_INVALID');
    [, mime, data] = match;
  } else if (value && typeof value === 'object' && 'type' in value && value.type === 'image') {
    ({ data, mimeType: mime } = value as { data?: unknown; mimeType?: unknown });
  }
  if (typeof data !== 'string' || typeof mime !== 'string' || data.length > Math.ceil(MAX_VIEW_IMAGE_BYTES / 3) * 4 ||
      data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new Error('IMAGE_INVALID');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data) throw new Error('IMAGE_INVALID');
  const actual = await validateImageBytes(bytes);
  if (mime !== actual && mime !== 'application/octet-stream') throw new Error('IMAGE_INVALID');
  return { type: 'image', data: bytes.toString('base64'), mimeType: actual };
}

const UNKNOWN_OUTCOME_RE =
  /\b(?:unknown_outcome|call_outcome_unknown|delivery_outcome_unknown|delivery_unknown|CODE_MODE_UNKNOWN_OUTCOME|ledger_ambiguous|transport_ambiguous|ambiguous_outcome|ECONNRESET|ECONNABORTED|EPIPE|ETIMEDOUT|socket hang up)\b/i;
const UNKNOWN_OUTCOME_VALUES = new Set([
  'unknown_outcome',
  'call_outcome_unknown',
  'delivery_outcome_unknown',
  'delivery_unknown'
]);

function canonicalizeArgs(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map(item => canonicalizeArgs(item, seen));
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    sorted[key] = canonicalizeArgs(record[key], seen);
  }
  return sorted;
}

function hashStepArgs(args: unknown): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(canonicalizeArgs(args ?? null)) ?? 'null';
  } catch {
    serialized = String(args);
  }
  return createHash('sha256').update(serialized, 'utf8').digest('hex');
}

function isSuspendingWaitCall(name: string, args: unknown): boolean {
  if (name !== 'agents') return false;
  if (!args || typeof args !== 'object') return false;
  const record = args as Record<string, unknown>;
  if (record.action === 'wait') return true;
  if (record.wait_mode === 'any' || record.wait_mode === 'all_terminal' || record.wait_mode === 'all_targets') {
    return true;
  }
  if (typeof record.wait_ms === 'number' && record.wait_ms > 0) {
    return true;
  }
  return false;
}

function extractRawResultText(result: ToolResult): string {
  return (result.content ?? [])
    .filter((part): part is Extract<ToolContent, { type: 'text' }> => part.type === 'text')
    .map(part => part.text)
    .join('\n')
    .trim();
}

function extractResultErrorText(result: ToolResult): string {
  const joined = extractRawResultText(result);
  return joined.length > 240 ? `${joined.slice(0, 237)}...` : joined;
}

function isUnknownOutcomeResult(result: ToolResult): boolean {
  const sc = result.structuredContent;
  if (sc && typeof sc === 'object') {
    const rec = sc as Record<string, unknown>;
    if (
      rec.unknownOutcome === true ||
      (typeof rec.outcome === 'string' && UNKNOWN_OUTCOME_VALUES.has(rec.outcome.toLowerCase())) ||
      (typeof rec.status === 'string' && UNKNOWN_OUTCOME_VALUES.has(rec.status.toLowerCase())) ||
      (typeof rec.code === 'string' && (rec.code === 'UNKNOWN_OUTCOME' || UNKNOWN_OUTCOME_RE.test(rec.code)))
    ) {
      return true;
    }
  }
  if (result.isError) {
    // Check FULL untruncated text so late unknown-outcome tokens are never hidden past 240 chars.
    const rawText = extractRawResultText(result);
    if (UNKNOWN_OUTCOME_RE.test(rawText)) return true;
  }
  return false;
}

function isUnknownOutcomeError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    if (
      rec.unknownOutcome === true ||
      (typeof rec.outcome === 'string' && UNKNOWN_OUTCOME_VALUES.has(rec.outcome.toLowerCase())) ||
      (typeof rec.status === 'string' && UNKNOWN_OUTCOME_VALUES.has(rec.status.toLowerCase())) ||
      (typeof rec.code === 'string' && (rec.code === 'UNKNOWN_OUTCOME' || UNKNOWN_OUTCOME_RE.test(rec.code)))
    ) {
      return true;
    }
  }
  const message = err instanceof Error ? err.message : String(err ?? '');
  return UNKNOWN_OUTCOME_RE.test(message);
}

function isAbortError(err: unknown): boolean {
  if (err instanceof Error && (err.name === 'AbortError' || /\babort(?:ed)?\b/i.test(err.message))) return true;
  if (err && typeof err === 'object' && (err as { code?: unknown }).code === 'ABORT_ERR') return true;
  return false;
}

/** A fresh QuickJSRuntime + QuickJSContext per call inside a bounded 1-slot warm Worker pool.
 * Any error, limit, unsettled child call, or unclean dispose terminates the Worker immediately.
 * Accepted child operations retain their dispatcher lifetime after interpreter termination;
 * this owner never pretends a filesystem/process action rolled back. */
export async function runCodeMode(
  code: string, tools: CodeModeTool[], invoke: (name: string, args: unknown, childSignal?: AbortSignal) => Promise<ToolResult>,
  limits: { [Key in keyof typeof CODE_MODE_LIMITS]: number } = CODE_MODE_LIMITS,
  options: CodeModeOptions = {}
): Promise<ToolResult> {
  const errorResult = (reason: string): ToolResult => ({ content: [{ type: 'text', text: `CODE_MODE_${reason}` }], isError: true });
  if (options.signal?.aborted) return errorResult('ABORTED');
  if (!code.trim() || code.length > limits.codeChars) return errorResult('CODE_LIMIT');
  if (activeRuns >= limits.activeRuns) return errorResult('BUSY: too many code executions or unsettled nested calls.');
  // Yield/resume requires another durable lifecycle. Keep this endpoint one bounded call;
  // ordinary exec_command/write_stdin already own long-running process continuations.
  if (/^\s*\/\/ @exec:/m.test(code)) return errorResult('UNSUPPORTED_PRAGMA: use plain JavaScript; execution is bounded to one call.');
  activeRuns++;
  const jobId = nextJobId++;
  const pending = new Set<Promise<void>>();
  const emissions: Array<{ kind: 'text' | 'image'; json: string }> = [];
  const steps: CodeModeStepRecord[] = [];
  const dispatchedSeqs = new Set<number>();
  const settledSteps = new Set<number>();
  const stepStartPromises = new Map<number, Promise<void>>();
  const pendingStepEnds = new Set<Promise<void>>();
  let journalError: string | null = null;
  let worker: Worker | undefined, ended = false, calls = 0, resultBytes = 0, emittedBytes = 0;
  let textBytes = 0, images = 0, textTruncated = false;
  let cleanDispose = false, workerExited = false, mustTerminate = false, finalStatus: string | null = 'RUNTIME_ERROR';
  const cleanups: Array<() => void> = [];
  const allowedTools = options.allowedTools
    ? (options.allowedTools instanceof Set ? options.allowedTools : new Set(options.allowedTools))
    : null;
  const effectiveTools = allowedTools ? tools.filter(tool => allowedTools.has(tool.name)) : tools;
  const allowed = new Set(effectiveTools.map(tool => tool.name));
  const invokeBound = AsyncResource.bind(invoke);
  const childAbort = new AbortController();
  const drainPendingMs = typeof options.drainPendingMs === 'number' && Number.isFinite(options.drainPendingMs) && options.drainPendingMs > 0
    ? Math.min(5_000, Math.floor(options.drainPendingMs))
    : 0;

  const noteJournalFailure = (phase: 'start' | 'end', step: CodeModeStepRecord, err: unknown): void => {
    const msg = err instanceof Error ? err.message : String(err ?? 'journal_write_failed');
    if (!journalError) journalError = `${phase}:${step.seq}:${msg}`;
    logWarn(`code-mode: step journal ${phase} failed for seq=${step.seq} (${step.tool}): ${msg}`);
  };

  const recordStepStart = (step: CodeModeStepRecord): Promise<void> => {
    const snapshot: CodeModeStepRecord = { ...step };
    const work = (async () => {
      try {
        if (options.stepJournal) await options.stepJournal.recordStepStart(snapshot);
        if (options.onStepStart) await options.onStepStart(snapshot);
      } catch (err) {
        noteJournalFailure('start', snapshot, err);
        throw err;
      }
    })();
    stepStartPromises.set(step.seq, work);
    return work;
  };

  const recordStepEnd = (step: CodeModeStepRecord): Promise<void> => {
    if (settledSteps.has(step.seq)) return Promise.resolve();
    settledSteps.add(step.seq);
    const snapshot: CodeModeStepRecord = { ...step };
    const startPromise = stepStartPromises.get(step.seq);
    const work = (async () => {
      if (startPromise) {
        await startPromise.catch(() => undefined);
      }
      try {
        if (options.stepJournal) await options.stepJournal.recordStepEnd(snapshot);
        if (options.onStepEnd) await options.onStepEnd(snapshot);
      } catch (err) {
        noteJournalFailure('end', snapshot, err);
        throw err;
      }
    })();
    pendingStepEnds.add(work);
    void work.finally(() => pendingStepEnds.delete(work));
    return work;
  };

  try {
    const status = await new Promise<string | null>(resolve => {
      const finish = (reason: string | null, disposedCleanly = false) => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        cleanDispose = disposedCleanly;
        finalStatus = reason;
        if (reason !== null || !disposedCleanly || pending.size > 0) {
          mustTerminate = true;
          void worker?.terminate();
        }
        if ((reason === 'ABORTED' || (reason !== null && options.abortChildrenOnStop === true)) && !childAbort.signal.aborted) {
          childAbort.abort();
        }
        resolve(reason);
      };
      const timer = setTimeout(() => finish('TIME_LIMIT', false), limits.wallMs);
      const onAbort = () => {
        if (!childAbort.signal.aborted) childAbort.abort();
        finish('ABORTED', false);
      };
      if (options.signal) {
        if (options.signal.aborted) { finish('ABORTED', false); return; }
        options.signal.addEventListener('abort', onAbort, { once: true });
        cleanups.push(() => options.signal?.removeEventListener('abort', onAbort));
      }
      try {
        worker = acquireWorker();
      } catch { finish('RUNTIME_ERROR', false); return; }
      if (options.signal?.aborted) { finish('ABORTED', false); return; }
      const onError = () => { workerExited = true; finish('RUNTIME_ERROR', false); };
      const onExit = (exitCode: number) => {
        workerExited = true;
        if (!ended) finish(exitCode === 0 ? null : 'RUNTIME_ERROR', false);
      };
      const onMessage = (message: { type: string; jobId?: number; id?: number; json?: string; kind?: string; error?: string | null; cleanDispose?: boolean }) => {
        if (ended || message.jobId !== jobId) return;
        if (message.type === 'done') { finish(message.error ?? null, message.cleanDispose === true); return; }
        if (typeof message.json !== 'string') { finish('BRIDGE_ERROR', false); return; }
        const bytes = Buffer.byteLength(message.json);
        if (message.type === 'emit') {
          if ((message.kind !== 'text' && message.kind !== 'image') || emissions.length >= limits.outputItems ||
              bytes > limits.resultBytes || (emittedBytes += bytes) > limits.outputBytes) { finish('OUTPUT_LIMIT', false); return; }
          if (message.kind === 'text') {
            let value: unknown;
            try { value = JSON.parse(message.json); } catch { finish('OUTPUT_INVALID', false); return; }
            if (typeof value !== 'string') { finish('OUTPUT_INVALID', false); return; }
            const buffer = Buffer.from(value, 'utf8');
            if (buffer.length > limits.textBytes - textBytes) {
              // This value was explicitly emitted. Preserve the available prefix instead of
              // replacing a whole useful read with an opaque error; never expose intermediates.
              let end = Math.max(0, limits.textBytes - textBytes);
              while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
              if (end) emissions.push({ kind: 'text', json: JSON.stringify(buffer.subarray(0, end).toString('utf8')) });
              textTruncated = true;
              finish('OUTPUT_LIMIT', false); return;
            }
            textBytes += buffer.length;
          } else if (++images > limits.images) { finish('OUTPUT_LIMIT', false); return; }
          emissions.push({ kind: message.kind, json: message.json });
          return;
        }
        if (message.type !== 'call' || !Number.isSafeInteger(message.id) || calls >= limits.calls ||
            pending.size >= limits.concurrentCalls || bytes > limits.argumentBytes) { finish('CALL_LIMIT', false); return; }
        const id = message.id;
        let request: { name: string; args?: unknown };
        try { request = JSON.parse(message.json); } catch { finish('BRIDGE_ERROR', false); return; }
        if (!allowed.has(request.name)) { finish('UNKNOWN_TOOL', false); return; }
        // Invariant 1.6.2: Never hold a QuickJS VM open for explicit suspending waits.
        if (isSuspendingWaitCall(request.name, request.args)) { finish('SUSPEND_UNSUPPORTED', false); return; }
        // Admission is synchronous. No late worker message may start another action after finish.
        const seq = ++calls;
        const step: CodeModeStepRecord = {
          seq,
          tool: request.name,
          argsHash: hashStepArgs(request.args),
          status: 'admitted',
          startedAt: Date.now()
        };
        steps.push(step);
        const work = (async () => {
          try {
            await recordStepStart(step);
          } catch (err) {
            step.status = 'failed';
            step.endedAt = Date.now();
            step.error = err instanceof Error ? err.message : String(err);
            await recordStepEnd(step).catch(() => {});
            finish('JOURNAL_ERROR', false);
            return;
          }
          if (ended || options.signal?.aborted) {
            if (!settledSteps.has(step.seq)) {
              step.status = 'cancelled';
              step.endedAt = Date.now();
              step.error = finalStatus ? `CODE_MODE_${finalStatus}` : 'CODE_MODE_ABORTED';
              await recordStepEnd(step).catch(() => {});
            }
            return;
          }
          dispatchedSeqs.add(step.seq);
          let result: ToolResult;
          try {
            result = await invokeBound(request.name, request.args, childAbort.signal);
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err ?? 'tool_error');
            const unknown = isUnknownOutcomeError(err);
            const aborted = !unknown && (isAbortError(err) || options.signal?.aborted || childAbort.signal.aborted || finalStatus === 'ABORTED');
            if (!settledSteps.has(step.seq)) {
              // Tool was already dispatched: aborting cannot prove side effects were rolled back.
              step.status = (unknown || aborted) ? 'unknown_outcome' : 'failed';
              step.endedAt = Date.now();
              step.error = errMsg;
              await recordStepEnd(step).catch(() => undefined);
            }
            finish(unknown ? 'UNKNOWN_OUTCOME' : aborted ? 'ABORTED' : 'TOOL_ERROR', false);
            return;
          }
          if (isUnknownOutcomeResult(result)) {
            if (!settledSteps.has(step.seq)) {
              step.status = 'unknown_outcome';
              step.endedAt = Date.now();
              step.error = extractResultErrorText(result) || 'unknown_outcome';
              await recordStepEnd(step).catch(() => {});
            }
            if (!ended) finish('UNKNOWN_OUTCOME', false);
            return;
          }
          let json: string;
          try {
            json = JSON.stringify(result);
          } catch {
            if (!settledSteps.has(step.seq)) {
              step.status = 'unknown_outcome';
              step.endedAt = Date.now();
              step.error = 'RESULT_INVALID';
              await recordStepEnd(step).catch(() => {});
            }
            if (!ended) finish('RESULT_INVALID', false);
            return;
          }
          if (!settledSteps.has(step.seq)) {
            step.status = result.isError ? 'failed' : 'completed';
            step.endedAt = Date.now();
            if (result.isError) {
              step.error = extractResultErrorText(result) || 'tool_error';
            }
            try {
              await recordStepEnd(step);
            } catch {
              if (!ended) finish('JOURNAL_ERROR', false);
              return;
            }
          }
          if (ended) return;
          const resultByteLen = Buffer.byteLength(json);
          if (resultByteLen > limits.resultBytes || (resultBytes += resultByteLen) > limits.totalResultBytes) {
            finish('RESULT_LIMIT', false);
            return;
          }
          try {
            worker!.postMessage({ type: 'result', jobId, id, json });
          } catch {
            finish('RESULT_INVALID', false);
          }
        })();
        pending.add(work);
        void work.finally(() => pending.delete(work));
      };
      worker.on('error', onError);
      worker.on('exit', onExit);
      worker.on('message', onMessage);
      cleanups.push(() => {
        worker?.off('error', onError);
        worker?.off('exit', onExit);
        worker?.off('message', onMessage);
      });
      try {
        worker.postMessage({ type: 'exec', jobId, code, tools: effectiveTools, limits, windowsDesktop: options.windowsDesktop === true });
      } catch {
        finish('RUNTIME_ERROR', false);
      }
    });

    // Bounded drain for in-flight child calls before finalizing steps or returning so fast
    // read-only children (e.g. find/read) settle cleanly and do not leave pendingTools > 0.
    if (pending.size > 0 && drainPendingMs > 0) {
      let drainTimer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        Promise.allSettled([...pending]),
        new Promise<void>(resolve => {
          drainTimer = setTimeout(resolve, drainPendingMs);
          drainTimer.unref?.();
        })
      ]);
      if (drainTimer) clearTimeout(drainTimer);
    }

    // Finalize any steps still admitted when execution halted (timeout, abort, or unawaited call).
    const finalizedAt = Date.now();
    for (const step of steps) {
      if (step.status !== 'admitted') continue;
      const wasDispatched = dispatchedSeqs.has(step.seq);
      if (!wasDispatched) {
        step.status = 'cancelled';
        step.error = status ? `CODE_MODE_${status}` : 'CODE_MODE_ABORTED';
      } else {
        // NEVER mark an already-dispatched host tool as 'cancelled' even on ABORTED.
        step.status = 'unknown_outcome';
        step.error = status ? `CODE_MODE_${status}` : 'CODE_MODE_UNAWAITED_CALLS';
      }
      step.endedAt = finalizedAt;
      void recordStepEnd(step).catch(() => undefined);
    }
    if (pendingStepEnds.size > 0) {
      await Promise.allSettled([...pendingStepEnds]);
    }

    const shouldIncludeSteps = Boolean(
      options.stepJournal ||
      options.onStepStart ||
      options.onStepEnd ||
      status ||
      pending.size > 0 ||
      journalError ||
      steps.some(step => step.status !== 'completed')
    );
    const stepsStructured = shouldIncludeSteps
      ? {
          structuredContent: {
            steps: steps.map(step => ({ ...step })),
            ...(journalError ? { journalError } : {})
          }
        }
      : {};

    const content: ToolContent[] = [];
    for (const emission of emissions) {
      try {
        const value: unknown = JSON.parse(emission.json);
        if (emission.kind === 'text' && typeof value === 'string') content.push({ type: 'text', text: value });
        else if (emission.kind === 'image') content.push(await emittedImage(value));
        else throw new Error('OUTPUT_INVALID');
      } catch {
        mustTerminate = true;
        return {
          content: [...errorResult('OUTPUT_INVALID: image or text could not be validated.').content, ...content],
          isError: true,
          ...stepsStructured
        };
      }
    }
    // Status must survive head-only logs and bounded history previews, even after a full emission.
    const diagnostics: ToolContent[] = [];
    if (status) {
      const effects = calls
        ? `${calls} tool calls already dispatched; side effects were not rolled back. Inspect current state before retrying.`
        : 'No tool calls were dispatched.';
      const hint = status === 'PARSE_ERROR'
        ? ' Source could not be parsed or initialized; check quoting, closing brackets, and unsupported imports.'
        : status === 'OUTPUT_LIMIT'
          ? ` ${textTruncated ? 'Explicit text was truncated. ' : ''}Limits: ${limits.textBytes} UTF-8 text bytes, ${limits.images} images, ${limits.outputItems} output items. Filter results or read smaller ranges; use direct tools for large reads.`
          : status === 'SCRIPT_ERROR'
            ? ' Check the JavaScript and available tool names; catch an expected error and explicitly text(...) only the details you need.'
            : status === 'SUSPEND_UNSUPPORTED'
              ? ' Suspending waits (agents action=wait, wait_ms>0, or wait_mode=any/all_terminal/all_targets) are not allowed inside exec; invoke agents directly outside exec.'
              : status === 'UNKNOWN_OUTCOME'
                ? ' A nested tool call ended with unknown_outcome; dependent steps were halted without replaying completed steps or rolling back side effects. Inspect structuredContent.steps before retrying.'
                : status === 'TOOL_ERROR'
                  ? ' A nested tool call threw unrecoverably; dependent steps were halted without rolling back side effects. Inspect structuredContent.steps before retrying.'
                  : status === 'JOURNAL_ERROR'
                    ? ' Durable step journal persistence failed; inspect local state and structuredContent.steps before retrying.'
                    : '';
      diagnostics.push(...errorResult(`${status}: execution stopped. ${effects}${hint} Unemitted values remain private.`).content);
    }
    if (journalError && status !== 'JOURNAL_ERROR') {
      diagnostics.push(...errorResult(`JOURNAL_ERROR: durable step journal failed (${journalError}). Inspect structuredContent.steps before retrying.`).content);
    }
    if (pending.size) diagnostics.push(...errorResult('UNAWAITED_CALLS: dispatched tool calls are still running and remain recorded. Side effects were not cancelled.').content);
    return {
      content: [...diagnostics, ...content],
      ...(status || pending.size || journalError ? { isError: true } : {}),
      ...stepsStructured
    };
  } finally {
    ended = true;
    while (cleanups.length) cleanups.pop()?.();
    const canReuse = !!worker && !mustTerminate && !workerExited && finalStatus === null && pending.size === 0 && cleanDispose;
    if (canReuse && parkIdleWorker(worker!)) {
      // Parked safely in the 1-slot warm pool (.unref()ed with IDLE_TTL_MS expiry).
    } else {
      await worker?.terminate();
    }
    // Do not allow fire-and-forget scripts to evade the global host-work bound.
    if (pending.size) void Promise.allSettled([...pending]).then(() => { activeRuns--; });
    else activeRuns--;
  }
}
