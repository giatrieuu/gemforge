# GemForge Phase 1 / Gate 1 — Pro-first acceptance, 29/11/2026

**Status: PENDING.** The active holder is CoS. This checklist prepares a future native run; none of the provider-facing steps below has been executed on the current candidate. The local fixture results are not native proof.

## 1. Installation and custody gates

- Preserve all existing GemForge history/configuration in the per-user data directory. Do not inspect or export secrets. Keep the desktop shortcut pointing to the per-user executable, and distinguish one Electron main process from its child helpers.
- Both existing user steps `ur_3nrrn199pgnr` (old administrator installer) and `ur_m17sn2orw9bc` (R1 installer) were last checked OPEN. Only the user may mark them done/skipped. The old Program Files/UAC action is not the current per-user install plan; do not run it automatically or interpret it as approval for a machine-wide install.
- R1 remains at `outputs/gf-candidate-20261129/GemForge-Setup-x64.exe`. Its SHA-256 is `7793FCBF34AAE5A3A087F5DAFD781E28B7FCB6D6F92C7C0C6CFA781AAA48B585`. The existing user request references R1, not R2.
- R2 is the latest verified **test candidate**, not an installed or promoted release. Path: `outputs/gf-candidate-20261129-r2/GemForge-Setup-x64.exe`, 178624778 bytes, unsigned. Installer SHA-256 `D19C59E2FD2CC992E79AD945F4A88A91D2D7AC2CECE5B47D222C2ADE191E6470`; ASAR `A933816DD45604A026F3E95F15326DB7D4DEDC645F1BA9AD9D4C58258639DC70`; blockmap `050A895211CB00A2C275AB3F4B74290E0D8575AFEC465592A1EE2240132E8566`; shipped stamp `f39b66d9f5a7`. Packaging/smoke evidence: `outputs/gf-candidate-r2-package-20261129.log`. File-by-file comparison: `outputs/gf-candidate-r2-provenance-20261129.json`, 359 built assets and 33 extension files matched. R1/R2 main and preload output and extension tree are unchanged; renderer changed for the CSS correction. Diagnostic scripts are absent from the ASAR. R1 and original release artifacts remain unchanged. No publishing, no automatic UAC, no duplicate user request. The person must choose R2 explicitly; the existing R1 action does not prove R2 installation.
- After explicit user confirmation of the intended candidate installation, compare the installed per-user ASAR SHA-256 to the selected candidate; check executable path/version, one main process and helper tree, one personal shortcut, one intended GemForge bridge listener. Do not launch a competing production copy or change Chrome before the user-confirmed step. A still-running old build is not candidate acceptance.
- On the correct installed GF, prove the connected extension's build stamp, protocol 15, app identity `gemforge`, and bridge port in the approved GF range (28765–28769, 29765–29769, 39765–39769). A packaged extension file alone is not connected proof.
- Only the user-selected existing Chrome profile containing the actual independent Gemini Pro account may be paired. The user reports an earlier pairing of Profile 8; reuse Profile 8 if that is the confirmed Pro account. Do not create a second slot for a still-valid pairing or guess the actual account entitlement. Do not create a new profile, read cookies/raw credentials, reuse Profile 3/7, or relabel a Student account as Pro. Education and Ultra are optional. Record sanitized slot/profile identity, exact native picker mode ID and visible effort, timestamp, Chat Mode. Keep requested Neon/High; stop before Send if unavailable or ambiguous, rather than silently switching mode or effort.

### Profile 8 recovery (before native acceptance)

- Observed old installed ASAR `7613467BAC0CF6D82EA35E75C777311BB94B919EDD7659CC3A25F758523B821E`; shipped and materialized extension build `0aa924fbac34`. Latest GF app log observed connected extension `f1c74c409fe2` and model-discovery timeouts. The connected extension is not yet attributed conclusively to Profile 8. Both pending user steps remain OPEN; no installed candidate or native proof.
- Renewal/profile verification requires the exact shipped build. Same profile cannot be added as a second slot (existing tests cover duplicate refusal and Profile 8 renewal). Do not bypass these fences. The reported Prepare refusal can mean a missing local grant or a changed owned window; the popup's read-only Check distinguishes enrollment, build mismatch, pause and window status.
- After the user installs R2 in the per-user location, use the existing Profile 8 extension if it is the approved profile. The packaged app materializes its extension in `%APPDATA%\gemforge\extension`; reload the existing GF extension only when idle and verify both reported stamps are `f39b66d9f5a7`. Avoid loading competing copies or pointing an old running app at the source checkout. Select the matching existing Pro slot in Settings > Appearance. Use Check before Prepare in a normal, unpinned, Gemini-only window. Keep it unminimized.
- If the existing slot is invalid or belongs to the wrong tier/account, the person may explicitly Unpair **only that slot** in the account management selector, then Pair browser > Pro > exact Profile 8 and enter the fresh one-time code in that profile's extension popup. This does not delete Chrome or GF history. Never disconnect the shared browser globally or delete secrets/profile state to repair one slot. If entitlement or identity is unclear, stop before sending.

## 2. Native Prime baseline — once, exact receipt

Use one new unique nonce (not a fixture, old conversation or prior MCP nonce). Start a GemForge top-level Chat Mode session with the confirmed Pro slot. Use a small, harmless read-only Core request targeting a generated test file in the GF workspace, with a distinct expected sentinel. The test prompt should ask Gemini to use the tool and return the result, not fabricate a result.

Evidence required:

