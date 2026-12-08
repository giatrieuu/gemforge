import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getSharp } from '../sharp-loader.js';
import { isSessionAssetAdmitted, readAsset, sessionsRoot, statSessionAsset, writeAsset, type SessionFileStatSnapshot } from './store.js';
import { logInfo } from '../logger.js';
import type { InputAttachment } from '../../shared/input.js';
import { GEMINI_LONG_TEXT_MAX_BYTES, GEMINI_LONG_TEXT_THRESHOLD, injectableAttachments, MAX_INPUT_IMAGES } from '../../shared/input.js';
import { normalizeInputImage } from './input-images.js';

export const MAX_ATTACHMENT_BYTES = 512 * 1024 * 1024;
export const ATTACHMENT_CHUNK_BYTES = 512 * 1024;
export const attachmentSchema = z.object({ id: z.string().uuid(), name: z.string().min(1).max(255),
  size: z.number().int().nonnegative().max(MAX_ATTACHMENT_BYTES), mimeType: z.string().max(120).regex(/^[\w.+-]+\/[\w.+-]+$/),
  preview: z.string().max(32768).regex(/^data:image\/webp;base64,[A-Za-z0-9+/]+={0,2}$/).optional(),
  longText: z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/), chars: z.number().int().min(GEMINI_LONG_TEXT_THRESHOLD).max(GEMINI_LONG_TEXT_MAX_BYTES), excerpt: z.string().max(2000) }).strict().optional() });
