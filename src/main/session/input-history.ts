import { createHash } from 'node:crypto';
import type { InputEntry } from './input.js';
import { committedResumeAncestorsFromSummary, estimateTokens, type SessionEvent, type SessionSummary } from '../../shared/session.js';
import { authoredTextOf, browserInputModel, GEMINI_LONG_TEXT_MAX_BYTES } from '../../shared/input.js';
import { isGeminiNativeEdit } from '../../shared/gemini-native-edit.js';
import { getSession, isSessionAssetAdmitted, isWellFormedUtf16, listSessionToolDocumentIds, observeSessionModel, readAsset, readEvents, readToolDocumentReference, statSessionAsset, statSessionEventsLog, upsertMessageEvent, writeAsset, writeToolDocument, type SessionFileStatSnapshot, type ToolDocumentContextScope, type ToolDocumentReference } from './store.js';
import { validateInputImages } from './input-images.js';
import { getSharp } from '../sharp-loader.js';
import { positionOf } from '../../shared/chronology.js';
import { notifyChanged } from './recorder.js';
import { archiveLongText, readArchivedLongText, readArchivedLongTextVerified } from './input-attachments.js';
import type { InputAttachment } from '../../shared/input.js';

/** Project a tool handout or proven delivery into history, never the enqueue intent. */
export async function recordDeliveredInput(entry: Readonly<InputEntry>, anchorCommitted?: (seq: number) => void): Promise<boolean> {
  const sessionId = entry.sessionId ?? entry.deliveredSessionId;
  const offered = entry.state === 'tool' && !!entry.owner && Number.isFinite(entry.offeredAt);
  const confirmed = ['sent', 'cancelled'].includes(entry.state) && !!entry.messageId && Number.isFinite(entry.deliveredAt);
  if ((!offered && !confirmed) || !sessionId || entry.purpose === 'decision') return false;
  const messageId = offered ? `input:${entry.id}` : entry.messageId!;
  const time = offered || (messageId.startsWith('input:') && Number.isFinite(entry.offeredAt))
    ? entry.offeredAt! : entry.deliveredAt!;
  if (!await getSession(sessionId)) return false;
  const images = [...entry.images ?? [], ...entry.toolImages ?? []];
  const text = entry.deliveryText ?? entry.text;
  const documents = (entry.attachments ?? []).filter(file => file.longText);
  const documentAssets = [];
  for (const document of documents) {
    // The normal path already reserved this asset before native Send. Publication
    // must still work after the staging file has disappeared, without resending.
    const bytes = await readArchivedLongText(sessionId, document);
    documentAssets.push(bytes
      ? { id: document.longText!.sha256.slice(0, 32) + '.txt', mimeType: 'text/plain', bytes: bytes.length }
      : await archiveLongText(sessionId, document));
  }
  // Only an explicit native picker request proves model selection. Finish tasks
  // inherit the page model, so their old queued settings cannot become evidence.
  const selection = isGeminiNativeEdit(entry.edit) ? { model: null, reasoningEffort: null } : browserInputModel(entry);
  if (!messageId.startsWith('input:') && selection.model && entry.conversationId) {
    await observeSessionModel(sessionId, entry.conversationId, selection.model, entry.deliveredAt!, selection.reasoningEffort ?? undefined);
  }
  const message = {
    time, source: 'app' as const, kind: 'user_message' as const,
    // Browser delivery uses its exact native key, so a later page echo updates this row.
    // Tool delivery has no native user row and keeps the stable input id as its key.
    messageId, inputId: entry.id, inputDelivery: offered ? 'offered' as const : 'confirmed' as const, authoredText: authoredTextOf(entry),
    ...(confirmed && entry.provider === 'gemini' && entry.conversationId && !messageId.startsWith('input:') ? { conversationId: entry.conversationId } : {}),
    ...(confirmed && entry.geminiObservedAlias ? { geminiObservedAlias: entry.geminiObservedAlias } : {}),
    ...(confirmed && entry.edit && (!isGeminiNativeEdit(entry.edit) || entry.geminiEditReceipt) &&
      !messageId.startsWith('input:') && messageId !== entry.edit.messageId
      ? { replaces: entry.edit.messageId, replacesConfirmed: true as const } : {}),
    ...(confirmed && entry.geminiEditReceipt ? { geminiEditReceipt: entry.geminiEditReceipt, turnId: entry.geminiEditReceipt.turnId } : {}),
    // Local estimate only; a successful upload does not establish provider ingestion.
    wireTokenEstimate: estimateTokens(text) + documents.reduce((sum, file) => sum + Math.ceil(file.longText!.chars / 4), 0),
    ...(messageId.startsWith('input:') && entry.toolTurnId ? { turnId: entry.toolTurnId } : {}),
    // The chat keeps saying the message was a scheduled run after the outbox row is gone.
    ...(entry.scheduled ? { scheduled: { dueAt: entry.scheduled.dueAt, late: entry.scheduled.late } } : {}),
    ...(entry.via === 'telegram' ? { via: 'telegram' as const } : {}),
    ...(entry.attachments?.length && entry.transportIntent !== 'tool' ? { attachments: entry.attachments } : {}),
    ...(documentAssets.length ? { assets: documentAssets } : {}),
    // Injection does not change the running model. Only the native send path verifies
    // picker selection before delivery; a later sparse browser echo keeps this evidence.
    ...(!messageId.startsWith('input:') && selection.model
      ? { model: selection.model, ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}) }
      : {}),
    message: { text, chars: text.length, truncated: false }
  };
  // Delivery and its chronology do not depend on optional preview storage. This
  // stable row survives a quota failure; retry only enriches the same origin.
  const receiptConversation = entry.geminiEditCopy?.conversationId ??
    (entry.geminiEditReceipt || entry.geminiObservedAlias || (entry.opening && entry.geminiAliasAuthorized) ? entry.conversationId : null);
  const committed = await upsertMessageEvent(sessionId, message, confirmed && receiptConversation && entry.sendAuthorizedAt !== undefined
    ? { geminiCopyReceipt: { inputId: entry.id, conversationId: receiptConversation, authorizedAt: entry.sendAuthorizedAt, wireText: text } }
    : undefined);
  anchorCommitted?.(positionOf(committed.event));
  // Offered → confirmed revises this row in place; count and time cannot reveal it.
  notifyChanged(sessionId);
  const recorded = committed.event;
  if (documentAssets.length && (recorded.kind !== 'user_message' ||
      !documentAssets.every(asset => recorded.assets?.some(saved => saved.id === asset.id)))) {
    throw new Error('Long text archive was not attached to its canonical message');
  }
  if (images.length) {
    await validateInputImages(images);
    const assets = [...documentAssets];
    for (const image of images) {
      assets.push(await writeAsset(sessionId, Buffer.from(image.dataUrl.split(',')[1]!, 'base64'), 'image/webp'));
    }
    await upsertMessageEvent(sessionId, { ...message, assets });
    notifyChanged(sessionId);
  }
  return true;
}

