/**
 * Morning Shift Briefing synthesized purely from the durable local session store.
 *
 * Uses zero model tokens: turns, active duration, tool calls, workers, handoffs, net file edits,
 * project memory updates, terminal commands and chat errors are aggregated directly from the
 * session's append-only event log and canonical shards, spanning Compact & Resume and Quota
 * Autopilot rebinds under the same local session id.
 */
import { lineDelta } from '../diffstat.js';
import { isProjectMemoryVirtualPath, PROJECT_MEMORY_VIRTUAL_PATH } from '../project-memory.js';
import { redactSecretText } from '../redaction.js';
import {
  foldProgress,
  normalizedToolOutcome,
  type SessionEvent,
  type ToolCallRecord,
  type TurnOutcome
} from '../../shared/session.js';
import type {
  SessionBriefingCommand,
  SessionBriefingFile,
  SessionBriefingHandoff,
  SessionShiftBriefing
} from '../../shared/types.js';
import { getSession, readEditReviewAsset, readHandoff, readRecentEvents } from './store.js';

const SESSION_ID_PATTERN = /^[0-9a-z-]{8,64}$/i;
const MAX_BRIEFING_EVENTS = 10_000;
const MAX_BRIEFING_COMMANDS = 40;
const MAX_BRIEFING_ERRORS = 10;
const MAX_COMMAND_TEXT_CHARS = 240;
const MAX_ERROR_TEXT_CHARS = 320;

interface ParsedPatchEntry {
  path: string;
  state: SessionBriefingFile['state'];
  added: number;
  removed: number;
}

interface MutableFileEntry {
  path: string;
  state: SessionBriefingFile['state'];
  wasCreated: boolean;
  added: number;
  removed: number;
  edits: number;
  firstAssetId: string | null;
  lastAssetId: string | null;
}

function isMemoryFilePath(filePath: string): boolean {
  const normalized = filePath.trim().replace(/\\/g, '/');
  if (!normalized) return false;
  if (isProjectMemoryVirtualPath(normalized)) return true;
  return /^\/?memory\/MEMORY\.md$/i.test(normalized);
}

