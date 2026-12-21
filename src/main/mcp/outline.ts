/**
 * Pure-JS structural AST outline extractor powered by already-bundled `@lezer/*` parsers.
 * Emits compact `L<start>-L<end>: <signature>` rows (typically 50x-150x smaller than full text)
 * so models can locate symbols before requesting exact `path:start-end` slices.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { PartialParse, Tree } from '@lezer/common';
import { contentArtifactCache } from '../context-engine.js';

const requireLezer = createRequire(import.meta.url);
type LezerParser = {
  parse(text: string): Tree;
  startParse?(text: string): PartialParse;
  configure?(config: Record<string, unknown>): LezerParser;
};
const parserCache = new Map<string, LezerParser>();
function lazyParser(pkg: string, dialect?: string): LezerParser {
  const key = dialect ? `${pkg}:${dialect}` : pkg;
  let loaded = parserCache.get(key);
  if (!loaded) {
    const mod = requireLezer(pkg) as { parser: LezerParser };
    loaded = dialect && mod.parser.configure ? mod.parser.configure({ dialect }) : mod.parser;
    parserCache.set(key, loaded);
  }
  return loaded;
}

const MAX_SIGNATURE_CHARS = 160;
const SHORT_FILE_LINES = 40;
const MAX_STRUCTURAL_OUTLINE_ROWS = 240;
const MAX_OUTLINE_SYMBOLS = 2_000;
const MAX_AST_DEPTH = 64;
const DEFAULT_PARSE_BUDGET_MS = 12;
const STRUCTURAL_OUTLINE_BUDGET_MS = 750;
const PARSE_ADVANCE_CHECK_INTERVAL = 200;
const MAX_TARGET_LINES = 32;

interface LangSpec {
  getParser(): LezerParser;
  topNodes: ReadonlySet<string>;
  containerBodies: ReadonlyMap<string, ReadonlySet<string>>;
  isMarkdown?: boolean;
}

const JS_MEMBERS = new Set([
  'MethodDeclaration', 'PropertyDeclaration', 'PropertySignature', 'MethodSignature',
  'CallSignature', 'ConstructSignature', 'IndexSignature', 'StaticBlock'
]);
const JS_SPEC: Omit<LangSpec, 'getParser'> = {
  topNodes: new Set([
    'ExportDeclaration', 'FunctionDeclaration', 'ClassDeclaration', 'InterfaceDeclaration',
    'TypeAliasDeclaration', 'EnumDeclaration', 'NamespaceDeclaration', 'ModuleDeclaration',
    'AmbientDeclaration', 'VariableDeclaration', 'LexicalDeclaration'
  ]),
  containerBodies: new Map([
    ['ClassBody', JS_MEMBERS],
    ['InterfaceBody', JS_MEMBERS],
    ['ObjectType', JS_MEMBERS],
    ['EnumBody', new Set(['PropertyName'])]
  ])
};

const PY_SPEC: LangSpec = {
  getParser: () => lazyParser('@lezer/python'),
  topNodes: new Set(['FunctionDefinition', 'ClassDefinition', 'DecoratedStatement']),
  containerBodies: new Map([
    ['Body', new Set(['FunctionDefinition', 'ClassDefinition', 'DecoratedStatement'])]
  ])
};

const RUST_SPEC: LangSpec = {
  getParser: () => lazyParser('@lezer/rust'),
  topNodes: new Set([
    'FunctionItem', 'StructItem', 'EnumItem', 'TraitItem', 'ImplItem',
    'TypeItem', 'ModItem', 'ConstItem', 'StaticItem', 'MacroDefinition'
  ]),
  containerBodies: new Map([
    ['DeclarationList', new Set(['FunctionItem', 'FunctionSignatureItem', 'TypeItem', 'ConstItem'])]
  ])
};

const GO_SPEC: LangSpec = {
  getParser: () => lazyParser('@lezer/go'),
  topNodes: new Set([
    'FunctionDecl', 'MethodDecl', 'TypeDecl', 'ConstDecl', 'VarDecl',
    'FunctionDeclaration', 'MethodDeclaration', 'TypeDeclaration', 'ConstDeclaration', 'VarDeclaration'
  ]),
  containerBodies: new Map()
};

const CPP_SPEC: LangSpec = {
  getParser: () => lazyParser('@lezer/cpp'),
  topNodes: new Set([
    'FunctionDefinition', 'ClassSpecifier', 'StructSpecifier', 'EnumSpecifier',
    'NamespaceDefinition', 'TemplateDeclaration', 'TypeDefinition', 'AliasDeclaration'
  ]),
  containerBodies: new Map([
    ['FieldDeclarationList', new Set(['FunctionDefinition', 'Declaration', 'FieldDeclaration'])]
  ])
};

const JAVA_SPEC: LangSpec = {
  getParser: () => lazyParser('@lezer/java'),
  topNodes: new Set([
    'ClassDeclaration', 'InterfaceDeclaration', 'EnumDeclaration',
    'RecordDeclaration', 'AnnotationTypeDeclaration'
  ]),
  containerBodies: new Map([
    ['ClassBody', new Set(['MethodDeclaration', 'ConstructorDeclaration', 'ClassDeclaration', 'InterfaceDeclaration', 'EnumDeclaration'])],
    ['InterfaceBody', new Set(['MethodDeclaration', 'ConstantDeclaration'])],
    ['EnumBody', new Set(['MethodDeclaration', 'ConstructorDeclaration'])]
  ])
};

const MD_SPEC: LangSpec = {
  getParser: () => lazyParser('@lezer/markdown'),
  topNodes: new Set([
    'ATXHeading1', 'ATXHeading2', 'ATXHeading3', 'ATXHeading4', 'ATXHeading5', 'ATXHeading6',
    'SetextHeading1', 'SetextHeading2'
  ]),
  containerBodies: new Map(),
  isMarkdown: true
};

function specForPath(virtualPath: string): LangSpec | null {
  const ext = path.posix.extname(virtualPath).toLowerCase();
  switch (ext) {
    case '.ts':
    case '.tsx':
    case '.mts':
    case '.cts':
      return { getParser: () => lazyParser('@lezer/javascript', 'ts jsx'), ...JS_SPEC };
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return { getParser: () => lazyParser('@lezer/javascript', 'jsx'), ...JS_SPEC };
    case '.py':
    case '.pyi':
      return PY_SPEC;
    case '.rs':
      return RUST_SPEC;
    case '.go':
      return GO_SPEC;
    case '.c':
    case '.h':
    case '.cc':
    case '.cpp':
    case '.cxx':
    case '.hpp':
    case '.hh':
      return CPP_SPEC;
    case '.java':
      return JAVA_SPEC;
    case '.md':
    case '.mdx':
    case '.markdown':
      return MD_SPEC;
    default:
      return null;
  }
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineOf(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function clipSignature(value: string): string {
  if (value.length <= MAX_SIGNATURE_CHARS) return value;
  const cut = MAX_SIGNATURE_CHARS - 1;
  // Avoid chopping inside a long token/literal (e.g. github_pat_ or JWT) below Secrets Shield's minimum length.
  if (/[A-Za-z0-9._/-]/.test(value[cut - 1]!) && /[A-Za-z0-9._/-]/.test(value[cut]!)) {
    let tokenStart = cut - 1;
    while (tokenStart > 0 && /[A-Za-z0-9._/-]/.test(value[tokenStart - 1]!)) tokenStart--;
    let tokenEnd = cut;
    while (tokenEnd < value.length && /[A-Za-z0-9._/-]/.test(value[tokenEnd]!)) tokenEnd++;
    if (tokenEnd - tokenStart >= 24 && tokenStart > 0 && /["'`=: \t]/.test(value[tokenStart - 1]!)) {
      return `${value.slice(0, tokenStart).trimEnd()}…`;
    }
  }
  return `${value.slice(0, cut)}…`;
}

function compactSignature(raw: string, isMarkdown = false): string {
  if (isMarkdown) {
    const line = raw.split(/\r?\n/, 1)[0]!.replace(/\s+/g, ' ').trim();
    return clipSignature(line);
  }
  // Cut at the first unquoted `{` or Python `:` ending a header line so function/class bodies never leak.
  const headWindow = raw.slice(0, 600);
  let cut = headWindow.length;
  let parenDepth = 0;
  let angleDepth = 0;
  let quote = '';
  for (let i = 0; i < headWindow.length; i++) {
    const ch = headWindow[i]!;
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[') { parenDepth++; continue; }
    if (ch === ')' || ch === ']') { if (parenDepth > 0) parenDepth--; continue; }
    if (ch === '<') { angleDepth++; continue; }
    if (ch === '>') { if (angleDepth > 0) angleDepth--; continue; }
    if (parenDepth === 0 && angleDepth === 0) {
      if (ch === '{' || ch === ';') { cut = i; break; }
      if (ch === ':' && (headWindow[i + 1] === '\n' || headWindow[i + 1] === '\r')) { cut = i; break; }
    }
  }
  const singleLine = headWindow.slice(0, cut).replace(/\s+/g, ' ').trim();
  return clipSignature(singleLine);
}

function fallbackOutline(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const rows: string[] = [];
  const headerRe = /^(?:#{1,6}\s+\S|"(?:[^"\\]|\\.)+"\s*:|(?:export\s+|pub\s+|public\s+|private\s+|protected\s+|async\s+|def\s+|func\s+|fn\s+|function\s+|class\s+|struct\s+|interface\s+|type\s+|enum\s+|module\s+|namespace\s+))/;
  for (let i = 0; i < lines.length && rows.length < MAX_STRUCTURAL_OUTLINE_ROWS; i++) {
    const line = lines[i]!;
    if (!line || line.length > 300) continue;
    const trimmed = line.trim();
    if (!trimmed) continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= 2 && headerRe.test(trimmed)) {
      rows.push(`L${i + 1}: ${clipSignature(trimmed)}`);
    }
  }
  return rows;
}

function appendCapped(rows: readonly string[], header: string, maxChars: number): string {
  const out: string[] = [header];
  let total = header.length;
  let emitted = 0;
  for (const row of rows) {
    if (total + row.length + 1 > maxChars) {
      out.push(`... (${rows.length - emitted} more symbol(s) omitted; read exact line ranges)`);
      break;
    }
    out.push(row);
    total += row.length + 1;
    emitted++;
  }
  return out.join('\n');
}

function parseWithBudget(
  spec: LangSpec,
  text: string,
  budgetMs: number,
  started?: number
): { tree: Tree | null; timedOut: boolean } {
  if (budgetMs <= 0) return { tree: null, timedOut: true };
  try {
    const parser = spec.getParser();
    const parseStarted = started ?? performance.now();
    if (typeof parser.startParse !== 'function') {
      return { tree: parser.parse(text), timedOut: false };
    }
    const parse = parser.startParse(text);
    let steps = 0;
    for (;;) {
      const tree = parse.advance();
      if (tree !== null) return { tree, timedOut: false };
      steps++;
      if (steps % PARSE_ADVANCE_CHECK_INTERVAL === 0 && performance.now() - parseStarted >= budgetMs) {
        return { tree: null, timedOut: true };
      }
    }
  } catch {
    return { tree: null, timedOut: false };
  }
}

/**
 * Extracts a compact structural outline with 1-based `L<start>-L<end>` spans.
 * Files under 40 lines return their compact numbered lines directly.
 */
