# GemForge (`GF`) — Product Architecture & Agent Workspace Rules

Read this file first before modifying **GemForge** (`E:\Project\gemforge`). For the 5-phase engineering & verification plan, read [`GEMFORGE_ROADMAP.md`](GEMFORGE_ROADMAP.md). For deep upstream Chat On Steroids subsystem internals, refer to [`docs/COS_UPSTREAM_ARCHITECTURE.md`](docs/COS_UPSTREAM_ARCHITECTURE.md).

**QUALITY >> QUANTITY. Delete before adding.** Repair the earliest wrong identity, decision, or ownership boundary. One meaningful fact has one owner; never bolt on duplicate watchers, fallback timers, or mirrored authorities.

---

## 1. Product Vision — What GemForge Does

**GemForge (`GF`)** is an independent, multi-PC Electron desktop workspace (Windows/macOS/Linux, distributed as standalone installer `GemForge-Setup-2.1.54.exe`) that **reverses the CoS polarity**:

- **Prime Orchestrator (Commander):** **Gemini Web** (`gemini.google.com` — `Neon`, `Hydrogen`, `Carbon`, and future dynamically discovered models such as `Oxygen`) runs the main session, owns long-running **Goal / Loop / Plan** work, drives local MCP tools (`Core` read/edit/create/move/delete/`exec_command`/`update_plan`/`agents.spawn`, `Desktop`, `Plugins`) via the authenticated **Local DOM-to-MCP Bridge (`127.0.0.1:28765`)**, and coordinates subordinate swarms.
- **Hybrid Sub-Agent Swarm (Workers):** Under Gemini Prime, `agents.spawn` launches both:
  1. **ChatGPT Workers (`gpt-6-thinking / xhigh`, etc.)** running silently in a dedicated Chrome GPT Profile via the `GemForge Core` (and optional Desktop/Plugins + per-PC `Connector Suffix`) MCP tunnel.
  2. **Gemini Workers (`gemini-flagship` / `Neon High`, `gemini-fast` / `Hydrogen High`)** running silently in background tabs of the dedicated Chrome Gemini Profile.