function sanitizeSingleLine(value: string, maxChars: number): string {
  const redacted = redactSecretText(value).replace(/\s+/g, ' ').trim();
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, maxChars - 1).trimEnd()}…`;
}

function parsePatchEntriesFromArgs(argsText: string): ParsedPatchEntry[] {
  if (!argsText) return [];
  let patch = '';
  try {
    const parsed = JSON.parse(argsText) as { patch?: unknown };
    if (typeof parsed?.patch === 'string') patch = parsed.patch;
  } catch {
    const match = /"patch"\s*:\s*"((?:\\.|[^"\\])*)/.exec(argsText);
    if (match?.[1]) {
      try {
        patch = JSON.parse(`"${match[1]}"`) as string;
      } catch {
        patch = match[1].replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      }
    }
  }
  if (!patch) return [];

  const entries: ParsedPatchEntry[] = [];
  let current: ParsedPatchEntry | null = null;
  for (const rawLine of patch.split(/\r?\n/)) {
    if (rawLine.startsWith('*** Add File: ')) {
      if (current) entries.push(current);
      const target = rawLine.slice('*** Add File: '.length).trim();
      current = target ? { path: target, state: 'created', added: 0, removed: 0 } : null;
      continue;
    }
    if (rawLine.startsWith('*** Delete File: ')) {
      if (current) entries.push(current);
      const target = rawLine.slice('*** Delete File: '.length).trim();
      current = target ? { path: target, state: 'deleted', added: 0, removed: 0 } : null;
      continue;
    }
    if (rawLine.startsWith('*** Update File: ')) {
      if (current) entries.push(current);
      const target = rawLine.slice('*** Update File: '.length).trim();
      current = target ? { path: target, state: 'edited', added: 0, removed: 0 } : null;
      continue;
    }
    if (rawLine.startsWith('*** Move to: ') && current) {
      const moved = rawLine.slice('*** Move to: '.length).trim();
      if (moved) current.path = moved;
      continue;
    }
    if (rawLine.startsWith('*** End Patch') || rawLine.startsWith('*** End of File')) {
      if (rawLine.startsWith('*** End Patch') && current) {
        entries.push(current);
        current = null;
      }
      continue;
    }
    if (!current || rawLine.startsWith('@@') || rawLine.startsWith('---') || rawLine.startsWith('+++')) continue;
    if (rawLine.startsWith('+')) current.added += 1;
    else if (rawLine.startsWith('-')) current.removed += 1;
  }
  if (current) entries.push(current);
  return entries;
}

function extractCommandText(call: ToolCallRecord): string {
  const argsText = call.args?.text ?? '';
  if (argsText) {
    try {
      const parsed = JSON.parse(argsText) as { cmd?: unknown; cmds?: unknown };
      if (typeof parsed?.cmd === 'string' && parsed.cmd.trim()) {
        return sanitizeSingleLine(parsed.cmd, MAX_COMMAND_TEXT_CHARS);
      }
      if (Array.isArray(parsed?.cmds)) {
        const joined = parsed.cmds
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .join(' ; ');
        if (joined) return sanitizeSingleLine(joined, MAX_COMMAND_TEXT_CHARS);
      }
    } catch {
      const match = /"cmd"\s*:\s*"((?:\\.|[^"\\])*)/.exec(argsText);
      if (match?.[1]) {
        const unescaped = match[1].replace(/\\n/g, ' ').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
        if (unescaped.trim()) return sanitizeSingleLine(unescaped, MAX_COMMAND_TEXT_CHARS);
      }
    }
  }
  const fallback = (call.summary?.title ?? '')
    .replace(/^(?:Command failed|Could not run|Refused to run|Started|Completed|Ran)\s+/i, '')
    .trim();
  return sanitizeSingleLine(fallback || 'exec_command', MAX_COMMAND_TEXT_CHARS);
}

function parseExecExitCode(call: ToolCallRecord, rawOutcome: string, timedOut: boolean): number | null {
  if (typeof call.process?.exitCode === 'number' && Number.isFinite(call.process.exitCode)) {
    return call.process.exitCode;
  }
  const metric = call.summary?.metric ?? '';
  const metricMatch = /^✕ exit (-?\d+)$/.exec(metric);
  if (metricMatch) return Number(metricMatch[1]);

  const resultText = call.result?.text ?? '';
  if (resultText) {
    const exitMatch = /Process exited with code (-?\d+)/.exec(resultText) ?? /"exit_code"\s*:\s*(-?\d+)/.exec(resultText);
    if (exitMatch) return Number(exitMatch[1]);
  }
  if (
    rawOutcome === 'ok' &&
    !timedOut &&
    !call.process &&
    metric !== 'started' &&
    metric !== 'running' &&
    metric !== 'finished (exit unknown)'
  ) {
    return 0;
  }
  return null;
}

function classifyExecCommand(call: ToolCallRecord): SessionBriefingCommand & { benignExit: boolean } {
  const rawOutcome = normalizedToolOutcome(call) ?? String(call.outcome ?? '');
  const metric = call.summary?.metric ?? '';
  const timedOut =
    metric === '✕ timed out' ||
    (rawOutcome === 'tool_internal_error' &&
      /\btimed out\b|\bTIMEOUT\b/i.test(`${metric} ${call.summary?.title ?? ''} ${call.summary?.detail ?? ''} ${(call.result?.text ?? '').slice(0, 500)}`));
  const exitCode = parseExecExitCode(call, rawOutcome, timedOut);
  const benignExit =
    call.process?.benignExit === true ||
    (!timedOut && rawOutcome === 'ok' && !call.process && exitCode !== null && exitCode !== 0);
  const processFailed =
    !benignExit &&
    ((rawOutcome === 'process_exit_nonzero') ||
      (exitCode !== null && exitCode !== 0 && (Boolean(call.process) || rawOutcome !== 'ok')));
  const failed =
    timedOut ||
    processFailed ||
    rawOutcome === 'tool_rejected' ||
    rawOutcome === 'tool_execution_error' ||
    rawOutcome === 'tool_internal_error';
  const durationMs = Math.max(0, Math.round(call.process?.durationMs ?? call.durationMs ?? 0));
  return {
    command: extractCommandText(call),
    exitCode,
    timedOut,
    durationMs,
    failed,
    benignExit
  };
}

function isToolCallFailed(call: ToolCallRecord): boolean {
  if (call.tool === 'exec_command') return classifyExecCommand(call).failed;
  const rawOutcome = normalizedToolOutcome(call) ?? String(call.outcome ?? '');
  if (call.tool === 'write_stdin') {
    if (call.process?.benignExit === true && rawOutcome === 'process_exit_nonzero') return false;
    if (call.process?.exitCode !== undefined && call.process.exitCode !== null && call.process.exitCode !== 0 && call.process.benignExit !== true) {
      return true;
    }
    return rawOutcome !== 'ok';
  }
  return rawOutcome !== 'ok';
}

function spawnedWorkersInCall(call: ToolCallRecord): number {
  if (call.tool !== 'agents') return 0;
  const outcome = normalizedToolOutcome(call) ?? call.outcome;
  if (outcome !== 'ok') return 0;
  const argsText = call.args?.text ?? '';
  if (!argsText) return 0;
  try {
    const parsed = JSON.parse(argsText) as { action?: unknown; workers?: unknown };
    if (parsed?.action === 'spawn' && Array.isArray(parsed.workers)) {
      return parsed.workers.length;
    }
  } catch {
    // Truncated or malformed JSON falls back to summary count if present.
    const match = /^Created (\d+) worker agent/.exec(call.summary?.title ?? '');
    if (match) return Number(match[1]);
  }
  return 0;
}

function accumulateFileMutation(
  files: Map<string, MutableFileEntry>,
  filePath: string,
  op: SessionBriefingFile['state'],
  added: number,
  removed: number,
  reviewAssetId?: string
): void {
  const safeAdded = Math.max(0, Math.round(added));
  const safeRemoved = Math.max(0, Math.round(removed));
  const prior = files.get(filePath);
  if (!prior) {
    files.set(filePath, {
      path: filePath,
      state: op,
      wasCreated: op === 'created',
      added: safeAdded,
      removed: safeRemoved,
      edits: 1,
      firstAssetId: reviewAssetId ?? null,
      lastAssetId: reviewAssetId ?? null
    });
    return;
  }
  prior.edits += 1;
  prior.added += safeAdded;
  prior.removed += safeRemoved;
  prior.lastAssetId = reviewAssetId ?? null;
  if (op === 'deleted') {
    prior.state = 'deleted';
    prior.wasCreated = false;
  } else if (op === 'created') {
    prior.state = 'created';
    prior.wasCreated = true;
  } else {
    prior.state = prior.wasCreated ? 'created' : 'edited';
  }
}

export async function buildSessionShiftBriefing(sessionId: string): Promise<SessionShiftBriefing | null> {
  if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) return null;
  const summary = await getSession(sessionId);
  if (!summary) return null;

  const rawEvents = await readRecentEvents(sessionId, MAX_BRIEFING_EVENTS, {
    kinds: ['session_start', 'turn_start', 'turn_end', 'tool_call', 'handoff', 'chat_error', 'agent_message']
  });
  const events: SessionEvent[] = foldProgress(rawEvents);

  let firstEventTime: number | null = null;
  let lastEventTime: number | null = null;

  // Active turn duration pairing (turn_start -> turn_end) & turn outcome tracking.
  const openTurnStarts = new Map<string, number>();
  let openAnonStart: number | null = null;
  const intervals: Array<[number, number]> = [];

  const turnVerdicts = new Map<string, TurnOutcome | 'open'>();
  const latestTurnKeyForId = new Map<string, string>();
  let openAnonTurnKey: string | null = null;
  let synthTurnSeq = 0;

  // Tool calls, workers, handoffs, files, commands, memories, errors.
  let toolCallCount = 0;
  let failedToolCalls = 0;
  let spawnedWorkersCount = 0;
  let memoriesUpdated = 0;
  const workerIds = new Set<string>(
    (summary.agents ?? []).filter(agent => typeof agent === 'string' && agent.length > 0 && agent !== 'prime')
  );

  const seenHandoffIds = new Set<string>();
  const handoffEvents: Array<{ event: Extract<SessionEvent, { kind: 'handoff' }>; eventsSoFar: number }> = [];

  const fileMap = new Map<string, MutableFileEntry>();
  const failedCommands: SessionBriefingCommand[] = [];
  const okCommands: SessionBriefingCommand[] = [];
  const chatErrorTexts: string[] = [];

  let eventsSeen = 0;
  for (const event of events) {
    eventsSeen += 1;
    if (typeof event.time === 'number' && Number.isFinite(event.time) && event.time >= 0) {
      firstEventTime = firstEventTime === null ? event.time : Math.min(firstEventTime, event.time);
      lastEventTime = lastEventTime === null ? event.time : Math.max(lastEventTime, event.time);
    }
    if (event.agent && event.agent !== 'prime') {
      workerIds.add(event.agent);
    }

    switch (event.kind) {
      case 'turn_start': {
        if (typeof event.time === 'number' && Number.isFinite(event.time) && event.time >= 0) {
          if (event.turnId) {
            const pairKey = `${event.agent ?? ''}\0${event.turnId}`;
            if (!openTurnStarts.has(pairKey)) openTurnStarts.set(pairKey, event.time);
          } else if (openAnonStart === null) {
            openAnonStart = event.time;
          }
        }
        if (event.turnId) {
          const existingKey = latestTurnKeyForId.get(event.turnId);
          if (existingKey && (turnVerdicts.get(existingKey) === 'open' || Boolean(event.detail))) {
            turnVerdicts.set(existingKey, 'open');
          } else {
            const nextKey = existingKey ? `${event.turnId}#${++synthTurnSeq}` : event.turnId;
            latestTurnKeyForId.set(event.turnId, nextKey);
            turnVerdicts.set(nextKey, 'open');
          }
        } else if (!openAnonTurnKey) {
          openAnonTurnKey = `anon#${++synthTurnSeq}`;
          turnVerdicts.set(openAnonTurnKey, 'open');
        }
        break;
      }

      case 'turn_end': {
        if (typeof event.time === 'number' && Number.isFinite(event.time) && event.time >= 0) {
          if (event.turnId) {
            const pairKey = `${event.agent ?? ''}\0${event.turnId}`;
            const start = openTurnStarts.get(pairKey) ?? openTurnStarts.get(`\0${event.turnId}`);
            if (start !== undefined) {
              openTurnStarts.delete(pairKey);
              openTurnStarts.delete(`\0${event.turnId}`);
              if (event.time > start) intervals.push([start, event.time]);
            }
          } else if (openAnonStart !== null) {
            const start = openAnonStart;
            openAnonStart = null;
            if (event.time > start) intervals.push([start, event.time]);
          }
        }
        if (event.turnId) {
          let key = latestTurnKeyForId.get(event.turnId);
          if (!key) {
            key = event.turnId;
            latestTurnKeyForId.set(event.turnId, key);
          }
          turnVerdicts.set(key, event.outcome);
        } else {
          const key = openAnonTurnKey ?? `anon#${++synthTurnSeq}`;
          openAnonTurnKey = null;
          turnVerdicts.set(key, event.outcome);
        }
        break;
      }

      case 'agent_message': {
        if (event.from && event.from !== 'prime') workerIds.add(event.from);
        if (event.to && event.to !== 'prime') workerIds.add(event.to);
        break;
      }

      case 'handoff': {
        if (event.handoffId && seenHandoffIds.has(event.handoffId)) break;
        if (event.handoffId) seenHandoffIds.add(event.handoffId);
        handoffEvents.push({ event, eventsSoFar: eventsSeen });
        break;
      }

      case 'chat_error': {
        const cleaned = sanitizeSingleLine(event.message?.text ?? '', MAX_ERROR_TEXT_CHARS);
        if (cleaned) chatErrorTexts.push(cleaned);
        break;
      }

      case 'tool_call': {
        const call = event.call;
        if (!call) break;
        toolCallCount += 1;
        if (isToolCallFailed(call)) failedToolCalls += 1;
        spawnedWorkersCount += spawnedWorkersInCall(call);

        if (call.tool === 'exec_command') {
          const { benignExit: _benign, ...classified } = classifyExecCommand(call);
          if (classified.failed || classified.timedOut) failedCommands.push(classified);
          else okCommands.push(classified);
        } else if (call.tool === 'apply_patch') {
          const outcome = normalizedToolOutcome(call) ?? call.outcome;
          if (outcome !== 'ok') break;
          const parsedEntries = parsePatchEntriesFromArgs(call.args?.text ?? '');
          const patchOpByPath = new Map<string, SessionBriefingFile['state']>();
          for (const entry of parsedEntries) patchOpByPath.set(entry.path, entry.state);

          if (Array.isArray(call.changes) && call.changes.length > 0) {
            const fallbackOp: SessionBriefingFile['state'] =
              call.summary?.kind === 'create'
                ? 'created'
                : call.summary?.kind === 'delete'
                  ? 'deleted'
                  : 'edited';
            for (const change of call.changes) {
              if (!change?.path) continue;
              if (isMemoryFilePath(change.path)) {
                memoriesUpdated += 1;
                continue;
              }
              const op = patchOpByPath.get(change.path) ?? fallbackOp;
              accumulateFileMutation(fileMap, change.path, op, change.added, change.removed, change.reviewAssetId);
            }
          } else {
            for (const entry of parsedEntries) {
              if (isMemoryFilePath(entry.path)) {
                memoriesUpdated += 1;
                continue;
              }
              accumulateFileMutation(fileMap, entry.path, entry.state, entry.added, entry.removed);
            }
          }
        }
        break;
      }

      default:
        break;
    }
  }

  // Merge paired turn intervals so overlapping reload generations never double-count wall time.
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let activeDurationMs = 0;
  let curStart = -1;
  let curEnd = -1;
  for (const [start, end] of intervals) {
    if (curStart < 0) {
      curStart = start;
      curEnd = end;
    } else if (start <= curEnd) {
      curEnd = Math.max(curEnd, end);
    } else {
      activeDurationMs += curEnd - curStart;
      curStart = start;
      curEnd = end;
    }
  }
  if (curStart >= 0) activeDurationMs += curEnd - curStart;
  activeDurationMs = Math.max(0, Math.round(activeDurationMs));

  let completedTurns = 0;
  let failedTurns = 0;
  for (const verdict of turnVerdicts.values()) {
    if (verdict === 'completed') completedTurns += 1;
    else if (verdict === 'failed' || verdict === 'stalled' || verdict === 'interrupted') failedTurns += 1;
  }

  // Refine multi-edit file net counts when exact before/after review assets exist on disk.
  const files: SessionBriefingFile[] = await Promise.all(
    [...fileMap.values()].map(async (entry): Promise<SessionBriefingFile> => {
      if (entry.edits > 1 && entry.firstAssetId && entry.lastAssetId) {
        const [first, last] = await Promise.all([
          readEditReviewAsset(sessionId, entry.firstAssetId).catch(() => null),
          readEditReviewAsset(sessionId, entry.lastAssetId).catch(() => null)
        ]);
        if (first && last) {
          const delta = lineDelta(first.before, last.after);
          return {
            path: entry.path,
            state: entry.state,
            added: delta.added,
            removed: delta.removed,
            edits: entry.edits
          };
        }
      }
      return {
        path: entry.path,
        state: entry.state,
        added: entry.added,
        removed: entry.removed,
        edits: entry.edits
      };
    })
  );

  // Hydrate handoff details from saved handoff artifacts when present, with safe event fallback.
  const handoffs: SessionBriefingHandoff[] = await Promise.all(
    handoffEvents.map(async ({ event, eventsSoFar }): Promise<SessionBriefingHandoff> => {
      const stored = event.handoffId ? await readHandoff(sessionId, event.handoffId).catch(() => null) : null;
      if (stored) {
        return {
          createdAt: stored.createdAt,
          sourceEvents: stored.sourceEvents,
          sourceTokens: stored.sourceTokens,
          notes: stored.notes.map(note => sanitizeSingleLine(note, MAX_ERROR_TEXT_CHARS)).filter(Boolean)
        };
      }
      return {
        createdAt: event.time,
        sourceEvents: eventsSoFar,
        sourceTokens: Math.max(0, Math.ceil((event.chars ?? 0) / 4)),
        notes: event.reason ? [sanitizeSingleLine(event.reason, MAX_ERROR_TEXT_CHARS)].filter(Boolean) : []
      };
    })
  );

  // Failed/timedOut commands first (newest first), then recent passing commands, capped at 40.
  const commands = [...failedCommands.reverse(), ...okCommands.reverse()].slice(0, MAX_BRIEFING_COMMANDS);

  // Distinct recent chat_error texts (newest first, up to 10).
  const errors: string[] = [];
  const seenErrors = new Set<string>();
  for (let i = chatErrorTexts.length - 1; i >= 0 && errors.length < MAX_BRIEFING_ERRORS; i--) {
    const text = chatErrorTexts[i]!;
    if (seenErrors.has(text)) continue;
    seenErrors.add(text);
    errors.push(text);
  }

  const startedAt = firstEventTime !== null ? Math.min(summary.startedAt, firstEventTime) : summary.startedAt;
  const updatedAt = lastEventTime !== null ? Math.max(summary.updatedAt, lastEventTime) : summary.updatedAt;

  return {
    sessionId: summary.id,
    startedAt,
    updatedAt,
    activeDurationMs,
    turnCount: turnVerdicts.size,
    completedTurns,
    failedTurns,
    toolCallCount,
    failedToolCalls,
    workerCount: Math.max(workerIds.size, spawnedWorkersCount),
    handoffCount: handoffs.length,
    handoffs,
    files,
    commands,
    errors,
    memoriesUpdated
  };
}

