import { createHash } from 'node:crypto';
import type { InputEntry } from './input.js';
import { estimateTokens, type SessionEvent } from '../../shared/session.js';
import { authoredTextOf, browserInputModel, GEMINI_LONG_TEXT_MAX_BYTES } from '../../shared/input.js';
import { getSession, isSessionAssetAdmitted, isWellFormedUtf16, observeSessionModel, readAsset, readEvents, readToolDocumentReference, statSessionAsset, upsertMessageEvent, writeAsset, writeToolDocument, type ToolDocumentContextScope, type ToolDocumentReference } from './store.js';
import { validateInputImages } from './input-images.js';
import sharp from 'sharp';
import { positionOf } from '../../shared/chronology.js';
import { notifyChanged } from './recorder.js';
import { archiveLongText, readArchivedLongText } from './input-attachments.js';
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
  const selection = browserInputModel(entry);
  if (!messageId.startsWith('input:') && selection.model && entry.conversationId) {
    await observeSessionModel(sessionId, entry.conversationId, selection.model, entry.deliveredAt!, selection.reasoningEffort ?? undefined);
  }
  const message = {
    time, source: 'app' as const, kind: 'user_message' as const,
    // Browser delivery uses its exact native key, so a later page echo updates this row.
    // Tool delivery has no native user row and keeps the stable input id as its key.
    messageId, inputId: entry.id, inputDelivery: offered ? 'offered' as const : 'confirmed' as const, authoredText: authoredTextOf(entry),
    ...(confirmed && entry.edit && !messageId.startsWith('input:') && messageId !== entry.edit.messageId
      ? { replaces: entry.edit.messageId, replacesConfirmed: true as const } : {}),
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
  const committed = await upsertMessageEvent(sessionId, message);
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
    const bytes = await readArchivedLongText(sessionId, file);
    if (bytes) return { file, text: bytes.toString('utf8') };
  }
  return null;
}

/** Exact canonical membership is required; an arbitrary asset id or filename is
 * never a renderer read capability. Return the complete verified original. */
export async function recordedLongText(sessionId: string, attachmentId: string): Promise<{ file: InputAttachment; text: string } | null> {
  const events = await readEvents(sessionId, { kinds: ['user_message'] });
  return recordedLongTextFromEvents(sessionId, attachmentId, events);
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
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  utf16Bytes: number;
  expiresAt: number;
  text: string;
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
  contextScope?: ToolDocumentContextScope
): Promise<{ attachmentId: string; sha256: string; totalChars: number; totalBytes: number } | null> {
  if (!text) return null;
  if (!isWellFormedUtf16(text)) return null;
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length === 0 || bytes.length > GEMINI_LONG_TEXT_MAX_BYTES) return null;
  const reference = await writeToolDocument(sessionId, text, contextScope, bytes);
  return { attachmentId: reference.attachmentId, sha256: reference.sha256, totalChars: reference.chars, totalBytes: reference.size };
}

/** A scoped reference must still belong to the current project, even with G2
 * turned off. Do not grant G2 access to legacy references by guessing a project. */
export async function currentToolContextReference(sessionId: string, attachmentId: string): Promise<ToolDocumentReference | null> {
  const ref = await readToolDocumentReference(sessionId, attachmentId);
  if (!ref?.contextScope) return null;
  const session = await getSession(sessionId);
  return session?.provider === 'gemini' && session.conversationId === ref.contextScope.conversationId &&
    (session.projectId ?? null) === ref.contextScope.projectId &&
    (session.contextProjectEpoch ?? null) === ref.contextScope.projectEpoch &&
    session.origin?.kind !== 'worker' && session.origin?.kind !== 'helper' ? ref : null;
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
        const current = await currentToolContextReference(sessionId, doc.attachmentId);
        valid = Boolean(
          current && current.sha256 === doc.sha256 && current.size === doc.size &&
          current.chars === doc.chars && JSON.stringify(current.contextScope) === scopeJson
        );
      }
      if (valid) {
        const stat = await statSessionAsset(sessionId, assetId);
        valid = Boolean(
          stat && stat.size === cached.size && stat.ino === cached.ino &&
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
  if (doc.contextScope && !(await currentToolContextReference(sessionId, doc.attachmentId))) {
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
    if (statAfter && statAfter.size === doc.size && statAfter.ino === statBefore.ino &&
        statAfter.mtimeNs === statBefore.mtimeNs && statAfter.ctimeNs === statBefore.ctimeNs &&
        isSessionAssetAdmitted(sessionId, assetId)) {
      storeVerifiedOverflowEntry(cacheKey, {
        assetId,
        sha256: doc.sha256,
        size: doc.size,
        chars: doc.chars,
        scopeJson,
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

/** A bounded, lossless window of one archived original (long-text attachment or tool overflow).
 * Offsets are UTF-16 units; never split a surrogate pair or silently normalize its text. */
export async function recordedLongTextChunk(sessionId: string, attachmentId: string, offset: number) {
  // Tool references resolve directly from their session-owned metadata; reading
  // their next page must not rescan the entire user's transcript each time.
  const reference = await readToolDocumentReference(sessionId, attachmentId);
  const toolDocument = reference ? await recordedToolOverflowText(sessionId, reference) : null;
  // A refused scoped reference cannot fall through to a different type of asset.
  const archivedAttachment = toolDocument || reference?.contextScope ? null : await recordedLongText(sessionId, attachmentId);
  const original = toolDocument ?? (archivedAttachment
    ? { sha256: archivedAttachment.file.longText!.sha256, size: archivedAttachment.file.size, text: archivedAttachment.text }
    : null);
  if (!original || !Number.isSafeInteger(offset) || offset < 0 || offset > original.text.length) return null;
  const { text, sha256, size } = original;
  const split = (at: number) => at > 0 && at < text.length &&
    /[\uD800-\uDBFF]/.test(text[at - 1]!) && /[\uDC00-\uDFFF]/.test(text[at]!);
  if (split(offset)) return null;
  let end = Math.min(offset + 4000, text.length);
  if (split(end)) end--;
  // The result is serialized again by the Gemini MCP envelope. Bound the
  // actual encoded text, including escaping of controls, not merely its length.
  while (JSON.stringify(text.slice(offset, end)).length > 7000) {
    end = offset + Math.floor((end - offset) / 2);
    if (split(end)) end--;
  }
  return { attachmentId, sha256, totalChars: text.length,
    totalBytes: size, offset, nextOffset: end === text.length ? null : end, text: text.slice(offset, end) };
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
    const image = sharp(data, { limitInputPixels: 36000000 });
    const metadata = await image.metadata();
    if (!metadata.width || !metadata.height || `image/${metadata.format}` !== referenced.mimeType) return null;
    // Decode fully before any bytes reach the renderer; metadata alone accepts broken images.
    await image.stats();
    return `data:${referenced.mimeType};base64,${data.toString('base64')}`;
  } catch { return null; }
}
