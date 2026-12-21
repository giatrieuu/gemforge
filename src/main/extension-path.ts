/**
 * Where the Chrome extension lives on this machine.
 *
 * Chrome loads an unpacked extension from a real folder, so the extension cannot live
 * inside the asar — it ships as an extraResource and is copied out verbatim by the
 * package. Development can point Chrome at the repo's own `extension/`, but a packaged
 * build first mirrors `resources/extension` into the app's stable per-user data directory.
 * That extra hop matters on Linux AppImage: `process.resourcesPath` lives in a temporary
 * mount which disappears when the app exits, while Chrome remembers the exact folder used
 * for Load unpacked. Existing copies change only through the companion update gate.
 */

import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';
import { app } from 'electron';

const MATERIALIZED_FINGERPRINT = '.gemforge-source';
const PUBLISH_LAST = new Set(['manifest.json', MATERIALIZED_FINGERPRINT]);

function extensionFingerprint(root: string): string {
  const hash = createHash('sha256');
  const visit = (dir: string, relativeDir = ''): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relative = relativeDir ? path.posix.join(relativeDir, entry.name) : entry.name;
      if (!relativeDir && entry.name === MATERIALIZED_FINGERPRINT && entry.isFile()) continue;
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        hash.update(`d\0${relative}\0`);
        visit(absolute, relative);
      } else if (entry.isFile()) {
        hash.update(`f\0${relative}\0`);
        hash.update(readFileSync(absolute));
        hash.update('\0');
      } else {
        // The shipped extension is plain files/directories. Refuse an unexpected special entry
        // instead of materializing host-dependent links/devices into Chrome's trusted folder.
        throw new Error(`Unsupported extension entry: ${relative}`);
      }
    }
  };
  visit(root);
  return hash.digest('hex');
}

function validExtension(dir: string): boolean {
  try {
    return statSync(path.join(dir, 'manifest.json')).isFile();
  } catch {
    return false;
  }
}

export function preservesSharedExtension(): boolean {
  return false;
}

