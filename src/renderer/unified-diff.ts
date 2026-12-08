import { Text } from '@codemirror/state';
import { Chunk } from '@codemirror/merge';
import { LanguageDescription } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { classHighlighter, highlightTree } from '@lezer/highlight';
import { el } from './dom.js';
import { t, tn } from './i18n.js';

export interface DiffLine { kind: 'context' | 'added' | 'removed' | 'gap'; old: number | null; next: number | null; text: string }
/** Bounded line projection of exact recorded snapshots. Counts remain recorder-owned. */
export function unifiedDiffLines(base: string, current: string, limit = 600): { lines: DiffLine[]; truncated: boolean } {
  const a = Text.of(base.split('\n')), b = Text.of(current.split('\n'));
  const chunks = Chunk.build(a, b, { scanLimit: 1000, timeout: 50 });
  const lines: DiffLine[] = [];
  let old = 1, next = 1, truncated = false;
  const add = (line: DiffLine): void => { if (lines.length < limit) lines.push(line); else truncated = true; };
  const context = (end: number): void => {
    const count = end - old;
    for (let i = 0; i < count; i++) {
      if (count > 6 && i === 3) {
        add({ kind: 'gap', old: null, next: null, text: tn('{0} unchanged line', '{0} unchanged lines', count - 6) });
        old += count - 6; next += count - 6; i += count - 6;
      }
      add({ kind: 'context', old, next, text: a.line(old).text }); old++; next++;
    }
  };
  for (const chunk of chunks) {
    const startA = a.lineAt(Math.min(chunk.fromA, a.length)).number;
    const startB = b.lineAt(Math.min(chunk.fromB, b.length)).number;
    context(startA); next = startB;
    const endA = chunk.toA > chunk.fromA ? a.lineAt(Math.min(chunk.toA - 1, a.length)).number + 1 : startA;
    const endB = chunk.toB > chunk.fromB ? b.lineAt(Math.min(chunk.toB - 1, b.length)).number + 1 : startB;
    for (; old < endA; old++) if (base) add({ kind: 'removed', old, next: null, text: a.line(old).text });
    for (; next < endB; next++) if (current) add({ kind: 'added', old: null, next, text: b.line(next).text });
    if (truncated) break;
  }
  // A file's last real line: the empty one after a final newline is not a line, and an empty
  // (created) file has none at all.
  if (!truncated) context(base === '' ? 1 : a.lines + (base.endsWith('\n') ? 0 : 1));
  return { lines, truncated };
}

const MAX_WHOLE_BUFFER_HIGHLIGHT_CHARS = 131_072;
const MAX_LINE_HIGHLIGHT_CHARS = 4_000;

interface HighlightSpan {
  from: number;
  to: number;
  classes: string;
}

/**
 * Parses a full source buffer once with Lezer and slices syntax highlight spans onto 0-based line
 * indices matching `source.split('\n')` (exact parity with `Text.of(source.split('\n'))` for LF and CRLF).
 * Only lines present in `neededLines` allocate span arrays; traversal runs in O(Lines + Tokens).
 */
function highlightBufferLines(
  parser: { parse(input: string): Parameters<typeof highlightTree>[0] },
  source: string,
  neededLines: ReadonlySet<number>
): Map<number, HighlightSpan[]> {
  const result = new Map<number, HighlightSpan[]>();
  if (!source || neededLines.size === 0) return result;

  const lineStarts: number[] = [0];
  const lineEnds: number[] = [];
  let pos = 0;
  for (;;) {
    const nl = source.indexOf('\n', pos);
    if (nl < 0) {
      lineEnds.push(source.length);
      break;
    }
    lineEnds.push(nl);
    pos = nl + 1;
    lineStarts.push(pos);
  }
  const lineCount = lineStarts.length;

  const tree = parser.parse(source);
  let lineIdx = 0;
  highlightTree(tree, classHighlighter, (from, to, classes) => {
    if (from >= to) return;
    while (lineIdx < lineCount && lineEnds[lineIdx]! <= from) lineIdx++;
    let cur = lineIdx;
    while (cur < lineCount) {
      const start = lineStarts[cur]!;
      const end = lineEnds[cur]!;
      if (start >= to) break;
      const segFrom = Math.max(from, start);
      const segTo = Math.min(to, end);
      if (segFrom < segTo && neededLines.has(cur)) {
        let spans = result.get(cur);
        if (!spans) {
          spans = [];
          result.set(cur, spans);
        }
        spans.push({ from: segFrom - start, to: segTo - start, classes });
      }
      if (to <= end) break;
      cur++;
    }
    if (cur < lineCount) lineIdx = cur;
  });

  return result;
}