export function extractStructuralOutline(
  text: string,
  virtualPath: string,
  maxChars = 12_000,
  totalBytes = Buffer.byteLength(text, 'utf8'),
  contentSha256?: string
): string {
  const budget = Math.max(512, maxChars);
  const ext = path.posix.extname(virtualPath).toLowerCase();
  const cachedArtifact = contentSha256 ? contentArtifactCache.get(contentSha256, ext) : null;
  const cachedRowsPayload = cachedArtifact?.outlines?.get(0);
  if (cachedRowsPayload !== undefined) {
    const parsedCached = JSON.parse(cachedRowsPayload) as { totalLines: number; rows: string[] };
    if (parsedCached.rows.length === 0) {
      const preview = text.slice(0, Math.min(text.length, budget - 160));
      return `[outline: ${parsedCached.totalLines} lines, ${totalBytes} bytes — no structural symbols found; pass paths:["${virtualPath}:start-end"]]\n${preview}`;
    }
    const header = `[outline: ${parsedCached.totalLines} lines, ${totalBytes} bytes, ${parsedCached.rows.length} symbol(s) — pass paths:["${virtualPath}:start-end"] for implementation]`;
    return appendCapped(parsedCached.rows, header, budget);
  }

  const starts = buildLineStarts(text);
  const totalLines = text.length > 0 && text.charCodeAt(text.length - 1) === 10 ? starts.length - 1 : starts.length;
  if (totalLines < SHORT_FILE_LINES && text.length <= budget) {
    const rawLines = text.endsWith('\n') ? text.slice(0, -1).replace(/\r$/, '').split(/\r?\n/) : text.split(/\r?\n/);
    const lines = rawLines.map((line, idx) => `L${idx + 1}: ${line}`);
    return appendCapped(
      lines,
      `[outline: ${totalLines} lines, ${totalBytes} bytes — short file shown verbatim]`,
      budget
    );
  }

  const spec = specForPath(virtualPath);
  const rows: string[] = [];

  if (spec) {
    const { tree } = parseWithBudget(spec, text, STRUCTURAL_OUTLINE_BUDGET_MS);
    if (tree) {
      const cursor = tree.cursor();
      const visitMembers = (bodyFrom: number, bodyTo: number, allowed: ReadonlySet<string>): void => {
        if (!cursor.firstChild()) return;
        do {
          if (rows.length >= MAX_STRUCTURAL_OUTLINE_ROWS) break;
          if (cursor.from < bodyFrom || cursor.to > bodyTo) continue;
          if (!allowed.has(cursor.name)) continue;
          const startLine = lineOf(starts, cursor.from);
          const endLine = lineOf(starts, Math.max(cursor.from, cursor.to - 1));
          const sig = compactSignature(text.slice(cursor.from, cursor.to), false);
          if (!sig) continue;
          const span = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
          rows.push(`  ${span}: ${sig}`);
        } while (cursor.nextSibling());
        cursor.parent();
      };

      const inspectContainer = (depth = 0): void => {
        if (depth >= MAX_AST_DEPTH || rows.length >= MAX_STRUCTURAL_OUTLINE_ROWS) return;
        if (spec.containerBodies.size === 0 || !cursor.firstChild()) return;
        do {
          if (rows.length >= MAX_STRUCTURAL_OUTLINE_ROWS) break;
          const memberSet = spec.containerBodies.get(cursor.name);
          if (memberSet) {
            visitMembers(cursor.from, cursor.to, memberSet);
          } else if (cursor.name === 'ClassDeclaration' || cursor.name === 'InterfaceDeclaration' ||
              cursor.name === 'ClassDefinition' || cursor.name === 'FunctionDeclaration' ||
              cursor.name === 'ClassSpecifier' || cursor.name === 'StructSpecifier') {
            inspectContainer(depth + 1);
          }
        } while (cursor.nextSibling());
        cursor.parent();
      };

      if (cursor.firstChild()) {
        do {
          if (rows.length >= MAX_STRUCTURAL_OUTLINE_ROWS) break;
          if (!spec.topNodes.has(cursor.name)) continue;
          const startLine = lineOf(starts, cursor.from);
          const endLine = lineOf(starts, Math.max(cursor.from, cursor.to - 1));
          const raw = text.slice(cursor.from, cursor.to);
          const sig = compactSignature(raw, spec.isMarkdown === true);
          if (!sig) continue;
          // Skip noisy unexported trivial single-line const/let assignments in JS/TS/Go if non-function.
          if (!spec.isMarkdown && (cursor.name === 'VariableDeclaration' || cursor.name === 'LexicalDeclaration') &&
              endLine === startLine && !sig.includes('=>') && !sig.includes('function')) {
            continue;
          }
          const span = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
          rows.push(`${span}: ${sig}`);
          if (!spec.isMarkdown) inspectContainer(1);
        } while (cursor.nextSibling());
      }
    }
  }

  const finalRows = rows.length > 0 ? rows : fallbackOutline(text);
  if (contentSha256) {
    const target = cachedArtifact ?? contentArtifactCache.put({
      sha256: contentSha256,
      ext,
      byteLength: totalBytes,
      text,
      lines: text.split(/\r?\n/)
    });
    target.outlines ??= new Map();
    target.outlines.set(0, JSON.stringify({ totalLines, rows: finalRows }));
    contentArtifactCache.refreshWeight(target);
  }
  if (finalRows.length === 0) {
    const preview = text.slice(0, Math.min(text.length, budget - 160));
    return `[outline: ${totalLines} lines, ${totalBytes} bytes — no structural symbols found; pass paths:["${virtualPath}:start-end"]]\n${preview}`;
  }
  const header = `[outline: ${totalLines} lines, ${totalBytes} bytes, ${finalRows.length} symbol(s) — pass paths:["${virtualPath}:start-end"] for implementation]`;
  return appendCapped(finalRows, header, budget);
}