/** Exact canonical membership is required; an arbitrary asset id or filename is
 * never a renderer read capability. Reuse already-loaded user_message rows to avoid O(D) log rescans. */
export async function recordedLongTextFromEvents(
  sessionId: string,
  attachmentId: string,
  events: readonly SessionEvent[]
): Promise<{ file: InputAttachment; text: string } | null> {
  for (const event of events) {
    if (event.kind !== 'user_message' || !event.inputId || event.inputDelivery !== 'confirmed') continue;
    const file = event.attachments?.find(item => item.id === attachmentId && item.longText);
    if (!file?.longText || !event.assets?.some(asset => asset.id === file.longText!.sha256.slice(0, 32) + '.txt' &&
      asset.mimeType === 'text/plain' && asset.bytes === file.size)) continue;
    const verified = await readArchivedLongTextVerified(sessionId, file);
    if (verified) return { file, text: verified.text };
  }
  return null;
}

/** Exact canonical membership is required; an arbitrary asset id or filename is
 * never a renderer read capability. Return the complete verified original. */
function matchesFileStat(
  stat: SessionFileStatSnapshot | null,
  expected: SessionFileStatSnapshot | null | undefined
): boolean {
  return Boolean(
    stat && expected && stat.dev === expected.dev && stat.size === expected.size &&
    stat.ino === expected.ino && stat.mtimeNs === expected.mtimeNs && stat.ctimeNs === expected.ctimeNs
  );
}

