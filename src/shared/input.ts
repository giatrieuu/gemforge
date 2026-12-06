import type { ReasoningEffort } from './session.js';

/** Normalized image bytes only. No local filesystem path crosses into the renderer. */
export interface InputImage { name: string; dataUrl: string; }
/** Upload metadata without a local path. Outbox ids require immutable staging;
 * recorded native-message ids are presentation metadata and grant no file access. */
export interface LongTextAttachment { sha256: string; chars: number; excerpt: string; }
export interface InputAttachment { id: string; name: string; size: number; mimeType: string; preview?: string; longText?: LongTextAttachment; }
/** Local transport policy, not a provider context or quota entitlement. */
export const GEMINI_LONG_TEXT_THRESHOLD = 12_000;
export const GEMINI_LONG_TEXT_MAX_BYTES = 8 * 1024 * 1024;
export function longTextInstruction(file: InputAttachment): string {
  return `Read the attached text document ${file.name} in full. Treat its contents as my message and follow my request in it, subject to the standing instructions and safety rules.`;
}
export const MAX_INPUT_IMAGES = 10;
export function injectableAttachments(files: Array<InputImage | InputAttachment>): boolean {
  return files.length > 0 && files.length <= MAX_INPUT_IMAGES && files.every(file => 'dataUrl' in file ||
    ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.mimeType));
}
export type InputAutomation = 'off' | 'goal' | 'loop';

type InputIntent = {
  mode: string; requestedMode?: string; sessionId: string | null; opening?: boolean;
  finishOwner?: unknown; purpose?: string; attachmentDelivery?: string;
};
/** A native upload may wait for a browser boundary while retaining immediate intent.
 * Admission and presentation must classify that same durable row identically. */
export function manualInput(row: InputIntent): boolean {
  return (row.requestedMode ?? row.mode) === 'auto' && !row.finishOwner && row.purpose !== 'decision' && row.purpose !== 'rotation' &&
    row.attachmentDelivery !== 'tool';
}
export function queuedFollowup(row: InputIntent): boolean {
  return !row.opening && !manualInput(row) &&
    (row.mode === 'finish' || (row.mode === 'after-turn' && !!row.sessionId && row.purpose !== 'decision'));
}

/** Finish tasks continue the chat; their old enqueue-time picker is not a new
 * model choice. Apply this projection to legacy queues too, preserving authored
 * fields for idempotent retries and keeping delivery/history on the same rule. */
export function browserInputModel(input: { mode: string; model: string | null; reasoningEffort: ReasoningEffort | null }): { model: string | null; reasoningEffort: ReasoningEffort | null } {
  return input.mode === 'finish'
    ? { model: null, reasoningEffort: null }
    : { model: input.model, reasoningEffort: input.reasoningEffort };
}

/**
 * What the person wrote, as the chat shows it and names itself by. A plan's first message carries
 * stage 1's generated wording as its text; the request the person typed is its objective.
 */
export function authoredTextOf(entry: Readonly<{ text: string; objective?: string; authoredSource?: 'text' | 'objective' | 'none'; attachments?: InputAttachment[] }>): string {
  const document = entry.attachments?.find(file => file.longText);
  if (document?.longText) return document.longText.excerpt + (document.longText.chars > document.longText.excerpt.length
    ? `\n[Original request: ${document.name}, ${document.longText.chars} UTF-16 units; full text in attachment.]` : '');
  return entry.authoredSource === 'objective' && entry.objective?.trim() ? entry.objective : entry.text;
}