- **Multi-Account Pool & Seamless Quota Failover (`Ultra ↔ Pro` / `Pro #1 ↔ Pro #2`):** Users can permanently pair multiple separate Google accounts/Chrome profiles (e.g. Profile A = Ultra `Carbon`, Profile B = Pro #1 `Neon`, Profile C = Pro #2 `Neon` in `secrets.bin` as `geminiOwner:<slotId>`), switch the active account/model in 1 click without re-pairing, and when an ongoing session hits an Ultra/Pro quota limit, use **Local-History Cross-Account `Compact & Resume`** (built from GemForge's durable local session store `%APPDATA%\gemforge\sessions\`, without requiring the quota-exhausted provider tab to generate a summary) to continue the exact same local session, project, plan, and sub-agents on the backup Pro account.
- **Portability Across Multiple PCs:** Zero machine-specific hardcoded paths (`C:\Users\Trieu\...` forbidden in runtime code). Everything resolves via OS/Electron paths (`app.getPath('userData')`, `%LOCALAPPDATA%`), selectable Chrome profile folders, per-PC `Connector Suffix` (e.g. `(GT)`, `(Laptop)`), and built-in Settings Backup/Import.

---

## 2. Hard Coexistence & Isolation Invariants (NON-NEGOTIABLE)

`GemForge` is built to run **simultaneously side-by-side** with `Chat On Steroids` (`CoS - GT`) on the same Windows/macOS/Linux machine without ever colliding:

1. **NEVER touch existing `Chat On Steroids` installations, source, or data:**
   - Do NOT read, modify, or delete anything in `E:\Project\chat-on-steroids-gemini`, `%LOCALAPPDATA%\Programs\Chat On Steroids`, or `%APPDATA%\chat-on-steroids` (especially its 9 protected historical queues).
   - Do NOT instruct or configure GemForge to share CoS's Chrome `Profile 3` or `Profile 7` or live `8765–8769` bridge ports.
2. **Dedicated GemForge Runtime Identity:**
   - `productName`: `GemForge` | `appId`: `com.gemforge.app` | `name`: `gemforge`
   - `userData`: **`%APPDATA%\gemforge`** (never `%APPDATA%\chat-on-steroids`)
   - Primary loopback bridge ports (`src/shared/browser-bridge.ts` + `extension/manifest.json` + `extension/background.js`):
     - Primary: **`28765, 28766, 28767, 28768, 28769`**
     - Fallbacks: **`29765–29769`**, **`39765–39769`**
     - (Distinct from CoS's `8765–8769`, `18765–18769`, `38765–38769`.)
   - Branded ChatGPT Connectors (`src/shared/connector-names.ts`): **`CONNECTOR_BRAND = 'GemForge'`** (`GemForge Core`, `GemForge Desktop`, `GemForge Plugins`, plus optional per-device `Connector Suffix`).
   - Distinct GemForge Visual Palette (`scripts/make-icon.mjs` + `artwork/`): emerald/indigo/violet styling clearly distinguishable from monochrome CoS in taskbar and tray.

---

## 3. Golden Baseline Already Inherited in This Repository

This repository was scaffolded from the live-proven **`2.1.54` (`BRIDGE_PROTOCOL = 15`)** codebase already including:
- **`v9` ChatGPT Background Picker Reliability:** `attachCommandRenderScope`, `Emulation.setFocusEmulationEnabled`, `target_closed` cold-boot detach immunity, and `POST /commands/step` confirmation (`gpt-6-thinking / xhigh` confirmed hands-free).
- **`gemini-bg-v3` Unfocused / Corner / Windows-11 Occluded Execution:** `Emulation.setDeviceMetricsOverride` (`1280px` desktop layout on `< 1200px` windows), non-focus unminimized `geminiWindowReady`, Windows 11 `visibilityState === 'hidden'` bypass when `renderingReady === true`, and `reproveGeminiRevivalUserRemount` for fast localhost revival ACKs across Angular `<user-query>` remounts.
- **`gemini-perm-v1` Permanent Pairing & Control:**
  - Permanent DPAPI-encrypted `secrets.bin` enrollment in `src/main/gemini-main-browser-owner.ts` (no 24h expiry; retains Profile directory + `Local State` Google email SHA-256 digest, `extensionOrigin`, `browserId` + `bridgePort`, and `cosGeminiProfileChallenge` disk verification).
  - 1-click **Pause / Resume** (`ui.geminiWorkersPaused`) + **Unpair** in Settings & extension popup.
  - **Zero-click Dedicated Gemini window auto-adoption** (`autoAdoptCleanMainGeminiWindow()` in `extension/background.js`).

---

## 4. Core Security & Attribution Fences to Preserve

Even when unlocking **Gemini Prime Orchestrator** (`Core`, `Desktop`, `Plugins`, `agents.spawn`) in Phase 3:
- **Document & Navigation Epoch Binding:** Every DOM-to-MCP tool call in `/mcp-bridge/call` must still prove exact authenticated browser proof (`x-extension-gemini-proof`), `tab` + `documentId` + `navigationEpoch`, active turn correlation, and idempotency ledger (`state/mcp-bridge-calls.json`) before touching files or spawning workers.
- **Role Separation (Prime vs Worker):** Top-level/Prime Gemini sessions receive full capability-gated tools (including `agents.spawn`, file edits, terminal, Desktop, Plugins); subordinate Gemini Worker sessions remain scoped to worker rules unless explicitly elevated in Settings.
- **Model Discovery vs Execution Authority:** Scanning `gemini.google.com` menus dynamically (`state/gemini-models.json` + optional semantic role aliases like `gemini-flagship` -> `Oxygen High`) handles provider renames without rebuilding `.exe`, while never silently mixing Pro (`pro`) and Ultra (`ultra`) Google accounts on mismatched tiers without explicit user mapping/selection.
- **Real `node_modules` for Packaging:** Never replace `node_modules` with a symlink/junction (electron-builder drops transitive `@modelcontextprotocol/core` dependencies inside `app.asar`). Always run `scripts/smoke-packaged-runtime.mjs` after packaging.

---

## 5. Development, Environment & Communication Rules

- **Operating System & Shell:** Windows (`PowerShell 5.1`). **NEVER** chain commands with `&&` or `||` — put commands on separate lines and check `if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`.
- **Verification Commands (from `E:\Project\gemforge`):**
  - Typecheck: `node node_modules/typescript/bin/tsc --noEmit -p tsconfig.json`
  - Build: `node node_modules/electron-vite/bin/electron-vite.js build`
  - Unit tests: `node node_modules/vitest/vitest.mjs run <test-files...>`
  - Stamp extension before packaging/testing extension changes: `node scripts/write-extension-stamp.mjs`
  - Build Windows NSIS installer: `node scripts/package.mjs --platform win32 --arch x64`
- **Browser Safety:** Never auto-kill running Chrome/`Chat On Steroids` processes, never write into Chrome's live extension/AppData while Chrome is open, and never read/print/log `secrets.bin` contents, cookies, or `control-api/token`.
- **User Communication:** Always reply in **Vietnamese**, keep explanations concise and structured with clickable `[basename](file:///E:/Project/gemforge/...)` links, and state only directly observed test/file facts.
