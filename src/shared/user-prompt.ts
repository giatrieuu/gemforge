/** Transport framing, not a second prompt source. Length keeps marker-like user text literal. */
export const MAX_CHATGPT_MESSAGE_CHARS = 96_000;
/** Local Gemini resume policy, NOT a provider context entitlement.
 * Reserve the other half of the 24k native draft for the live MCP catalog. */
export const GEMINI_RESUME_PREFIX_CHARS = 12_000;
const continuation = (text: string): string => /^\[\[CLF-(?:HANDOFF|RESUME):[A-Za-z0-9_-]{16,64}\]\]\n\n/.exec(text)?.[0] ?? '';
/**
 * The same bytes as the composer hands them back.
 *
 * ChatGPT's editor treats what it is given as Markdown source and escapes it on readback: a
 * backslash before ASCII punctuation, and a backslash before a newline for a hard line break.
 * The frame is punctuation and newlines almost entirely, so an escaped readback matches none of
 * it — and the declared instruction length stops matching too, because escaping adds characters.
 *
 * Measured from a page readback in issue #374: `[[COS_CONTEXT:45]]` came back as
 * `\[\[COS\_CONTEXT\:45\]\]\` and the closing boundary as `\[\[/COS\_CONTEXT\]\]\`.
 * Read exactly, the whole frame then belongs to the message: the app shows the internal
 * instructions as if the user had typed them, the page keeps them visible and titles the
 * conversation with them, and the recorder files the framed text as a second user message
 * beside the authored one.
 *
 * It also writes the first space of an indented line as `&#x20;`, and only that one: measured
 * in issue #821, a 96,000-character opening read back with 47 of them, every one opening a
 * line, and replacing them gave the sent bytes exactly. An `&#x20;` inside a line stays as typed.
 *
 * Same rule as `unescapeMarkdown()` in shared/session.ts, which readers of the continuation
 * marker already follow: try the exact text first, and only then this.
 */