1. Initial authored input ID, exact local session ID and fresh Gemini `/app/<16 hex>` conversation ID.
2. Native selection of observed model/effort and native Send committed exactly once. Record exact source tab/document/navigation epoch with sensitive browser proof/token fields omitted.
3. Gemini generates its own MCP fence. Verify exactly one admitted bridge execution for the call ID/request ID and one actual native result receipt. Do not replay or manually construct a second execution.
4. Native reasoning continues after the result and produces a genuine terminal answer. Intermediate MCP request/fence cannot count as completion; retain canonical transcript and final answer in the GF session.
5. A short follow-up in the same conversation proves retention; the idle session remains and no unexpected tabs/windows are created. Ambiguous Send remains unresolved without retry; an ACK-only retry is permitted when the durable receipt protocol allows it.

Record status PASS/FAIL/BLOCKED and exact evidence paths per row; do not infer success from a displayed model name, a fixture or a marker alone.

## 3. Long-text transport and native retrieval

Prepared fixtures: `outputs/gf-native-benchmark-20261129/manifest.json` and `local-verification.json`. The manifest is the authoritative expected sentinel/offset/hash data; do not include its expected values in native prompts. Keep the original UTF-8 bytes unmodified. The estimate is ceil(UTF-16 units / 4), not Google's measured tokens or advertised context.

| File | UTF-16 units | UTF-8 bytes | Estimated tokens | Expected GF transport |
|---|---:|---:|---:|---|
| direct-control.txt | 11000 | 11570 | 2750 | direct |
| 30k-char-transport.txt | 30000 | 31620 | 7500 | automatic .txt |
| 30k-estimated-tokens.txt | 120000 | 126576 | 30000 | automatic .txt |
| 64k-estimated-tokens.txt | 256000 | 270070 | 64000 | automatic .txt |
| 128k-estimated-tokens.txt | 512000 | 540176 | 128000 | automatic .txt |

Local threshold: 12000 UTF-16 units, max 8388608 UTF-8 bytes. A 30k-character direct native draft is not valid under GF's automatic transport policy; never bypass threshold or composer limit. Provider context/output/upload/quota remain unknown unless independently observed on this exact slot.

For each document, send its exact authored content through the supported GF composer path. Record measured clipboard/authoring encoding fidelity; if clipboard normalizes the original, stop and record a mismatch rather than declare the archive original. Compare the archive SHA-256 to the manifest, exact byte count and UTF-16 length. Validate attachment ID, archive provenance, native verified receipt and only one upload/Send; sparse echo must preserve canonical metadata. Require all five exact sentinel responses from Gemini, no guesses.

For at least one long-document session (and each requested large benchmark when practical):

1. Settle the active turn; initiate supported local-history Compact & Resume without changing the local owning session or injecting the entire original document into the resume prefix.
2. Verify exact handoff manifest and plan/user requests, same local session across Gemini conversation A to B. Verify fresh destination attempt/dispatch/committed native ACK and new exact Prime grant; the old grant must no longer authorize the document. Record the new native conversation ID.
3. Ask Gemini in conversation B to call `read_session_document` for the original app-owned attachment ID, starting offset 0 and continuing with returned nextOffset until null. Gemini must generate the MCP requests itself; manually exercising HTTP/executor does not satisfy this test.
4. Verify each exact unique call execution and result receipt; reconstruct returned UTF-8 bytes in order and compare to the original SHA-256, total bytes, and sentinels. No traversal, arbitrary path or cross-session read; a worker/helper or revoked/stale grant cannot retrieve the document. Record any retry and its idempotent result, without replaying historical requests.
5. Verify fresh final answer and a multi-turn follow-up from the same resumed session. Verify archive availability after appropriate restart/retention check, not by reading provider or CoS secret data.

Each run's evidence record: fixture name, manifest hash, exact original UTF-16/UTF-8/SHA-256, selected sanitized slot, native model/effort, transport, local session ID, input/attachment ID, conversation IDs, exact receipt/grant checks, call/request IDs, result/final evidence, sentinel count, retrieval hash, multi-turn/retention status, observed failures and reason. Leave unknown/provider limits null. Native results remain unfilled until observed.

## 4. Independent review and protected-queue verification

Current holder may review GF source, tests, hashes and packaging only. Antigravity is a separate reviewer; no parallel editing or automatic delegation while CoS holds the baton. Review the changed GF file inventory and hashes, exact authority boundaries, no-silent-downgrade tests, source/fixture distinction, new installer identity, and outstanding installation/native checklist. Prior Antigravity checkpoint is historical, not sign-off on current R2.

The authorized independent custodian must compare an existing trusted before-snapshot with a fresh after-snapshot for the following nine historical queue IDs: `b6215733`, `1dc3d48d`, `213d19ac`, `1f215bcf`, `1db16f46`, `e551c4d5`, `c31fc3de`, `60824731`, `87b36d64`. Preserve `51016b3c` late delivery separately. Use the same exact byte representation for each before/after digest; report per-ID equality, timestamps, snapshot provenance and reviewer identity, without exposing raw queue payloads, cookies, secrets, tokens or CoS data to this GF agent. If baseline or permission is missing, mark BLOCKED, not PASS. Do not open/revive/modify protected workers or queues; do not touch CoS production or Then Cài/Kokedama.

## 5. Acceptance decision

Code/build/fixture evidence, UI renderer proof, unpacked smoke, installed proof, connected extension proof, actual native proof and independent sign-off are distinct stages. Gate 1 remains PENDING until all required installed/native Pro evidence, independent 9/9 preservation evidence and final Antigravity review are present. No need to purchase Student or Ultra to proceed with Pro.
