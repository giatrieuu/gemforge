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
  const header = /^\[\[COS_CONTEXT:(\d{1,6})\]\]\n/.exec(text.slice(identity.length));
  if (!header) return null;
  const end = identity.length + header[0].length + Number(header[1]);
  const boundary = '\n[[/COS_CONTEXT]]\n\n';
  return text.startsWith(boundary, end) ? identity + text.slice(end + boundary.length) : null;
}

/** knownSource is the complete app-issued payload from its outbox/receipt, never
 * a frame reconstructed from native text. Ambiguous collapsed markers alone prove nothing. */
export function userPromptText(text: string, knownSource?: string): string | null {
  text = text.replace(/\r\n?/g, '\n');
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
  return `${identity}[[COS_CONTEXT:${instructions.length}]]\n${instructions}\n[[/COS_CONTEXT]]\n\n${authored.slice(identity.length)}`;
}

/** Native text alone cannot establish that a person typed an app frame. */
export function authoredUserMessageText(event: { inputId?: string; authoredText?: string; message: { text: string } }): string {
  return event.authoredText ?? (event.inputId ? userPromptText(event.message.text.trimStart()) : null) ?? event.message.text;
}

const INTERNAL_MCP_RESULT_PROMPT = /^(?:`{3,}\s*cos-mcp-result\b[\s\S]*?`{3,}\s*)+$/i;

export function isInternalMcpResultPrompt(text: string): boolean {
  const normalized = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return false;
  const candidate = normalized.replace(/\s*\[truncated\]$/i, '').trim();
  return INTERNAL_MCP_RESULT_PROMPT.test(candidate) && /"callId"\s*:/.test(candidate) && /"ok"\s*:/.test(candidate);
}

/** Presentation/compaction only. Literal marker text from a person is still user text.
 * The producer sets mcpResult only after the exact native result Send receipt. */
export function isInternalMcpResultMessage(event: {
  kind: string; inputId?: string; mcpResult?: true; message?: { text: string };
}): boolean {
  return event.kind === 'user_message' && !event.inputId && event.mcpResult === true;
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

/** Presentation/completion classification only. Never use this to authorize a native call. */
export function isGeminiToolRequest(text: string): boolean {
  return stripDisplayedMcpToolBlocks(text).stripped;
}
