import { createHash } from 'node:crypto';
import { GEMINI_LONG_TEXT_MAX_BYTES } from '../../shared/input.js';
import { foldCase } from '../../shared/fold-case.js';

/**
 * Pure G2 projection of a G1 original. No filesystem, index, permissions or
 * model calls live here. The caller must resolve and authorize the session's
 * exact document before calling, and recheck authority before publishing.
 * The bridge only uses automatic projection for proven, complete local log
 * reads. Explicit inspection can return a partial outline with coverage.
 */
export interface ContextOriginal {
  attachmentId: string;
  sha256: string;
  totalChars: number;
  totalBytes: number;
  text: string;
}

export type ContextInspectionRequest =
  | { mode: 'outline' }
  | { mode: 'search'; queries: readonly string[]; offset?: number; caseSensitive?: boolean };

export interface ContextExcerpt {
  startOffset: number;
  endOffset: number;
  text: string;
  /** Search terms matched at the reported start, never reconstructed from a snippet. */
  match?: { startOffset: number; endOffset: number; queryIndexes: number[] };
}

export interface ContextInspection {
  attachmentId: string;
  sha256: string;
  totalBytes: number;
  totalChars: number;
  offsetUnit: 'utf16';
  mode: 'outline' | 'search';
  /** Coverage describes scanned candidate starts, not the excerpted content. */
  scannedFrom: number;
  scannedThrough: number;
  scanComplete: boolean;
  sourceFullyReturned: boolean;
  nextOffset: number | null;
  excerpts: ContextExcerpt[];
  /** Heuristic indicators, not a guarantee that all important errors were found. */
  errorLikeLines?: number;
  omittedErrorLikeLines?: number;
  summaryLinesCount?: number;
}

export type ContextInspectionResult = ContextInspection | {
  error: 'invalid_document' | 'invalid_request' | 'invalid_offset' | 'budget_too_small';
};

export const CONTEXT_INSPECTION_SOFT_BYTES = 6 * 1024;
/** Match the extension's actual cos-mcp-result envelope, including double
 * JSON escaping, UTF-8, and the native fence. */
export function geminiContextWireBytes(callId: string, surface: string, name: string, output: string): number {
  return Buffer.byteLength('```cos-mcp-result\n' + JSON.stringify({ callId, surface, name, ok: true, result: output }) + '\n```', 'utf8');
}
const MAX_HITS = 12;
const MAX_SUMMARY_EXCERPTS = 4;
const MAX_SUMMARY_CANDIDATES = 16;
const SCAN_CHARS = 64 * 1024;
const MAX_QUERIES = 4;
const MAX_QUERY_CHARS = 160;
const validId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function splitSurrogate(text: string, at: number): boolean {
  return at > 0 && at < text.length &&
    /[\uD800-\uDBFF]/.test(text[at - 1]!) && /[\uDC00-\uDFFF]/.test(text[at]!);
}

function nextBoundary(text: string, at: number): number {
  const next = Math.min(text.length, at + 1);
  return splitSurrogate(text, next) ? next + 1 : next;
}

function excerpt(text: string, start: number, end: number): ContextExcerpt {
  start = Math.max(0, start);
  end = Math.min(text.length, end);
  if (splitSurrogate(text, start)) start--;
  if (splitSurrogate(text, end)) end++;
  return { startOffset: start, endOffset: end, text: text.slice(start, end) };
}

function validOriginal(source: ContextOriginal): boolean {
  if (!validId.test(source.attachmentId) || !/^[0-9a-f]{64}$/.test(source.sha256) ||
      typeof source.text !== 'string' || source.text.length !== source.totalChars ||
      source.totalChars <= 0 || source.totalChars > GEMINI_LONG_TEXT_MAX_BYTES ||
      !Number.isSafeInteger(source.totalBytes) || source.totalBytes <= 0 ||
      source.totalBytes > GEMINI_LONG_TEXT_MAX_BYTES) return false;
  const bytes = Buffer.from(source.text, 'utf8');
  return bytes.length === source.totalBytes && bytes.toString('utf8') === source.text &&
    createHash('sha256').update(bytes).digest('hex') === source.sha256;
}

/** Measure the actual serialized result (or an outer transport supplied by the
 * trusted caller). Never use chars/4 as a wire-size limit. */
