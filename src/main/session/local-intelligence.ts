/**
 * Pure, deterministic, zero-LLM, zero-external-dep local intelligence primitives
 * for GemForge Omega (Project Absolute Zero).
 *
 * Every function here is synchronous, bounded in memory/CPU, and fail-closed on
 * recall or safety boundaries:
 *  1. `summarizeExecCommandOutput` — lossless-error CLI output packetizer (>=35% savings gate).
 *  2. `ConversationReadLedger` — per-conversation bounded LRU dedup + verified unified-diff delta.
 *  3. `buildGoalJudgeEvidencePacket` — compact structured Goal Judge evidence packager.
 *  4. `classifyDeterministicGoalShortCircuit` — pre-LLM stall / verified-complete classifier.
 *  5. `classifyTrivialStepDiff` — conservative fail-closed diff triviality gate.
 */

// ---------------------------------------------------------------------------
// 1. Exec Command Output Packetizer
// ---------------------------------------------------------------------------

export type ExecOutputParserKind =
  | 'vitest'
  | 'jest'
  | 'pytest'
  | 'cargo_test'
  | 'tsc'
  | 'eslint'
  | 'git_diff'
  | 'git_status'
  | 'generic_log';

export interface ExecOutputCounts {
  passed?: number;
  failed?: number;
  skipped?: number;
  errorCount?: number;
  warningCount?: number;
  filesChanged?: number;
  insertions?: number;
  deletions?: number;
}

export interface ExecOutputPacket {
  kind: 'gemforge-exec-summary';
  parser: ExecOutputParserKind;
  exitCode: number | null;
  command?: string;
  counts: ExecOutputCounts;
  failureExcerpts: string[];
  summaryLines: string[];
  tailLines: string[];
  rawChars: number;
  summaryChars: number;
  savedChars: number;
  attachmentId?: string;
  sha256?: string;
  formattedText: string;
}

export interface SummarizeExecOutputInput {
  command?: string;
  output: string;
  exitCode?: number | null;
  attachmentId?: string;
  sha256?: string;
}

const EXEC_SUMMARY_MIN_CHARS = 2_500;
const EXEC_SUMMARY_MAX_RATIO = 0.65;
const EXEC_MAX_FAILURE_EXCERPTS = 40;
const EXEC_MAX_SINGLE_FAILURE_CHARS = 1_200;
const EXEC_MAX_SUMMARY_LINES = 16;
const EXEC_MAX_TAIL_LINES = 10;

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;

function stripAnsi(text: string): string {
  return text.includes('\x1B') ? text.replace(ANSI_ESCAPE_RE, '') : text;
}

function isBinaryOrUnparseableOutput(clean: string, lines: readonly string[]): boolean {
  if (clean.includes('\u0000')) return true;
  const sampleLen = Math.min(clean.length, 8_192);
  let controlCount = 0;
  for (let i = 0; i < sampleLen; i++) {
    const code = clean.charCodeAt(i);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) controlCount++;
  }
  if (sampleLen > 0 && controlCount / sampleLen > 0.05) return true;
  // Unstructured minified / base64 / giant single-line blob: refuse to summarize.
  if (lines.length < 3 && clean.length > 4_000) return true;
  return false;
}

