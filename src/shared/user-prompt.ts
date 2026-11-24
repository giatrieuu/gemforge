/** Transport framing, not a second prompt source. Length keeps marker-like user text literal. */
export const MAX_CHATGPT_MESSAGE_CHARS = 96_000;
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

const GEMINI_MCP_BOOTSTRAP_SUFFIX =
  /(?:^|\s+)## Local CoS MCP tools \(cos-mcp v1\)\s+Use only the listed local tools when useful\.[\s\S]*Available tools \(JSON\):[\s\S]*$/;

function stripGeminiMcpBootstrap(text: string): { text: string; stripped: boolean } {
  const next = text.replace(GEMINI_MCP_BOOTSTRAP_SUFFIX, '');
  return next.length !== text.length ? { text: next, stripped: true } : { text, stripped: false };
}

function readFrame(text: string): string | null {
  const identity = continuation(text);
  const header = /^\[\[COS_CONTEXT:(\d{1,6})\]\]\n/.exec(text.slice(identity.length));
  if (!header) return null;
  const end = identity.length + header[0].length + Number(header[1]);
  const boundary = '\n[[/COS_CONTEXT]]\n\n';
  return text.startsWith(boundary, end) ? identity + text.slice(end + boundary.length) : null;
}

/**
 * Gemini Web's `<user-query>` collapses newlines into spaces on readback, changing both
 * the boundary delimiters and the byte count inside `[[COS_CONTEXT:N]]`. Bound the
 * collapsed closing search to the declared length so literal user text stays intact.
 */
function readCollapsedFrame(text: string): string | null {
  const identityMatch = /^(?:\[\[CLF-(?:HANDOFF|RESUME):[A-Za-z0-9_-]{16,64}\]\]\s+)?/.exec(text);
  const identity = identityMatch?.[0] ?? '';
  const remainder = text.slice(identity.length);
  const header = /^\[\[COS_CONTEXT:(\d{1,6})\]\]\s+/.exec(remainder);
  if (!header) return null;
  const declared = Number(header[1]);
  const closeToken = '[[/COS_CONTEXT]]';
  const closeIdx = remainder.indexOf(closeToken, header[0].length);
  if (closeIdx < header[0].length) return null;
  const bodyLength = closeIdx - header[0].length;
  if (bodyLength > declared + 128) return null;
  const after = remainder.slice(closeIdx + closeToken.length);
  if (after.length > 0 && !/^\s/.test(after)) return null;
  return identity + after.replace(/^\s+/, '');
}

export function userPromptText(text: string): string | null {
  text = text.replace(/\r\n?/g, '\n');
  // Exact first: authored text that happens to contain a backslash keeps it, and only a frame
  // that cannot be read as sent is read as one the page escaped.
  const exact = readFrame(text);
  if (exact !== null) return stripGeminiMcpBootstrap(exact).text;
  const typed = asTyped(text);
  const unescaped = typed === text ? null : readFrame(typed);
  if (unescaped !== null) return stripGeminiMcpBootstrap(unescaped).text;
  const collapsed = readCollapsedFrame(text);
  if (collapsed !== null) return stripGeminiMcpBootstrap(collapsed).text;
  const stripped = stripGeminiMcpBootstrap(text);
  return stripped.stripped ? stripped.text : null;
}

export function prependUserPrompt(text: string, instructions: string): string {
  text = text.replace(/\r\n?/g, '\n');
  instructions = instructions.replace(/\r\n?/g, '\n');
  const authored = userPromptText(text) ?? text;
  const identity = continuation(authored);
  return `${identity}[[COS_CONTEXT:${instructions.length}]]\n${instructions}\n[[/COS_CONTEXT]]\n\n${authored.slice(identity.length)}`;
}

const INTERNAL_MCP_RESULT_PROMPT = /^(?:`{3,}\s*cos-mcp-result\b[\s\S]*?`{3,}\s*)+$/i;

export function isInternalMcpResultPrompt(text: string): boolean {
  const normalized = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return false;
  const candidate = normalized.replace(/\s+\[truncated\]$/i, '').trim();
  return INTERNAL_MCP_RESULT_PROMPT.test(candidate) && /"callId"\s*:/.test(candidate) && /"ok"\s*:/.test(candidate);
}

function isMcpCallPayload(raw: string, info: string): boolean {
  const normalizedInfo = info.trim().toLowerCase();
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (normalizedInfo === 'cos-mcp') {
    return /^\/\/\s*cos-mcp(?:\s|$)/i.test(trimmed) || trimmed.startsWith('{');
  }
  if (!/"cos_mcp"\s*:\s*true\b/i.test(trimmed)) return false;
  const jsonText = trimmed.replace(/^\/\/\s*cos-mcp(?:\s|$)\s*/i, '').trim();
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

export function stripDisplayedMcpToolBlocks(text: string): { text: string; stripped: boolean } {
  const source = String(text || '').replace(/\r\n?/g, '\n');
  let stripped = false;
  let cleaned = source.replace(
    /^ {0,3}(`{3,}|~{3,})\s*(cos-mcp|json)\b[^\n]*\n([\s\S]*?)\n {0,3}\1[ \t]*(?=\n|$)/gim,
    (full, _fence, info: string, body: string) => {
      if (!isMcpCallPayload(body, info)) return full;
      stripped = true;
      return '';
    }
  );
  cleaned = cleaned.replace(
    /(?:^|\n{1,3})(?:JSON|cos-mcp)\s*\n[ \t]*(\{[\s\S]*?\})(?=[ \t]*(?:\n\n(?:JSON|cos-mcp)\s*\n|\s*$))/gi,
    (full, body: string) => {
      if (!isMcpCallPayload(body, 'json')) return full;
      stripped = true;
      return '';
    }
  );
  return {
    text: stripped ? cleaned.replace(/\n{3,}/g, '\n\n').trim() : source,
    stripped
  };
}