export interface EnclosingSymbolSlice {
  startLine: number;
  endLine: number;
  signatureLine: number | null;
  symbolKind: string | null;
  truncatedLargeBody: boolean;
  lines: Array<{ startLine: number; endLine: number }>;
  timedOut?: boolean;
  partialCoverage?: boolean;
}

interface SymbolSpan {
  startLine: number;
  endLine: number;
  signatureLine: number;
  symbolKind: string;
}

const WRAPPER_NODES = new Set(['ExportDeclaration', 'DecoratedStatement', 'TemplateDeclaration']);
const CONTAINER_DECL_NODES = new Set([
  'ClassDeclaration', 'InterfaceDeclaration', 'EnumDeclaration', 'NamespaceDeclaration', 'ModuleDeclaration',
  'ClassDefinition', 'ImplItem', 'TraitItem', 'ModItem', 'StructItem', 'EnumItem',
  'ClassSpecifier', 'StructSpecifier', 'NamespaceDefinition', 'RecordDeclaration'
]);
const SINGLE_LINE_FIELD_NODES = new Set([
  'PropertyDeclaration', 'PropertySignature', 'FieldDeclaration', 'PropertyName', 'ConstantDeclaration', 'Declaration'
]);

function mergeLineRanges(
  ranges: ReadonlyArray<{ startLine: number; endLine: number }>
): Array<{ startLine: number; endLine: number }> {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  const merged: Array<{ startLine: number; endLine: number }> = [{ ...sorted[0]! }];
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i]!;
    const current = merged[merged.length - 1]!;
    if (next.startLine <= current.endLine + 1) {
      if (next.endLine > current.endLine) current.endLine = next.endLine;
    } else {
      merged.push({ ...next });
    }
  }
  return merged;
}