function detectExecParser(command: string | undefined, clean: string, lines: readonly string[]): ExecOutputParserKind {
  const cmd = (command ?? '').toLowerCase();
  if (/\bvitest\b/.test(cmd) || /(?:^|\n)\s*Test Files\s+\d+/.test(clean) || /RUN\s+v\d+\.\d+/.test(clean) && /(?:^|\n)\s*Tests\s+\d+/.test(clean)) {
    return 'vitest';
  }
  if (/\bjest\b/.test(cmd) || /(?:^|\n)\s*Test Suites:\s+/.test(clean) || /(?:^|\n)Ran all test suites\b/.test(clean)) {
    return 'jest';
  }
  if (/\bpytest\b|\bpy\.test\b/.test(cmd) || /=+\s*test session starts\s*=+/i.test(clean) || /=+\s*short test summary info\s*=+/i.test(clean) || /(?:^|\n)collected \d+ items\b/.test(clean)) {
    return 'pytest';
  }
  if (/\bcargo\s+test\b/.test(cmd) || /(?:^|\n)test result:\s+(?:ok|FAILED)\.\s+\d+\s+passed;\s+\d+\s+failed;/i.test(clean)) {
    return 'cargo_test';
  }
  if (/\btsc\b|typecheck/.test(cmd) || /error TS\d{4,5}:/.test(clean) || /(?:^|\n)Found \d+ errors? in \d+ files?\./.test(clean)) {
    return 'tsc';
  }
  if (/\beslint\b/.test(cmd) || /[✖✘]\s+\d+\s+problems?\s+\(\d+\s+errors?,\s+\d+\s+warnings?\)/.test(clean)) {
    return 'eslint';
  }
  if (/\bgit\s+(?:diff|show)\b/.test(cmd) || (/(?:^|\n)diff --git a\/.+ b\/.+/.test(clean) && /(?:^|\n)@@ -\d+/.test(clean))) {
    return 'git_diff';
  }
  if (/\bgit\s+status\b/.test(cmd) || /(?:^|\n)On branch /.test(clean) && /(?:Changes to be committed:|Changes not staged for commit:|Untracked files:|nothing to commit)/.test(clean)) {
    return 'git_status';
  }
  // Check porcelain git status when majority of non-empty lines look like `XY path`.
  const nonEmpty = lines.filter(l => l.trim().length > 0);
  if (nonEmpty.length >= 10) {
    let porcelain = 0;
    for (const line of nonEmpty) {
      if (/^[ MADRCU?!]{2} \S/.test(line) || /^## \S/.test(line)) porcelain++;
    }
    if (porcelain / nonEmpty.length >= 0.85) return 'git_status';
  }
  return 'generic_log';
}

function addCount(counts: ExecOutputCounts, key: keyof ExecOutputCounts, delta: number): void {
  if (!Number.isFinite(delta) || delta < 0) return;
  counts[key] = (counts[key] ?? 0) + delta;
}

const GENERIC_ERROR_LINE_RE =
  /(?:\b(?:error|fatal|fail(?:ed|ure)?|assertionerror|typeerror|referenceerror|syntaxerror|rangeerror|exception|panic(?:ked)?|traceback|expected|actual|received|exit(?:ed)?(?: with)?[ \t]+code\s+[1-9]\d*)\b|\bERR_[A-Z0-9_]+|\bENOENT\b|\bEPERM\b|\bEACCES\b|error TS\d+:|error\[E\d+\])|^\s*(?:at\s+\S+|[✖✘×✗]\s+|FAIL\s+|FAILED\s+|E\s{3,}\S)/i;

const GENERIC_WARNING_LINE_RE = /\bwarn(?:ing)?\b/i;

const GENERIC_SUMMARY_LINE_RE =
  /\b(?:test files|test suites|tests\s+\d+|pass(?:ed)?|skip(?:ped)?|duration|ran \d+ tests|ran all test suites|test result:|found \d+ errors?|problems?|files? changed|exit(?:ed)?(?: with)?[ \t]+code\s+0|built in|compiled successfully|done in)\b/i;

function pushBoundedUnique(target: string[], line: string, max: number): void {
  const trimmed = line.trimEnd();
  if (!trimmed) return;
  if (target.length < max && !target.includes(trimmed)) target.push(trimmed);
}

/**
 * Deterministic local parser for noisy CLI outputs (`output.length >= 2_500`).
 * Preserves 100% of error/failure lines (up to 40 distinct lines; returns `null`
 * if >40 error lines or unparseable so the caller falls back cleanly to raw text).
 * Returns `null` unless `formattedText.length < output.length * 0.65` (>=35% savings).
 */
export function summarizeExecCommandOutput(input: SummarizeExecOutputInput): ExecOutputPacket | null {
  const raw = input.output;
  if (typeof raw !== 'string' || raw.length < EXEC_SUMMARY_MIN_CHARS) return null;

  const clean = stripAnsi(raw);
  const lines = clean.split(/\r?\n/);
  if (isBinaryOrUnparseableOutput(clean, lines)) return null;

  const parser = detectExecParser(input.command, clean, lines);
  const counts: ExecOutputCounts = {};
  const failureExcerpts: string[] = [];
  const failureSet = new Set<string>();
  const recordedLineIndices = new Set<number>();
  const skipGenericLineIndices = new Set<number>();
  const summaryLines: string[] = [];

  const recordFailure = (line: string): boolean => {
    const trimmed = line.trimEnd();
    if (!trimmed) return true;
    if (trimmed.length > EXEC_MAX_SINGLE_FAILURE_CHARS) return false;
    if (failureSet.has(trimmed)) return true;
    if (failureExcerpts.length >= EXEC_MAX_FAILURE_EXCERPTS) return false;
    failureSet.add(trimmed);
    failureExcerpts.push(trimmed);
    return true;
  };

  const recordFailureAt = (lineIndex: number, line: string): boolean => {
    if (recordedLineIndices.has(lineIndex)) return true;
    if (!recordFailure(line)) return false;
    recordedLineIndices.add(lineIndex);
    return true;
  };

  if (parser === 'vitest') {
    let sawTestsSummary = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (!trimmed) continue;

      if (/^Test Files\s+/i.test(trimmed)) {
        pushBoundedUnique(summaryLines, line, EXEC_MAX_SUMMARY_LINES);
        skipGenericLineIndices.add(i);
        continue;
      }
      if (/^Tests\s+/i.test(trimmed) && /\b(?:passed|failed|skipped|todo)\b/i.test(trimmed)) {
        sawTestsSummary = true;
        pushBoundedUnique(summaryLines, line, EXEC_MAX_SUMMARY_LINES);
        skipGenericLineIndices.add(i);
        const p = /(\d+)\s+passed\b/i.exec(trimmed);
        const f = /(\d+)\s+failed\b/i.exec(trimmed);
        const s = /(\d+)\s+(?:skipped|todo)\b/i.exec(trimmed);
        if (p) addCount(counts, 'passed', Number(p[1]));
        if (f) addCount(counts, 'failed', Number(f[1]));
        if (s) addCount(counts, 'skipped', Number(s[1]));
        continue;
      }
      if (/^(?:Start at|Duration|Errors)\s+/i.test(trimmed)) {
        pushBoundedUnique(summaryLines, line, EXEC_MAX_SUMMARY_LINES);
        skipGenericLineIndices.add(i);
        const e = /^Errors\s+(\d+)\s+errors?/i.exec(trimmed);
        if (e) addCount(counts, 'errorCount', Number(e[1]));
        if (/\berrors?\b/i.test(trimmed) && !recordFailureAt(i, line)) return null;
        continue;
      }
      if (/^\s*[✓✔√]\s+/.test(line)) {
        skipGenericLineIndices.add(i);
        continue;
      }
      if (/^(?:FAIL|×|✗|❯|AssertionError|Error:|TypeError:|ReferenceError:|SyntaxError:|Expected|Received|Actual|-\s+Expected|\+\s+Received|Serialized Error)/i.test(trimmed) ||
          /^\s*at\s+\S+/.test(line) ||
          /\b(?:AssertionError|Unhandled Rejection|Unhandled Error)\b/.test(trimmed)) {
        if (!recordFailureAt(i, line)) return null;
      }
    }
    if (!sawTestsSummary) {
      // Fallback: count Test Files passed/failed if Tests line was absent.
      for (const sLine of summaryLines) {
        if (/^\s*Test Files\s+/i.test(sLine)) {
          const p = /(\d+)\s+passed\b/i.exec(sLine);
          const f = /(\d+)\s+failed\b/i.exec(sLine);
          if (p) addCount(counts, 'passed', Number(p[1]));
          if (f) addCount(counts, 'failed', Number(f[1]));
        }
      }
    }
  } else if (parser === 'jest') {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/^Test Suites:/i.test(trimmed) || /^Snapshots:/i.test(trimmed) || /^Time:/i.test(trimmed) || /^Ran all test suites/i.test(trimmed)) {
        pushBoundedUnique(summaryLines, line, EXEC_MAX_SUMMARY_LINES);
        skipGenericLineIndices.add(i);
        continue;
      }
      if (/^Tests:/i.test(trimmed)) {
        pushBoundedUnique(summaryLines, line, EXEC_MAX_SUMMARY_LINES);
        skipGenericLineIndices.add(i);
        const f = /(\d+)\s+failed\b/i.exec(trimmed);
        const p = /(\d+)\s+passed\b/i.exec(trimmed);
        const s = /(\d+)\s+(?:skipped|pending|todo)\b/i.exec(trimmed);
        if (p) addCount(counts, 'passed', Number(p[1]));
        if (f) addCount(counts, 'failed', Number(f[1]));
        if (s) addCount(counts, 'skipped', Number(s[1]));
        continue;
      }
      if (/^\s*(?:PASS|[✓✔√])\s+/.test(line)) {
        skipGenericLineIndices.add(i);
        continue;
      }
      if (/^(?:FAIL\s+|●\s+|✕\s+|Expected:|Received:|AssertionError|Error:|TypeError:|ReferenceError:)/.test(trimmed) ||
          /^\s*at\s+\S+/.test(line)) {
        if (!recordFailureAt(i, line)) return null;
      }
    }
  } else if (parser === 'pytest') {
    let inShortSummary = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/^=+\s*short test summary info\s*=+$/i.test(trimmed)) {
        inShortSummary = true;
        pushBoundedUnique(summaryLines, line, EXEC_MAX_SUMMARY_LINES);
        skipGenericLineIndices.add(i);
        continue;
      }
      if (/^=+\s*.*\bin\s+[\d.]+s\b.*=+$/i.test(trimmed)) {
        inShortSummary = false;
        pushBoundedUnique(summaryLines, line, EXEC_MAX_SUMMARY_LINES);
        skipGenericLineIndices.add(i);
        const p = /(\d+)\s+passed\b/i.exec(trimmed);
        const f = /(\d+)\s+failed\b/i.exec(trimmed);
        const s = /(\d+)\s+skipped\b/i.exec(trimmed);
        const e = /(\d+)\s+errors?\b/i.exec(trimmed);
        const w = /(\d+)\s+warnings?\b/i.exec(trimmed);
        if (p) addCount(counts, 'passed', Number(p[1]));
        if (f) addCount(counts, 'failed', Number(f[1]));
        if (s) addCount(counts, 'skipped', Number(s[1]));
        if (e) addCount(counts, 'errorCount', Number(e[1]));
        if (w) addCount(counts, 'warningCount', Number(w[1]));
        continue;
      }
      if (/^collected \d+ items\b/i.test(trimmed)) {
        pushBoundedUnique(summaryLines, line, EXEC_MAX_SUMMARY_LINES);
        skipGenericLineIndices.add(i);
        continue;
      }
      if (!inShortSummary && /\bPASSED\s*(?:\[\s*\d+%\s*\])?$/.test(trimmed)) {
        skipGenericLineIndices.add(i);
        continue;
      }
      if (inShortSummary || /^(?:FAILED|ERROR)\s+/.test(trimmed) || /^E\s{3,}\S/.test(line) ||
          /^_{3,}\s+\S+.*_{3,}$/.test(trimmed) || /AssertionError|Traceback/.test(trimmed)) {
        if (!recordFailureAt(i, line)) return null;
      }
    }
  } else if (parser === 'cargo_test') {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (!trimmed) continue;
      const resultMatch = /^test result:\s+(?:ok|FAILED)\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored;/i.exec(trimmed);
      if (resultMatch) {
        pushBoundedUnique(summaryLines, line, EXEC_MAX_SUMMARY_LINES);
        skipGenericLineIndices.add(i);
        addCount(counts, 'passed', Number(resultMatch[1]));
        addCount(counts, 'failed', Number(resultMatch[2]));
        addCount(counts, 'skipped', Number(resultMatch[3]));
        continue;
      }
      if (/^running \d+ tests?$/i.test(trimmed) || /^Running\s+/.test(trimmed)) {
        pushBoundedUnique(summaryLines, line, EXEC_MAX_SUMMARY_LINES);
        skipGenericLineIndices.add(i);
        continue;
      }
      if (/^test\s+\S+\s+\.\.\.\s+(?:ok|ignored)$/.test(trimmed)) {
        skipGenericLineIndices.add(i);
        continue;
      }
      if (/\.\.\.\s+FAILED$/.test(trimmed) || /^---- .* stdout ----$/.test(trimmed) ||
          /panicked at|assertion.*failed|^error(?:\[E\d+\])?:/i.test(trimmed)) {
        if (!recordFailureAt(i, line)) return null;
      }
    }
  } else if (parser === 'tsc') {
    let diagErrors = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (!trimmed) continue;
      const found = /^Found (\d+) errors?\b/i.exec(trimmed);
      if (found) {
        pushBoundedUnique(summaryLines, line, EXEC_MAX_SUMMARY_LINES);
        skipGenericLineIndices.add(i);
        continue;
      }
      if (/error TS\d{4,5}:/.test(line)) {
        diagErrors++;
        if (!recordFailureAt(i, line)) return null;
      } else if (failureExcerpts.length > 0 && /^\s{2,}\S/.test(line)) {
        // Preserve indented TypeScript sub-diagnostic lines (e.g. "Type 'X' is not assignable...").
        if (!recordFailureAt(i, line)) return null;
      }
    }
    if (diagErrors > 0) counts.errorCount = diagErrors;
  } else if (parser === 'eslint') {
    let currentFile: string | null = null;
    let currentFileIndex = -1;
    let fileRecorded = false;
    let countedErrors = 0;
    let countedWarnings = 0;
    let sawSummaryCounts = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (!trimmed) continue;
      const summary = /[✖✘]\s+\d+\s+problems?\s+\((\d+)\s+errors?,\s+(\d+)\s+warnings?\)/.exec(trimmed);
      if (summary) {
        sawSummaryCounts = true;
        counts.errorCount = Number(summary[1]);
        counts.warningCount = Number(summary[2]);
        pushBoundedUnique(summaryLines, line, EXEC_MAX_SUMMARY_LINES);
        skipGenericLineIndices.add(i);
        continue;
      }
      const diag = /^\s*\d+:\d+\s+(error|warning)\s+/.exec(line);
      if (diag) {
        if (diag[1] === 'error') countedErrors++;
        else countedWarnings++;
        if (currentFile && !fileRecorded) {
          if (!recordFailureAt(currentFileIndex, currentFile)) return null;
          fileRecorded = true;
        }
        if (!recordFailureAt(i, line)) return null;
        continue;
      }
      if (!/^\s/.test(line) && (/[\\/]/.test(trimmed) || /\.[a-z0-9]+$/i.test(trimmed))) {
        currentFile = trimmed;
        currentFileIndex = i;
        fileRecorded = false;
      }
    }
    if (!sawSummaryCounts) {
      if (countedErrors > 0) counts.errorCount = countedErrors;
      if (countedWarnings > 0) counts.warningCount = countedWarnings;
    }
  } else if (parser === 'git_diff') {
    let filesChanged = 0;
    let insertions = 0;
    let deletions = 0;
    let currentPath: string | null = null;
    let fileIns = 0;
    let fileDel = 0;
    let hunkOldRem = 0;
    let hunkNewRem = 0;
    const perFileStats: string[] = [];

    const flushFile = (): void => {
      if (!currentPath) return;
      perFileStats.push(`${currentPath} (+${fileIns} / -${fileDel})`);
      currentPath = null;
      fileIns = 0;
      fileDel = 0;
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const diffHeader = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      if (diffHeader) {
        flushFile();
        filesChanged++;
        currentPath = diffHeader[2]!;
        hunkOldRem = 0;
        hunkNewRem = 0;
        skipGenericLineIndices.add(i);
        continue;
      }
      const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (hunkHeader) {
        hunkOldRem = hunkHeader[2] !== undefined ? Number(hunkHeader[2]) : 1;
        hunkNewRem = hunkHeader[4] !== undefined ? Number(hunkHeader[4]) : 1;
        skipGenericLineIndices.add(i);
        continue;
      }
      if (/^(?:\+{3}|-{3}) /.test(line) || /^(?:index [0-9a-f]+\.\.[0-9a-f]+|old mode |new mode |deleted file mode |new file mode |rename from |rename to |similarity index |Binary files |\\ No newline at end of file)/.test(line)) {
        skipGenericLineIndices.add(i);
        continue;
      }
      const inHunk = hunkOldRem > 0 || hunkNewRem > 0;
      if (line.startsWith('+')) {
        insertions++;
        fileIns++;
        if (hunkNewRem > 0) hunkNewRem--;
        if (/^\+(?:<{7}|={7}|>{7})/.test(line)) {
          if (!recordFailureAt(i, line)) return null;
        } else if (inHunk) {
          skipGenericLineIndices.add(i);
        }
      } else if (line.startsWith('-')) {
        deletions++;
        fileDel++;
        if (hunkOldRem > 0) hunkOldRem--;
        if (inHunk) skipGenericLineIndices.add(i);
      } else if (inHunk && line.startsWith(' ')) {
        if (hunkOldRem > 0) hunkOldRem--;
        if (hunkNewRem > 0) hunkNewRem--;
        skipGenericLineIndices.add(i);
      } else {
        hunkOldRem = 0;
        hunkNewRem = 0;
        const statLine = /(\d+)\s+files?\s+changed(?:,\s+(\d+)\s+insertions?\(\+\))?(?:,\s+(\d+)\s+deletions?\(-\))?/.exec(line);
        if (statLine) {
          pushBoundedUnique(summaryLines, line, EXEC_MAX_SUMMARY_LINES);
          skipGenericLineIndices.add(i);
        } else if (/^\s*\S+\s+\|\s+(?:\d+\s*[+-]*|Bin\b)/.test(line)) {
          skipGenericLineIndices.add(i);
        }
      }
    }
    flushFile();
    counts.filesChanged = filesChanged;
    counts.insertions = insertions;
    counts.deletions = deletions;
    for (const stat of perFileStats.slice(0, EXEC_MAX_SUMMARY_LINES)) {
      pushBoundedUnique(summaryLines, stat, EXEC_MAX_SUMMARY_LINES);
    }
    if (perFileStats.length > EXEC_MAX_SUMMARY_LINES) {
      summaryLines.push(`... +${perFileStats.length - EXEC_MAX_SUMMARY_LINES} more changed file(s)`);
    }
  } else if (parser === 'git_status') {
    let filesChanged = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/^On branch |^## |^Your branch |^Changes |^Untracked files:|nothing to commit/.test(trimmed)) {
        pushBoundedUnique(summaryLines, line, EXEC_MAX_SUMMARY_LINES);
        skipGenericLineIndices.add(i);
        continue;
      }
      if (/^[ MADRCU?!]{2} \S/.test(line) || /^(?:modified|new file|deleted|renamed|copied|both modified):/.test(trimmed)) {
        filesChanged++;
        if (summaryLines.length < EXEC_MAX_SUMMARY_LINES) summaryLines.push(trimmed);
        if (/^(?:UU|AA|DD|AU|UA|DU|UD) /.test(line) || /^both (?:modified|added|deleted):/.test(trimmed)) {
          if (!recordFailureAt(i, line)) return null;
        } else {
          skipGenericLineIndices.add(i);
        }
      }
    }
    if (filesChanged > 0) counts.filesChanged = filesChanged;
  } else {
    // generic_log
    let errorCount = 0;
    let warningCount = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (GENERIC_ERROR_LINE_RE.test(line)) {
        errorCount++;
        if (!recordFailureAt(i, line)) return null;
      } else if (GENERIC_WARNING_LINE_RE.test(line)) {
        warningCount++;
        if (!recordFailureAt(i, line)) return null;
      } else if (GENERIC_SUMMARY_LINE_RE.test(line)) {
        if (summaryLines.length >= EXEC_MAX_SUMMARY_LINES) summaryLines.shift();
        summaryLines.push(trimmed);
      }
    }
    if (errorCount > 0) counts.errorCount = errorCount;
    if (warningCount > 0) counts.warningCount = warningCount;
  }

  // Additive fallback error capture across every specialized parser so compound `;` commands
  // (e.g. `vitest run; tsc --noEmit` or `git diff; node check.mjs`) and fatal git/shell errors
  // are never silently dropped. Deduplicates by line index and enforces the >40 fail-closed gate.
  if (parser !== 'generic_log') {
    let additiveErrors = 0;
    for (let i = 0; i < lines.length; i++) {
      if (recordedLineIndices.has(i) || skipGenericLineIndices.has(i)) continue;
      const line = lines[i]!;
      if (!line.trim()) continue;
      if (GENERIC_ERROR_LINE_RE.test(line)) {
        additiveErrors++;
        if (!recordFailureAt(i, line)) return null;
      }
    }
    if (additiveErrors > 0 && counts.errorCount === undefined) {
      counts.errorCount = additiveErrors;
    }
  }

  const exitCode = input.exitCode ?? null;
  // Fail closed: never emit a clean summary with zero failure excerpts on a non-zero exit code.
  if (exitCode !== null && exitCode !== 0 && failureExcerpts.length === 0) {
    return null;
  }

  // Trailing orientation lines (up to 10 non-empty lines).
  const tailLines: string[] = [];
  for (let i = lines.length - 1; i >= 0 && tailLines.length < EXEC_MAX_TAIL_LINES; i--) {
    const trimmed = lines[i]!.trimEnd();
    if (!trimmed) continue;
    tailLines.unshift(trimmed.length > 300 ? `${trimmed.slice(0, 297)}...` : trimmed);
  }

  const countParts: string[] = [];
  if (counts.passed !== undefined) countParts.push(`passed=${counts.passed}`);
  if (counts.failed !== undefined) countParts.push(`failed=${counts.failed}`);
  if (counts.skipped !== undefined) countParts.push(`skipped=${counts.skipped}`);
  if (counts.errorCount !== undefined) countParts.push(`errors=${counts.errorCount}`);
  if (counts.warningCount !== undefined) countParts.push(`warnings=${counts.warningCount}`);
  if (counts.filesChanged !== undefined) countParts.push(`filesChanged=${counts.filesChanged}`);
  if (counts.insertions !== undefined || counts.deletions !== undefined) {
    countParts.push(`+${counts.insertions ?? 0}/-${counts.deletions ?? 0}`);
  }

  const compactCmd = input.command ? input.command.replace(/\s+/g, ' ').trim().slice(0, 100) : undefined;
  const parts: string[] = [];
  const headerMeta = [
    `parser=${parser}`,
    ...(exitCode !== null ? [`exit=${exitCode}`] : []),
    ...(compactCmd ? [`cmd=${compactCmd}`] : []),
    `rawChars=${raw.length}`
  ].join(' | ');
  parts.push(`[GemForge Exec Summary | ${headerMeta}]`);
  if (countParts.length > 0) parts.push(`Counts: ${countParts.join(', ')}`);
  if (summaryLines.length > 0) {
    parts.push(`Summary:\n${summaryLines.join('\n')}`);
  }
  if (failureExcerpts.length > 0) {
    parts.push(`Failures/Diagnostics (${failureExcerpts.length}):\n${failureExcerpts.join('\n')}`);
  }
  const seenInBody = new Set<string>([...summaryLines.map(s => s.trim()), ...failureExcerpts.map(s => s.trim())]);
  const distinctTail = tailLines.filter(line => !seenInBody.has(line.trim()));
  if (distinctTail.length > 0) {
    parts.push(`Tail:\n${distinctTail.join('\n')}`);
  }
  if (input.attachmentId || input.sha256) {
    const refParts = [
      ...(input.attachmentId ? [`attachment_id=${input.attachmentId}`] : []),
      ...(input.sha256 ? [`sha256=${input.sha256}`] : [])
    ];
    parts.push(`Archive: ${refParts.join(' ')} (inspect_session_document / read_session_document for exact bytes)`);
  }

  const formattedText = parts.join('\n\n');
  if (formattedText.length >= raw.length * EXEC_SUMMARY_MAX_RATIO) return null;

  return {
    kind: 'gemforge-exec-summary',
    parser,
    exitCode,
    ...(input.command !== undefined ? { command: input.command } : {}),
    counts,
    failureExcerpts,
    summaryLines,
    tailLines,
    rawChars: raw.length,
    summaryChars: formattedText.length,
    savedChars: raw.length - formattedText.length,
    ...(input.attachmentId !== undefined ? { attachmentId: input.attachmentId } : {}),
    ...(input.sha256 !== undefined ? { sha256: input.sha256 } : {}),
    formattedText
  };
}

