import { closeSync, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs';
import path from 'node:path';

const BLOCK_BYTES = 32 * 1024;
const TAIL_BLOCKS = 4;
const CHALLENGE_KEY = Buffer.from('cosGeminiProfileChallenge');

function checkedRecord(header: Buffer, data: Buffer): boolean {
  let crc = 0xffffffff;
  for (const byte of [header[6]!, ...data]) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc >>> 1) ^ ((crc & 1) ? 0x82f63b78 : 0);
  }
  crc = ~crc;
  return header.readUInt32LE() === ((((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0);
}

function tailContainsWrite(tail: Buffer, put: Buffer): boolean {
  const batchLength = 8 + put.length; // Eight-byte sequence, then one exact WriteBatch put.
  let first: Buffer | null = null;
  for (let block = 0; block < tail.length; block += BLOCK_BYTES) {
    const end = Math.min(block + BLOCK_BYTES, tail.length);
    for (let pos = block; pos + 7 <= end;) {
      const header = tail.subarray(pos, pos + 7);
      const size = header.readUInt16LE(4);
      const kind = header[6];
      if (!size || pos + 7 + size > end) { first = null; break; }
      const record = tail.subarray(pos + 7, pos + 7 + size);
      pos += 7 + size;
      // A challenge batch is under 128 bytes, so it spans at most two blocks.
      if (size <= batchLength && checkedRecord(header, record)) {
        const batch = kind === 1 ? record : kind === 4 && first ? Buffer.concat([first, record]) : null;
        if (batch?.length === batchLength && batch.subarray(8).equals(put)) return true;
        if (kind === 2 && pos === end && size < batchLength) {
          first = record;
          continue;
        }
      }
      first = null;
    }
  }
  return false;
}

function exactPath(location: string, directory: boolean): boolean {
  const info = lstatSync(location);
  return (directory ? info.isDirectory() : info.isFile() && info.nlink === 1) &&
    realpathSync.native(location).toLowerCase() === location.toLowerCase();
}

function checkLog(location: string, put: Buffer): boolean {
  try {
    if (!exactPath(location, false)) return false;
    const fd = openSync(location, 'r');
    try {
      const { size } = fstatSync(fd);
      if (size < 7) return false;
      const start = Math.max(0, Math.ceil(size / BLOCK_BYTES) - TAIL_BLOCKS) * BLOCK_BYTES;
      const tail = Buffer.alloc(size - start);
      const count = readSync(fd, tail, 0, tail.length, start);
      return tailContainsWrite(tail.subarray(0, count), put);
    } finally { closeSync(fd); }
  } catch { return false; }
}

/**
 * Match only this server-issued challenge written to this extension's non-synced
 * storage in the approved profile. Never open/repair the LevelDB, which Chrome owns.
 * Unknown formats, symlinks and compaction before observation fail closed.
 * Format: https://github.com/google/leveldb/blob/main/doc/log_format.md
 */
export function sawGeminiProfileChallenge(profile: string, extensionOrigin: string, challenge: string): boolean {
  const id = /^chrome-extension:\/\/([a-p]{32})$/.exec(extensionOrigin)?.[1];
  if (!id || !/^[a-f0-9]{64}$/.test(challenge)) return false;
  const settings = path.join(profile, 'Local Extension Settings');
  const store = path.join(settings, id);
  try {
    if (!exactPath(settings, true) || !exactPath(store, true)) return false;
    const logs: string[] = [];
    const entries = opendirSync(store);
    try {
      for (let scanned = 0;; scanned++) {
        const entry = entries.readSync();
        if (!entry) break;
        if (scanned >= 128) return false;
        if (entry.isFile() && /^\d{6,12}\.log$/.test(entry.name)) logs.push(entry.name);
      }
    } finally { entries.closeSync(); }
    const value = Buffer.from(JSON.stringify(challenge));
    const put = Buffer.concat([Buffer.from([1, 0, 0, 0, 1, CHALLENGE_KEY.length]), CHALLENGE_KEY,
      Buffer.from([value.length]), value]);
    return logs.sort((a, b) => Number.parseInt(b, 10) - Number.parseInt(a, 10)).slice(0, 2)
      .some(log => checkLog(path.join(store, log), put));
  } catch { return false; }
}