function formatDurationMs(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1_000) return `${safe}ms`;
  const totalSeconds = Math.floor(safe / 1_000);
  if (totalSeconds < 60) return `${(safe / 1_000).toFixed(1)}s`;
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function escapeInlineCode(value: string): string {
  return value.replace(/`/g, "'");
}

export function formatShiftBriefingMarkdown(briefing: SessionShiftBriefing, title?: string): string {
  const cleanTitle = (title ?? '').replace(/\s+/g, ' ').trim();
  const heading = cleanTitle ? `# Shift Briefing — ${cleanTitle}` : '# Shift Briefing';
  const lines: string[] = [
    heading,
    '',
    `- **Session:** \`${briefing.sessionId}\``,
    `- **Window:** ${new Date(briefing.startedAt).toISOString()} → ${new Date(briefing.updatedAt).toISOString()}`,
    `- **Active time:** ${formatDurationMs(briefing.activeDurationMs)}`,
    `- **Turns:** ${briefing.turnCount} total (${briefing.completedTurns} completed, ${briefing.failedTurns} failed)`,
    `- **Tool calls:** ${briefing.toolCallCount} total (${briefing.failedToolCalls} failed)`,
    `- **Workers:** ${briefing.workerCount}`,
    `- **Handoffs:** ${briefing.handoffCount}`,
    `- **Project memory (${PROJECT_MEMORY_VIRTUAL_PATH}):** ${briefing.memoriesUpdated} update${briefing.memoriesUpdated === 1 ? '' : 's'}`,
    '',
    `## Changed Files (${briefing.files.length})`
  ];

  if (briefing.files.length === 0) {
    lines.push('_No file changes recorded._');
  } else {
    for (const file of briefing.files) {
      lines.push(
        `- \`${escapeInlineCode(file.path)}\` (${file.state}, +${file.added} -${file.removed}, ${file.edits} ${file.edits === 1 ? 'edit' : 'edits'})`
      );
    }
  }

  lines.push('', `## Commands (${briefing.commands.length})`);
  if (briefing.commands.length === 0) {
    lines.push('_No commands recorded._');
  } else {
    for (const cmd of briefing.commands) {
      const status = cmd.timedOut
        ? 'TIMED OUT'
        : cmd.failed
          ? cmd.exitCode !== null
            ? `FAILED (exit ${cmd.exitCode})`
            : 'FAILED'
          : cmd.exitCode !== null
            ? `OK (exit ${cmd.exitCode})`
            : 'OK';
      lines.push(`- [${status}] \`${escapeInlineCode(cmd.command)}\` (${formatDurationMs(cmd.durationMs)})`);
    }
  }

  if (briefing.handoffs.length > 0) {
    lines.push('', `## Handoffs (${briefing.handoffs.length})`);
    for (const handoff of briefing.handoffs) {
      const notes = handoff.notes.length ? ` (${handoff.notes.join('; ')})` : '';
      lines.push(
        `- ${new Date(handoff.createdAt).toISOString()} — ${handoff.sourceEvents} events, ~${handoff.sourceTokens} tokens${notes}`
      );
    }
  }

  if (briefing.errors.length > 0) {
    lines.push('', `## Errors (${briefing.errors.length})`);
    for (const error of briefing.errors) {
      lines.push(`- ${error}`);
    }
  }

  return `${lines.join('\n')}\n`;
}