function collectSymbolSpans(
  text: string,
  starts: readonly number[],
  spec: LangSpec,
  budgetMs: number
): { timedOut: boolean; spans: SymbolSpan[] } {
  const spans: SymbolSpan[] = [];
  if (spec.isMarkdown) return { timedOut: false, spans };

  const started = performance.now();
  const parsed = parseWithBudget(spec, text, budgetMs, started);
  if (parsed.timedOut || !parsed.tree) {
    return { timedOut: parsed.timedOut, spans: [] };
  }

  const cursor = parsed.tree.cursor();
  let visited = 0;
  let walkTimedOut = false;

  const checkWalkBudget = (): boolean => {
    if (walkTimedOut) return true;
    visited++;
    if (visited % PARSE_ADVANCE_CHECK_INTERVAL === 0 && performance.now() - started >= budgetMs) {
      walkTimedOut = true;
      return true;
    }
    return false;
  };

  const canAddSpan = (): boolean => !walkTimedOut && spans.length < MAX_OUTLINE_SYMBOLS;

  const spanOfCurrent = (): { startLine: number; endLine: number } => ({
    startLine: lineOf(starts, cursor.from),
    endLine: lineOf(starts, Math.max(cursor.from, cursor.to - 1))
  });

  const inspectMembers = (bodyFrom: number, bodyTo: number, allowed: ReadonlySet<string>, depth: number): void => {
    if (depth >= MAX_AST_DEPTH || !canAddSpan() || !cursor.firstChild()) return;
    do {
      if (checkWalkBudget() || !canAddSpan()) break;
      if (cursor.from < bodyFrom || cursor.to > bodyTo) continue;
      if (!allowed.has(cursor.name)) continue;
      const outer = spanOfCurrent();
      if (WRAPPER_NODES.has(cursor.name)) {
        visitWrappedNode(outer.startLine, outer.endLine, allowed, depth + 1);
        continue;
      }
      if (SINGLE_LINE_FIELD_NODES.has(cursor.name) && outer.startLine === outer.endLine) {
        continue;
      }
      spans.push({
        startLine: outer.startLine,
        endLine: outer.endLine,
        signatureLine: outer.startLine,
        symbolKind: cursor.name
      });
      if (CONTAINER_DECL_NODES.has(cursor.name)) {
        inspectContainer(depth + 1);
      }
    } while (cursor.nextSibling());
    cursor.parent();
  };

  const inspectContainer = (depth: number): void => {
    if (depth >= MAX_AST_DEPTH || !canAddSpan() || spec.containerBodies.size === 0 || !cursor.firstChild()) return;
    do {
      if (checkWalkBudget() || !canAddSpan()) break;
      const memberSet = spec.containerBodies.get(cursor.name);
      if (memberSet) {
        inspectMembers(cursor.from, cursor.to, memberSet, depth + 1);
      } else if (CONTAINER_DECL_NODES.has(cursor.name)) {
        inspectContainer(depth + 1);
      }
    } while (cursor.nextSibling());
    cursor.parent();
  };

  const visitWrappedNode = (
    outerStartLine: number,
    outerEndLine: number,
    allowedInner: ReadonlySet<string>,
    depth: number
  ): void => {
    if (depth >= MAX_AST_DEPTH || !canAddSpan()) return;
    let matchedInner = false;
    if (cursor.firstChild()) {
      do {
        if (checkWalkBudget() || !canAddSpan()) break;
        if (!allowedInner.has(cursor.name)) continue;
        matchedInner = true;
        const inner = spanOfCurrent();
        spans.push({
          startLine: outerStartLine,
          endLine: Math.max(outerEndLine, inner.endLine),
          signatureLine: inner.startLine,
          symbolKind: cursor.name
        });
        if (CONTAINER_DECL_NODES.has(cursor.name)) {
          inspectContainer(depth + 1);
        }
      } while (cursor.nextSibling());
      cursor.parent();
    }
    if (!matchedInner && canAddSpan()) {
      spans.push({
        startLine: outerStartLine,
        endLine: outerEndLine,
        signatureLine: outerStartLine,
        symbolKind: cursor.name
      });
    }
  };

  if (cursor.firstChild()) {
    do {
      if (checkWalkBudget() || !canAddSpan()) break;
      if (!spec.topNodes.has(cursor.name)) continue;
      const outer = spanOfCurrent();
      if (WRAPPER_NODES.has(cursor.name)) {
        visitWrappedNode(outer.startLine, outer.endLine, spec.topNodes, 1);
        continue;
      }
      spans.push({
        startLine: outer.startLine,
        endLine: outer.endLine,
        signatureLine: outer.startLine,
        symbolKind: cursor.name
      });
      if (CONTAINER_DECL_NODES.has(cursor.name)) {
        inspectContainer(1);
      }
    } while (cursor.nextSibling());
  }

  if (walkTimedOut) {
    return { timedOut: true, spans: [] };
  }
  return { timedOut: false, spans };
}

