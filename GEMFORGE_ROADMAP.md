# GemForge (`GF`) — Lộ trình Kỹ thuật 5 Giai đoạn (Master Roadmap)

Tài liệu này mô tả kiến trúc và 5 giai đoạn hoàn thiện của **GemForge** (phiên bản hiện hành: **1.0.2 Unified**, extension stamp `2ffe281eda74`, bridge protocol `15`).

---

## Tổng quan Kiến trúc

- **Định danh & Cách ly Cục bộ:**
  - App: `GemForge` (`com.gemforge.app`), `%LOCALAPPDATA%\Programs\GemForge\GemForge.exe`
  - AppData / `userData`: `%APPDATA%\gemforge`
  - Loopback Bridge Ports: **`28765–28769`** (fallback **`29765–29769`**, **`39765–39769`**)
  - Connector Brand trong ChatGPT: **`GemForge`** → `GemForge Core`, `GemForge Desktop`, `GemForge Plugins` (hỗ trợ hậu tố đa máy `(GT)`, `(Laptop)` qua `connectorSuffix`).
- **Điều phối chính (Prime Orchestrator):**
  - Gemini Web (`Neon` / `Hydrogen` / `Carbon` / model động như `Oxygen`) điều phối qua Local DOM-to-MCP Bridge (`28765`) với đầy đủ tool (`Core`, `Desktop`, `Plugins`, `agents.spawn`).
- **Hybrid Sub-agent Swarm:**
  - Song song gọi **Worker GPT** (`GPT-6.2 Sol` Instant/medium/high/xhigh qua Connector `GemForge Core`) và **Worker Gemini** (`gemini-flagship` / `gemini-fast`) chạy ngầm trong các tab được quản lý.
- **Unified Context & Memory Engine (opt-in `ui.unifiedContextEngine`):**
  - Chia sẻ `ConversationReadLedger` (kiểm chứng SHA-256 freshness + receipt/compact diff), Adaptive Context Compiler, Project Intelligence M9c, `selectContextFastPath` và scoped Project/Session Memory cho cả Gemini và ChatGPT Prime/Worker.
- **Đa máy tính & Chống lỗi thời Model:**
  - Đóng gói bộ cài Windows NSIS `GemForge-Setup-x64.exe` (phân phối thủ công `GemForge-Setup-1.0.2.exe`).
  - Quét danh sách model động từ `gemini.google.com` ra `state/gemini-models.json` để xử lý mượt mà khi nhà cung cấp đổi tên model.

---

## Các giai đoạn phát triển (1.0.2 Unified)

1. **Phase 1 — Định danh, Cách ly Cổng/Dữ liệu & Multi-Account Chrome Profiles:** Hoàn tất `com.gemforge.app`, `%APPDATA%\gemforge`, cổng `28765–28769`, connector `GemForge *`, icon riêng, và kho ghép nối nhiều tài khoản Google vĩnh viễn (`geminiOwner:<slotId>`). Các profile dành riêng (`Profile 3` / `Profile 7`) tiếp tục được bộ lọc profile loại trừ mặc định.
2. **Phase 2 — Quét Model Động & Cross-Account Quota Failover:** Hoàn tất `state/gemini-models.json`, parser nhãn đa ngôn ngữ (Việt/Anh, không `picker_drift` giả), và bàn giao xuyên tài khoản từ lịch sử cục bộ `%APPDATA%\gemforge\sessions\`.
3. **Phase 3 — Gemini Prime Orchestrator (Full MCP qua Local DOM Bridge):** Hoàn tất phân tách quyền Prime vs Worker, ràng buộc `documentId` + `navigationEpoch`, tương quan lượt và idempotency ledger (`state/mcp-bridge-calls.json`).
4. **Phase 4 — Hybrid Swarm (GPT + Gemini Workers) & Durable Delivery:** Hoàn tất điều phối song song Worker GPT/Gemini, bảo vệ barrier lịch sử `result_ready`, sửa ownership/attribution của `agents.finish`, và khôi phục giao nhận an toàn sau reconnect/F5/restart.
5. **Phase 5 — Unified Context Engine, Smart Model Routing & Packaging Multi-PC:** Hoàn tất `ui.unifiedContextEngine`, `ui.smartModelRouting` (mặc định OFF, nhận diện nhu cầu MCP thực tế), tách bạch UI Context vs Quota, tài liệu triển khai đa PC, và đóng gói Windows x64 NSIS (`GemForge 1.0.2 Unified`).