function asTyped(text: string): string {
  return text.replace(/\\\n/g, '\n').replace(/\\([!-/:-@[-`{-~])/g, '$1').replace(/(^|\n)&#x20;/g, '$1 ');
}

function readFrame(text: string): string | null {
  const identity = continuation(text);
  const header = /^\[\[(GF|COS)_CONTEXT:(\d{1,6})\]\]\n/.exec(text.slice(identity.length));
  if (!header) return null;
  const end = identity.length + header[0].length + Number(header[2]);
  const boundary = '\n[[/' + header[1] + '_CONTEXT]]\n\n';
  return text.startsWith(boundary, end) ? identity + text.slice(end + boundary.length) : null;
}

/** Recognize a complete Gemini tool catalog only as a candidate suffix. The
 * caller must independently verify the entire preceding outbox frame. */
export function geminiCatalogStart(text: string): number {
  const headers = ['## Local GemForge MCP tools (cos-mcp v1)', '## Local CoS MCP tools (cos-mcp v1)'];
  const header = headers.reduce((latest, value) => text.lastIndexOf(value) > text.lastIndexOf(latest) ? value : latest);
  const start = text.lastIndexOf(header);
  if (start < 0 || !text.endsWith(']')) return -1;
  const suffix = text.slice(start + header.length);
  const match = /^\s*(?:Use only the listed local tools when useful\.\s*)?Available tools \(JSON\):\s*/.exec(suffix);
  if (!match) return -1;
  try {
    const tools = JSON.parse(suffix.slice(match[0].length));
    if (Array.isArray(tools) && tools.length && tools.every(t =>
      typeof t?.surface === 'string' && typeof t?.name === 'string')) return start;
  } catch { /* arbitrary pasted text */ }
  return -1;
}

/** knownSource is the complete app-issued payload from its outbox/receipt, never
 * a frame reconstructed from native text. Ambiguous collapsed markers alone prove nothing. */
export function userPromptText(text: string, knownSource?: string): string | null {
  text = text.replace(/\r\n?/g, '\n');
  if (knownSource !== undefined) {
    const start = geminiCatalogStart(text);
    if (start >= 0) {
      const source = knownSource.replace(/\r\n?/g, '\n');
      const prefix = text.slice(0, start).trimEnd();
      if (prefix === source.trimEnd() || prefix === source.replace(/\n/g, '').trimEnd() ||
          prefix === source.replace(/\n+/g, '  ').trimEnd()) return readFrame(source);
      return null;
    }
  }
  // Exact first: authored text that happens to contain a backslash keeps it, and only a frame
  // that cannot be read as sent is read as one the page escaped.
  const exact = readFrame(text);
  if (exact !== null) return exact;
  const typed = asTyped(text);
  const unescaped = typed === text ? null : readFrame(typed);
  if (unescaped !== null) return unescaped;
  if (knownSource !== undefined && !text.includes('\n')) {
    const source = knownSource.replace(/\r\n?/g, '\n');
    const authored = readFrame(source);
    const folded = (value: string) => value.replace(/\s+/g, ' ').trim();
    if (authored !== null && (folded(text) === folded(source) ||
        folded(text) === folded(source.replace(/\n/g, '')))) return authored;
  }
  return null;
}

export function prependUserPrompt(text: string, instructions: string): string {
  text = text.replace(/\r\n?/g, '\n');
  instructions = instructions.replace(/\r\n?/g, '\n');
  // Input is raw authored text, never evidence that the app issued a prior frame.
  const authored = text;
  const identity = continuation(authored);
  return `${identity}[[GF_CONTEXT:${instructions.length}]]\n${instructions}\n[[/GF_CONTEXT]]\n\n${authored.slice(identity.length)}`;
}

/** Native text alone cannot establish that a person typed an app frame. */
export function authoredUserMessageText(event: { inputId?: string; authoredText?: string; message: { text: string } }): string {
  return event.authoredText ?? (event.inputId ? userPromptText(event.message.text.trimStart()) : null) ?? event.message.text;
}

export function isInternalMcpResultPrompt(text: string): boolean {
  const normalized = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return false;
  const candidate = normalized.replace(/\s*\[truncated\]$/i, '').trim();
  if (!/^`{3,}[ \t]*cos-mcp-result\b/i.test(candidate)) return false;
  if (!/"callId"\s*:/.test(candidate) || !/"ok"\s*:/.test(candidate)) return false;
  // Gemini can join every paragraph of a result. Only a complete envelope
  // qualifies for accounting; this alone never hides a message in the UI.
  if (!candidate.includes('\n')) {
    const flat = /^(`{3,})[ \t]*cos-mcp-result[ \t]*(\{.*\})[ \t]*\1$/i.exec(candidate);
    if (!flat) return false;
    try {
      const record = JSON.parse(flat[2]!);
      return typeof record?.callId === 'string' && !!record.callId.trim() && typeof record.ok === 'boolean';
    } catch { return false; }
  }
  let pos = 0;
  const len = candidate.length;
  while (pos < len) {
    while (pos < len && (candidate[pos] === ' ' || candidate[pos] === '\t' || candidate[pos] === '\n')) pos++;
    if (pos >= len) break;
    const open = /^(`{3,})[ \t]*cos-mcp-result\b[^\n]*(?:\n|$)/i.exec(candidate.slice(pos));
    if (!open || !open[0].endsWith('\n')) return false;
    const fence = open[1]!;
    let scan = pos + open[0].length;
    let closed = false;
    while (scan < len) {
      let lineEnd = candidate.indexOf('\n', scan);
      if (lineEnd < 0) lineEnd = len;
      if (isClosingFenceLine(candidate, scan, lineEnd, 96, fence.length)) {
        pos = lineEnd < len ? lineEnd + 1 : len;
        closed = true;
        break;
      }
      scan = lineEnd < len ? lineEnd + 1 : len;
    }
    if (!closed) return false;
  }
  return true;
}

/** Presentation/compaction only. Literal marker text from a person is still user text.
 * The producer sets mcpResult only after the exact native result Send receipt. */
export function isInternalMcpResultMessage(event: {
  kind: string; inputId?: string; mcpResult?: true; message?: { text: string };
}): boolean {
  return event.kind === 'user_message' && !event.inputId && event.mcpResult === true;
}

const MAYBE_MCP_TOOL_BLOCK =
  /"cos_mcp"\s*:\s*true\b|(?:`{3,}|~{3,})[ \t]*cos-mcp\b|^[ \t]*(?:JSON|cos-mcp)(?:[ \t]+Copy(?:[ \t]+code)?)?[ \t]*\n|^[ \t]*\/\/[ \t]*cos-mcp(?:\s|$)/im;

function hasStreamingMcpHeader(body: string): boolean {
  const head = body.trimStart().slice(0, 400);
  if (!head) return false;
  if (/^\/\/\s*cos-mcp(?:\s|$)/i.test(head)) return true;
  return head.startsWith('{') && /"cos_mcp"\s*:\s*true\b/i.test(head);
}

function isMcpCallPayload(raw: string, info: string): boolean {
  const normalizedInfo = info.trim().toLowerCase();
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const hasCommentHeader = /^\/\/\s*cos-mcp(?:\s|$)/i.test(trimmed);
  if (normalizedInfo === 'cos-mcp') {
    return hasCommentHeader || trimmed.startsWith('{');
  }
  if (normalizedInfo !== 'json' && normalizedInfo !== '') return false;
  const jsonText = hasCommentHeader
    ? trimmed.replace(/^\/\/\s*cos-mcp(?:[ \t]+[^\n{]*)?(?:\n|[ \t]+)/i, '').trim()
    : trimmed;
  if (!jsonText.startsWith('{')) return false;
  if (normalizedInfo === '' && hasCommentHeader) return true;
  if (!/"cos_mcp"\s*:\s*true\b/i.test(jsonText)) return false;
  try {
    const parsed = JSON.parse(jsonText) as Record<string, unknown> | null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const inner = parsed['call'] && typeof parsed['call'] === 'object' && !Array.isArray(parsed['call'])
        ? (parsed['call'] as Record<string, unknown>)
        : parsed;
      return parsed['cos_mcp'] === true || inner['cos_mcp'] === true;
    }
  } catch {
    return /"surface"\s*:\s*"(?:core|desktop|plugins)"/i.test(jsonText);
  }
  return false;
}

function isClosingFenceLine(source: string, start: number, end: number, fenceChar: number, minLen: number): boolean {
  let p = start;
  let spaces = 0;
  while (p < end && source.charCodeAt(p) === 32 && spaces < 3) {
    p++;
    spaces++;
  }
  let count = 0;
  while (p < end && source.charCodeAt(p) === fenceChar) {
    p++;
    count++;
  }
  if (count < minLen) return false;
  while (p < end) {
    const ch = source.charCodeAt(p);
    if (ch !== 32 && ch !== 9) return false;
    p++;
  }
  return true;
}

export function stripDisplayedMcpToolBlocks(text: string): { text: string; stripped: boolean } {
  const raw = String(text || '');
  const source = raw.includes('\r') ? raw.replace(/\r\n?/g, '\n') : raw;
  if (!source || !MAYBE_MCP_TOOL_BLOCK.test(source)) {
    return { text: source, stripped: false };
  }

  const n = source.length;
  const chunks: string[] = [];
  let lastCopied = 0;
  let stripped = false;
  let i = 0;

  while (i < n) {
    let lineEnd = source.indexOf('\n', i);
    if (lineEnd < 0) lineEnd = n;
    const line = source.slice(i, lineEnd);

    // 1. Fenced code blocks (closed and unclosed at EOF).
    // Non-MCP fences (e.g. ```markdown, ```ts) are skipped intact so inner examples stay untouched.
    const openFence = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\n]*)$/.exec(line);
    if (openFence) {
      const fence = openFence[1]!;
      const fenceChar = fence.charCodeAt(0);
      const rest = openFence[2]!;
      if (!(fenceChar === 96 && rest.includes('`'))) {
        const info = (rest.split(/[ \t]/, 1)[0] ?? '').toLowerCase();
        const bodyStart = lineEnd < n ? lineEnd + 1 : n;
        let scan = bodyStart;
        let closeStart = -1;
        let closeEnd = -1;
        while (scan < n) {
          let nextEnd = source.indexOf('\n', scan);
          if (nextEnd < 0) nextEnd = n;
          if (isClosingFenceLine(source, scan, nextEnd, fenceChar, fence.length)) {
            closeStart = scan;
            closeEnd = nextEnd;
            break;
          }
          scan = nextEnd < n ? nextEnd + 1 : n;
        }

        if (closeStart >= 0) {
          const bodyEnd = closeStart > bodyStart ? closeStart - 1 : bodyStart;
          const body = source.slice(bodyStart, bodyEnd);
          const candidateInfo = info === 'cos-mcp' || info === 'json' || info === '';
          if (candidateInfo && isMcpCallPayload(body, info)) {
            chunks.push(source.slice(lastCopied, i));
            lastCopied = closeEnd;
            stripped = true;
          }
          i = closeEnd < n ? closeEnd + 1 : n;
          continue;
        }

        // Unclosed fence at EOF (streaming partial or truncated cap).
        const body = source.slice(bodyStart, n);
        const stripUnclosed =
          info === 'cos-mcp' ||
          ((info === '' || info === 'json') && hasStreamingMcpHeader(body));
        if (stripUnclosed) {
          chunks.push(source.slice(lastCopied, i));
          lastCopied = n;
          stripped = true;
        }
        break;
      }
    }

    // 2. Unfenced Gemini <code-block> or bare cos_mcp JSON objects (closed and unclosed at EOF).
    let cursor = i;
    let headerInfo = '';
    let explicitCosMcp = false;
    const headerMatch = /^[ \t]*(JSON|cos-mcp)(?:[ \t]+Copy(?:[ \t]+code)?)?[ \t]*$/i.exec(line);
    if (headerMatch && lineEnd < n) {
      headerInfo = headerMatch[1]!.toLowerCase();
      if (headerInfo === 'cos-mcp') explicitCosMcp = true;
      cursor = lineEnd + 1;
    }

    let commentLineEnd = source.indexOf('\n', cursor);
    if (commentLineEnd < 0) commentLineEnd = n;
    if (commentLineEnd < n && /^[ \t]*\/\/[ \t]*cos-mcp(?:\s|$)[^\n]*$/i.test(source.slice(cursor, commentLineEnd))) {
      explicitCosMcp = true;
      headerInfo = 'cos-mcp';
      cursor = commentLineEnd + 1;
    }

    let braceStart = cursor;
    while (braceStart < n && (source.charCodeAt(braceStart) === 32 || source.charCodeAt(braceStart) === 9)) {
      braceStart++;
    }

    if (braceStart < n && source.charCodeAt(braceStart) === 123) {
      const headSlice = source.slice(braceStart, Math.min(n, braceStart + 361));
      const hasCosMcpMarker = /"cos_mcp"\s*:\s*true\b/i.test(headSlice);
      if (explicitCosMcp || hasCosMcpMarker) {
        let depth = 0;
        let inString = false;
        let escaped = false;
        let end = -1;
        for (let k = braceStart; k < n; k++) {
          const ch = source.charCodeAt(k);
          if (inString) {
            if (escaped) {
              escaped = false;
            } else if (ch === 92) {
              escaped = true;
            } else if (ch === 34) {
              inString = false;
            }
          } else if (ch === 34) {
            inString = true;
          } else if (ch === 123) {
            depth++;
          } else if (ch === 125) {
            depth--;
            if (depth === 0) {
              end = k;
              break;
            }
          }
        }

        if (end >= 0) {
          const payload = source.slice(braceStart, end + 1);
          if (isMcpCallPayload(payload, headerInfo)) {
            let stripEnd = end + 1;
            while (stripEnd < n && (source.charCodeAt(stripEnd) === 32 || source.charCodeAt(stripEnd) === 9)) {
              stripEnd++;
            }
            chunks.push(source.slice(lastCopied, i));
            lastCopied = stripEnd;
            stripped = true;
            if (stripEnd < n && source.charCodeAt(stripEnd) === 10) {
              i = stripEnd + 1;
            } else {
              const nextNl = source.indexOf('\n', stripEnd);
              i = nextNl < 0 ? n : nextNl + 1;
            }
            continue;
          }
          // Not an MCP payload; advance past the parsed object so we never rescan it.
          const afterObjNl = source.indexOf('\n', end + 1);
          i = afterObjNl < 0 ? n : afterObjNl + 1;
          continue;
        }

        // EOF reached while depth > 0 (streaming partial or 64k/256k truncated apply_patch).
        const eofPrefix = source.slice(braceStart, Math.min(n, braceStart + 4096));
        if (
          hasCosMcpMarker &&
          (explicitCosMcp || /"surface"\s*:\s*"(?:core|desktop|plugins)"/i.test(eofPrefix))
        ) {
          chunks.push(source.slice(lastCopied, i));
          lastCopied = n;
          stripped = true;
        }
        break;
      }
    }

    i = lineEnd < n ? lineEnd + 1 : n;
  }

  if (!stripped) return { text: source, stripped: false };
  chunks.push(source.slice(lastCopied));
  return {
    text: chunks.join('').replace(/\n{3,}/g, '\n\n').trim(),
    stripped: true
  };
}

/** Presentation/completion classification only. Never use this to authorize a native call. */
export function isGeminiToolRequest(text: string): boolean {
  return stripDisplayedMcpToolBlocks(text).stripped;
}