// ---------------------------------------------------------------------------
// 2. Per-Conversation Bounded Read Ledger (Dedup + Verified Unified Delta)
// ---------------------------------------------------------------------------

export interface RecordedFileReadEntry {
  realPath: string;
  virtualPath: string;
  sha256: string;
  size: number;
  totalLines: number | null;
  startLine: number;
  endLine: number;
  callId?: string | null;
  textIfSmall?: string;
  /** Optional authorization/project/epoch scope key; mismatch refuses receipt reuse. */
  scopeKey?: string;
  /** Optional turn ordinal when full bytes were delivered (enforces recall age ceiling). */
  turnNumber?: number;
  /** Optional conversation estimated tokens when full bytes were delivered. */
  contextTokensEst?: number;
}

export interface RepeatedFileReadQuery {
  realPath: string;
  virtualPath: string;
  sha256: string;
  size: number;
  totalLines: number | null;
  startLine: number;
  endLine: number;
  currentText?: string;
  /** Optional authorization/project/epoch scope key; must match stored entry to reuse receipt. */
  scopeKey?: string;
  /** Optional current turn ordinal (refuses stale receipt past age ceiling). */
  turnNumber?: number;
  /** Optional current estimated conversation tokens (refuses stale receipt after large growth). */
  contextTokensEst?: number;
  /** When true, repeating the same file immediately after a receipt recovers full bytes (context-loss guard). */
  recoverOnRepeatedReceipt?: boolean;
  /** Optional explicit receipt/call id quoted by the caller (e.g. project_evidence known_receipt). */
  expectedCallId?: string;
}