export async function recordedLongText(
  sessionId: string,
  attachmentId: string,
  options: { allowCache?: boolean } = {}
): Promise<{ file: InputAttachment; text: string } | null> {
  const cacheKey = `user\0${sessionId}\0${attachmentId}`;
  if (options.allowCache === true) {
    const cached = verifiedToolOverflowCache.get(cacheKey);
    if (cached && cached.file && cached.eventsStat) {
      let valid = cached.expiresAt > Date.now() &&
        isSessionAssetAdmitted(sessionId, cached.assetId) &&
        Boolean(await getSession(sessionId));
      if (valid) {
        const [stat, eventsStat] = await Promise.all([
          statSessionAsset(sessionId, cached.assetId),
          statSessionEventsLog(sessionId)
        ]);
        valid = Boolean(
          stat && stat.dev === cached.dev && stat.size === cached.size && stat.ino === cached.ino &&
          stat.mtimeNs === cached.mtimeNs && stat.ctimeNs === cached.ctimeNs &&
          matchesFileStat(eventsStat, cached.eventsStat) &&
          isSessionAssetAdmitted(sessionId, cached.assetId)
        );
      }
      if (valid) {
        storeVerifiedOverflowEntry(cacheKey, cached);
        verifiedToolOverflowCacheHits++;
        return { file: structuredClone(cached.file), text: cached.text };
      }
      if (verifiedToolOverflowCache.get(cacheKey) === cached) {
        deleteVerifiedOverflowEntry(cacheKey);
        verifiedToolOverflowCacheEvictions++;
      }
    }
    verifiedToolOverflowCacheMisses++;
  }
  const eventsStatBefore = options.allowCache === true ? await statSessionEventsLog(sessionId) : null;
  const events = await readEvents(sessionId, { kinds: ['user_message'] });
  for (const event of events) {
    if (event.kind !== 'user_message' || !event.inputId || event.inputDelivery !== 'confirmed') continue;
    const file = event.attachments?.find(item => item.id === attachmentId && item.longText);
    if (!file?.longText) continue;
    const assetId = file.longText.sha256.slice(0, 32) + '.txt';
    if (!event.assets?.some(asset => asset.id === assetId &&
      asset.mimeType === 'text/plain' && asset.bytes === file.size)) continue;
    const statBefore = options.allowCache === true ? await statSessionAsset(sessionId, assetId) : null;
    const verified = await readArchivedLongTextVerified(sessionId, file);
    if (!verified) continue;
    if (options.allowCache === true && statBefore && eventsStatBefore && statBefore.size === file.size && isSessionAssetAdmitted(sessionId, assetId)) {
      const [statAfter, eventsStatAfter] = await Promise.all([
        statSessionAsset(sessionId, assetId),
        statSessionEventsLog(sessionId)
      ]);
      if (statAfter && statAfter.dev === statBefore.dev && statAfter.size === file.size &&
          statAfter.ino === statBefore.ino && statAfter.mtimeNs === statBefore.mtimeNs &&
          statAfter.ctimeNs === statBefore.ctimeNs &&
          matchesFileStat(eventsStatAfter, eventsStatBefore) &&
          isSessionAssetAdmitted(sessionId, assetId)) {
        storeVerifiedOverflowEntry(cacheKey, {
          assetId,
          sha256: file.longText.sha256,
          size: file.size,
          chars: verified.text.length,
          scopeJson: null,
          dev: statAfter.dev,
          ino: statAfter.ino,
          mtimeNs: statAfter.mtimeNs,
          ctimeNs: statAfter.ctimeNs,
          eventsStat: eventsStatAfter!,
          utf16Bytes: verified.text.length * 2,
          expiresAt: Date.now() + TOOL_OVERFLOW_CACHE_TTL_MS,
          text: verified.text,
          file: structuredClone(file)
        });
      }
    }
    return { file: structuredClone(file), text: verified.text };
  }
  deleteVerifiedOverflowEntry(cacheKey);
  return null;
}

