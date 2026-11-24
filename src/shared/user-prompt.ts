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