/** Text nodes only, with two line gutters and a small syntax palette. No executable HTML. */
export async function renderUnifiedDiff(host: HTMLElement, filename: string, base: string, current: string, currentOwner: () => boolean): Promise<void> {
  const description = LanguageDescription.matchFilename(languages, filename);
  let language = null;
  if (description) try { language = (await description.load()).language; } catch { /* Text remains readable. */ }
  if (!currentOwner()) return;
  const { lines, truncated } = unifiedDiffLines(base, current);
  const wholeBuffer = Boolean(language) && base.length <= MAX_WHOLE_BUFFER_HIGHLIGHT_CHARS && current.length <= MAX_WHOLE_BUFFER_HIGHLIGHT_CHARS;
  let baseSpans: Map<number, HighlightSpan[]> | null = null;
  let curSpans: Map<number, HighlightSpan[]> | null = null;
  if (wholeBuffer && language) {
    const neededBase = new Set<number>();
    const neededCurrent = new Set<number>();
    for (const line of lines) {
      if (line.kind === 'gap' || line.text.length > MAX_LINE_HIGHLIGHT_CHARS) continue;
      if (line.kind === 'added') {
        if (line.next !== null) neededCurrent.add(line.next - 1);
      } else if (line.old !== null) {
        neededBase.add(line.old - 1);
      }
    }
    if (neededBase.size > 0) baseSpans = highlightBufferLines(language.parser, base, neededBase);
    if (neededCurrent.size > 0) curSpans = highlightBufferLines(language.parser, current, neededCurrent);
  }
  const content = el('div', 'unified-diff-lines'); content.setAttribute('role', 'table');
  for (const line of lines) {
    const row = el('div', `diff-line is-${line.kind}`); row.setAttribute('role', 'row');
    row.append(el('span', 'diff-gutter', line.old === null ? '' : String(line.old)),
      el('span', 'diff-gutter', line.next === null ? '' : String(line.next)),
      el('span', 'diff-sign', line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ' '));
    const code = el('code', 'diff-code');
    if (language && line.text.length <= MAX_LINE_HIGHLIGHT_CHARS && line.kind !== 'gap') {
      if (wholeBuffer) {
        const spans = line.kind === 'added'
          ? (line.next !== null ? curSpans?.get(line.next - 1) : undefined)
          : (line.old !== null ? baseSpans?.get(line.old - 1) : undefined);
        if (spans && spans.length > 0) {
          let cursor = 0;
          for (const span of spans) {
            if (span.from > cursor) code.append(line.text.slice(cursor, span.from));
            code.append(el('span', span.classes, line.text.slice(span.from, span.to)));
            cursor = span.to;
          }
          if (cursor < line.text.length) code.append(line.text.slice(cursor));
        } else {
          code.textContent = line.text;
        }
      } else {
        let cursor = 0;
        highlightTree(language.parser.parse(line.text), classHighlighter, (from, to, classes) => {
          code.append(line.text.slice(cursor, from), el('span', classes, line.text.slice(from, to))); cursor = to;
        });
        code.append(line.text.slice(cursor));
      }
    } else code.textContent = line.text;
    row.append(code); content.append(row);
  }
  host.replaceChildren(content);
  if (truncated) host.append(el('p', 'meta', () => t('Preview limited to 600 lines. Open Review for the complete edit.')));
}