export type RepeatedFileReadMatch =
  | {
      kind: 'unchanged';
      priorCallId: string | null;
      sha256: string;
      startLine: number;
      endLine: number;
      totalLines: number | null;
      receiptText: string;
    }
  | {
      kind: 'delta';
      priorCallId: string | null;
      prevSha256: string;
      sha256: string;
      unifiedDiffText: string;
      savedChars: number;
    };

export interface ConversationReadLedgerOptions {
  maxConversations?: number;
  maxFilesPerConversation?: number;
  maxSnapshotChars?: number;
  maxTotalSnapshotChars?: number;
}

interface DeliveredRange {
  startLine: number;
  endLine: number;
  callId: string | null;
}

interface StoredFileReadState {
  realPath: string;
  virtualPath: string;
  sha256: string;
  size: number;
  totalLines: number | null;
  ranges: DeliveredRange[];
  lastCallId: string | null;
  receiptIds?: Set<string>;
  isFullFile: boolean;
  textIfSmall?: string;
  scopeKey?: string;
  deliveredAtTurn?: number;
  deliveredTokensEst?: number;
  consecutiveReceiptHits: number;
}

const DEFAULT_MAX_CONVERSATIONS = 64;
const DEFAULT_MAX_REQUEST_SCOPES = 32;
const REQUEST_SCOPE_PREFIX = 'request:';
const DEFAULT_MAX_FILES_PER_CONVERSATION = 128;
const DEFAULT_MAX_SNAPSHOT_CHARS = 128 * 1024;
const DEFAULT_MAX_TOTAL_SNAPSHOT_CHARS = 16 * 1024 * 1024;
const MAX_DELTA_RATIO = 0.4;
const MYERS_MAX_EDIT_DISTANCE = 400;
const DIFF_CONTEXT_LINES = 3;
export const MAX_RECEIPT_AGE_TURNS = 24;
export const MAX_RECEIPT_DELTA_TOKENS = 64_000;

function normalizeRealPathKey(realPath: string): string {
  return process.platform === 'win32' ? realPath.toLowerCase() : realPath;
}

function isFullFileCoverage(startLine: number, endLine: number, totalLines: number | null): boolean {
  return startLine === 1 && totalLines !== null && totalLines > 0 && endLine >= totalLines;
}

function mergeRanges(existing: DeliveredRange[], next: DeliveredRange): DeliveredRange[] {
  const combined = [...existing, next].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  const merged: DeliveredRange[] = [];
  for (const item of combined) {
    const prev = merged[merged.length - 1];
    if (!prev || item.startLine > prev.endLine + 1) {
      merged.push({ ...item });
    } else if (item.endLine > prev.endLine) {
      prev.endLine = item.endLine;
      prev.callId = item.callId ?? prev.callId;
    }
  }
  return merged;
}

type DiffOp =
  | { op: 'equal'; oldIdx: number; newIdx: number; line: string }
  | { op: 'del'; oldIdx: number; line: string }
  | { op: 'ins'; newIdx: number; line: string };

/**
 * Bounded Myers O(ND) diff over trimmed middle slice. Returns `null` if edit
 * distance exceeds `MYERS_MAX_EDIT_DISTANCE` (in which case a diff would not
 * beat the 40% compactness gate anyway).
 */
function computeLineDiffOps(oldLines: readonly string[], newLines: readonly string[]): DiffOp[] | null {
  const n = oldLines.length;
  const m = newLines.length;
  let prefix = 0;
  while (prefix < n && prefix < m && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    oldLines[n - 1 - suffix] === newLines[m - 1 - suffix]
  ) {
    suffix++;
  }

  const aLen = n - prefix - suffix;
  const bLen = m - prefix - suffix;
  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ op: 'equal', oldIdx: i, newIdx: i, line: oldLines[i]! });
  }

  if (aLen === 0 && bLen === 0) {
    return ops;
  }

  if (aLen === 0) {
    for (let j = 0; j < bLen; j++) {
      ops.push({ op: 'ins', newIdx: prefix + j, line: newLines[prefix + j]! });
    }
  } else if (bLen === 0) {
    for (let i = 0; i < aLen; i++) {
      ops.push({ op: 'del', oldIdx: prefix + i, line: oldLines[prefix + i]! });
    }
  } else {
    const maxD = Math.min(MYERS_MAX_EDIT_DISTANCE, aLen + bLen);
    const offset = maxD;
    const v = new Int32Array(2 * maxD + 1);
    const trace: Int32Array[] = [];
    let foundD = -1;

    outer: for (let d = 0; d <= maxD; d++) {
      const snap = new Int32Array(2 * d + 1);
      for (let k = -d; k <= d; k += 2) {
        let x: number;
        if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
          x = v[offset + k + 1]!;
        } else {
          x = v[offset + k - 1]! + 1;
        }
        let y = x - k;
        while (x < aLen && y < bLen && oldLines[prefix + x] === newLines[prefix + y]) {
          x++;
          y++;
        }
        v[offset + k] = x;
        snap[k + d] = x;
        if (x === aLen && y === bLen) {
          trace.push(snap);
          foundD = d;
          break outer;
        }
      }
      trace.push(snap);
    }

    if (foundD < 0) return null;

    // Backtrack Myers trace from (aLen, bLen) to (0, 0).
    const middleRev: DiffOp[] = [];
    let x = aLen;
    let y = bLen;
    for (let d = foundD; d > 0; d--) {
      const prevSnap = trace[d - 1]!;
      const prevD = d - 1;
      const k = x - y;
      let prevK: number;
      if (k === -d || (k !== d && prevSnap[k - 1 + prevD]! < prevSnap[k + 1 + prevD]!)) {
        prevK = k + 1;
      } else {
        prevK = k - 1;
      }
      const prevX = prevSnap[prevK + prevD]!;
      const prevY = prevX - prevK;

      while (x > prevX && y > prevY) {
        x--;
        y--;
        middleRev.push({ op: 'equal', oldIdx: prefix + x, newIdx: prefix + y, line: oldLines[prefix + x]! });
      }
      if (x === prevX) {
        y--;
        middleRev.push({ op: 'ins', newIdx: prefix + y, line: newLines[prefix + y]! });
      } else {
        x--;
        middleRev.push({ op: 'del', oldIdx: prefix + x, line: oldLines[prefix + x]! });
      }
    }
    while (x > 0 && y > 0) {
      x--;
      y--;
      middleRev.push({ op: 'equal', oldIdx: prefix + x, newIdx: prefix + y, line: oldLines[prefix + x]! });
    }
    for (let i = middleRev.length - 1; i >= 0; i--) {
      ops.push(middleRev[i]!);
    }
  }

  for (let i = 0; i < suffix; i++) {
    const oldIdx = n - suffix + i;
    const newIdx = m - suffix + i;
    ops.push({ op: 'equal', oldIdx, newIdx, line: oldLines[oldIdx]! });
  }
  return ops;
}

