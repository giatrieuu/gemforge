/** GemForge has no published release repository until the distributor configures one. */
export function gemforgeReleaseRepository(value = process.env.GEMFORGE_RELEASE_REPOSITORY): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(normalized) &&
    !normalized.toLowerCase().includes('chat-on-steroids') ? normalized : null;
}
