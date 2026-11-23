/**
 * Browser runtime ownership is different from local bridge pairing. The main
 * CoS integration is intentionally disabled until a production enrollment
 * flow provides independently verified browser/profile/window custody.
 *
 * This pure policy is used by the broker's foreground placement path. Do not
 * replace productionEnrollmentVerified with a port, URL marker, boolean user
 * preference or unvalidated environment variable.
 */
export interface GeminiForegroundRuntime {
  staging: boolean;
  backgroundChats: boolean;
  provider: string;
  worker: boolean;
  placementBackground: boolean;
  /** Reserved for a future authenticated, main-app-scoped enrollment owner. */
  productionEnrollmentVerified: boolean;
  /** Same runtime must own the exact Chrome browser/profile and app window. */
  browserAndWindowOwned: boolean;
}

export function geminiForegroundPermitted(runtime: GeminiForegroundRuntime): boolean {
  if (!runtime.worker || runtime.provider !== 'gemini' ||
      runtime.placementBackground) return false;
  // Existing staging behavior remains exactly as before.
  if (runtime.staging) return !runtime.backgroundChats;
  // Main Gemini uses a separately enrolled, app-owned browser/window. Preserve
  // the user's global Background chats preference for ordinary ChatGPT workers:
  // it does not authorize or forbid this *independently owned* Gemini window.
  return runtime.productionEnrollmentVerified && runtime.browserAndWindowOwned;
}