function computeCompactUnifiedDiff(
  prevText: string,
  currentText: string,
  virtualPath: string,
  prevSha256: string,
  currSha256: string,
  priorCallId: string | null,
  totalLines: number | null
): string | null {
  const oldLines = prevText.split('\n');
  const newLines = currentText.split('\n');
  const ops = computeLineDiffOps(oldLines, newLines);
  if (!ops) return null;

  // Locate non-equal op spans and expand with context lines, merging touching hunks.
  const changeIndexes: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.op !== 'equal') changeIndexes.push(i);
  }
  if (changeIndexes.length === 0) return null;

  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndexes) {
    const start = Math.max(0, idx - DIFF_CONTEXT_LINES);
    const end = Math.min(ops.length - 1, idx + DIFF_CONTEXT_LINES);
    const last = hunks[hunks.length - 1];
    if (!last || start > last.end + 1) {
      hunks.push({ start, end });
    } else if (end > last.end) {
      last.end = end;
    }
  }

  const out: string[] = [
    `--- ${virtualPath} (prev sha256:${prevSha256.slice(0, 12)}${priorCallId ? `, ref:${priorCallId}` : ''})`,
    `+++ ${virtualPath} (curr sha256:${currSha256.slice(0, 12)}, ${totalLines ?? newLines.length} lines)`
  ];

  for (const hunk of hunks) {
    let oldCount = 0;
    let newCount = 0;
    let firstOld = -1;
    let firstNew = -1;
    const body: string[] = [];

    for (let i = hunk.start; i <= hunk.end; i++) {
      const item = ops[i]!;
      if (item.op === 'equal') {
        if (firstOld < 0) firstOld = item.oldIdx + 1;
        if (firstNew < 0) firstNew = item.newIdx + 1;
        oldCount++;
        newCount++;
        body.push(` ${item.line}`);
      } else if (item.op === 'del') {
        if (firstOld < 0) firstOld = item.oldIdx + 1;
        oldCount++;
        body.push(`-${item.line}`);
      } else {
        if (firstNew < 0) firstNew = item.newIdx + 1;
        newCount++;
        body.push(`+${item.line}`);
      }
    }

    // Standard unified diff anchor for pure insertion/deletion hunks.
    if (firstOld < 0) {
      let prevOld = 0;
      for (let i = hunk.start - 1; i >= 0; i--) {
        const op = ops[i]!;
        if (op.op !== 'ins') {
          prevOld = op.oldIdx + 1;
          break;
        }
      }
      firstOld = prevOld;
    }
    if (firstNew < 0) {
      let prevNew = 0;
      for (let i = hunk.start - 1; i >= 0; i--) {
        const op = ops[i]!;
        if (op.op !== 'del') {
          prevNew = op.newIdx + 1;
          break;
        }
      }
      firstNew = prevNew;
    }

    out.push(`@@ -${firstOld},${oldCount} +${firstNew},${newCount} @@`);
    out.push(...body);
  }

  return out.join('\n');
}

export class ConversationReadLedger {
  private readonly maxConversations: number;
  private readonly maxRequestScopes: number;
  private readonly maxFilesPerConversation: number;
  private readonly maxSnapshotChars: number;
  private readonly maxTotalSnapshotChars: number;
  private readonly conversations = new Map<string, Map<string, StoredFileReadState>>();
  private readonly requestScopes = new Map<string, Map<string, StoredFileReadState>>();
  private totalSnapshotChars = 0;

  constructor(options: ConversationReadLedgerOptions = {}) {
    this.maxConversations = Math.max(1, Math.floor(options.maxConversations ?? DEFAULT_MAX_CONVERSATIONS));
    this.maxRequestScopes = DEFAULT_MAX_REQUEST_SCOPES;
    this.maxFilesPerConversation = Math.max(1, Math.floor(options.maxFilesPerConversation ?? DEFAULT_MAX_FILES_PER_CONVERSATION));
    this.maxSnapshotChars = Math.max(1_024, Math.floor(options.maxSnapshotChars ?? DEFAULT_MAX_SNAPSHOT_CHARS));
    this.maxTotalSnapshotChars = Math.max(this.maxSnapshotChars, Math.floor(options.maxTotalSnapshotChars ?? DEFAULT_MAX_TOTAL_SNAPSHOT_CHARS));
  }

  private bucketFor(id: string): { store: Map<string, Map<string, StoredFileReadState>>; cap: number } {
    return id.startsWith(REQUEST_SCOPE_PREFIX)
      ? { store: this.requestScopes, cap: this.maxRequestScopes }
      : { store: this.conversations, cap: this.maxConversations };
  }

  recordFileRead(conversationId: string, entry: RecordedFileReadEntry): void {
    if (!conversationId || !entry.realPath || !entry.sha256) return;
    if (entry.endLine < entry.startLine) return;

    const { store, cap } = this.bucketFor(conversationId);
    let files = store.get(conversationId);
    if (files) {
      // Refresh LRU position.
      store.delete(conversationId);
      store.set(conversationId, files);
    } else {
      while (store.size >= cap) {
        const oldestConv = store.keys().next().value;
        if (oldestConv === undefined) break;
        this.deleteConversation(oldestConv);
      }
      files = new Map();
      store.set(conversationId, files);
    }

    const key = normalizeRealPathKey(entry.realPath);
    const existing = files.get(key);
    const callId = entry.callId ?? null;
    const isFull = isFullFileCoverage(entry.startLine, entry.endLine, entry.totalLines);
    const eligibleSnapshot =
      isFull && typeof entry.textIfSmall === 'string' && entry.textIfSmall.length <= this.maxSnapshotChars
        ? entry.textIfSmall
        : undefined;

    if (existing) {
      files.delete(key);
      if (existing.textIfSmall !== undefined) {
        this.totalSnapshotChars -= existing.textIfSmall.length;
      }
    } else {
      while (files.size >= this.maxFilesPerConversation) {
        const oldestFile = files.keys().next().value;
        if (oldestFile === undefined) break;
        const evicted = files.get(oldestFile);
        if (evicted?.textIfSmall !== undefined) {
          this.totalSnapshotChars -= evicted.textIfSmall.length;
        }
        files.delete(oldestFile);
      }
    }

    let nextState: StoredFileReadState;
    const sameScope = (existing?.scopeKey ?? '') === (entry.scopeKey ?? '');
    if (existing && sameScope && existing.sha256 === entry.sha256) {
      const mergedRanges = mergeRanges(existing.ranges, {
        startLine: entry.startLine,
        endLine: entry.endLine,
        callId
      });
      const mergedFull =
        existing.isFullFile ||
        isFull ||
        (entry.totalLines !== null &&
          mergedRanges.some(r => r.startLine === 1 && r.endLine >= entry.totalLines!));
      const keptSnapshot = eligibleSnapshot ?? existing.textIfSmall;
      const nextReceiptIds = new Set<string>(existing.receiptIds ?? (existing.lastCallId ? [existing.lastCallId] : []));
      if (callId) {
        nextReceiptIds.delete(callId);
        nextReceiptIds.add(callId);
        while (nextReceiptIds.size > 32) {
          const oldest = nextReceiptIds.values().next().value;
          if (oldest === undefined) break;
          nextReceiptIds.delete(oldest);
        }
      }
      nextState = {
        realPath: entry.realPath,
        virtualPath: entry.virtualPath,
        sha256: entry.sha256,
        size: entry.size,
        totalLines: entry.totalLines ?? existing.totalLines,
        ranges: mergedRanges,
        lastCallId: callId ?? existing.lastCallId,
        receiptIds: nextReceiptIds,
        isFullFile: mergedFull,
        consecutiveReceiptHits: 0,
        ...(entry.scopeKey !== undefined ? { scopeKey: entry.scopeKey } : existing.scopeKey !== undefined ? { scopeKey: existing.scopeKey } : {}),
        ...(entry.turnNumber !== undefined ? { deliveredAtTurn: entry.turnNumber } : existing.deliveredAtTurn !== undefined ? { deliveredAtTurn: existing.deliveredAtTurn } : {}),
        ...(entry.contextTokensEst !== undefined ? { deliveredTokensEst: entry.contextTokensEst } : existing.deliveredTokensEst !== undefined ? { deliveredTokensEst: existing.deliveredTokensEst } : {}),
        ...(keptSnapshot !== undefined ? { textIfSmall: keptSnapshot } : {})
      };
    } else {
      nextState = {
        realPath: entry.realPath,
        virtualPath: entry.virtualPath,
        sha256: entry.sha256,
        size: entry.size,
        totalLines: entry.totalLines,
        ranges: [{ startLine: entry.startLine, endLine: entry.endLine, callId }],
        lastCallId: callId,
        receiptIds: callId ? new Set<string>([callId]) : new Set<string>(),
        isFullFile: isFull,
        consecutiveReceiptHits: 0,
        ...(entry.scopeKey !== undefined ? { scopeKey: entry.scopeKey } : {}),
        ...(entry.turnNumber !== undefined ? { deliveredAtTurn: entry.turnNumber } : {}),
        ...(entry.contextTokensEst !== undefined ? { deliveredTokensEst: entry.contextTokensEst } : {}),
        ...(eligibleSnapshot !== undefined ? { textIfSmall: eligibleSnapshot } : {})
      };
    }

    if (nextState.textIfSmall !== undefined) {
      this.totalSnapshotChars += nextState.textIfSmall.length;
    }
    files.set(key, nextState);
    this.enforceSnapshotCap(conversationId, key);
  }