const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const TOOL_OVERFLOW_CACHE_MAX_ENTRIES = 2;
const TOOL_OVERFLOW_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const TOOL_OVERFLOW_CACHE_TTL_MS = 60_000;

interface VerifiedToolOverflowCacheEntry {
  assetId: string;
  sha256: string;
  size: number;
  chars: number;
  scopeJson: string | null;
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  eventsStat?: SessionFileStatSnapshot;
  utf16Bytes: number;
  expiresAt: number;
  text: string;
  file?: InputAttachment;
}

const verifiedToolOverflowCache = new Map<string, VerifiedToolOverflowCacheEntry>();
let verifiedToolOverflowCacheBytes = 0;
let verifiedToolOverflowCacheHits = 0;
let verifiedToolOverflowCacheMisses = 0;
let verifiedToolOverflowCacheEvictions = 0;

function deleteVerifiedOverflowEntry(key: string): void {
  const existing = verifiedToolOverflowCache.get(key);
  if (!existing) return;
  verifiedToolOverflowCache.delete(key);
  verifiedToolOverflowCacheBytes -= existing.utf16Bytes;
}

function storeVerifiedOverflowEntry(key: string, entry: VerifiedToolOverflowCacheEntry): void {
  deleteVerifiedOverflowEntry(key);
  if (entry.utf16Bytes > TOOL_OVERFLOW_CACHE_MAX_BYTES) return;
  while (
    verifiedToolOverflowCache.size >= TOOL_OVERFLOW_CACHE_MAX_ENTRIES ||
    verifiedToolOverflowCacheBytes + entry.utf16Bytes > TOOL_OVERFLOW_CACHE_MAX_BYTES
  ) {
    const oldest = verifiedToolOverflowCache.keys().next().value;
    if (oldest === undefined) break;
    deleteVerifiedOverflowEntry(oldest);
    verifiedToolOverflowCacheEvictions++;
  }
  verifiedToolOverflowCache.set(key, entry);
  verifiedToolOverflowCacheBytes += entry.utf16Bytes;
}

export function clearVerifiedToolOverflowCacheForTest(): void {
  verifiedToolOverflowCache.clear();
  verifiedToolOverflowCacheBytes = 0;
  verifiedToolOverflowCacheHits = 0;
  verifiedToolOverflowCacheMisses = 0;
  verifiedToolOverflowCacheEvictions = 0;
}

export function getVerifiedToolOverflowCacheStats(): {
  entries: number;
  bytes: number;
  hits: number;
  misses: number;
  evictions: number;
} {
  return {
    entries: verifiedToolOverflowCache.size,
    bytes: verifiedToolOverflowCacheBytes,
    hits: verifiedToolOverflowCacheHits,
    misses: verifiedToolOverflowCacheMisses,
    evictions: verifiedToolOverflowCacheEvictions
  };
}

/** Archive an oversized Gemini Prime tool output in the owning session's asset store
 * so the model can read remaining chunks cleanly via `core.read_session_document`. */
export async function archiveToolOverflowDocument(
  sessionId: string,
  text: string,
  contextScope?: ToolDocumentContextScope,
  preEncoded?: { bytes?: Buffer; sha256?: string }
): Promise<{ attachmentId: string; sha256: string; totalChars: number; totalBytes: number } | null> {
  if (!text) return null;
  if (!isWellFormedUtf16(text)) return null;
  const bytes = preEncoded?.bytes ?? Buffer.from(text, 'utf8');
  if (bytes.length === 0 || bytes.length > GEMINI_LONG_TEXT_MAX_BYTES) return null;
  const reference = await writeToolDocument(sessionId, text, contextScope, bytes, {
    skipUtf16Check: true,
    ...(preEncoded?.sha256 ? { knownSha256: preEncoded.sha256 } : {})
  });
  return { attachmentId: reference.attachmentId, sha256: reference.sha256, totalChars: reference.chars, totalBytes: reference.size };
}

