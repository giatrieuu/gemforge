import { randomUUID } from 'node:crypto';
import { currentCall, type CallContext } from './call-context.js';
import { getConfig } from '../config.js';
import { durableRevision, readDurable, writeDurableNow } from '../durable.js';
import { guard, failIdentity, type SurfaceRegistrar, type ToolResult } from './kernel.js';
import { inboundIsLocalBridge } from './inbound.js';
import { getGeminiPrimeExecGuard, type GeminiPrimeExecGuard } from './gemini-prime-exec-guard.js';
import {
  codeModeSchema,
  runCodeMode,
  CODE_MODE_LIMITS,
  type CodeModeTool,
  type CodeModeOptions,
  type CodeModeStepJournal,
  type CodeModeStepRecord,
  type CodeModeStepStatus
} from './code-mode-runtime.js';
import { toolDeclaration } from './tool-declarations.js';
import { SURFACES, surfaceDefinition, type SurfaceId } from './surfaces.js';
import { connectorsSharingTunnel } from '../../shared/tunnel-ids.js';

export const CODE_MODE_STEP_JOURNAL_STATE = 'code-mode-step-journal' as const;
export const MAX_CODE_MODE_STEP_JOURNAL_ENTRIES = 200;
/**
 * Explicit architectural scope (RC-12 / C2-09 / R4.1):
 * This journal is strictly DIAGNOSTIC-ONLY — NOT an authority or anti-replay store.
 * Outer Gemini DOM-bridge `core.exec` no-replay protection is owned solely by the parent
 * `state/mcp-bridge-calls.json` ledger (fsynced before dispatch).
 */
export const CODE_MODE_STEP_JOURNAL_AUTHORITY_SCOPE = 'diagnostic-only' as const;

export interface DurableCodeModeStepEntry extends CodeModeStepRecord {
  runId: string;
  diagnosticOnly?: true;
  surface?: SurfaceId;
  requestId?: string | null;
  sessionId?: string | null;
  conversationId?: string | null;
}

interface DurableCodeModeStepJournalStore {
  version: 1;
  scope?: 'diagnostic-only';
  entries: DurableCodeModeStepEntry[];
}

const VALID_STEP_STATUSES = new Set<CodeModeStepStatus>([
  'admitted',
  'completed',
  'failed',
  'cancelled',
  'unknown_outcome'
]);

let durableJournalChain: Promise<void> = Promise.resolve();
let cachedJournalRevision = -1;
let cachedJournalEntries: DurableCodeModeStepEntry[] | null = null;

function sanitizeJournalEntries(raw: unknown): DurableCodeModeStepEntry[] {
  if (!raw || typeof raw !== 'object') return [];
  const rec = raw as { version?: unknown; entries?: unknown };
  if (rec.version !== 1 || !Array.isArray(rec.entries)) return [];
  const out: DurableCodeModeStepEntry[] = [];
  for (const item of rec.entries) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Partial<DurableCodeModeStepEntry>;
    if (
      typeof entry.runId !== 'string' ||
      !entry.runId ||
      typeof entry.seq !== 'number' ||
      !Number.isSafeInteger(entry.seq) ||
      entry.seq < 1 ||
      typeof entry.tool !== 'string' ||
      !entry.tool ||
      typeof entry.argsHash !== 'string' ||
      typeof entry.status !== 'string' ||
      !VALID_STEP_STATUSES.has(entry.status as CodeModeStepStatus) ||
      typeof entry.startedAt !== 'number' ||
      !Number.isFinite(entry.startedAt)
    ) {
      continue;
    }
    out.push({
      runId: entry.runId,
      seq: entry.seq,
      tool: entry.tool,
      argsHash: entry.argsHash,
      status: entry.status as CodeModeStepStatus,
      startedAt: entry.startedAt,
      ...(typeof entry.endedAt === 'number' && Number.isFinite(entry.endedAt) ? { endedAt: entry.endedAt } : {}),
      ...(typeof entry.error === 'string' ? { error: entry.error } : {}),
      ...(entry.surface ? { surface: entry.surface } : {}),
      ...(entry.requestId !== undefined ? { requestId: entry.requestId } : {}),
      ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
      ...(entry.conversationId !== undefined ? { conversationId: entry.conversationId } : {})
    });
  }
  return out.length > MAX_CODE_MODE_STEP_JOURNAL_ENTRIES
    ? out.slice(out.length - MAX_CODE_MODE_STEP_JOURNAL_ENTRIES)
    : out;
}