  checkRepeatedFileRead(conversationId: string, query: RepeatedFileReadQuery): RepeatedFileReadMatch | null {
    if (!conversationId || !query.realPath || !query.sha256) return null;
    if (query.endLine < query.startLine) return null;

    const { store } = this.bucketFor(conversationId);
    const files = store.get(conversationId);
    if (!files) return null;

    const key = normalizeRealPathKey(query.realPath);
    const prev = files.get(key);
    if (!prev) return null;

    // Refresh LRU positions on access.
    store.delete(conversationId);
    store.set(conversationId, files);
    files.delete(key);
    files.set(key, prev);

    // Authorization / project / lock / epoch scope mismatch -> fail closed (never reuse receipt).
    if (query.scopeKey !== undefined && prev.scopeKey !== undefined && prev.scopeKey !== query.scopeKey) {
      return null;
    }

    // Recall age ceiling: never assume the model still holds file contents after long context drift.
    if (
      typeof query.turnNumber === 'number' &&
      typeof prev.deliveredAtTurn === 'number' &&
      query.turnNumber - prev.deliveredAtTurn > MAX_RECEIPT_AGE_TURNS
    ) {
      return null;
    }
    if (
      typeof query.contextTokensEst === 'number' &&
      typeof prev.deliveredTokensEst === 'number' &&
      query.contextTokensEst - prev.deliveredTokensEst > MAX_RECEIPT_DELTA_TOKENS
    ) {
      return null;
    }

    if (prev.sha256 === query.sha256) {
      const covering = prev.ranges.find(
        range => range.startLine <= query.startLine && range.endLine >= query.endLine
      );
      if (!covering) return null;
      let priorCallId = covering.callId ?? prev.lastCallId ?? null;
      if (query.expectedCallId) {
        const hasReceipt =
          prev.receiptIds?.has(query.expectedCallId) === true ||
          covering.callId === query.expectedCallId ||
          prev.lastCallId === query.expectedCallId;
        if (!hasReceipt) return null;
        priorCallId = query.expectedCallId;
      } else {
        // Context-loss escape hatch: if the caller just received an unchanged receipt and asks for
        // this exact file again immediately, deliver fresh full content instead of trapping it.
        if (query.recoverOnRepeatedReceipt === true && prev.consecutiveReceiptHits >= 1) {
          prev.consecutiveReceiptHits = 0;
          return null;
        }
        prev.consecutiveReceiptHits++;
      }
      const totalLabel = query.totalLines !== null ? ` of ${query.totalLines}` : '';
      const refLabel = priorCallId ? `, ref:${priorCallId}` : '';
      const receiptText =
        `--- ${query.virtualPath} — unchanged (lines ${query.startLine}-${query.endLine}${totalLabel}, sha256:${query.sha256.slice(0, 12)}${refLabel}) ---\n` +
        '(exact bytes already delivered in this conversation; unchanged on disk)';
      return {
        kind: 'unchanged',
        priorCallId,
        sha256: query.sha256,
        startLine: query.startLine,
        endLine: query.endLine,
        totalLines: query.totalLines,
        receiptText
      };
    }

    // File changed on disk since last read in this conversation -> attempt verified compact delta.
    const queryFull = isFullFileCoverage(query.startLine, query.endLine, query.totalLines);
    if (
      !prev.isFullFile ||
      !queryFull ||
      typeof prev.textIfSmall !== 'string' ||
      typeof query.currentText !== 'string' ||
      prev.textIfSmall.length > this.maxSnapshotChars ||
      query.currentText.length > this.maxSnapshotChars ||
      query.currentText.length === 0
    ) {
      return null;
    }

    const unifiedDiffText = computeCompactUnifiedDiff(
      prev.textIfSmall,
      query.currentText,
      query.virtualPath,
      prev.sha256,
      query.sha256,
      prev.lastCallId,
      query.totalLines
    );
    if (!unifiedDiffText) return null;
    if (unifiedDiffText.length >= query.currentText.length * MAX_DELTA_RATIO) return null;

    return {
      kind: 'delta',
      priorCallId: prev.lastCallId,
      prevSha256: prev.sha256,
      sha256: query.sha256,
      unifiedDiffText,
      savedChars: query.currentText.length - unifiedDiffText.length
    };
  }

  invalidateFile(conversationId: string, realPath: string): void {
    const { store } = this.bucketFor(conversationId);
    const files = store.get(conversationId);
    if (!files || !realPath) return;
    const key = normalizeRealPathKey(realPath);
    const existing = files.get(key);
    if (!existing) return;
    if (existing.textIfSmall !== undefined) {
      this.totalSnapshotChars -= existing.textIfSmall.length;
    }
    files.delete(key);
  }

  clear(conversationId?: string): void {
    if (conversationId === undefined) {
      this.conversations.clear();
      this.requestScopes.clear();
      this.totalSnapshotChars = 0;
      return;
    }
    this.deleteConversation(conversationId);
  }

  stats(): { conversations: number; files: number; snapshotChars: number } {
    let files = 0;
    for (const map of this.conversations.values()) files += map.size;
    for (const map of this.requestScopes.values()) files += map.size;
    return {
      conversations: this.conversations.size,
      files,
      snapshotChars: this.totalSnapshotChars
    };
  }

  private deleteConversation(conversationId: string): void {
    const { store } = this.bucketFor(conversationId);
    const files = store.get(conversationId);
    if (!files) return;
    for (const state of files.values()) {
      if (state.textIfSmall !== undefined) {
        this.totalSnapshotChars -= state.textIfSmall.length;
      }
    }
    store.delete(conversationId);
  }

  private enforceSnapshotCap(keepConversationId: string, keepFileKey: string): void {
    if (this.totalSnapshotChars <= this.maxTotalSnapshotChars) return;
    for (const store of [this.requestScopes, this.conversations]) {
      for (const [convId, files] of store) {
        for (const [fileKey, state] of files) {
          if (this.totalSnapshotChars <= this.maxTotalSnapshotChars) return;
          if (convId === keepConversationId && fileKey === keepFileKey) continue;
          if (state.textIfSmall !== undefined) {
            this.totalSnapshotChars -= state.textIfSmall.length;
            delete state.textIfSmall;
          }
        }
      }
    }
  }
}

export const conversationReadLedger = new ConversationReadLedger();

export function clearConversationReadLedger(conversationId?: string): void {
  conversationReadLedger.clear(conversationId);
}

// ---------------------------------------------------------------------------
// 3. Compact Goal Judge Evidence Packager
// ---------------------------------------------------------------------------

export interface GoalJudgePlanStep {
  step: string;
  status: string;
}

export interface GoalJudgeReceipt {
  command?: string;
  tool?: string;
  exitCode?: number | null;
  outcome: string;
  time?: number;
}

export interface GoalJudgeWorkerSummary {
  id: string;
  label?: string;
  state: string;
  provider?: string;
  model?: string | null;
  summary?: string | null;
}

export interface GoalJudgeTurn {
  role: 'user' | 'assistant' | 'system';
  text: string;
  time?: number;
  toolCallCount?: number;
}

export interface GoalJudgeEvidenceInput {
  originalGoal: string;
  planSteps?: ReadonlyArray<GoalJudgePlanStep>;
  receipts?: ReadonlyArray<GoalJudgeReceipt>;
  workers?: ReadonlyArray<GoalJudgeWorkerSummary>;
  turns?: ReadonlyArray<GoalJudgeTurn>;
  maxChars?: number;
}

export interface GoalJudgeEvidencePacket {
  text: string;
  originalChars: number;
  packetChars: number;
  savedChars: number;
  includedPlanSteps: number;
  includedReceipts: number;
  pinnedConstraints: string[];
}

const DEFAULT_GOAL_JUDGE_MAX_CHARS = 18_000;
const MIN_GOAL_JUDGE_MAX_CHARS = 1_000;
const PINNED_CONSTRAINT_RE =
  /\b(?:never|do not|don't|must not|must|always|only|forbid(?:den)?|prohibit(?:ed)?)\b|không được|tuyệt đối/i;
const MAX_PINNED_CONSTRAINTS = 16;
const MAX_RECENT_VERBATIM_TURNS = 4;

function clipMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 20) return text.slice(0, Math.max(0, maxChars));
  const head = Math.floor((maxChars - 15) * 0.65);
  const tail = maxChars - 15 - head;
  return `${text.slice(0, head)}\n...[truncated]...\n${text.slice(text.length - tail)}`;
}