/**
 * Extracts tightest enclosing structural symbol line ranges for one or more 1-based target lines.
 * - Blocks <= `maxWholeBlockLines` (default 80) return the full enclosing declaration.
 * - Blocks > `maxWholeBlockLines` return signature + head lines (`startLine..startLine+5`)
 *   plus merged `±fallbackWindowRadius` (default 18) windows around each target line.
 * - Unsupported extensions, timed-out parses, or top-level lines outside declarations return merged `±fallbackWindowRadius` windows.
 */
/** Request-owned parser state. No content or authority survives the request. */
export function createSymbolRangeReader(virtualPath: string, text: string, budgetMs = 35) {
  const starts = buildLineStarts(text), spec = specForPath(virtualPath);
  const collected = spec ? collectSymbolSpans(text, starts, spec, budgetMs) : { timedOut: false, spans: [] as SymbolSpan[] };
  return (targets: readonly number[], options?: { maxWholeBlockLines?: number; fallbackWindowRadius?: number; budgetMs?: number }) =>
    extractEnclosingSymbolRanges(virtualPath, text, targets, options, { starts, collected });
}

/**
 * Grouped retrieval only: parse declaration-sized source units on demand.
 * A shallow declaration is a search hint, not an AST or a claim of
 * syntactic completeness. Large/ambiguous units retain their heading and
 * the exact target windows, with an explicit incomplete result. The ordinary
 * read/outline contract keeps the full-file parser.
 */