function enqueueDurableJournalOp<T>(op: () => Promise<T>): Promise<T> {
  const next = durableJournalChain.then(op, op);
  durableJournalChain = next.then(() => undefined, () => undefined);
  return next;
}

async function loadJournalEntriesLocked(): Promise<DurableCodeModeStepEntry[]> {
  const rev = durableRevision(CODE_MODE_STEP_JOURNAL_STATE);
  if (cachedJournalEntries !== null && cachedJournalRevision === rev) {
    return cachedJournalEntries;
  }
  const raw = await readDurable<unknown>(CODE_MODE_STEP_JOURNAL_STATE);
  const entries = sanitizeJournalEntries(raw);
  cachedJournalEntries = entries;
  cachedJournalRevision = rev;
  return entries;
}

async function upsertDurableStepEntry(entry: DurableCodeModeStepEntry): Promise<void> {
  await enqueueDurableJournalOp(async () => {
    const existing = await loadJournalEntriesLocked();
    const next = [...existing];
    const idx = next.findIndex(item => item.runId === entry.runId && item.seq === entry.seq);
    if (idx >= 0) {
      next[idx] = entry;
    } else {
      next.push(entry);
    }
    const trimmed = next.length > MAX_CODE_MODE_STEP_JOURNAL_ENTRIES
      ? next.slice(next.length - MAX_CODE_MODE_STEP_JOURNAL_ENTRIES)
      : next;
    const payload: DurableCodeModeStepJournalStore = {
      version: 1,
      scope: CODE_MODE_STEP_JOURNAL_AUTHORITY_SCOPE,
      entries: trimmed
    };
    await writeDurableNow(CODE_MODE_STEP_JOURNAL_STATE, payload);
    cachedJournalEntries = trimmed;
    cachedJournalRevision = durableRevision(CODE_MODE_STEP_JOURNAL_STATE);
  });
}

/**
 * Optional boot hygiene pass for the diagnostic-only step journal:
 * converts any orphaned `'admitted'` entries left by an abrupt prior process exit into
 * `'unknown_outcome'` so diagnostic inspection never misreports a dead step as in-flight.
 */
export async function markOrphanedCodeModeJournalStepsUnknownNow(now = Date.now()): Promise<number> {
  return enqueueDurableJournalOp(async () => {
    const existing = await loadJournalEntriesLocked();
    let updated = 0;
    const next = existing.map(entry => {
      if (entry.status !== 'admitted') return entry;
      updated += 1;
      return {
        ...entry,
        status: 'unknown_outcome' as const,
        endedAt: now,
        error: entry.error ?? 'process_restarted_before_step_end'
      };
    });
    if (updated > 0) {
      const payload: DurableCodeModeStepJournalStore = {
        version: 1,
        scope: CODE_MODE_STEP_JOURNAL_AUTHORITY_SCOPE,
        entries: next
      };
      await writeDurableNow(CODE_MODE_STEP_JOURNAL_STATE, payload);
      cachedJournalEntries = next;
      cachedJournalRevision = durableRevision(CODE_MODE_STEP_JOURNAL_STATE);
    }
    return updated;
  });
}

/** Reads the bounded persisted diagnostic `code-mode-step-journal` entries. */
export async function readDurableCodeModeStepJournal(): Promise<DurableCodeModeStepEntry[]> {
  return enqueueDurableJournalOp(async () => {
    const raw = await readDurable<unknown>(CODE_MODE_STEP_JOURNAL_STATE);
    const entries = sanitizeJournalEntries(raw);
    cachedJournalEntries = entries;
    cachedJournalRevision = durableRevision(CODE_MODE_STEP_JOURNAL_STATE);
    return entries.map(entry => ({ ...entry }));
  });
}