function directory(): string {
  const root = sessionsRoot();
  if (!root) throw new Error('Session storage is not ready');
  return path.join(path.dirname(root), 'input-attachments');
}
function fileFor(id: string): string { return path.join(directory(), z.string().uuid().parse(id)); }
/** Only explicit file selection, drop or clipboard paste writes here; bytes never inflate the durable outbox. */
let staging: Promise<unknown> = Promise.resolve();
type RetainedAttachments = Pick<ReadonlySet<string>, 'has'>;
export type AttachmentSource = string | { text: string; automaticLongText?: true } | { name: string; bytes: Uint8Array };
export function stageInputAttachment(source: AttachmentSource, retained: RetainedAttachments): Promise<InputAttachment> {
  return stageInputAttachments([source], retained).then((attachments) => attachments[0]!);
}
/** Stage one renderer/file-picker batch under one quota/prune snapshot. */
export function stageInputAttachments(sources: AttachmentSource[], retained: RetainedAttachments): Promise<InputAttachment[]> {
  const next = staging.then(() => stageBatch(sources, retained));
  staging = next.catch(() => undefined);
  return next;
}
async function stageBatch(sources: AttachmentSource[], retained: RetainedAttachments): Promise<InputAttachment[]> {
  const dir = directory();
  await fs.mkdir(dir, { recursive: true });
  let used = 0, keptExpired = 0;
  for (const name of await fs.readdir(dir)) {
    if (!/^[a-f0-9-]{36}$/.test(name)) continue;
    const file = fileFor(name), stat = await fs.stat(file);
    if (Date.now() - stat.mtimeMs > 24 * 60 * 60 * 1000) {
      if (!retained.has(name)) {
        await fs.unlink(file); await fs.unlink(file + '.json').catch(() => undefined);
        continue;
      }
      keptExpired++;
    }
    used += stat.size;
  }
  if (keptExpired) logInfo(`attachment cleanup: kept ${keptExpired} expired attachment(s) still referenced by a draft or the outbox`);
  const attachments: InputAttachment[] = [];
  for (const source of sources) {
    const staged = await stageOne(source, used);
    used += staged.size;
    attachments.push(staged);
  }
  return attachments;
}
async function stageOne(source: AttachmentSource, used: number): Promise<InputAttachment> {
  const stat = typeof source === 'string' ? await fs.stat(source) : null;
  const size = typeof source === 'string' ? stat!.size : 'text' in source ? Buffer.byteLength(source.text) : source.bytes.byteLength;
  const automatic = typeof source !== 'string' && 'text' in source && source.automaticLongText === true;
  const original = automatic && typeof source !== 'string' && 'text' in source ? source.text : null;
  if (original !== null && (original.length < GEMINI_LONG_TEXT_THRESHOLD || size > GEMINI_LONG_TEXT_MAX_BYTES ||
      Buffer.from(original, 'utf8').toString('utf8') !== original)) {
    throw new Error('Long text must be valid Unicode and no larger than 8 MiB in UTF-8; your draft was preserved');
  }
  if (stat && !stat.isFile()) throw new Error('Attach files individually; folders cannot be uploaded');
  if (size > MAX_ATTACHMENT_BYTES) throw new Error('Each attachment must be 512 MB or smaller');
  if (used + size > 2 * 1024 * 1024 * 1024) throw new Error('Attachment storage is full; finish or remove pending messages first');
  const name = original !== null ? `GemForge-text-${randomUUID()}.txt` : typeof source === 'string' ? path.basename(source) : 'text' in source ? 'Attached text.txt' : path.basename(source.name);
  const types: Record<string, string> = { '.md': 'text/markdown', '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json', '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg' };
  const attachment = attachmentSchema.parse({ id: randomUUID(), name, size, mimeType: types[path.extname(name).toLowerCase()] ?? 'application/octet-stream',
    ...(original !== null ? { longText: { sha256: createHash('sha256').update(original, 'utf8').digest('hex'), chars: original.length,
      excerpt: original.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '') } } : {}) });
  const destination = fileFor(attachment.id);
  try {
    if (typeof source === 'string') {
      // Stream a fixed snapshot with an explicit byte ceiling even if the source grows.
      const input = await fs.open(source, 'r'), output = await fs.open(destination, 'wx');
      try {
        const buffer = Buffer.alloc(ATTACHMENT_CHUNK_BYTES);
        let offset = 0;
        while (offset < size) {
          const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
          if (!bytesRead) throw new Error('The attachment changed while being read; attach it again');
          let written = 0;
          while (written < bytesRead) written += (await output.write(buffer, written, bytesRead - written, offset + written)).bytesWritten;
          offset += bytesRead;
        }
        const after = await input.stat();
        if (after.size !== size || after.mtimeMs !== stat!.mtimeMs) throw new Error('The attachment changed while being read; attach it again');
      } finally { await input.close(); await output.close(); }
    } else await fs.writeFile(destination, 'text' in source ? source.text : source.bytes, { flag: 'wx' });
    if (attachment.mimeType.startsWith('image/') && size <= 12 * 1024 * 1024) {
      try {
        // libvips caches filename inputs after toBuffer() resolves, locking the
        // immutable original against retention on Windows. Own the bounded read
        // and close its handle before decoding, as image injection already does.
        const sharp = await getSharp();
        const thumbnail = await sharp(await readImageBytes(attachment), { limitInputPixels: 30_000_000, animated: false }).rotate()
          .resize({ width: 160, height: 160, fit: 'inside', withoutEnlargement: true }).webp({ quality: 60 }).toBuffer();
        if (thumbnail.length <= 24000) attachment.preview = `data:image/webp;base64,${thumbnail.toString('base64')}`;
      } catch { /* Preview is presentation only; the original file remains unchanged for native validation. */ }
    }
    await fs.writeFile(destination + '.json', JSON.stringify(attachment), { flag: 'wx' });
    return attachment;
  } catch (error) { await fs.unlink(destination).catch(() => undefined); throw error; }
}
export function validateInputAttachments(attachments: InputAttachment[]): Promise<void> {
  const next = staging.then(() => validate(attachments));
  staging = next.catch(() => undefined);
  return next;
}
/** Resolve only validated staged membership, under the same lock as pruning. */
export function normalizeInputAttachments(attachments: InputAttachment[]) {
  const next = staging.then(async () => {
    if (!injectableAttachments(attachments)) throw new Error(`Inject up to ${MAX_INPUT_IMAGES} PNG, JPEG, WebP or GIF images`);
    await validate(attachments);
    const images = [];
    for (const attachment of attachments) {
      images.push(await normalizeInputImage(await readImageBytes(attachment), attachment.name));
    }
    return images;
  });
  staging = next.catch(() => undefined);
  return next;
}
async function readImageBytes(attachment: InputAttachment): Promise<Buffer> {
  if (attachment.size > 12 * 1024 * 1024) throw new Error('Images for injection must be 12 MB or smaller');
  const handle = await fs.open(fileFor(attachment.id), 'r');
  try {
    if ((await handle.stat()).size !== attachment.size) throw new Error('Attachment changed; attach it again');
    const bytes = Buffer.alloc(attachment.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('Attachment read incomplete');
      offset += bytesRead;
    }
    return bytes;
  } finally { await handle.close(); }
}
async function validate(attachments: InputAttachment[]): Promise<void> {
  if (attachments.length > 20 || attachments.reduce((sum, file) => sum + file.size, 0) > MAX_ATTACHMENT_BYTES) throw new Error('Attach up to 20 files and 512 MB per message');
  for (const attachment of attachments) {
    const file = fileFor(attachment.id);
    const stored = attachmentSchema.parse(JSON.parse(await fs.readFile(file + '.json', 'utf8')));
    if (JSON.stringify(stored) !== JSON.stringify(attachmentSchema.parse(attachment)) || (await fs.stat(file)).size !== attachment.size) throw new Error('Attachment is missing or changed; attach it again');
    if (stored.longText) await readStagedLongText(stored);
    // Renew the draft age under the same lock as pruning to cover admission
    // until the new outbox row is published.
    const now = new Date(); await fs.utimes(file, now, now);
  }
}
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Exact immutable bytes, not the renderer's preview or filename. */
export async function readStagedLongText(attachment: InputAttachment): Promise<Buffer> {
  if (!attachment.longText || attachment.mimeType !== 'text/plain' || attachment.size > GEMINI_LONG_TEXT_MAX_BYTES)
    throw new Error('Invalid long text attachment');
  const data = await readImageBytes(attachment);
  if (createHash('sha256').update(data).digest('hex') !== attachment.longText.sha256)
    throw new Error('Long text attachment integrity check failed');
  let text: string;
  try { text = STRICT_UTF8_DECODER.decode(data); }
  catch { throw new Error('Long text attachment integrity check failed'); }
  if (text.length !== attachment.longText.chars || !text.startsWith(attachment.longText.excerpt))
    throw new Error('Long text attachment integrity check failed');
  return data;
}
/** Single-pass verified read returning both exact bytes and decoded UTF-16 text without re-encoding. */
export async function readArchivedLongTextVerified(
  sessionId: string,
  attachment: InputAttachment
): Promise<{ bytes: Buffer; text: string } | null> {
  const original = attachment.longText;
  if (!original || !/^[a-f0-9]{64}$/.test(original.sha256) ||
      attachment.mimeType !== 'text/plain' || attachment.size > GEMINI_LONG_TEXT_MAX_BYTES) return null;
  const bytes = await readAsset(sessionId, original.sha256.slice(0, 32) + '.txt', GEMINI_LONG_TEXT_MAX_BYTES);
  if (!bytes || bytes.length !== attachment.size || createHash('sha256').update(bytes).digest('hex') !== original.sha256) return null;
  let text: string;
  try { text = STRICT_UTF8_DECODER.decode(bytes); }
  catch { return null; }
  return text.length === original.chars && text.startsWith(original.excerpt) ? { bytes, text } : null;
}
/** Read only the content-addressed asset of the exact staged document. Callers
 * granting renderer access must separately establish canonical/outbox membership. */