function compactOneLine(text: string, maxChars: number): string {
  const single = text.replace(/\s+/g, ' ').trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, Math.max(0, maxChars - 3))}...`;
}

function extractPinnedConstraints(originalGoal: string, turns: ReadonlyArray<GoalJudgeTurn>): string[] {
  const sources: string[] = [originalGoal];
  for (const turn of turns) {
    if (turn.role === 'user' && turn.text) sources.push(turn.text);
  }
  const seen = new Set<string>();
  const pinned: string[] = [];

  for (const source of sources) {
    const rawLines = source.split(/\r?\n/);
    for (const rawLine of rawLines) {
      const cleaned = rawLine.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim();
      if (!cleaned || !PINNED_CONSTRAINT_RE.test(cleaned)) continue;
      const clipped = compactOneLine(cleaned, 240);
      const normKey = clipped.toLowerCase();
      if (seen.has(normKey)) continue;
      seen.add(normKey);
      pinned.push(clipped);
      if (pinned.length >= MAX_PINNED_CONSTRAINTS) return pinned;
    }
  }
  return pinned;
}

export function buildGoalJudgeEvidencePacket(input: GoalJudgeEvidenceInput): GoalJudgeEvidencePacket {
  const maxChars = Math.max(MIN_GOAL_JUDGE_MAX_CHARS, Math.floor(input.maxChars ?? DEFAULT_GOAL_JUDGE_MAX_CHARS));
  const planSteps = input.planSteps ?? [];
  const receipts = input.receipts ?? [];
  const workers = input.workers ?? [];
  const turns = input.turns ?? [];

  let originalChars = input.originalGoal.length;
  for (const step of planSteps) originalChars += step.step.length + step.status.length + 4;
  for (const r of receipts) originalChars += (r.command?.length ?? 0) + (r.tool?.length ?? 0) + r.outcome.length + 16;
  for (const w of workers) originalChars += w.id.length + (w.label?.length ?? 0) + w.state.length + (w.summary?.length ?? 0) + 12;
  for (const t of turns) originalChars += t.text.length + t.role.length + 8;

  const pinnedConstraints = extractPinnedConstraints(input.originalGoal, turns);

  // (1) Original Goal + Pinned Standing Constraints
  const goalBudget = Math.min(2_600, Math.floor(maxChars * 0.22));
  const goalBlock = `## Goal\n${clipMiddle(input.originalGoal.trim(), goalBudget)}`;
  const constraintsBlock =
    pinnedConstraints.length > 0
      ? `## Pinned Constraints\n${pinnedConstraints.map(c => `- ${c}`).join('\n')}`
      : '';

  // (2) Active update_plan checklist
  let includedPlanSteps = 0;
  let planBlock = '';
  if (planSteps.length > 0) {
    const planLines: string[] = [];
    let completed = 0;
    for (const step of planSteps) {
      if (step.status === 'completed' || step.status === 'done') completed++;
      planLines.push(`- [${step.status}] ${compactOneLine(step.step, 200)}`);
      includedPlanSteps++;
    }
    planBlock = `## Plan (${completed}/${planSteps.length} completed)\n${planLines.join('\n')}`;
  }

  // (3) Latest verification / exec receipts (newest 12)
  const latestReceipts = receipts.slice(-12);
  let includedReceipts = 0;
  let receiptsBlock = '';
  if (latestReceipts.length > 0) {
    const receiptLines: string[] = [];
    for (const r of latestReceipts) {
      const label = r.command ? compactOneLine(r.command, 100) : (r.tool ?? 'tool');
      const exitLabel = r.exitCode !== undefined && r.exitCode !== null ? ` exit=${r.exitCode}` : '';
      receiptLines.push(`- [${label}${exitLabel}] ${compactOneLine(r.outcome, 240)}`);
      includedReceipts++;
    }
    receiptsBlock = `## Verification Receipts (${includedReceipts}/${receipts.length})\n${receiptLines.join('\n')}`;
  }

  // (4) Active / completed worker summaries
  let workersBlock = '';
  if (workers.length > 0) {
    const workerLines = workers.slice(-16).map(w => {
      const meta = [w.label, w.state, w.provider, w.model].filter(Boolean).join(', ');
      const body = w.summary ? `: ${compactOneLine(w.summary, 280)}` : '';
      return `- ${w.id} (${meta})${body}`;
    });
    workersBlock = `## Workers\n${workerLines.join('\n')}`;
  }

  const fixedSections = [goalBlock, constraintsBlock, planBlock, receiptsBlock, workersBlock].filter(Boolean);
  let fixedText = fixedSections.join('\n\n');
  const maxFixed = Math.floor(maxChars * 0.55);
  if (fixedText.length > maxFixed) {
    fixedText = clipMiddle(fixedText, maxFixed);
  }

  // (5) Turns: recent 4 verbatim within remaining budget + 1-line digest of older turns
  const remainingBudget = Math.max(0, maxChars - fixedText.length - 4);
  const splitAt = Math.max(0, turns.length - MAX_RECENT_VERBATIM_TURNS);
  const olderTurns = turns.slice(0, splitAt);
  const recentTurns = turns.slice(splitAt);

  let olderBlock = '';
  let recentBlock = '';

  if (remainingBudget > 80 && (olderTurns.length > 0 || recentTurns.length > 0)) {
    const olderBudget = olderTurns.length > 0 ? Math.min(Math.floor(remainingBudget * 0.25), 3_000) : 0;
    if (olderTurns.length > 0 && olderBudget > 60) {
      const olderLines: string[] = [];
      let used = '## Earlier Turns (1-line digest)\n'.length;
      // Prefer newest older turns when many exist, preserving chronological order.
      for (let i = olderTurns.length - 1; i >= 0; i--) {
        const t = olderTurns[i]!;
        const toolTag = t.toolCallCount ? ` tools=${t.toolCallCount}` : '';
        const line = `- #${i + 1} [${t.role}${toolTag}] ${compactOneLine(t.text, 140)}`;
        if (used + line.length + 1 > olderBudget) break;
        olderLines.unshift(line);
        used += line.length + 1;
      }
      if (olderLines.length > 0) {
        const omittedCount = olderTurns.length - olderLines.length;
        const omittedNote = omittedCount > 0 ? `- (${omittedCount} earlier turn(s) omitted)\n` : '';
        olderBlock = `## Earlier Turns (1-line digest)\n${omittedNote}${olderLines.join('\n')}`;
      }
    }

    const recentBudget = Math.max(0, remainingBudget - (olderBlock ? olderBlock.length + 2 : 0));
    if (recentTurns.length > 0 && recentBudget > 60) {
      const header = `## Recent Turns (last ${recentTurns.length})\n`;
      const avail = Math.max(0, recentBudget - header.length);
      const formattedRecent = recentTurns.map((t, idx) => {
        const turnNo = splitAt + idx + 1;
        const toolTag = t.toolCallCount ? ` tools=${t.toolCallCount}` : '';
        return `### Turn #${turnNo} (${t.role}${toolTag})\n${t.text.trim()}`;
      });
      const joinedRecent = formattedRecent.join('\n\n');
      if (joinedRecent.length <= avail) {
        recentBlock = `${header}${joinedRecent}`;
      } else {
        // Prioritize preserving the newest turn most completely, sharing budget across recent turns.
        const perOlderRecent = Math.max(200, Math.floor(avail / Math.max(1, formattedRecent.length + 1)));
        const clipped: string[] = [];
        let spent = 0;
        for (let i = 0; i < formattedRecent.length; i++) {
          const isLast = i === formattedRecent.length - 1;
          const cap = isLast
            ? Math.max(200, avail - spent - (clipped.length > 0 ? 2 : 0))
            : Math.min(formattedRecent[i]!.length, perOlderRecent);
          const chunk = clipMiddle(formattedRecent[i]!, cap);
          clipped.push(chunk);
          spent += chunk.length + 2;
        }
        recentBlock = `${header}${clipped.join('\n\n')}`;
      }
    }
  }

  let text = [fixedText, olderBlock, recentBlock].filter(Boolean).join('\n\n');
  if (text.length > maxChars) {
    text = text.slice(0, maxChars);
  }

  return {
    text,
    originalChars,
    packetChars: text.length,
    savedChars: Math.max(0, originalChars - text.length),
    includedPlanSteps,
    includedReceipts,
    pinnedConstraints
  };
}

// ---------------------------------------------------------------------------
// 4. Deterministic Pre-LLM Goal Short-Circuit Classifier
// ---------------------------------------------------------------------------

export type DeterministicGoalVerdict = 'WAITING' | 'NOT_READY' | 'CALL_JUDGE' | 'VERIFIED_COMPLETE';

export interface DeterministicGoalShortCircuitInput {
  planSteps: ReadonlyArray<{ step: string; status: string }>;
  activeWorkers: number;
  openUserRequests: number;
  lastVerificationExitCode: number | null;
  consecutiveNoToolFollowups: number;
  latestAssistantText: string;
  previousAssistantText: string | null;
  /** True only when an explicit wait barrier or required critical-path worker is still unresolved. */
  hasUnresolvedRequiredDependency?: boolean;
  /** Optional active worker IDs matched against `requiredWorkerIds`. */
  activeWorkerIds?: readonly string[];
  /** Optional required critical-path worker IDs; unrelated active workers never trigger WAITING. */
  requiredWorkerIds?: readonly string[];
  /** True only when a configured mandatory verification check has not passed on the current mutated workspace revision. */
  mandatoryVerificationPending?: boolean;
  /** True when a non-zero exit code came from an expected negative test (never treated as NOT_READY). */
  expectedNegativeTest?: boolean;
  /** True when a non-zero exit code was explicitly marked benign (never treated as NOT_READY). */
  benignExit?: boolean;
  /** Must be explicitly set to false to allow VERIFIED_COMPLETE; true or undefined fails closed to CALL_JUDGE. */
  requiresSemanticAcceptance?: boolean;
}

export interface DeterministicGoalShortCircuitResult {
  verdict: DeterministicGoalVerdict;
  action: 'none' | 'stop_repeated_no_progress' | 'verify_complete_hint';
  reason: string;
}

function hasExplicitRequiredDependency(input: DeterministicGoalShortCircuitInput): boolean {
  if (input.hasUnresolvedRequiredDependency === true) return true;
  if (input.hasUnresolvedRequiredDependency === false) return false;
  if (input.requiredWorkerIds !== undefined) {
    if (input.requiredWorkerIds.length === 0) return false;
    if (input.activeWorkerIds !== undefined) {
      const activeSet = new Set(input.activeWorkerIds);
      return input.requiredWorkerIds.some(id => activeSet.has(id));
    }
    return input.activeWorkers > 0;
  }
  return false;
}