/** Creates a diagnostic-only, 200-entry bounded `CodeModeStepJournal` backed by `durable.ts`. */
export function createDurableCodeModeStepJournal(meta: {
  runId?: string;
  surface?: SurfaceId;
  requestId?: string | null;
  sessionId?: string | null;
  conversationId?: string | null;
} = {}): CodeModeStepJournal {
  const runId = meta.runId ?? randomUUID();
  const localSteps: CodeModeStepRecord[] = [];
  const toEntry = (step: CodeModeStepRecord): DurableCodeModeStepEntry => ({
    ...step,
    runId,
    diagnosticOnly: true,
    ...(meta.surface ? { surface: meta.surface } : {}),
    ...(meta.requestId !== undefined ? { requestId: meta.requestId } : {}),
    ...(meta.sessionId !== undefined ? { sessionId: meta.sessionId } : {}),
    ...(meta.conversationId !== undefined ? { conversationId: meta.conversationId } : {})
  });
  return {
    recordStepStart: async (step) => {
      const snap = { ...step };
      const idx = localSteps.findIndex(item => item.seq === snap.seq);
      if (idx >= 0) localSteps[idx] = snap;
      else localSteps.push(snap);
      await upsertDurableStepEntry(toEntry(snap));
    },
    recordStepEnd: async (step) => {
      const snap = { ...step };
      const idx = localSteps.findIndex(item => item.seq === snap.seq);
      if (idx >= 0) localSteps[idx] = snap;
      else localSteps.push(snap);
      await upsertDurableStepEntry(toEntry(snap));
    },
    getSteps: () => localSteps.map(step => ({ ...step }))
  };
}

export type ExtraLocalBridgeCodeModeTool = {
  description: CodeModeTool;
  invoke: (args: unknown, parent: CallContext) => Promise<ToolResult>;
};

export type CodeModeHandlerOptions = CodeModeOptions & {
  resolveChildPolicy?: (parent: CallContext) => GeminiPrimeExecGuard | null;
  extraLocalBridgeTools?: () => ExtraLocalBridgeCodeModeTool[];
};

/** Contract checked against OpenAI Codex 634ebc1865c6ac840ed3ba118f040d527bf4b55d,
 * code-mode-protocol/src/description.rs and core/src/tools/code_mode/execute_spec.rs.
 * MCP requires an object argument; it cannot advertise Codex's freeform grammar/namespace. */
export const codeModeDeclaration = (options: CodeModeOptions = {}) => toolDeclaration('exec', () => ({
  title: 'Run JavaScript',
  description: options.windowsDesktop
    ? 'Run Windows Computer Use JavaScript with sky: list_apps, list_windows, get_window, launch_app, get_window_state, click, press_key, type_text, scroll, set_value, drag, perform_secondary_action, activate_window. Same arguments as direct tools; sky returns native values and throws tool errors. get_window_state displays screenshots. Use nodeRepl.write(value) or text(value) for concise text; never serialize image base64 as text. sky is supplied (sky.target=windows). Variables do not persist; use get_window across calls. tools.<name> returns MCP results; ALL_TOOLS lists methods. No Node, filesystem, network or timers. 64k source, 32 MiB JS memory, 2s CPU, 60s total, 32 calls, 8 concurrent, 40k text bytes, 4 images and 12 MiB output. Live permissions apply; missing identity needs Allow unattributed calls. Observe, inspect, act, refresh. Script failure does not undo dispatched inputs; observe before retrying.'
    : 'Run JavaScript to compose this connector’s tools. Argument: {code: "raw JavaScript"}; the host chooses the outer namespace. Inside code, use await tools.<tool_name>(args), await Promise.all([...]), text(value), and image(dataUrlOrMcpImageContent). tools return their normal MCP result objects, including content and isError. Only explicit text/image output reaches the model; intermediate results stay in the runtime and local tool recording. ALL_TOOLS lists {name,description}; use the individual tools’ schemas for arguments. Fresh isolated JavaScript runtime, top-level await, no Node, filesystem, network, console or imports. Requires exact companion chat/session identity or Allow unattributed calls enabled. Limits: 64k source characters, 32 MiB JS memory, 2s active JS time, 60s total, 32 calls, 8 concurrent calls, 40k text bytes, 4 images, 12 MiB emitted payload. Await every call. Termination stops JavaScript/new calls, not actions already dispatched. Individual tools remain available. session_finish and agents action=finish must be direct calls. No recursive exec, pragma, wait/yield or persistent globals. See the connector instructions for examples.',
  inputSchema: codeModeSchema,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
}), options.windowsDesktop ? 'windows-desktop' : 'standard');

/** Preserve an upstream tool named exec; code mode must never replace its direct contract. */
export function canAddCodeMode(tools: ReadonlyArray<{ name: string }>): boolean {
  return tools.length > 0 && !tools.some(tool => tool.name === 'exec');
}