export function createFocusedSymbolRangeReader(virtualPath: string, text: string, budgetMs = 35): ReturnType<typeof createSymbolRangeReader> {
  const maxUnitChars = 12 * 1024;
  // Small files fit the existing AST path cheaply. In particular, preserve
  // real enclosing spans for misleading template/comment headings and
  // unindented nested declarations rather than partitioning on raw hints.
  if (text.length <= maxUnitChars || !/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(virtualPath))
    return createSymbolRangeReader(virtualPath, text, budgetMs);
  const starts = buildLineStarts(text);
  const total = text.endsWith('\n') ? starts.length - 1 : starts.length;
  const headings: number[] = [], kinds = new Map<number,string>();
  const head = /^([ \t]*)(?:export\s+(?:default\s+)?|declare\s+)?(?:async\s+)?(function|class|interface|type|enum|namespace|module|const|let|var)\b/;
  let shallow=Infinity;
  for (let i = 0; i < total; i++) {
    const match=head.exec(text.slice(starts[i]!, starts[i + 1] ?? text.length));
    if (!match) continue;
    const indent=match[1]!.length;
    if(indent>shallow)continue;
    if(indent<shallow){shallow=indent;headings.length=0;kinds.clear();}
    headings.push(i + 1); kinds.set(i + 1,match[2]!);
  }
  if (!headings.length) return createSymbolRangeReader(virtualPath, text, budgetMs);
  const units = [...new Set([1, ...headings, total + 1])];
  const actualHeading = new Set(headings);
  const readers = new Map<number, ReturnType<typeof createSymbolRangeReader> | null>();
  let spent = 0;
  return (targets, options) => {
    const radius = Math.max(0, Math.floor(options?.fallbackWindowRadius ?? 18));
    const maxLines = Math.max(1, Math.floor(options?.maxWholeBlockLines ?? 80));
    const groups = new Map<number, number[]>();
    for (const t of [...new Set(targets.filter(n => Number.isFinite(n) && n >= 1).map(n => Math.min(total, Math.floor(n))))].slice(0, MAX_TARGET_LINES)) {
      let lo = 0, hi = units.length - 2;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (units[mid]! <= t) lo = mid; else hi = mid - 1;
      }
      const g = groups.get(lo) ?? [];
      g.push(t); groups.set(lo, g);
    }
    const ranges: Array<{ startLine: number; endLine: number }> = [];
    let signatureLine: number | null = null, symbolKind: string | null = null;
    let truncatedLargeBody = false, timedOut = false;
    for (const [u, ts] of groups) {
      const first = units[u]!, last = units[u + 1]! - 1;
      const kind=kinds.get(first);
      const start=starts[first-1]!,end=starts[last]??text.length;
      // The entire bounded declaration unit is a conservative source
      // excerpt. Non-container declarations have no separately selected
      // AST members in the ordinary outline. Including their unit avoids
      // parsing every statement merely to discover an end coordinate.
      // Ambiguous boundaries remain explicitly incomplete.
      if(kind && /^(?:function|type|const|let|var)$/.test(kind) &&
         end-start<=maxUnitChars && last-first+1<=maxLines){
        let finish=last;
        while(finish>first&&!text.slice(starts[finish-1]!,starts[finish]??text.length).trim())finish--;
        ranges.push({startLine:first,endLine:finish});
        if(signatureLine===null){signatureLine=first;symbolKind=null;}
        continue;
      }
      let reader = readers.get(u);
      if (reader === undefined) {
        const remaining = Math.max(0, budgetMs - spent);
        if (end - start <= maxUnitChars && last - first + 1 <= maxLines && remaining > 0) {
          const t0 = performance.now();
          reader = createSymbolRangeReader(virtualPath, text.slice(start, end), remaining);
          spent += performance.now() - t0;
        } else reader = null;
        readers.set(u, reader);
      }
      const slice = reader?.(ts.map(t => t - first + 1), options);
      if (slice && !slice.timedOut) {
        for (const r of slice.lines) ranges.push({ startLine: r.startLine + first - 1, endLine: r.endLine + first - 1 });
        if (signatureLine === null && slice.signatureLine !== null) {
          signatureLine = slice.signatureLine + first - 1; symbolKind = slice.symbolKind;
        }
        truncatedLargeBody ||= slice.truncatedLargeBody;
      } else {
        timedOut ||= slice?.timedOut === true;
        truncatedLargeBody = true;
        if (actualHeading.has(first)) ranges.push({ startLine: first, endLine: Math.min(last, first + 5) });
        for (const t of ts) ranges.push({ startLine: Math.max(1, t - radius), endLine: Math.min(total, t + radius) });
      }
    }
    const lines = mergeLineRanges(ranges);
    if (!lines.length) return null;
    // Focused boundaries can be ambiguous (e.g. multiline literals or an
    // unindented nested declaration). Never advertise whole-file coverage.
    return { startLine: lines[0]!.startLine, endLine: lines.at(-1)!.endLine, signatureLine, symbolKind, truncatedLargeBody, lines, timedOut, partialCoverage: true };
  };
}

