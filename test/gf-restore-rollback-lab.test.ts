import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  BackupError,
  buildBackup,
  changedSettings,
  exportableSecret,
  openSecrets,
  overlaySettings,
  passphraseLongEnough,
  pickByShape,
  readBackup,
  settingsForBackup,
  widerAccess
} from '../src/main/settings-backup.js';
import {
  defaultConfig,
  getConfig,
  initConfigPath,
  loadConfig,
  saveConfig
} from '../src/main/config.js';
import {
  appendEvent,
  createSession,
  flushSessions,
  getSession,
  initSessionStore,
  listAllSessions,
  readAsset,
  readToolDocumentReference,
  resetSessionStoreForTests,
  unsetSessionRootForTests,
  writeAsset,
  writeToolDocument
} from '../src/main/session/store.js';

/**
 * Isolated Section E Restore & Rollback Verification Lab.
 *
 * SAFETY BOUNDARIES:
 * - Operates strictly inside ephemeral os.tmpdir() sandboxes (NEVER touches %APPDATA%\gemforge).
 * - Uses 100% synthetic fixture strings (NEVER reads/copies real secrets.bin, proofs, cookies, or tokens).
 * - Exercises real production settings-backup.ts, config.ts atomic persistence, and session/store.ts.
 */

const backupSchema = z.object({
  connectorSuffix: z.string().optional(),
  readOnly: z.boolean(),
  tunnel: z.object({
    kind: z.string(),
    tunnelId: z.string().optional()
  }),
  capabilities: z.object({
    browse: z.boolean(),
    search: z.boolean(),
    read: z.boolean(),
    edit: z.boolean(),
    command: z.boolean()
  }),
  commandAllowlist: z.object({
    enabled: z.boolean(),
    patterns: z.array(z.string()).optional()
  }).optional(),
  multiAgent: z.object({
    enabled: z.boolean(),
    defaultModel: z.string(),
    defaultReasoning: z.enum(['none', 'low', 'medium', 'high', 'xhigh']),
    maxWorkers: z.number().int().min(1).max(16),
    allowUnattributedCalls: z.boolean(),
    strictChatAllowlist: z.boolean(),
    autoWorktrees: z.boolean()
  }),
  controlApi: z.object({
    enabled: z.boolean(),
    allowActions: z.boolean()
  }).optional(),
  mcp: z.object({
    persistentUrls: z.boolean().optional()
  }).optional(),
  ui: z.object({
    theme: z.enum(['light', 'dark', 'system']).optional(),
    language: z.string().optional(),
    newChatProvider: z.enum(['chatgpt', 'gemini']).optional(),
    geminiQuotaAutopilot: z.boolean().optional(),
    geminiCodeMode: z.boolean().optional(),
    projectLock: z.boolean().optional(),
    secretsShield: z.boolean().optional(),
    browserBridgePort: z.union([z.literal('auto'), z.number().int()]).optional(),
    startAtLogin: z.boolean().optional(),
    autoRefreshPluginsAsked: z.boolean().optional()
  })
});

const tempDirs: string[] = [];

function makeSandbox(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Buf(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function hashTree(root: string): { fileCount: number; totalBytes: number; treeSha256: string; files: Record<string, string> } {
  const files: Record<string, string> = {};
  const h = createHash('sha256');
  let totalBytes = 0;
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        const rel = path.relative(root, full).replace(/\\/g, '/');
        const buf = fs.readFileSync(full);
        const dig = sha256Buf(buf);
        files[rel] = dig;
        totalBytes += buf.length;
        h.update(`${rel}:${buf.length}:${dig}\n`);
      }
    }
  };
  if (fs.existsSync(root)) walk(root);
  return { fileCount: Object.keys(files).length, totalBytes, treeSha256: h.digest('hex'), files };
}