/** Names a script calls on `tools` (dotted or quoted bracket access) that this connector lacks. */
export function unknownToolReferences(code: string, available: readonly string[]): string[] {
  const names = new Set<string>();
  // Only calls count: `typeof tools.x` and `if (tools.x)` are a script checking, not failing.
  for (const match of code.matchAll(/\btools\s*(?:\??\.\s*([A-Za-z_$][\w$]*)|\[\s*(['"`])([^'"`\n]{1,64})\2\s*\])\s*(?:\?\.\s*)?\(/g)) names.add(match[1] ?? match[3]!);
  return [...names].filter(name => !available.includes(name)).slice(0, 8);
}

/** Connectors whose configured Secure Tunnel ID equals this connector's. */
function sharedTunnelConnectors(surface: SurfaceId): SurfaceId[] {
  return connectorsSharingTunnel(getConfig().tunnel, surface);
}

/**
 * Says what a bare "not a function" means (#1287): the script called a tool this connector does
 * not have, usually another connector's. With two connectors on one Secure Tunnel ID, ChatGPT
 * sends calls to either, so a script written for Core can run on Plugins half the time.
 */
export function unknownToolNote(surface: SurfaceId, unknown: readonly string[]): string {
  const here = surfaceDefinition(surface).connectorName;
  const named = unknown.map(name => {
    const owner = (Object.keys(SURFACES) as SurfaceId[]).find(id => id !== surface && name !== 'exec' && SURFACES[id].tools.includes(name));
    return owner ? `${name} (a ${surfaceDefinition(owner).connectorName} tool)` : name;
  });
  const shared = sharedTunnelConnectors(surface);
  return `UNKNOWN_TOOL_NAMES: this script used tools.${named.join(', tools.')}, which ${here} does not offer; ` +
    'calling one fails with "not a function". ALL_TOOLS lists this connector\'s tools; call other tools through their own connector.' +
    (shared.length ? ` ${here} shares its Secure Tunnel ID with ${shared.map(id => surfaceDefinition(id).connectorName).join(' and ')}, ` +
      'so ChatGPT sends calls to either connector and a script meant for one can run on the other. Give each connector its own tunnel ID in Setup.' : '');
}

export function codeModeHandler(
  getTools: () => CodeModeTool[], invoke: (name: string, args: unknown, parent: CallContext, childSignal?: AbortSignal) => Promise<ToolResult>,
  options: CodeModeHandlerOptions = {}
): (args: { code: string }) => Promise<ToolResult> {
  return ({ code }) => guard('exec', async () => {
    const parent = currentCall();
    const allowUnattributed = parent?.allowUnattributed ?? getConfig().multiAgent.allowUnattributedCalls;
    if (!parent || ((!parent.caller.requestId || !parent.caller.conversationId || !parent.caller.sessionId) &&
      !allowUnattributed)) {
      return failIdentity('CALLER_IDENTITY_REQUIRED: code mode needs exact companion chat/session proof or Allow unattributed calls enabled in app settings. No JavaScript or nested tool ran.');
    }
    const localBridgeCore = options.surface === 'core' && inboundIsLocalBridge();
    const policy = options.resolveChildPolicy?.(parent) ??
      (localBridgeCore ? getGeminiPrimeExecGuard(parent.caller.requestId) : null);
    if (localBridgeCore && !policy) {
      return failIdentity('GEMINI_PRIME_EXEC_GUARD_REQUIRED: Gemini Prime read-only code mode requires an active bridge policy guard.');
    }
    const baseTools = getTools().filter(tool => tool.name !== 'exec');
    const extraTools = new Map<string, ExtraLocalBridgeCodeModeTool>();
    if (localBridgeCore && policy && options.extraLocalBridgeTools) {
      const existing = new Set(baseTools.map(tool => tool.name));
      for (const extra of options.extraLocalBridgeTools()) {
        if (extra.description.name === 'exec' || existing.has(extra.description.name)) continue;
        if (!policy.allowedTools.has(extra.description.name)) continue;
        existing.add(extra.description.name);
        extraTools.set(extra.description.name, extra);
      }
    }
    const tools = policy
      ? [
          ...baseTools.filter(tool => policy.allowedTools.has(tool.name)),
          ...[...extraTools.values()].map(entry => entry.description)
        ]
      : baseTools;
    const signal = policy?.signal && options.signal
      ? AbortSignal.any([policy.signal, options.signal])
      : (policy?.signal ?? options.signal);
    const stepJournal = options.stepJournal ?? createDurableCodeModeStepJournal({
      runId: randomUUID(),
      surface: options.surface,
      requestId: parent.caller.requestId ?? null,
      sessionId: parent.caller.sessionId ?? null,
      conversationId: parent.caller.conversationId ?? null
    });
    const runtimeOptions: CodeModeOptions = {
      windowsDesktop: options.windowsDesktop,
      surface: options.surface,
      ...(policy ? { allowedTools: policy.allowedTools, drainPendingMs: options.drainPendingMs ?? 1500, abortChildrenOnStop: options.abortChildrenOnStop ?? true } : {
        ...(options.drainPendingMs !== undefined ? { drainPendingMs: options.drainPendingMs } : {}),
        ...(options.abortChildrenOnStop !== undefined ? { abortChildrenOnStop: options.abortChildrenOnStop } : {})
      }),
      signal,
      stepJournal,
      ...(options.onStepStart ? { onStepStart: options.onStepStart } : {}),
      ...(options.onStepEnd ? { onStepEnd: options.onStepEnd } : {})
    };
    const guardedInvoke = policy
      ? async (name: string, args: unknown, childSignal?: AbortSignal): Promise<ToolResult> => {
          const reason = await policy.validateChild(name, args);
          if (reason !== null) {
            return {
              isError: true,
              content: [{
                type: 'text',
                text: reason.startsWith('GEMINI_PRIME_EXEC_CHILD_REVOKED:')
                  ? reason
                  : `GEMINI_PRIME_EXEC_CHILD_REVOKED: ${reason}`
              }]
            };
          }
          const extra = extraTools.get(name);
          return extra ? extra.invoke(args, parent) : invoke(name, args, parent, childSignal);
        }
      : (name: string, args: unknown, childSignal?: AbortSignal) => invoke(name, args, parent, childSignal);
    const result = await runCodeMode(code, tools, guardedInvoke, CODE_MODE_LIMITS, runtimeOptions);
    const unknown = options.surface ? unknownToolReferences(code, tools.map(tool => tool.name)) : [];
    if (!unknown.length) return result;
    const note = policy
      ? `UNKNOWN_TOOL_NAMES: this script used tools.${unknown.join(', tools.')}, which are not exposed in Gemini Prime read-only exec; ` +
        'calling one fails with "not a function". ALL_TOOLS lists the allowed read-only tools; call write, command, plan, agents, desktop, or plugin tools directly.'
      : unknownToolNote(options.surface!, unknown);
    return { ...result, content: [...result.content, { type: 'text', text: note }] };
  });
}

export function registerCodeMode(
  reg: SurfaceRegistrar, invoke: (name: string, args: unknown, parent: CallContext, childSignal?: AbortSignal) => Promise<ToolResult>,
  options: CodeModeHandlerOptions = {}
): void {
  if (!canAddCodeMode(reg.descriptions())) return;
  reg.register('exec', codeModeDeclaration(options), codeModeHandler(() => reg.descriptions(), invoke, options));
}

export const CODE_MODE_INSTRUCTIONS = `Code mode: use exec with JavaScript to compose this connector's tools by their listed names and argument schemas. Inspect content, structuredContent and isError in each MCP result. Only text(...) and image(...) emit output. For a requests array you define:
const results = await Promise.all(requests.map(({name, args}) => tools[name](args)));
text(results.map((result, index) => ({index, isError: result.isError ?? false, content: result.content})));
Keep emitted text within 40,000 UTF-8 bytes total. For large read batches, request smaller max_bytes or line ranges, filter the returned content, or use read directly. Forward images with image(...), not text(result); base64 serialized as text consumes the text limit. An oversized text emission returns an explicitly truncated preview and stops the script; inspect already dispatched calls before retrying.
Run independent calls in parallel only when they cannot conflict; await mutations before dependent work. Forward native images with image(result.content.find(item => item.type === "image")). Children keep the parent’s exact or permitted request identity, recheck live permissions and record separately. No text/image means no emitted output. New user instructions and worker inbox messages arrive with the outer result, outside filtering. Call finish/lifecycle tools directly and supply their actual target. Prefer direct tools for simple calls or native file arguments. No persistent state or wait tool; long-running tools use their usual continuation IDs.`;
