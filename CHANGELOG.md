# Changelog

All notable changes to **GemForge** are documented here.

The app and the browser extension in `extension/` are versioned together. **Reload the
extension after updating the app**. If their bridge protocols are incompatible,
the app refuses the extension and asks you to reload the matching copy.

## [1.0.2] — Unified Context & Memory Engine, durable worker recovery & picker reliability

- **Unified Context & Memory Engine (opt-in `ui.unifiedContextEngine`):** Share `ConversationReadLedger` (SHA-256 freshness validation, unchanged receipts, compact diffs), Adaptive Context Compiler, Project Intelligence M9c, `selectContextFastPath`, and scoped Project/Session Memory across Gemini and ChatGPT Prime/Worker roles. Turn-1 conversation correlation enables repeated-read deduplication once ownership is verified.
- **Smart Model Routing (opt-in `ui.smartModelRouting`, default OFF):** Recommend models based on actual MCP/tool requirements without silently changing models, downgrading reasoning, or resending prompts.
- **Context vs Quota UI separation:** Distinguish local Context estimates from provider-reported account quota in the composer meter UI (`context-meter.ts`).
- **Durable worker delivery & ownership safety:** Preserve renderer protection during durable worker waits, protect historical `result_ready` barriers from accidental cancellation (`user_interjection`, `stop`, `compact_handoff`), fix `agents.finish` ownership/attribution, recover ready delivery work after reconnect/visibility changes, and preserve full-transcript reproof safety checks without replaying unknown deliveries.
- **Model picker & Gemini lifecycle fixes:** Strictly distinguish GPT-6.2 Sol (`Instant`, `medium`, `high`, `xhigh`), normalize Vietnamese/English Gemini picker labels (eliminating false `picker_drift` such as `HydrogenCao`), and verify Gemini `turn_end` tool-continuation transitions so each user turn shows one clean Final without leaking internal MCP payloads.
- App and companion version `1.0.2` (build stamp `2ffe281eda74`); bridge protocol `15` unchanged. Use the existing stable extension folder (`%APPDATA%\gemforge\extension`).

## [1.0.1] — Bridge recovery, Gemini timeline and chat links

- Bound command-failure diagnostics before persistence and recover eligible older overlong diagnostics without relaxing receipt identity or Stop authority.
- Wake the correct Gemini Prime for settled worker results; require confirmed delivery before rearming the turn and report an unconfirmed ACK without replaying the result.
- Suppress proven Gemini reload echoes and duplicate result observations in the timeline, preserving authored user text and existing history.
- Copy conversation links using the recorded provider (Gemini or ChatGPT).
- Keep bridge protocol 15. For updates, use the existing stable extension folder opened from Settings, not a new version-specific unpacked folder. Reload the companion when idle; pairing may be required if its identity changed.

## [1.0.0] — Initial GemForge release

- Gemini and ChatGPT orchestration with local MCP tools and optional Dual-Brain review.
- Gemini Timeline preserves structured Markdown, including code and nested lists.
- Gemini opening prompts omit redundant tool descriptions and instructions while retaining tool identities and required parameters.
- Completed Gemini responses publish the final text promptly and use a shorter settle window only with native completion proof; ambiguous responses retain the existing safety checks.
- The app and companion share version 1.0.0, with bridge protocol 15. Reload the matching companion when installing this version.