export async function readArchivedLongText(sessionId: string, attachment: InputAttachment): Promise<Buffer | null> {
  return (await readArchivedLongTextVerified(sessionId, attachment))?.bytes ?? null;
}
/** Reserve bytes before Send: a full asset store cannot silently lose the request. */
export async function archiveLongText(sessionId: string, attachment: InputAttachment) {
  // Single-pass verified read: validates size, SHA-256 === attachment.longText.sha256,
  // strict UTF-8, char count, and excerpt in one pass.
  const bytes = await readStagedLongText(attachment);
  const expectedSha256 = attachment.longText!.sha256;
  const expectedAssetId = expectedSha256.slice(0, 32) + '.txt';
  const metaBox: { value: { freshlyWritten: boolean; writtenStat: SessionFileStatSnapshot | null } | null } = { value: null };
  const asset = await writeAsset(sessionId, bytes, 'text/plain', {
    sha256Hex: expectedSha256,
    onMeta: (meta) => { metaBox.value = meta; }
  });
  if (asset.id !== expectedAssetId || asset.bytes !== bytes.length) {
    throw new Error('Long text archive verification failed');
  }
  const writeMeta = metaBox.value;
  if (writeMeta?.freshlyWritten && writeMeta.writtenStat) {
    // Freshly created via exclusive `wx` handle + verified fd stat: confirm the exact
    // inode is still in place and admitted without re-reading or re-hashing up to 8 MiB.
    const currentStat = await statSessionAsset(sessionId, asset.id);
    const expectedStat = writeMeta.writtenStat;
    const statMatches = Boolean(
      currentStat &&
      currentStat.dev === expectedStat.dev &&
      currentStat.ino === expectedStat.ino &&
      currentStat.size === bytes.length &&
      currentStat.mtimeNs === expectedStat.mtimeNs &&
      currentStat.ctimeNs === expectedStat.ctimeNs
    );
    if (!statMatches || !isSessionAssetAdmitted(sessionId, asset.id)) {
      throw new Error('Long text archive verification failed');
    }
    return asset;
  }
  // Pre-existing content-addressed asset (or mocked writeAsset): verify exact on-disk bytes
  // directly against the already-hashed/decoded `bytes` buffer (no redundant 2nd/3rd SHA-256).
  const existing = await readAsset(sessionId, expectedAssetId, GEMINI_LONG_TEXT_MAX_BYTES);
  if (!existing || existing.length !== bytes.length || !existing.equals(bytes) || !isSessionAssetAdmitted(sessionId, asset.id)) {
    throw new Error('Long text archive verification failed');
  }
  return asset;
}
/** Caller must first prove exact claimed input ownership and membership. */
export async function readInputAttachmentChunk(attachment: InputAttachment, offset: number): Promise<string> {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > attachment.size || offset % ATTACHMENT_CHUNK_BYTES !== 0) throw new Error('Invalid attachment offset');
  const handle = await fs.open(fileFor(attachment.id), 'r');
  try {
    if ((await handle.stat()).size !== attachment.size) throw new Error('Attachment changed');
    const buffer = Buffer.alloc(Math.min(ATTACHMENT_CHUNK_BYTES, attachment.size - offset));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    if (bytesRead !== buffer.length) throw new Error('Attachment read incomplete');
    return buffer.toString('base64');
  } finally { await handle.close(); }
}