/** True when `scopeConversationId` is the session's active conversation or a committed Compact & Resume ancestor of it. */
export function sessionLineageIncludes(
  session: SessionSummary | null | undefined,
  scopeConversationId: string | null | undefined
): boolean {
  if (!session?.conversationId || !scopeConversationId) return false;
  if (session.conversationId === scopeConversationId) return true;
  return committedResumeAncestorsFromSummary(session, session.conversationId).includes(scopeConversationId);
}

function matchesLiveSessionContextScope(
  session: SessionSummary | null | undefined,
  scope: ToolDocumentContextScope
): boolean {
  return Boolean(
    session?.provider === 'gemini' && sessionLineageIncludes(session, scope.conversationId) &&
    (session.projectId ?? null) === scope.projectId &&
    (session.contextProjectEpoch ?? null) === scope.projectEpoch &&
    session.origin?.kind !== 'worker' && session.origin?.kind !== 'helper'
  );
}

/** A scoped reference must still belong to the current project, even with G2
 * turned off. Do not grant G2 access to legacy references by guessing a project. */
export async function currentToolContextReference(sessionId: string, attachmentId: string): Promise<ToolDocumentReference | null> {
  const ref = await readToolDocumentReference(sessionId, attachmentId);
  if (!ref?.contextScope) return null;
  return matchesLiveSessionContextScope(await getSession(sessionId), ref.contextScope) ? ref : null;
}

/** Lists up to `maxCount` newest valid tool-document references still readable in `sessionId`. */
export async function listValidToolDocumentReferences(sessionId: string, maxCount = 8): Promise<ToolDocumentReference[]> {
  if (maxCount <= 0) return [];
  const session = await getSession(sessionId);
  if (!session) return [];
  const ids = await listSessionToolDocumentIds(sessionId, Math.max(maxCount, maxCount * 2));
  if (!ids.length) return [];
  const valid: ToolDocumentReference[] = [];
  for (const id of ids) {
    if (valid.length >= maxCount) break;
    const ref = await readToolDocumentReference(sessionId, id);
    if (!ref) continue;
    if (ref.contextScope && !matchesLiveSessionContextScope(session, ref.contextScope)) continue;
    const assetId = ref.sha256.slice(0, 32) + '.txt';
    if (!isSessionAssetAdmitted(sessionId, assetId)) continue;
    const stat = await statSessionAsset(sessionId, assetId);
    if (!stat || stat.size !== ref.size) continue;
    valid.push(ref);
  }
  return valid;
}