function normalizeForSimilarity(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function tokenJaccardSimilarity(a: string, b: string): number {
  const normA = normalizeForSimilarity(a);
  const normB = normalizeForSimilarity(b);
  if (!normA && !normB) return 1;
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  const shorter = normA.length <= normB.length ? normA : normB;
  const longer = normA.length <= normB.length ? normB : normA;
  if (longer.includes(shorter) && shorter.length / longer.length >= 0.8) return 0.9;

  const setA = new Set(normA.split(/[^a-z0-9_\u00C0-\u024F\u1E00-\u1EFF]+/).filter(t => t.length > 1));
  const setB = new Set(normB.split(/[^a-z0-9_\u00C0-\u024F\u1E00-\u1EFF]+/).filter(t => t.length > 1));
  if (setA.size === 0 && setB.size === 0) return normA === normB ? 1 : 0;
  let inter = 0;
  for (const token of setA) {
    if (setB.has(token)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

const UNFINISHED_ASSISTANT_RE =
  /(?<![\p{L}\p{N}_])(?:still failing|not yet verified|not yet|todo|blocked|unable to|failed to|remaining work|next i will|let me now|still need to|pending|partially implemented|could not finish|left for follow-?up|chưa xong|còn thiếu|tiếp tục sau|tạm dừng|chưa hoàn thành)(?![\p{L}\p{N}_])/iu;

export function classifyDeterministicGoalShortCircuit(
  input: DeterministicGoalShortCircuitInput
): DeterministicGoalShortCircuitResult {
  // 1. WAITING: strictly only for an unresolved required critical-path dependency / explicit wait barrier.
  if (hasExplicitRequiredDependency(input)) {
    return {
      verdict: 'WAITING',
      action: 'none',
      reason: 'unresolved_required_dependency'
    };
  }

  // 2. Expected negative tests and benign non-zero exits NEVER trigger NOT_READY; defer to Goal Judge.
  const hasNonZeroVerificationExit =
    input.lastVerificationExitCode !== null && input.lastVerificationExitCode !== 0;
  if (
    (input.expectedNegativeTest === true || input.benignExit === true) &&
    (hasNonZeroVerificationExit || input.mandatoryVerificationPending === true)
  ) {
    return {
      verdict: 'CALL_JUDGE',
      action: 'none',
      reason: input.expectedNegativeTest === true
        ? 'expected_negative_test_exit'
        : 'benign_non_zero_exit'
    };
  }

  // 3. NOT_READY: strictly only when a configured mandatory verification check is still pending on the current revision.
  if (input.mandatoryVerificationPending === true) {
    return {
      verdict: 'NOT_READY',
      action: 'none',
      reason: 'mandatory_verification_pending'
    };
  }

  // 4. Unrelated or unspecified active workers defer to the Goal Judge (NOT WAITING),
  //    while preserving `action: 'none'` so repeat-stall never stops a run with active workers.
  if (input.activeWorkers > 0) {
    return {
      verdict: 'CALL_JUDGE',
      action: 'none',
      reason: 'active_workers_running'
    };
  }
  if (input.openUserRequests > 0) {
    return {
      verdict: 'CALL_JUDGE',
      action: 'none',
      reason: 'open_user_requests_pending'
    };
  }

  if (input.consecutiveNoToolFollowups >= 3) {
    return {
      verdict: 'CALL_JUDGE',
      action: 'stop_repeated_no_progress',
      reason: `consecutive_no_tool_followups_${input.consecutiveNoToolFollowups}`
    };
  }

  if (input.consecutiveNoToolFollowups >= 2 && input.previousAssistantText !== null) {
    const similarity = tokenJaccardSimilarity(input.latestAssistantText, input.previousAssistantText);
    if (similarity >= 0.8) {
      return {
        verdict: 'CALL_JUDGE',
        action: 'stop_repeated_no_progress',
        reason: `repeated_no_tool_reply_similarity_${similarity.toFixed(2)}`
      };
    }
  }

  const hasCompletedStep = input.planSteps.some(
    step => step.status === 'completed' || step.status === 'done'
  );
  if (
    input.planSteps.length > 0 &&
    hasCompletedStep &&
    input.planSteps.every(step => step.status === 'completed' || step.status === 'done' || step.status === 'skipped') &&
    input.lastVerificationExitCode === 0 &&
    input.expectedNegativeTest !== true &&
    input.benignExit !== true &&
    input.latestAssistantText.trim().length > 0 &&
    !UNFINISHED_ASSISTANT_RE.test(input.latestAssistantText)
  ) {
    // Fail closed: require explicit `requiresSemanticAcceptance === false` before auto-declaring VERIFIED_COMPLETE.
    if (input.requiresSemanticAcceptance !== false) {
      return {
        verdict: 'CALL_JUDGE',
        action: 'none',
        reason: 'requires_semantic_acceptance'
      };
    }
    return {
      verdict: 'VERIFIED_COMPLETE',
      action: 'verify_complete_hint',
      reason: 'all_plan_steps_completed_and_verification_passed'
    };
  }

  return {
    verdict: 'CALL_JUDGE',
    action: 'none',
    reason: 'requires_goal_judge'
  };
}

// ---------------------------------------------------------------------------
// 5. Conservative Fail-Closed Trivial Step Diff Classifier
// ---------------------------------------------------------------------------

export interface StepDiffFileInput {
  path: string;
  added: number;
  removed: number;
  diff?: string | null;
}

export interface TrivialStepDiffResult {
  trivial: boolean;
  reason: string;
}

const TRIVIAL_DIFF_MAX_CHANGED_LINES = 25;

// Fail-closed deny-list for security, authority, bridge, goal, store, durable,
// extension, config, and critical infrastructure paths.
const PROTECTED_PATH_RE =
  /(?:^|[/._-])(?:security|authority|auth|secret|secrets|redact|redaction|sandbox|policy|allowlist|permission|permissions|project-lock|lock|bridge|goal|store|durable|extension|config|kernel|preload|ipc|tunnel|handoff|continuation|manifest|env|dockerfile|makefile)(?:$|[/._-])|(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig[^/]*\.json|vite\.config\.[^/]+|electron-builder[^/]*)$/i;

const DOC_EXTENSION_RE = /\.(?:md|mdx|txt|rst|adoc)$/i;

const DIRECTIVE_COMMENT_RE = /@(?:ts-ignore|ts-expect-error|ts-nocheck)|eslint-disable|istanbul\s+ignore|c8\s+ignore|v8\s+ignore/i;

function isCommentOnlyLine(content: string, ext: string): boolean {
  const trimmed = content.trim();
  if (!trimmed) return true;
  if (DIRECTIVE_COMMENT_RE.test(trimmed)) return false;
  if (trimmed.startsWith('//')) return true;
  if (trimmed.startsWith('/*')) {
    const closeIdx = trimmed.indexOf('*/', 2);
    return closeIdx === -1 || trimmed.slice(closeIdx + 2).trim() === '';
  }
  if (trimmed === '*' || trimmed === '*/') return true;
  if (trimmed.startsWith('* ') && !/[;{}()=]/.test(trimmed)) {
    const closeIdx = trimmed.indexOf('*/');
    return closeIdx === -1 || trimmed.slice(closeIdx + 2).trim() === '';
  }
  if (/^\.(?:py|sh|bash|zsh|ps1|psm1|rb|r|yml|yaml|toml)$/i.test(ext) && trimmed.startsWith('#')) return true;
  if (/^\.(?:sql|lua|hs)$/i.test(ext) && trimmed.startsWith('--')) return true;
  if (/^\.(?:html|htm|xml|svg)$/i.test(ext) && trimmed.startsWith('<!--') && (trimmed.endsWith('-->') || !trimmed.includes('-->'))) {
    return true;
  }
  return false;
}

function isDiffWhitespaceOrCommentOnly(diff: string, ext: string): 'whitespace' | 'comment' | null {
  const lines = diff.split(/\r?\n/);
  const removed: string[] = [];
  const added: string[] = [];
  for (const line of lines) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) continue;
    if (line.startsWith('+')) added.push(line.slice(1));
    else if (line.startsWith('-')) removed.push(line.slice(1));
  }
  if (added.length === 0 && removed.length === 0) return null;

  const normRemoved = removed.join('').replace(/\s+/g, '');
  const normAdded = added.join('').replace(/\s+/g, '');
  if (normRemoved === normAdded) return 'whitespace';

  const allChanged = [...removed, ...added];
  if (allChanged.every(line => isCommentOnlyLine(line, ext))) return 'comment';
  return null;
}

export function classifyTrivialStepDiff(files: ReadonlyArray<StepDiffFileInput>): TrivialStepDiffResult {
  if (files.length === 0) {
    return { trivial: true, reason: 'empty_diff' };
  }

  let totalChanged = 0;
  let sawNonDoc = false;

  for (const file of files) {
    const normalizedPath = file.path.replace(/\\/g, '/').trim();
    if (!normalizedPath) {
      return { trivial: false, reason: 'missing_file_path' };
    }
    if (PROTECTED_PATH_RE.test(normalizedPath)) {
      return { trivial: false, reason: `protected_file:${normalizedPath}` };
    }
    totalChanged += Math.max(0, file.added) + Math.max(0, file.removed);
    if (totalChanged > TRIVIAL_DIFF_MAX_CHANGED_LINES) {
      return { trivial: false, reason: 'exceeds_25_changed_lines' };
    }

    if (DOC_EXTENSION_RE.test(normalizedPath)) {
      continue;
    }

    sawNonDoc = true;
    const extMatch = /(\.[a-z0-9]+)$/i.exec(normalizedPath);
    const ext = extMatch ? extMatch[1]! : '';
    if (!file.diff || !file.diff.trim()) {
      return { trivial: false, reason: `runtime_file_without_verifiable_diff:${normalizedPath}` };
    }
    const kind = isDiffWhitespaceOrCommentOnly(file.diff, ext);
    if (!kind) {
      return { trivial: false, reason: `runtime_logic_change:${normalizedPath}` };
    }
  }

  if (totalChanged === 0) {
    return { trivial: true, reason: 'zero_changed_lines' };
  }
  return {
    trivial: true,
    reason: sawNonDoc ? 'comment_or_whitespace_only_small_diff' : 'docs_only_small_diff'
  };
}
