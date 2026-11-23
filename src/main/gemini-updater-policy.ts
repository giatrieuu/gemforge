/**
 * Compatibility fence for the CoS MAIN build carrying the out-of-tree Gemini
 * backend and authenticated extension. The official upstream installer does
 * not carry that integration. Its SHA-256 proves authenticity, NOT compatibility.
 *
 * This file is included only in the isolated Gemini R5 custom build; it must
 * not be copied into stock upstream CoS. Ordinary release discovery, digest
 * verification and downloads are intentionally unaffected. The next upstream
 * release can be applied after a separately audited, cold Gemini migration.
 */
export const GEMINI_UPDATE_REVIEW_REASON =
  'This custom Gemini MAIN build cannot install a stock upstream update without a reviewed migration. ' +
  'The update remains available to download; use a verified, SHA-guarded cold migration to retain Gemini.';

/** A development tree or a different operating system retains upstream behavior. */
export function canApplyUnreviewedUpstreamUpdate(platform: NodeJS.Platform, packaged: boolean): boolean {
  return !packaged || platform !== 'win32';
}