async function recordedToolOverflowText(
  sessionId: string,
  doc: ToolDocumentReference,
  options: { allowCache?: boolean } = {}
): Promise<{ sha256: string; size: number; text: string } | null> {
  const assetId = doc.sha256.slice(0, 32) + '.txt';
  const cacheKey = `${sessionId}\0${doc.attachmentId}`;
  const scopeJson = doc.contextScope ? JSON.stringify(doc.contextScope) : null;
  const now = Date.now();
  if (options.allowCache !== false) {
    const cached = verifiedToolOverflowCache.get(cacheKey);
    if (cached) {
      let valid = cached.expiresAt > now &&
        cached.assetId === assetId &&
        cached.sha256 === doc.sha256 &&
        cached.size === doc.size &&
        cached.chars === doc.chars &&
        cached.scopeJson === scopeJson &&
        isSessionAssetAdmitted(sessionId, assetId);
      if (valid && doc.contextScope) {
        valid = matchesLiveSessionContextScope(await getSession(sessionId), doc.contextScope);
      }
      if (valid) {
        const stat = await statSessionAsset(sessionId, assetId);
        valid = Boolean(
          stat && stat.dev === cached.dev && stat.size === cached.size && stat.ino === cached.ino &&
          stat.mtimeNs === cached.mtimeNs && stat.ctimeNs === cached.ctimeNs &&
          isSessionAssetAdmitted(sessionId, assetId)
        );
      }
      if (valid) {
        storeVerifiedOverflowEntry(cacheKey, cached);
        verifiedToolOverflowCacheHits++;
        return { sha256: doc.sha256, size: doc.size, text: cached.text };
      }
      if (verifiedToolOverflowCache.get(cacheKey) === cached) {
        deleteVerifiedOverflowEntry(cacheKey);
        verifiedToolOverflowCacheEvictions++;
      }
    }
  }
  verifiedToolOverflowCacheMisses++;
  if (doc.contextScope && !matchesLiveSessionContextScope(await getSession(sessionId), doc.contextScope)) {
    deleteVerifiedOverflowEntry(cacheKey);
    return null;
  }
  const statBefore = await statSessionAsset(sessionId, assetId);
  const bytes = await readAsset(sessionId, assetId, GEMINI_LONG_TEXT_MAX_BYTES);
  if (!bytes || bytes.length !== doc.size || createHash('sha256').update(bytes).digest('hex') !== doc.sha256) {
    deleteVerifiedOverflowEntry(cacheKey);
    return null;
  }
  let text: string;
  try {
    text = STRICT_UTF8_DECODER.decode(bytes);
  } catch {
    deleteVerifiedOverflowEntry(cacheKey);
    return null;
  }
  if (doc.contextScope) {
    const current = await currentToolContextReference(sessionId, doc.attachmentId);
    if (!current || current.sha256 !== doc.sha256 || current.size !== doc.size || current.chars !== doc.chars ||
        JSON.stringify(current.contextScope) !== scopeJson) {
      deleteVerifiedOverflowEntry(cacheKey);
      return null;
    }
  }
  if (text.length !== doc.chars || !isWellFormedUtf16(text)) {
    deleteVerifiedOverflowEntry(cacheKey);
    return null;
  }
  if (options.allowCache !== false && statBefore && statBefore.size === doc.size && isSessionAssetAdmitted(sessionId, assetId)) {
    const statAfter = await statSessionAsset(sessionId, assetId);
    if (statAfter && statAfter.dev === statBefore.dev && statAfter.size === doc.size && statAfter.ino === statBefore.ino &&
        statAfter.mtimeNs === statBefore.mtimeNs && statAfter.ctimeNs === statBefore.ctimeNs &&
        isSessionAssetAdmitted(sessionId, assetId)) {
      storeVerifiedOverflowEntry(cacheKey, {
        assetId,
        sha256: doc.sha256,
        size: doc.size,
        chars: doc.chars,
        scopeJson,
        dev: statAfter.dev,
        ino: statAfter.ino,
        mtimeNs: statAfter.mtimeNs,
        ctimeNs: statAfter.ctimeNs,
        utf16Bytes: text.length * 2,
        expiresAt: Date.now() + TOOL_OVERFLOW_CACHE_TTL_MS,
        text
      });
    }
  }
  return { sha256: doc.sha256, size: doc.size, text };
}

export async function recordedToolContextOriginal(sessionId: string, attachmentId: string) {
  const ref = await currentToolContextReference(sessionId, attachmentId);
  if (!ref) return null;
  // Direct disk verification so same-tick external tampering cannot hit cached UTF-16.
  const original = await recordedToolOverflowText(sessionId, ref, { allowCache: false });
  return original ? { attachmentId, sha256: original.sha256, totalChars: original.text.length,
    totalBytes: original.size, text: original.text } : null;
}

export const DEFAULT_LONG_TEXT_CHUNK_CHARS = 4000;
export const EXPANDED_LONG_TEXT_CHUNK_CHARS = 7500;
export const DEFAULT_LONG_TEXT_CHUNK_JSON_LIMIT = 7000;
export const EXPANDED_LONG_TEXT_CHUNK_JSON_LIMIT = 8500;
// Four context-mode reads must fit the 24k native MCP draft, including the
// second JSON encoding and per-call metadata. Continue using exact offsets.
export const GEMINI_CONTEXT_PAGE_ENVELOPE_LIMIT = 4800;

/** A bounded, lossless window of one archived original (long-text attachment or tool overflow).
 * Offsets are UTF-16 units; never split a surrogate pair or silently normalize its text.
 * Defaults to 4000 chars (<=7000 JSON-encoded) for backward compatibility; callers may opt into
 * up to 7500 chars (<=8500 JSON-encoded, strictly under GEMINI_MCP_FALLBACK_INLINE_LIMIT = 9500). */