function copyDirColdSnapshot(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyDirColdSnapshot(s, d);
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  try { await resetSessionStoreForTests(); } catch { /* ignore */ }
  unsetSessionRootForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Section E — isolated restore & rollback lab', () => {
  it('verifies full export -> clean-env restore, non-exportable pairing exclusion, session/asset cold snapshot restore, interrupted/invalid import refusal, and rollback', async () => {
    const labRoot = makeSandbox('gf-restore-lab-');
    const sourceUserData = path.join(labRoot, 'source-userdata');
    const cleanTargetUserData = path.join(labRoot, 'clean-target-userdata');
    const preTestSnapshotDir = path.join(labRoot, 'pre-test-snapshot');
    fs.mkdirSync(sourceUserData, { recursive: true });
    fs.mkdirSync(cleanTargetUserData, { recursive: true });

    // --- 1. Seed source synthetic config (real config.ts persistence) ---
    initConfigPath(sourceUserData);
    await loadConfig();
    const srcCfg = defaultConfig('win32');
    srcCfg.connectorSuffix = 'SOURCE-PC';
    srcCfg.readOnly = false;
    srcCfg.multiAgent = {
      ...srcCfg.multiAgent,
      enabled: true,
      defaultModel: 'gpt-6-2',
      defaultReasoning: 'xhigh',
      maxWorkers: 3,
      autoWorktrees: true,
      allowUnattributedCalls: false,
      strictChatAllowlist: true
    };
    srcCfg.ui = {
      ...srcCfg.ui,
      theme: 'dark',
      language: 'vi',
      newChatProvider: 'gemini',
      geminiQuotaAutopilot: false,
      geminiCodeMode: true,
      projectLock: true,
      secretsShield: true,
      browserBridgePort: 28765,
      startAtLogin: true
    };
    srcCfg.roots = [{ name: 'synthetic-repo', path: path.join(labRoot, 'synthetic-repo-src') }];
    await saveConfig(srcCfg);
    const sourceConfigSha = sha256Buf(fs.readFileSync(path.join(sourceUserData, 'config.json')));

    // Synthetic secrets (mix of exportable user keys vs machine/pairing/revoked keys)
    const syntheticSecrets: Record<string, string> = {
      openaiApiKey: 'sk-synthetic-lab-key-' + 'a'.repeat(24),
      'plugin:demo:token': 'tok-synthetic-plugin-' + 'b'.repeat(20),
      ntfyToken: 'tk_synthetic_ntfy_' + 'c'.repeat(16),
      // Non-exportable machine-local / pairing / revoked grants — MUST NOT travel
      bridgeToken: 'synthetic-bridge-token-local-only',
      'geminiOwner:slot-pro-1': 'synthetic-enrolled-pro-slot-local-only',
      'geminiOwner:pro': 'synthetic-legacy-pro-owner-local-only',
      'geminiOwner:ultra': 'synthetic-legacy-ultra-owner-local-only',
      'setup:profile-1': 'synthetic-setup-profile-local-only',
      'mcp:path:core': 'synthetic-stable-url-secret-local-only',
      'revoked:grant-old-conv': 'synthetic-revoked-grant-must-never-restore'
    };
    const nonExportableKeys = [
      'bridgeToken',
      'geminiOwner:slot-pro-1',
      'geminiOwner:pro',
      'geminiOwner:ultra',
      'setup:profile-1',
      'mcp:path:core',
      'revoked:grant-old-conv'
    ];
    for (const k of nonExportableKeys) expect(exportableSecret(k)).toBe(false);
    expect(exportableSecret('openaiApiKey')).toBe(true);
    expect(exportableSecret('plugin:demo:token')).toBe(true);
    expect(exportableSecret('ntfyToken')).toBe(true);

    // Export WITHOUT keys & WITH passphrase-sealed synthetic keys
    const now = new Date('2026-12-04T12:45:00.000Z');
    const passphrase = 'gemforge-lab-passphrase-2026';
    expect(passphraseLongEnough(passphrase)).toBe(true);

    const backupNoKeysText = await buildBackup({
      settings: settingsForBackup(backupSchema, srcCfg),
      appVersion: '2.1.54',
      now
    });
    const backupWithKeysText = await buildBackup({
      settings: settingsForBackup(backupSchema, srcCfg),
      appVersion: '2.1.54',
      now,
      secrets: { values: syntheticSecrets, passphrase }
    });

    // Verify plaintext secrets, non-exportable grants, and per-computer fields are ABSENT from backup
    const parsedNoKeys = readBackup(backupNoKeysText);
    expect(parsedNoKeys.appVersion).toBe('2.1.54');
    expect(parsedNoKeys.secretCount).toBe(0);
    expect(backupNoKeysText).not.toContain('SOURCE-PC');
    expect(backupNoKeysText).not.toContain('synthetic-repo-src');
    expect(backupNoKeysText).not.toContain('28765');
    expect(backupNoKeysText).not.toContain('startAtLogin');
    for (const val of Object.values(syntheticSecrets)) {
      expect(backupWithKeysText).not.toContain(val);
    }
    const parsedWithKeys = readBackup(backupWithKeysText);
    expect(parsedWithKeys.secretCount).toBe(3); // ONLY openaiApiKey, plugin:demo:token, ntfyToken
    const openedKeys = await openSecrets(parsedWithKeys.secrets!, passphrase);
    expect(Object.keys(openedKeys).sort()).toEqual(['ntfyToken', 'openaiApiKey', 'plugin:demo:token']);
    for (const k of nonExportableKeys) expect(openedKeys).not.toHaveProperty(k);

    // --- 2. Restore into clean target userData, preserving target per-computer identity ---
    initConfigPath(cleanTargetUserData);
    await loadConfig();
    const targetInitial = defaultConfig('win32');
    targetInitial.connectorSuffix = 'TARGET-PC';
    targetInitial.readOnly = true; // stricter initial posture so widerAccess flags readOnly=false
    targetInitial.ui = {
      ...targetInitial.ui,
      theme: 'light',
      language: 'en',
      browserBridgePort: 28766,
      startAtLogin: false
    };
    targetInitial.roots = [{ name: 'target-local-root', path: path.join(labRoot, 'target-root') }];
    await saveConfig(targetInitial);

    // Take pre-test cold snapshot of target before applying restore (for rollback test #5)
    copyDirColdSnapshot(cleanTargetUserData, preTestSnapshotDir);
    const preRestoreSnapshot = hashTree(preTestSnapshotDir);
    const targetConfigPath = path.join(cleanTargetUserData, 'config.json');
    const preRestoreConfigSha = sha256Buf(fs.readFileSync(targetConfigPath));

    const targetBase = pickByShape(backupSchema, getConfig());
    const mergedPatch = overlaySettings(backupSchema, targetBase, parsedNoKeys.settings);
    const changed = changedSettings(targetBase, mergedPatch);
    const wider = widerAccess(targetBase, mergedPatch);
    expect(wider).toContain('readOnly');
    expect(changed).toEqual(expect.arrayContaining([
      'readOnly',
      'ui.theme',
      'ui.language',
      'ui.geminiCodeMode',
      'multiAgent.defaultModel',
      'multiAgent.defaultReasoning'
    ]));

    // Apply restored settings onto target while keeping target per-computer settings & roots
    const restoredConfig = {
      ...getConfig(),
      readOnly: Boolean(mergedPatch.readOnly),
      capabilities: { ...getConfig().capabilities, ...(mergedPatch.capabilities as Record<string, boolean>) },
      multiAgent: { ...getConfig().multiAgent, ...(mergedPatch.multiAgent as Record<string, unknown>) },
      ui: { ...getConfig().ui, ...(mergedPatch.ui as Record<string, unknown>) }
    };
    await saveConfig(restoredConfig);

    // Reload from disk and verify restored fields + preserved per-computer fields
    await loadConfig();
    const afterRestore = getConfig();
    expect(afterRestore.multiAgent.defaultModel).toBe('gpt-6-2');
    expect(afterRestore.multiAgent.defaultReasoning).toBe('xhigh');
    expect(afterRestore.multiAgent.maxWorkers).toBe(3);
    expect(afterRestore.ui.theme).toBe('dark');
    expect(afterRestore.ui.language).toBe('vi');
    expect(afterRestore.ui.geminiQuotaAutopilot).toBe(false);
    expect(afterRestore.ui.geminiCodeMode).toBe(true);
    // Per-computer values stayed untouched on target:
    expect(afterRestore.connectorSuffix).toBe('TARGET-PC');
    expect(afterRestore.ui.browserBridgePort).toBe(28766);
    expect(afterRestore.ui.startAtLogin).toBe(false);
    expect(afterRestore.roots[0]?.path).toContain('target-root');
    const postRestoreConfigSha = sha256Buf(fs.readFileSync(targetConfigPath));
    expect(postRestoreConfigSha).not.toBe(preRestoreConfigSha);

    // --- 3. Real session/asset store cold-copy restore route (explicitly separate from Settings Backup!) ---
    initSessionStore(sourceUserData);
    const created = await createSession({
      title: 'Synthetic M1 Restore Session',
      provider: 'gemini',
      conversationId: 'a1b2c3d4e5f60718'
    });
    await appendEvent(created.id, {
      time: Date.parse('2026-12-04T12:45:01.000Z'),
      source: 'extension',
      kind: 'session_start',
      conversationId: 'a1b2c3d4e5f60718',
      title: 'Synthetic M1 Restore Session'
    });
    const docPayload = 'RESTORE_LAB_DOC_ANCHOR_001\r\n' + 'line-data-0123456789abcdef\r\n'.repeat(120);
    const expectedDocSha = sha256Buf(Buffer.from(docPayload, 'utf8'));
    const docRef = await writeToolDocument(created.id, docPayload);
    expect(docRef.sha256).toBe(expectedDocSha);

    const assetBytes = Buffer.from('SYNTHETIC_PNG_LIKE_ASSET_PAYLOAD_20261204', 'utf8');
    const expectedAssetSha = sha256Buf(assetBytes);
    const assetRef = await writeAsset(created.id, assetBytes, 'text/plain');
    await flushSessions();

    const srcSessionsDir = path.join(sourceUserData, 'sessions');
    const srcSessionsTree = hashTree(srcSessionsDir);
    expect(srcSessionsTree.fileCount).toBeGreaterThanOrEqual(4);

    // Cold-copy sessions/ snapshot into cleanTargetUserData (supported manual restore route)
    await resetSessionStoreForTests();
    const targetSessionsDir = path.join(cleanTargetUserData, 'sessions');
    copyDirColdSnapshot(srcSessionsDir, targetSessionsDir);
    const dstSessionsTree = hashTree(targetSessionsDir);
    expect(dstSessionsTree.treeSha256).toBe(srcSessionsTree.treeSha256);

    initSessionStore(cleanTargetUserData);
    const listed = await listAllSessions();
    expect(listed.map((s) => s.id)).toContain(created.id);
    const loadedSummary = await getSession(created.id);
    expect(loadedSummary?.conversationId).toBe('a1b2c3d4e5f60718');
    expect(loadedSummary?.provider).toBe('gemini');
    const loadedDoc = await readToolDocumentReference(created.id, docRef.attachmentId);
    expect(loadedDoc?.sha256).toBe(expectedDocSha);
    expect(loadedDoc?.size).toBe(Buffer.byteLength(docPayload, 'utf8'));
    expect(loadedDoc?.chars).toBe(docPayload.length);
    const loadedAsset = await readAsset(created.id, assetRef.id);
    expect(loadedAsset ? sha256Buf(loadedAsset) : null).toBe(expectedAssetSha);

    // --- 4. Invalid, corrupt, wrong-passphrase, tampered-GCM, newer-version, oversized & interrupted imports ---
    const faultResults: Record<string, string> = {};
    const assertBackupError = (label: string, fn: () => unknown, expectedCode: string) => {
      try {
        fn();
        throw new Error(`Expected BackupError(${expectedCode}) for ${label}`);
      } catch (err) {
        expect(err).toBeInstanceOf(BackupError);
        expect((err as BackupError).code).toBe(expectedCode);
        faultResults[label] = (err as BackupError).code;
      }
    };

    assertBackupError('truncatedJson', () => readBackup(backupNoKeysText.slice(0, 48)), 'not-a-backup');
    assertBackupError('wrongFormat', () => readBackup(JSON.stringify({ format: 'cos-legacy', version: 1, settings: {} })), 'not-a-backup');
    assertBackupError('newerVersion', () => readBackup(JSON.stringify({ format: BACKUP_FORMAT, version: BACKUP_VERSION + 1, settings: {} })), 'newer-version');
    assertBackupError('oversized', () => readBackup(' '.repeat(2_000_001)), 'too-large');

    // Wrong passphrase leaves committed config untouched
    await expect(openSecrets(parsedWithKeys.secrets!, 'wrong-passphrase-2026')).rejects.toMatchObject({ code: 'wrong-passphrase' });
    faultResults.wrongPassphrase = 'wrong-passphrase';

    // Tampered AES-256-GCM auth tag
    const tamperedTag = structuredClone(parsedWithKeys.secrets!);
    const tagBuf = Buffer.from(tamperedTag.tag, 'base64');
    tagBuf[0] = tagBuf[0]! ^ 0xff;
    tamperedTag.tag = tagBuf.toString('base64');
    await expect(openSecrets(tamperedTag, passphrase)).rejects.toMatchObject({ code: 'wrong-passphrase' });
    faultResults.tamperedGcmTag = 'wrong-passphrase';

    // Invalid schema value refused by Zod before save
    const badSettingsBackup = readBackup(JSON.stringify({
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      settings: { multiAgent: { maxWorkers: 999 } }
    }));
    const badOverlay = overlaySettings(backupSchema, pickByShape(backupSchema, getConfig()), badSettingsBackup.settings);
    expect(backupSchema.safeParse(badOverlay).success).toBe(false);
    faultResults.invalidSettingsSchema = 'invalid-settings';

    // Interrupted atomic save (fs.promises.rename fails mid-commit with EIO)
    const committedBeforeCrashSha = sha256Buf(fs.readFileSync(targetConfigPath));
    const committedThemeBefore = getConfig().ui.theme;
    const renameSpy = vi.spyOn(fsp, 'rename').mockRejectedValueOnce(Object.assign(new Error('SIMULATED_POWER_LOSS_EIO'), { code: 'EIO' }));
    const crashingNext = { ...getConfig(), ui: { ...getConfig().ui, theme: 'light' as const } };
    await expect(saveConfig(crashingNext)).rejects.toThrow(/SIMULATED_POWER_LOSS_EIO/);
    renameSpy.mockRestore();
    // Clean up orphaned .tmp just as OS recovery would inspect it, verifying committed config.json is untouched
    expect(sha256Buf(fs.readFileSync(targetConfigPath))).toBe(committedBeforeCrashSha);
    expect(getConfig().ui.theme).toBe(committedThemeBefore);
    faultResults.interruptedAtomicRename = 'committed-config-preserved';
    if (fs.existsSync(`${targetConfigPath}.tmp`)) fs.unlinkSync(`${targetConfigPath}.tmp`);

    // --- 5. Rollback to pre-test snapshot preserves committed state & never revives revoked grants ---
    await resetSessionStoreForTests();
    fs.rmSync(cleanTargetUserData, { recursive: true, force: true });
    copyDirColdSnapshot(preTestSnapshotDir, cleanTargetUserData);
    const postRollbackSnapshot = hashTree(cleanTargetUserData);
    expect(postRollbackSnapshot.treeSha256).toBe(preRestoreSnapshot.treeSha256);

    initConfigPath(cleanTargetUserData);
    await loadConfig();
    const rolledBack = getConfig();
    expect(sha256Buf(fs.readFileSync(targetConfigPath))).toBe(preRestoreConfigSha);
    expect(rolledBack.readOnly).toBe(true);
    expect(rolledBack.ui.theme).toBe('light');
    expect(rolledBack.ui.language).toBe('en');
    expect(rolledBack.connectorSuffix).toBe('TARGET-PC');
    expect(rolledBack.ui.browserBridgePort).toBe(28766);
    expect(fs.existsSync(path.join(cleanTargetUserData, 'sessions'))).toBe(false);

    // Optional deterministic receipt write (strictly opt-in via env flag)
    if (process.env.GF_WRITE_RESTORE_RECEIPT === '1') {
      const receiptPath = path.resolve(
        import.meta.dirname,
        '..',
        'outputs',
        'gf-t0-t7-live-20261204',
        'receipts',
        't6-restore-rollback-lab-v9-2026-12-04.json'
      );
      const receipt = {
        schema: 1,
        kind: 'gf-t6-restore-rollback-lab-receipt-v1',
        recordedUtc: new Date().toISOString(),
        candidateRef: 'candidate-v9',
        evidenceClass: 'ISOLATED_SYNTHETIC_LAB_PASS',
        liveProductionDataTouched: false,
        verdict: 'PASS',
        scopeHonesty: {
          settingsBackupCovers: [
            'Settings form preferences defined by settingsPatch schema (readOnly, capabilities, multiAgent, compaction, sessions limits, ui preferences, language)',
            'Optional passphrase-sealed (scrypt N=2^17, r=8, p=1 + AES-256-GCM 16-byte tag + AAD) user API/plugin keys: openaiApiKey, openRouterApiKey, customProviderApiKey, ntfyToken, plugin:*'
          ],
          settingsBackupDoesNotCover: [
            'Per-computer fields (connectorSuffix, tunnel, ui.browserBridgePort, mcp.persistentUrls, ui.browserPreferences, ui.cosBrowserTrayHint, ui.autoRefreshPluginsAsked, ui.startAtLogin)',
            'Approved workspace folders / roots (must be re-mapped on target PC)',
            'Machine-local credentials & browser/account pairings (bridgeToken, geminiOwner:<slotId>, geminiOwner:pro/ultra, setup:*, mcp:path:*, DPAPI secrets.bin, browser-proof.json, connector-proof.json)',
            'Sessions, events.jsonl, tool-documents, binary assets, and git worktrees (NOT backed up by Settings Backup; require cold-copy snapshot while app is closed)'
          ],
          revokedGrantsBehavior: 'Revoked pairing/session grants are non-exportable (exportableSecret === false) and cannot be resurrected by Settings Backup import; accounts/profiles must be re-paired explicitly on target machine.'
        },
        measuredHashes: {
          sourceConfigSha256: sourceConfigSha,
          backupNoKeysSha256: sha256Buf(backupNoKeysText),
          backupWithKeysSha256: sha256Buf(backupWithKeysText),
          preRestoreTargetConfigSha256: preRestoreConfigSha,
          postRestoreTargetConfigSha256: postRestoreConfigSha,
          preRestoreSnapshotTreeSha256: preRestoreSnapshot.treeSha256,
          postRollbackSnapshotTreeSha256: postRollbackSnapshot.treeSha256,
          rollbackExactMatch: postRollbackSnapshot.treeSha256 === preRestoreSnapshot.treeSha256,
          sourceSessionsTreeSha256: srcSessionsTree.treeSha256,
          restoredSessionsTreeSha256: dstSessionsTree.treeSha256,
          sessionsColdCopyExactMatch: dstSessionsTree.treeSha256 === srcSessionsTree.treeSha256,
          sessionsFileCount: srcSessionsTree.fileCount,
          toolDocumentSha256: expectedDocSha,
          binaryAssetSha256: expectedAssetSha
        },
        restoreChecks: {
          exportableSecretCount: parsedWithKeys.secretCount,
          exportedSecretKeys: Object.keys(openedKeys).sort(),
          nonExportableKeysRejected: nonExportableKeys,
          changedSettingCount: changed.length,
          widerAccessFlagged: wider,
          targetPerComputerPreserved: {
            connectorSuffix: afterRestore.connectorSuffix,
            browserBridgePort: afterRestore.ui.browserBridgePort,
            startAtLogin: afterRestore.ui.startAtLogin,
            rootsPreserved: true
          },
          presetPreserved: {
            defaultModel: afterRestore.multiAgent.defaultModel,
            defaultReasoning: afterRestore.multiAgent.defaultReasoning,
            geminiQuotaAutopilot: afterRestore.ui.geminiQuotaAutopilot
          }
        },
        faultInjectionResults: faultResults,
        privacyBoundary: {
          productionUserDataRead: false,
          productionUserDataWritten: false,
          secretsBinRead: false,
          cookiesRead: false,
          proofFilesRead: false,
          cosDataRead: false,
          syntheticFixturesOnly: true
        },
        note: 'Verified real production src/main/settings-backup.ts, src/main/config.ts (atomic tmp->rename), and src/main/session/store.ts in ephemeral os.tmpdir() sandboxes. Companion IPC import flow (single-use pendingImport token + settings-changed-since-pick refusal) lives in src/main/ipc.ts:1230-1376. Not a substitute for live production multi-PC pairing UI test.'
      };
      fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
    }
  }, 15000);
});
