/**
 * Pure-JS structural AST outline extractor powered by already-bundled `@lezer/*` parsers.
 * Emits compact `L<start>-L<end>: <signature>` rows (typically 50x-150x smaller than full text)
 * so models can locate symbols before requesting exact `path:start-end` slices.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import type { TreeCursor } from '@lezer/common';

const requireLezer = createRequire(import.meta.url);
type LezerParser = { parse(text: string): { cursor(): TreeCursor }; configure?(config: Record<string, unknown>): LezerParser };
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
const MAX_OUTLINE_SYMBOLS = 240;

interface LangSpec {
  parse(text: string): { cursor(): TreeCursor };
  topNodes: ReadonlySet<string>;
  containerBodies: ReadonlyMap<string, ReadonlySet<string>>;
  isMarkdown?: boolean;
}

const JS_MEMBERS = new Set([
  'MethodDeclaration', 'PropertyDeclaration', 'PropertySignature', 'MethodSignature',
  'CallSignature', 'ConstructSignature', 'IndexSignature', 'StaticBlock'
]);
const JS_SPEC: Omit<LangSpec, 'parse'> = {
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
  parse: text => lazyParser('@lezer/python').parse(text),
  topNodes: new Set(['FunctionDefinition', 'ClassDefinition', 'DecoratedStatement']),
  containerBodies: new Map([
    ['Body', new Set(['FunctionDefinition', 'ClassDefinition', 'DecoratedStatement'])]
  ])
};

const RUST_SPEC: LangSpec = {
  parse: text => lazyParser('@lezer/rust').parse(text),
  topNodes: new Set([
    'FunctionItem', 'StructItem', 'EnumItem', 'TraitItem', 'ImplItem',
    'TypeItem', 'ModItem', 'ConstItem', 'StaticItem', 'MacroDefinition'
  ]),
  containerBodies: new Map([
    ['DeclarationList', new Set(['FunctionItem', 'FunctionSignatureItem', 'TypeItem', 'ConstItem'])]
  ])
};

const GO_SPEC: LangSpec = {
  parse: text => lazyParser('@lezer/go').parse(text),
  topNodes: new Set(['FunctionDeclaration', 'MethodDeclaration', 'TypeDeclaration', 'ConstDeclaration', 'VarDeclaration']),
  containerBodies: new Map()
};

const CPP_SPEC: LangSpec = {
  parse: text => lazyParser('@lezer/cpp').parse(text),
  topNodes: new Set([
    'FunctionDefinition', 'ClassSpecifier', 'StructSpecifier', 'EnumSpecifier',
    'NamespaceDefinition', 'TemplateDeclaration', 'TypeDefinition', 'AliasDeclaration'
  ]),
  containerBodies: new Map([
    ['FieldDeclarationList', new Set(['FunctionDefinition', 'Declaration', 'FieldDeclaration'])]
  ])
};

const JAVA_SPEC: LangSpec = {
  parse: text => lazyParser('@lezer/java').parse(text),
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
  parse: text => lazyParser('@lezer/markdown').parse(text),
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
      return { parse: text => lazyParser('@lezer/javascript', 'ts jsx').parse(text), ...JS_SPEC };
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return { parse: text => lazyParser('@lezer/javascript', 'jsx').parse(text), ...JS_SPEC };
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
  for (let i = 0; i < lines.length && rows.length < MAX_OUTLINE_SYMBOLS; i++) {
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

/**
 * Extracts a compact structural outline with 1-based `L<start>-L<end>` spans.
 * Files under 40 lines return their compact numbered lines directly.
 */
export function extractStructuralOutline(
  text: string,
  virtualPath: string,
  maxChars = 12_000,
  totalBytes = Buffer.byteLength(text, 'utf8')
): string {
  const starts = buildLineStarts(text);
  const totalLines = text.length > 0 && text.charCodeAt(text.length - 1) === 10 ? starts.length - 1 : starts.length;
  const budget = Math.max(512, maxChars);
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
    const tree = spec.parse(text);
    const cursor = tree.cursor();
    const visitMembers = (bodyFrom: number, bodyTo: number, allowed: ReadonlySet<string>): void => {
      if (!cursor.firstChild()) return;
      do {
        if (rows.length >= MAX_OUTLINE_SYMBOLS) break;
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

    const inspectContainer = (): void => {
      if (spec.containerBodies.size === 0 || !cursor.firstChild()) return;
      do {
        const memberSet = spec.containerBodies.get(cursor.name);
        if (memberSet) {
          visitMembers(cursor.from, cursor.to, memberSet);
        } else if (cursor.name === 'ClassDeclaration' || cursor.name === 'InterfaceDeclaration' ||
            cursor.name === 'ClassDefinition' || cursor.name === 'FunctionDeclaration' ||
            cursor.name === 'ClassSpecifier' || cursor.name === 'StructSpecifier') {
          inspectContainer();
        }
      } while (cursor.nextSibling());
      cursor.parent();
    };

    if (cursor.firstChild()) {
      do {
        if (rows.length >= MAX_OUTLINE_SYMBOLS) break;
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
        if (!spec.isMarkdown) inspectContainer();
      } while (cursor.nextSibling());
    }
  }

  const finalRows = rows.length > 0 ? rows : fallbackOutline(text);
  if (finalRows.length === 0) {
    const preview = text.slice(0, Math.min(text.length, budget - 160));
    return `[outline: ${totalLines} lines, ${totalBytes} bytes — no structural symbols found; pass paths:["${virtualPath}:start-end"]]\n${preview}`;
  }
  const header = `[outline: ${totalLines} lines, ${totalBytes} bytes, ${finalRows.length} symbol(s) — pass paths:["${virtualPath}:start-end"] for implementation]`;
  return appendCapped(finalRows, header, budget);
}