export function inspectContextOriginal(source: ContextOriginal, request: ContextInspectionRequest,
  maxBytes = CONTEXT_INSPECTION_SOFT_BYTES,
  measure = (value: ContextInspection) => Buffer.byteLength(JSON.stringify(value), 'utf8')
): ContextInspectionResult {
  if (!validOriginal(source)) return { error: 'invalid_document' };
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > CONTEXT_INSPECTION_SOFT_BYTES)
    return { error: 'invalid_request' };
  const text = source.text;
  const base = {
    attachmentId: source.attachmentId, sha256: source.sha256,
    totalBytes: source.totalBytes, totalChars: source.totalChars,
    offsetUnit: 'utf16' as const, mode: request.mode
  };
  const make = (from: number, through: number, excerpts: ContextExcerpt[], extra: Partial<ContextInspection> = {}): ContextInspection => ({
    ...base, scannedFrom: from, scannedThrough: through, scanComplete: through === text.length,
    sourceFullyReturned: excerpts.length === 1 && excerpts[0]!.startOffset === 0 && excerpts[0]!.endOffset === text.length,
    nextOffset: through === text.length ? null : through, excerpts, ...extra
  });
  const fits = (result: ContextInspection) => measure(result) <= maxBytes;
  if (request.mode === 'outline') {
    // Count real failure/error indicators across the entire original, not just
    // its head. Passing/summary lines are tracked separately so healthy test
    // runs with >12 passing lines never abort automaticLogOutline.
    const errorPattern = /(?:\b(?:error|fatal|fail(?:ed|ure)?|assertionerror|exception|panic|warn(?:ing)?|traceback|expected|actual|received|exit(?:ed)?(?: with)?[ \t]+code\s+[1-9]\d*)\b|\bERR_|\bENOENT\b|\bEPERM\b)|^\s*(?:\d+\t)?\s*at\s+/i;
    const summaryPattern = /\b(?:test files|tests\s+\d+|pass(?:ed)?|skip(?:ped)?|duration|ran \d+ tests|exit(?:ed)?(?: with)?[ \t]+code\s+0)\b/i;
    const errors: Array<{ start: number; end: number; marker: number }> = [];
    const trailingSummaries: Array<{ start: number; end: number; marker: number }> = [];
    let errorLikeLines = 0;
    let summaryLinesCount = 0;
    for (let start = 0; start < text.length;) {
      const newline = text.indexOf('\n', start);
      const end = newline < 0 ? text.length : newline + 1;
      const line = text.slice(start, end);
      const errorMatch = errorPattern.exec(line);
      if (errorMatch) {
        errorLikeLines++;
        if (errors.length < MAX_HITS) errors.push({ start, end, marker: start + errorMatch.index });
      } else {
        const summaryMatch = summaryPattern.exec(line);
        if (summaryMatch) {
          summaryLinesCount++;
          if (trailingSummaries.length >= MAX_SUMMARY_CANDIDATES) trailingSummaries.shift();
          trailingSummaries.push({ start, end, marker: start + summaryMatch.index });
        }
      }
      start = end;
    }
    const summaryExtra = summaryLinesCount > 0 ? { summaryLinesCount } : {};
    // An uncompressed JSON transport cannot fit the complete source when the
    // source bytes alone already exceed its budget. Avoid serializing megabytes
    // just to reject that representation.
    if (source.totalBytes <= maxBytes) {
      const full = make(0, text.length, [excerpt(text, 0, text.length)], {
        errorLikeLines, omittedErrorLikeLines: 0, ...summaryExtra
      });
      if (fits(full)) return full;
    }
    const selected: ContextExcerpt[] = [];
    let kept = 0;
    const output = () => make(0, text.length, selected.slice().sort((a, b) => a.startOffset - b.startOffset),
      { errorLikeLines, omittedErrorLikeLines: errorLikeLines - kept, ...summaryExtra });
    if (!fits(output())) return { error: 'budget_too_small' };
    const add = (range: ContextExcerpt) => {
      if (selected.some(row => row.startOffset <= range.startOffset && row.endOffset >= range.endOffset)) return true;
      selected.push(range);
      if (fits(output())) return true;
      selected.pop();
      return false;
    };
    const isCovered = (range: ContextExcerpt) =>
      selected.some(row => row.startOffset <= range.startOffset && row.endOffset >= range.endOffset);
    // Reserve orientation first: a model must be able to identify the file
    // header and tail rather than mistaking excerpts for the complete log.
    add(excerpt(text, 0, Math.min(240, text.length)));
    add(excerpt(text, Math.max(0, text.length - 240), text.length));
    for (const line of errors) {
      // Preserve entire normal-length error lines; long lines are explicitly
      // omitted from this count even if a useful part of the line fits.
      const whole = line.end - line.start <= 600;
      const range = whole ? excerpt(text, line.start, line.end)
        : excerpt(text, Math.max(line.start, line.marker - 80), Math.min(line.end, line.marker + 260));
      if (add(range) && whole) kept++;
    }
    // Include up to 4 most-informative trailing summary lines (tail-first) if
    // budget permits, never incrementing errorLikeLines or aborting automaticLogOutline.
    let addedSummaries = 0;
    for (let index = trailingSummaries.length - 1; index >= 0 && addedSummaries < MAX_SUMMARY_EXCERPTS; index--) {
      const line = trailingSummaries[index]!;
      const whole = line.end - line.start <= 600;
      const range = whole ? excerpt(text, line.start, line.end)
        : excerpt(text, Math.max(line.start, line.marker - 80), Math.min(line.end, line.marker + 260));
      if (isCovered(range)) continue;
      if (add(range)) addedSummaries++;
    }
    const result = output();
    return fits(result) ? result : { error: 'budget_too_small' };
  }
  if (request.mode !== 'search' || !Array.isArray(request.queries) || !request.queries.length ||
      request.queries.length > MAX_QUERIES ||
      request.queries.some(query => typeof query !== 'string' || !query.trim() || query.length > MAX_QUERY_CHARS ||
        Buffer.from(query, 'utf8').toString('utf8') !== query)) return { error: 'invalid_request' };
  const from = request.offset ?? 0;
  if (!Number.isSafeInteger(from) || from < 0 || from > text.length || splitSurrogate(text, from))
    return { error: 'invalid_offset' };
  const normalize = request.caseSensitive === true ? (value: string) => value : foldCase;
  const terms = request.queries.map(normalize);
  const overlap = Math.max(...terms.map(term => term.length)) - 1;
  const rows: ContextExcerpt[] = [];
  let cursor = from;
  if (!fits(make(from, cursor, rows))) return { error: 'budget_too_small' };
  while (cursor < text.length) {
    let end = Math.min(cursor + SCAN_CHARS, text.length);
    if (splitSurrogate(text, end)) end++;
    let windowEnd = Math.min(text.length, end + overlap);
    if (splitSurrogate(text, windowEnd)) windowEnd++;
    const window = normalize(text.slice(cursor, windowEnd));
    let relative = 0;
    while (relative < end - cursor) {
      const positions = terms.map(term => window.indexOf(term, relative));
      const earliest = Math.min(...positions.filter(at => at >= 0 && at < end - cursor));
      if (!Number.isFinite(earliest)) break;
      const at = cursor + earliest;
      const queryIndexes = positions.flatMap((position, index) => position === earliest ? [index] : []);
      const matchEnd = at + Math.max(...queryIndexes.map(index => terms[index]!.length));
      const next = nextBoundary(text, at);
      const range = excerpt(text, at - 80, matchEnd + 100);
      range.match = { startOffset: at, endOffset: matchEnd, queryIndexes };
      if (rows.length >= MAX_HITS || !fits(make(from, next, [...rows, range]))) {
        const partial = make(from, at, rows);
        // A zero-progress result cannot be paged safely. Return an explicit
        // budget error rather than skipping the first matching data.
        return at === from || !fits(partial) ? { error: 'budget_too_small' } : partial;
      }
      rows.push(range);
      relative = next - cursor;
    }
    cursor = end;
  }
  const result = make(from, text.length, rows);
  return fits(result) ? result : { error: 'budget_too_small' };
}

/** Only a sufficiently informative outline is eligible for automatic
 * delivery. Explicit inspect still reports omissions and allows paging. */
export function automaticLogOutline(source: ContextOriginal, measure: (value: ContextInspection) => number): ContextInspection | null {
  const result = inspectContextOriginal(source, { mode: 'outline' }, CONTEXT_INSPECTION_SOFT_BYTES, measure);
  if ('error' in result || result.sourceFullyReturned || result.omittedErrorLikeLines !== 0 ||
      !result.excerpts.some(row => row.startOffset === 0 && row.endOffset >= Math.min(240, source.totalChars)) ||
      !result.excerpts.some(row => row.endOffset === source.totalChars && row.startOffset <= Math.max(0, source.totalChars - 240)))
    return null;
  return result;
}
