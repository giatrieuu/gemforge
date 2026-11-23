/**
 * The Firefox add-on: the signed companion each release publishes beside the installers.
 *
 * Firefox installs only add-ons Mozilla signed. Releases attach the self-hosted ("unlisted")
 * signed package under one fixed name, and Setup opens exactly the one for this app's version, so
 * app and add-on start out on the same build. Firefox keeps it current through the update
 * manifest named in the add-on itself.
 */
import { gemforgeReleaseRepository } from './gemforge-release-repo.js';

export const FIREFOX_ADDON_ASSET = 'GemForge-Firefox.xpi';

export function firefoxAddonUrl(version: string): string {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Not a release version');
  const repo = gemforgeReleaseRepository();
  if (!repo) throw new Error('GemForge Firefox extension downloads require an approved GemForge release repository');
  return `https://github.com/${repo}/releases/download/v${version}/${FIREFOX_ADDON_ASSET}`;
}