function materializedFingerprint(dir: string): string | null {
  try {
    return readFileSync(path.join(dir, MATERIALIZED_FINGERPRINT), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

type EntryKind = 'directory' | 'file' | 'other' | 'missing';

function entryKind(target: string): EntryKind {
  try {
    const stat = lstatSync(target);
    if (stat.isDirectory()) return 'directory';
    if (stat.isFile()) return 'file';
    return 'other';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return 'missing';
  }
}

function ensureDirectory(target: string): void {
  const kind = entryKind(target);
  if (kind === 'directory') return;
  if (kind !== 'missing') rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
}

/**
 * Replaces one extension file without ever replacing the published extension root itself.
 *
 * A temporary sibling means readers see either the previous complete file or the next complete
 * file. Windows rename cannot replace an existing destination, so remove the old leaf only after
 * the temporary copy is complete. `manifest.json` is published last by syncTreeInPlace(), which
 * keeps Chrome from observing a new manifest before the matching scripts/resources exist.
 */
function replaceFile(source: string, target: string): void {
  ensureDirectory(path.dirname(target));
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.cos-next-${process.pid}`);
  rmSync(temporary, { recursive: true, force: true });
  copyFileSync(source, temporary);
  chmodSync(temporary, statSync(source).mode);
  const kind = entryKind(target);
  if (kind !== 'missing') rmSync(target, { recursive: true, force: true });
  renameSync(temporary, target);
}

/**
 * Synchronizes a fully staged tree while preserving `target`'s directory inode.
 *
 * Snap Chromium exposes a user-picked unpacked extension through xdg-document-portal. That
 * portal grant is attached to the directory the user selected, not merely its pathname. Renaming
 * `userData/extension` out of the way during an app update therefore leaves Chrome remembering a
 * `/run/user/.../doc/.../extension` alias whose backing directory has been deleted. Keep the root
 * directory in place and replace only its children. A complete backup remains beside it until the
 * synchronization succeeds, so an interrupted update is restored on the next launch.
 */
function syncTreeInPlace(source: string, target: string, root = true): void {
  ensureDirectory(target);
  const sourceEntries = readdirSync(source, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const sourceNames = new Set(sourceEntries.map((entry) => entry.name));
  const ordinary = sourceEntries.filter((entry) => !root || !PUBLISH_LAST.has(entry.name));
  const final = root ? sourceEntries.filter((entry) => PUBLISH_LAST.has(entry.name)) : [];

  const publish = (entry: (typeof sourceEntries)[number]): void => {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) {
      syncTreeInPlace(from, to, false);
      return;
    }
    if (!entry.isFile()) throw new Error(`Unsupported staged extension entry: ${entry.name}`);
    replaceFile(from, to);
  };

  for (const entry of ordinary) publish(entry);
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (sourceNames.has(entry.name)) continue;
    rmSync(path.join(target, entry.name), { recursive: true, force: true });
  }
  for (const entry of final) publish(entry);
}

/** Existing .gemforge-source files hash the whole tree except the root marker itself. */
function verifiedTree(dir: string): string | null {
  if (entryKind(dir) !== 'directory' || !validExtension(dir) ||
      entryKind(path.join(dir, MATERIALIZED_FINGERPRINT)) !== 'file') return null;
  const marker = materializedFingerprint(dir);
  return marker && /^[a-f0-9]{64}$/.test(marker) && extensionFingerprint(dir) === marker ? marker : null;
}

/**
 * Never inherit a source's completion marker mid-copy. A manifest can be copied
 * before the scripts. Seal the destination only after both byte inventories
 * match and the source has not changed during the copy.
 */
function copySealedTree(source: string, destination: string, fingerprint: string): void {
  if (entryKind(destination) !== 'missing') throw new Error('A pending extension tree already exists');
  const marker = path.join(source, MATERIALIZED_FINGERPRINT);
  mkdirSync(destination);
  cpSync(source, destination, {
    recursive: true, force: false, errorOnExist: true,
    filter: from => from !== marker
  });
  if (!validExtension(destination) || extensionFingerprint(destination) !== fingerprint ||
      extensionFingerprint(source) !== fingerprint) throw new Error('Extension copy was incomplete or changed');
  writeFileSync(path.join(destination, MATERIALIZED_FINGERPRINT), fingerprint, { flag: 'wx', encoding: 'utf8', mode: 0o600 });
}

/** Do not copy, prune, or discard an unsealed or damaged legacy predecessor. */
function restoreVerifiedBackup(stable: string, backup: string): void {
  const digest = verifiedTree(backup);
  if (!digest) throw new Error('Cannot verify the previous extension. Keep all copies for recovery.');
  const kind = entryKind(stable);
  if (kind !== 'directory' && kind !== 'missing') throw new Error('Unexpected extension destination');
  syncTreeInPlace(backup, stable);
  if (verifiedTree(stable) !== digest) throw new Error('Extension rollback could not be verified');
}

/**
 * Only the idle update gate calls this function. Keep the Chrome-visible root
 * inode for sandboxed Chromium, and retain rollback evidence until the entire
 * published copy is verified. Ambiguity stops the update rather than choosing
 * a tree based on timestamps, version labels or manifest presence alone.
 */
function materializePackagedExtension(bundled: string, stable: string): string | null {
  const stage = `${stable}.new`;
  const backup = `${stable}.old`;
  mkdirSync(path.dirname(stable), { recursive: true });

  if (entryKind(backup) !== 'missing') {
    restoreVerifiedBackup(stable, backup);
    rmSync(stage, { recursive: true, force: true });
    rmSync(backup, { recursive: true, force: true });
  }
  if (!validExtension(bundled)) return null;
  const fingerprint = extensionFingerprint(bundled);
  const staged = entryKind(stage) !== 'missing';
  if (staged && verifiedTree(stage) !== fingerprint) return null;
  if (verifiedTree(stable) === fingerprint) {
    if (staged) rmSync(stage, { recursive: true, force: true });
    return stable;
  }

  const live = entryKind(stable);
  if (live !== 'missing' && (live !== 'directory' || !validExtension(stable))) return null;
  if (!staged) copySealedTree(bundled, stage, fingerprint);
  if (live === 'missing') {
    renameSync(stage, stable);
    return verifiedTree(stable) === fingerprint ? stable : null;
  }

  // No rollback on a failed backup copy: the published tree has not been
  // touched. Preserve the incomplete copy and stop until it can be inspected.
  const previous = extensionFingerprint(stable);
  copySealedTree(stable, backup, previous);
  if (verifiedTree(backup) !== previous || verifiedTree(stage) !== fingerprint) return null;
  try {
    syncTreeInPlace(stage, stable);
    if (verifiedTree(stable) !== fingerprint) throw new Error('Published extension did not match staged source');
  } catch {
    restoreVerifiedBackup(stable, backup);
    // Leave both recovery trees in place; the next idle attempt verifies again.
    return null;
  }
  rmSync(stage, { recursive: true, force: true });
  rmSync(backup, { recursive: true, force: true });
  return stable;
}

/** Only a real ENOENT means "first install"; access failures are not a setup grant. */
function pristineExtensionPath(stable: string): boolean {
  return [stable, stable + '.new', stable + '.old'].every(target => {
    try {
      lstatSync(target);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
  });
}

/**
 * First run has no extension worker to request /extension/update. Bootstrap on
 * the explicit Open action only. Never use the updater's destructive recovery
 * path here, even if an older installation or pending tree appears mid-copy.
 */
function bootstrapExtension(bundled: string, stable: string): string {
  const pending = 'The extension has an unfinished update. Wait for it to finish and retry. Do not load a second copy.';
  if (!pristineExtensionPath(stable)) throw new Error(pending);
  const sourceHash = extensionFingerprint(bundled);
  mkdirSync(path.dirname(stable), { recursive: true });
  const staging = mkdtempSync(path.join(path.dirname(stable), '.extension-setup-'));
  try {
    cpSync(bundled, staging, { recursive: true });
    if (!validExtension(staging) || extensionFingerprint(staging) !== sourceHash)
      throw new Error('Could not verify the extension copy. Retry opening the folder.');
    writeFileSync(path.join(staging, MATERIALIZED_FINGERPRINT), sourceHash, { encoding: 'utf8', mode: 0o600 });
    if (!pristineExtensionPath(stable)) throw new Error(pending);
    renameSync(staging, stable);
    return stable;
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Settings reads this on paint. Return the published path, or the intended
 * first-install path so the Open button can stay enabled, without publishing,
 * recovering, or deleting anything. Only explicit setup may bootstrap a
 * pristine destination. An existing copy is refreshed by the idle gate only.
 */
export function extensionDir(request: 'inspect' | 'setup' = 'inspect'): string | null {
  if (app.isPackaged) {
    const bundled = path.join(process.resourcesPath, 'extension');
    if (preservesSharedExtension()) return validExtension(bundled) ? bundled : null;
    const stable = path.join(app.getPath('userData'), 'extension');
    if (validExtension(stable)) return stable;
    if (!validExtension(bundled)) return null;
    return request === 'setup' ? bootstrapExtension(bundled, stable) : stable;
  }

  const candidates = [
    path.join(app.getAppPath(), 'extension'),
    path.join(process.cwd(), 'extension'),
    path.join(process.resourcesPath, 'extension')
  ];
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, 'manifest.json'))) return candidate;
  }
  return null;
}

/**
 * The folder this app shipped the extension in, without materializing anything.
 *
 * A published folder can be older than the bundle while a worker is busy. Read the package first.
 * Each root is read where it is used, because `process.resourcesPath` is undefined outside
 * Electron and must not stop the other candidates from answering.
 */
function shippedExtensionDir(): string | null {
  const candidates = app.isPackaged
    ? [() => path.join(process.resourcesPath, 'extension'),
        ...(preservesSharedExtension() ? [] : [() => path.join(app.getPath('userData'), 'extension')])]
    : [() => path.join(app.getAppPath(), 'extension'), () => path.join(process.cwd(), 'extension')];
  for (const candidate of candidates) {
    try {
      const dir = candidate();
      if (validExtension(dir)) return dir;
    } catch {
      // A root this host does not have is not an error; the next one may still answer.
    }
  }
  return null;
}

/**
 * The build stamp this app ships, as written by scripts/write-extension-stamp.mjs at packaging
 * time — the same file the extension's worker reports in `x-extension-build`, so the two are
 * comparable without either end hashing anything at runtime.
 *
 * Null in a development checkout that was never packaged: there is no stamp to compare, and the
 * comparisons that use this stay silent, exactly as they were before there was one. Read once
 * and remembered, because the file cannot change under a running app and this sits on the path
 * that greets every extension request.
 */
let shippedStamp: string | null | undefined;
export function shippedExtensionBuild(): string | null {
  if (shippedStamp !== undefined) return shippedStamp;
  shippedStamp = null;
  try {
    const dir = shippedExtensionDir();
    if (dir) shippedStamp = readFileSync(path.join(dir, 'build-stamp.txt'), 'utf8').trim().slice(0, 12) || null;
  } catch {
    // No stamp, a damaged resource, or no Electron at all: the comparison simply says nothing.
  }
  return shippedStamp;
}

/** Test seam: pretend this app shipped `stamp`, or forget the remembered one with no argument. */
export function setShippedExtensionBuildForTest(stamp?: string | null): void {
  shippedStamp = stamp;
}

/** The build stamp of the folder Chrome loads the packaged extension from, or null. */
export function materializedExtensionBuild(): string | null {
  try {
    if (app?.isPackaged !== true) return null;
    return readFileSync(path.join(app.getPath('userData'), 'extension', 'build-stamp.txt'), 'utf8').trim().slice(0, 12) || null;
  } catch {
    return null;
  }
}

/** The dedicated companion's build when Windows has a separate ordinary companion. */
export function splitGeminiExtensionBuild(): string | null {
  if (!preservesSharedExtension()) return null;
  const shipped = shippedExtensionBuild();
  const ordinary = materializedExtensionBuild();
  return shipped && ordinary && shipped !== ordinary ? shipped : null;
}

/**
 * The newer build a running extension could reload into, or null when there is none.
 *
 * Only a packaged app with a stamped extension of its own offers one, and only to an extension
 * that reported a different stamp. Offering does not touch the folder Chrome loads from: a
 * folder replaced under a live service worker hands newly opened tabs the new content scripts
 * while the old worker still runs, so the copy waits for `prepareExtensionUpdate`, which the
 * extension asks for only when it is idle and about to reload.
 */
export function extensionUpdateOffer(running: string | null): { build: string } | null {
  // Part of every `/status` answer, so it must never throw: a missing stamp or a partly
  // available Electron simply means there is nothing to offer.
  try {
    if (!running || preservesSharedExtension()) return null;
    const shipped = shippedExtensionBuild();
    if (!shipped || running === shipped || app?.isPackaged !== true) return null;
    return { build: shipped };
  } catch {
    return null;
  }
}

/** Brings the loaded folder up to the shipped build for an idle extension that will reload now. */
export function prepareExtensionUpdate(running: string | null): { build: string; ready: boolean } | null {
  const offer = extensionUpdateOffer(running);
  if (!offer) return null;
  try {
    const bundled = path.join(process.resourcesPath, 'extension');
    const stable = path.join(app.getPath('userData'), 'extension');
    if (materializePackagedExtension(bundled, stable) !== stable) return { build: offer.build, ready: false };
  } catch {
    return { build: offer.build, ready: false };
  }
  return { build: offer.build, ready: materializedExtensionBuild() === offer.build };
}
