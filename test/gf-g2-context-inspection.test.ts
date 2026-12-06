import { createHash, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { inspectContextOriginal, CONTEXT_INSPECTION_SOFT_BYTES, type ContextInspection, type ContextInspectionResult, type ContextOriginal } from '../src/main/session/context-inspection.js';

function original(text: string): ContextOriginal {
  const bytes = Buffer.from(text, 'utf8');
  return { attachmentId: randomUUID(), sha256: createHash('sha256').update(bytes).digest('hex'), totalChars: text.length, totalBytes: bytes.length, text };
}

function result(value: ContextInspectionResult): ContextInspection {
  if ('error' in value) throw new Error(value.error);
  return value;
}

const wire = (value: ContextInspection): number => Buffer.byteLength('```cos-mcp-result\n' + JSON.stringify({ callId: 'fixture-call', surface: 'core', name: 'inspect_session_document', ok: true, result: JSON.stringify(value) }) + '\n```', 'utf8');

function verifyExcerpts(source: ContextOriginal, reply: ContextInspection): void {
  expect(reply).toMatchObject({ attachmentId: source.attachmentId, sha256: source.sha256, totalBytes: source.totalBytes, totalChars: source.totalChars, offsetUnit: 'utf16' });
  for (const excerpt of reply.excerpts) {
    expect(excerpt.text).toBe(source.text.slice(excerpt.startOffset, excerpt.endOffset));
    expect(Buffer.from(excerpt.text).toString('utf8')).toBe(excerpt.text);
  }
  expect(wire(reply)).toBeLessThanOrEqual(CONTEXT_INSPECTION_SOFT_BYTES);
}

it('returns a small original exactly, including Vietnamese, emoji, literal markers and CRLF', () => {
  const source = original('Tiếng Việt 🐢\r\n[[COS_CONTEXT:3]]\r\nERROR: sample\r\n');
  const reply = result(inspectContextOriginal(source, { mode: 'outline' }, undefined, wire));
  verifyExcerpts(source, reply);
  expect(reply).toMatchObject({ scanComplete: true, sourceFullyReturned: true, nextOffset: null, errorLikeLines: 1, omittedErrorLikeLines: 0 });
  expect(reply.excerpts[0]!.text).toBe(source.text);
});

it('finds rare errors at the head, middle and tail of a long log and preserves exit code', () => {
  const block = 'normal output 🐢: abcdefghijklmnopqrstuvwxyz\r\n'.repeat(3000);
  const source = original('FAIL test/a.ts:12\r\n' + block + 'AssertionError: Tiếng Việt 🐢 expected 2 got 3\r\n' + block + 'exit code 1\r\n');
  const reply = result(inspectContextOriginal(source, { mode: 'outline' }, undefined, wire));
  verifyExcerpts(source, reply);
  expect(reply).toMatchObject({ scanComplete: true, scannedFrom: 0, scannedThrough: source.totalChars, sourceFullyReturned: false, errorLikeLines: 3, omittedErrorLikeLines: 0 });
  const text = reply.excerpts.map(row => row.text).join('\n');
  expect(text).toContain('FAIL test/a.ts:12');
  expect(text).toContain('AssertionError: Tiếng Việt 🐢 expected 2 got 3');
  expect(text).toContain('exit code 1');
});

it('reports omitted error-like lines explicitly instead of silently truncating', () => {
  const source = original(Array.from({ length: 30 }, (_, i) => 'ERROR ' + i + ' ' + '🐢'.repeat(100)).join('\r\n'));
  const reply = result(inspectContextOriginal(source, { mode: 'outline' }, undefined, wire));
  verifyExcerpts(source, reply);
  expect(reply.errorLikeLines).toBe(30);
  expect(reply.omittedErrorLikeLines).toBeGreaterThan(0);
  expect(reply.sourceFullyReturned).toBe(false);
});

it('makes search coverage explicit and finds a term crossing the 64K scan boundary', () => {
  const source = original('a'.repeat(65533) + '🐢Tiếng Việt\r\nERROR tail');
  const reply = result(inspectContextOriginal(source, { mode: 'search', queries: ['🐢tieng viet', 'ERROR tail'] }, undefined, wire));
  verifyExcerpts(source, reply);
  expect(reply.scanComplete).toBe(true);
  expect(reply.scannedThrough).toBe(source.totalChars);
  expect(reply.excerpts.map(row => row.match?.startOffset)).toEqual([65533, source.text.indexOf('ERROR tail')]);
});

it('pages dense and overlapping matches without duplicate or skipped starting offsets', () => {
  const source = original('aaaa🐢\r\n'.repeat(45));
  const expected = Array.from({ length: source.totalChars }, (_, i) => i).filter(i => source.text.startsWith('aa', i));
  let offset = 0;
  const found: number[] = [];
  for (let page = 0; page < 100; page++) {
    const reply = result(inspectContextOriginal(source, { mode: 'search', queries: ['aa', 'aaa'], offset, caseSensitive: true }, undefined, wire));
    verifyExcerpts(source, reply);
    expect(reply.scannedFrom).toBe(offset);
    found.push(...reply.excerpts.map(row => row.match!.startOffset));
    if (reply.nextOffset === null) {
      expect(reply.scanComplete).toBe(true);
      break;
    }
    expect(reply.scanComplete).toBe(false);
    expect(reply.nextOffset).toBeGreaterThan(offset);
    expect(reply.nextOffset).toBe(reply.scannedThrough);
    offset = reply.nextOffset;
  }
  expect(found).toEqual(expected);
});

it('never infers whole-document absence from a suffix-only search', () => {
  const source = original('ERROR before\r\nnormal after');
  const offset = source.text.indexOf('normal');
  const reply = result(inspectContextOriginal(source, { mode: 'search', queries: ['ERROR'], offset }));
  expect(reply).toMatchObject({ scannedFrom: offset, scannedThrough: source.totalChars, scanComplete: true, sourceFullyReturned: false, excerpts: [], nextOffset: null });
});

it('supports exact case-sensitive search without normalizing source bytes', () => {
  const source = original('Tiếng Việt\r\nTIẾNG VIỆT\r\n');
  const exact = result(inspectContextOriginal(source, { mode: 'search', queries: ['Tiếng Việt'], caseSensitive: true }));
  const folded = result(inspectContextOriginal(source, { mode: 'search', queries: ['tieng viet'] }));
  expect(exact.excerpts.map(row => row.match!.startOffset)).toEqual([0]);
  expect(folded.excerpts.map(row => row.match!.startOffset)).toEqual([0, source.text.indexOf('TIẾNG VIỆT')]);
});

it('rejects corrupt metadata and invalid Unicode, never minting a new reference', () => {
  const source = original('good 🐢');
  for (const invalid of [
    { ...source, attachmentId: '../foreign' }, { ...source, sha256: '0'.repeat(64) },
    { ...source, totalBytes: source.totalBytes + 1 }, { ...source, totalChars: source.totalChars + 1 }, original('\ud800')
  ]) expect(inspectContextOriginal(invalid, { mode: 'outline' })).toEqual({ error: 'invalid_document' });
});

it('rejects offsets inside a surrogate pair and invalid query lists', () => {
  const source = original('a🐢b');
  for (const offset of [-1, 2, 99, 1.5]) expect(inspectContextOriginal(source, { mode: 'search', queries: ['b'], offset })).toEqual({ error: 'invalid_offset' });
  for (const queries of [[], [''], [' '], ['\ud800'], ['x'.repeat(161)], ['a','b','c','d','e']])
    expect(inspectContextOriginal(source, { mode: 'search', queries })).toEqual({ error: 'invalid_request' });
});

it('returns an explicit budget error rather than skipping a first hit', () => {
  const source = original('ERROR ' + '🐢'.repeat(300));
  expect(inspectContextOriginal(source, { mode: 'search', queries: ['ERROR'] }, 64, wire)).toEqual({ error: 'budget_too_small' });
  expect(inspectContextOriginal(source, { mode: 'outline' }, 0)).toEqual({ error: 'invalid_request' });
});