export function extractEnclosingSymbolRanges(
  virtualPath: string,
  text: string,
  targetLines: readonly number[],
  options?: { maxWholeBlockLines?: number; fallbackWindowRadius?: number; budgetMs?: number },
  prepared?: { starts: number[]; collected: { timedOut: boolean; spans: SymbolSpan[] } }
): EnclosingSymbolSlice | null {
  if (!text || targetLines.length === 0) return null;
  const starts = prepared?.starts ?? buildLineStarts(text);
  const totalLines = text.charCodeAt(text.length - 1) === 10 ? starts.length - 1 : starts.length;
  if (totalLines <= 0) return null;

  const uniqueTargets = new Set<number>();
  for (const n of targetLines) {
    if (typeof n === 'number' && Number.isFinite(n) && Math.floor(n) >= 1) {
      uniqueTargets.add(Math.min(totalLines, Math.floor(n)));
      if (uniqueTargets.size >= MAX_TARGET_LINES) break;
    }
  }
  const normalizedTargets = [...uniqueTargets].sort((a, b) => a - b);
  if (normalizedTargets.length === 0) return null;

  const maxWholeBlockLines = Math.max(1, Math.floor(options?.maxWholeBlockLines ?? 80));
  const fallbackWindowRadius = Math.max(0, Math.floor(options?.fallbackWindowRadius ?? 18));
  const budgetMs = options?.budgetMs !== undefined && Number.isFinite(options.budgetMs)
    ? Math.max(0, options.budgetMs)
    : DEFAULT_PARSE_BUDGET_MS;

  const spec = specForPath(virtualPath);
  const collected = prepared?.collected ?? (spec ? collectSymbolSpans(text, starts, spec, budgetMs) : { timedOut: false, spans: [] as SymbolSpan[] });
  const spans = collected.spans;
  if (spans.length > 1) {
    let alreadySorted = true;
    for (let i = 1; i < spans.length; i++) {
      if (spans[i]!.startLine < spans[i - 1]!.startLine) {
        alreadySorted = false;
        break;
      }
    }
    if (!alreadySorted) {
      spans.sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);
    }
  }

  const rawRanges: Array<{ startLine: number; endLine: number }> = [];
  let primarySymbol: SymbolSpan | null = null;
  let truncatedLargeBody = false;

  // Sweep-line over startLine-sorted spans and sorted targetLines (O(S + T * nestingDepth)).
  let spanIdx = 0;
  let activeSpans: SymbolSpan[] = [];

  for (const targetLine of normalizedTargets) {
    while (spanIdx < spans.length && spans[spanIdx]!.startLine <= targetLine) {
      const candidate = spans[spanIdx]!;
      spanIdx++;
      if (candidate.endLine >= targetLine) {
        activeSpans.push(candidate);
      }
    }
    if (activeSpans.length > 0) {
      let writeIdx = 0;
      for (let i = 0; i < activeSpans.length; i++) {
        const s = activeSpans[i]!;
        if (s.endLine >= targetLine) {
          activeSpans[writeIdx++] = s;
        }
      }
      activeSpans.length = writeIdx;
    }

    let best: SymbolSpan | null = null;
    for (const span of activeSpans) {
      if (!best) {
        best = span;
        continue;
      }
      const spanLen = span.endLine - span.startLine;
      const bestLen = best.endLine - best.startLine;
      if (spanLen < bestLen || (spanLen === bestLen && span.startLine > best.startLine)) {
        best = span;
      }
    }

    if (best) {
      if (!primarySymbol) primarySymbol = best;
      const blockLines = best.endLine - best.startLine + 1;
      if (blockLines <= maxWholeBlockLines) {
        rawRanges.push({ startLine: best.startLine, endLine: best.endLine });
      } else {
        truncatedLargeBody = true;
        rawRanges.push({
          startLine: best.startLine,
          endLine: Math.min(best.endLine, best.startLine + 5)
        });
        rawRanges.push({
          startLine: Math.max(best.startLine, targetLine - fallbackWindowRadius),
          endLine: Math.min(best.endLine, targetLine + fallbackWindowRadius)
        });
      }
    } else {
      rawRanges.push({
        startLine: Math.max(1, targetLine - fallbackWindowRadius),
        endLine: Math.min(totalLines, targetLine + fallbackWindowRadius)
      });
    }
  }

  const lines = mergeLineRanges(rawRanges);
  if (lines.length === 0) return null;
  return {
    startLine: lines[0]!.startLine,
    endLine: lines[lines.length - 1]!.endLine,
    signatureLine: primarySymbol ? primarySymbol.signatureLine : null,
    symbolKind: primarySymbol ? primarySymbol.symbolKind : null,
    truncatedLargeBody,
    lines,
    ...(collected.timedOut ? { timedOut: true } : {})
  };
}