export async function recordedLongTextChunk(
  sessionId: string,
  attachmentId: string,
  offset: number,
  maxChars?: number,
  maxEnvelopeChars?: number
) {
  // Tool references resolve directly from their session-owned metadata; reading
  // their next page must not rescan the entire user's transcript each time.
  const reference = await readToolDocumentReference(sessionId, attachmentId);
  const toolDocument = reference ? await recordedToolOverflowText(sessionId, reference) : null;
  // A refused scoped reference cannot fall through to a different type of asset.
  const archivedAttachment = toolDocument || reference?.contextScope ? null : await recordedLongText(sessionId, attachmentId, { allowCache: true });
  const original = toolDocument ?? (archivedAttachment
    ? { sha256: archivedAttachment.file.longText!.sha256, size: archivedAttachment.file.size, text: archivedAttachment.text }
    : null);
  if (!original || !Number.isSafeInteger(offset) || offset < 0 || offset > original.text.length) return null;
  const { text, sha256, size } = original;
  const split = (at: number) => at > 0 && at < text.length &&
    /[\uD800-\uDBFF]/.test(text[at - 1]!) && /[\uDC00-\uDFFF]/.test(text[at]!);
  if (split(offset)) return null;
  const chunkWindow =
    typeof maxChars === 'number' && Number.isSafeInteger(maxChars) && maxChars > 0
      ? Math.min(Math.max(2, maxChars), EXPANDED_LONG_TEXT_CHUNK_CHARS)
      : DEFAULT_LONG_TEXT_CHUNK_CHARS;
  const jsonLimit =
    chunkWindow > DEFAULT_LONG_TEXT_CHUNK_CHARS
      ? EXPANDED_LONG_TEXT_CHUNK_JSON_LIMIT
      : DEFAULT_LONG_TEXT_CHUNK_JSON_LIMIT;
  let end = Math.min(offset + chunkWindow, text.length);
  if (split(end)) end--;
  // The result is serialized again by the Gemini MCP envelope. Bound the
  // actual encoded text, including escaping of controls, not merely its length.
  const page = (at: number) => ({ attachmentId, sha256, totalChars: text.length,
    totalBytes: size, offset, nextOffset: at === text.length ? null : at, text: text.slice(offset, at) });
  while (JSON.stringify(text.slice(offset, end)).length > jsonLimit ||
      (maxEnvelopeChars !== undefined && JSON.stringify(JSON.stringify(page(end))).length > maxEnvelopeChars)) {
    if (end <= offset) return null;
    end = offset + Math.floor((end - offset) / 2);
    if (split(end)) end--;
    if (end === offset && offset < text.length) return null;
  }
  return page(end);
}

/** Recorded membership, not a supplied filename, grants the renderer image access. */
export async function recordedInputImage(sessionId: string, assetId: string): Promise<string | null> {
  const events = await readEvents(sessionId, { kinds: ['user_message', 'native_image', 'tool_call'] });
  const referenced = events.flatMap(event => event.kind === 'user_message' ? event.assets ?? [] :
    event.kind === 'native_image' ? event.asset ? [event.asset] : [] :
    event.kind === 'tool_call' ? event.call.assets ?? [] : [])
    .find(asset => asset.id === assetId && ['image/png', 'image/jpeg', 'image/webp'].includes(asset.mimeType));
  if (!referenced) return null;
  const data = await readAsset(sessionId, assetId, 16 * 1024 * 1024);
  if (!data) return null;
  try {
    const sharp = await getSharp();
    const image = sharp(data, { limitInputPixels: 36000000 });
    const metadata = await image.metadata();
    if (!metadata.width || !metadata.height || `image/${metadata.format}` !== referenced.mimeType) return null;
    // Decode fully before any bytes reach the renderer; metadata alone accepts broken images.
    await image.stats();
    return `data:${referenced.mimeType};base64,${data.toString('base64')}`;
  } catch { return null; }
}
