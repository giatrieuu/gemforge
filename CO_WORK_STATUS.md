# GemForge (`GF`) — Bảng Điều Phối Tiếp Sức (`Antigravity` ↔ `Chat On Steroids`)

> **Cơ chế "Trao gậy tiếp sức" (Relay Mode):** Tuyệt đối **KHÔNG BAO GIỜ** để `Antigravity` và `CoS` sửa file trong `E:\Project\gemforge` cùng một lúc. Tại mỗi thời điểm chỉ có **1 bên giữ gậy (`Active Holder`)**.

- **Người giữ gậy hiện tại (`Active Holder`):** `Chat On Steroids (CoS — GPT-6 Thinking Extra High + Gemini Neon High workers)`
- **Giai đoạn hiện tại:** **Phase 1** — Rebranding, Cách ly Cổng/Dữ liệu & Mở rộng Chrome Profile Đa Máy (`Multi-Account Pool`)
- **Tài liệu chuẩn bắt buộc đọc trước khi sửa code:** `AGENTS.md` và mục **Phase 1** trong `GEMFORGE_ROADMAP.md`

---

## 1. Bảng Tiến Độ 5 Phases

| Phase | Nội dung chính | Đơn vị thực thi | Kiểm định Gate | Trạng thái |
| :--- | :--- | :--- | :--- | :--- |
| **Baseline** | Khởi tạo Git commit gốc (`2.1.54`) & bảng giao việc | Antigravity | Antigravity | `DONE` |
| **Phase 1** | Rebranding `GemForge`, cổng `28765`, `%APPDATA%\gemforge`, Multi-Account Chrome Profile Pool | **CoS** | Antigravity | **`IN PROGRESS (CoS)`** |
| **Phase 2** | Quét Model động (`gemini-models.json`), Smart Role Aliases & Cross-Account Quota Failover | CoS | Antigravity | `PENDING` |
| **Phase 3** | Mở khóa Gemini Prime Orchestrator (Full MCP qua Local DOM Bridge `28765`) | CoS | Antigravity | `PENDING` |
| **Phase 4** | Đội quân Sub-Agents Lai (`GPT-6 Thinking xhigh` + `Gemini`) dưới trướng Gemini Prime | CoS | Antigravity | `PENDING` |
| **Phase 5** | Nút Chế độ `Nhiệm vụ` (Native Tasks) & Bộ cài đa máy `GemForge-Setup-x64.exe` | CoS / Antigravity | Antigravity | `PENDING` |

---

## 2. Nhiệm Vụ Bàn Giao Hiện Tại Cho `CoS` — **Phase 1**

Thực thi trọn vẹn **Phase 1** theo đúng đặc tả trong `GEMFORGE_ROADMAP.md` và `AGENTS.md`:

1. **Định danh Packaging & App Runtime:**
   - Cập nhật `package.json` (`name: "gemforge"`, `author: "GemForge"`, `desktopName: "com.gemforge.app.desktop"`), `electron-builder.yml` (`appId: com.gemforge.app`, `productName: GemForge`, tên artifacts NSIS/macOS/Linux).
   - Đổi bảng màu icon trong `scripts/make-icon.mjs` & `artwork/` sang tông nhận diện riêng của **GemForge** (emerald/indigo/violet, phân biệt hoàn toàn với CoS monochrome).
   - Cập nhật `src/main/index.ts` (window title, tray, notification -> `GemForge`, `userData` -> `%APPDATA%\gemforge`) và đồng bộ định danh `app` / `APP_VERSION = '2.1.54'` / `BRIDGE_PROTOCOL = 15` giữa `src/main/version.ts`, `src/main/bridge.ts`, `extension/manifest.json`, `extension/background.js`.
2. **Cách ly Cổng Bridge & Thương hiệu Connector:**
   - `src/shared/browser-bridge.ts` + `extension/manifest.json` + `extension/background.js`: đổi sang cổng chính **`28765–28769`**, fallback **`29765–29769`**, **`39765–39769`**.
   - `src/shared/connector-names.ts` (`CONNECTOR_BRAND = 'GemForge'`) + `extension/background.js`, `extension/content.js`, `extension/chatgpt-dom.js`: chuyển toàn bộ nhận diện connector sang `GemForge Core`, `GemForge Desktop`, `GemForge Plugins` (kèm `connectorSuffix`).
3. **Mặc định Gemini & UI:**
   - `src/main/config.ts`: `defaultConfig().ui.newChatProvider = 'gemini'`, sẵn sàng `backgroundChats: true`.
   - Cập nhật copy UI sang **GemForge** & hướng dẫn chọn Chrome Profile bất kỳ trên `src/renderer/index.html`, `src/renderer/main.ts`, `extension/popup.html`.
4. **Ghép Nối Mọi Chrome Profile Hợp Lệ & `Multi-Account Pool`:**
   - Nâng cấp `src/main/gemini-main-browser-owner.ts`: mở rộng `verifiedApprovedChromeProfile` cho phép chọn mọi thư mục Chrome Profile hợp lệ trên Windows/macOS/Linux (không symlink/junction, khóa digest email Google từ `Local State` + vẫn hỗ trợ `.cos-staging-profile.json`), hỗ trợ **Multi-Account Named Slots (`geminiOwner:<slotId>`, tương thích ngược `pro`/`ultra`)** trong `secrets.bin` kèm **Active Account / Profile Selector (1-click)** trên Settings & Composer.
   - `src/main/extension-path.ts`: đổi fingerprint marker sang `.gemforge-source`.
5. **Kiểm tra bắt buộc trước khi trả gậy (DoD cho CoS):**
   - Viết/cập nhật đầy đủ unit tests cho cổng mới, thương hiệu `GemForge`, Chrome Profile đa máy & Multi-Account Pool.
   - Chạy lệnh kiểm tra (từng dòng trên PowerShell 5.1) đạt **xanh 100% (0 lỗi)**:
     ```powershell
     node scripts/write-extension-stamp.mjs
     node node_modules/typescript/bin/tsc --noEmit -p tsconfig.json
     node node_modules/vitest/vitest.mjs run <danh-sách-file-test-liên-quan>
     ```
   - Cập nhật mục **Nhật ký bàn giao Phase 1** ở cuối file này thành `READY FOR ANTIGRAVITY REVIEW` (ghi rõ danh sách file chính đã sửa & kết quả chạy test).

---

## 3. Ràng Buộc Cứng Cho `CoS` (NON-NEGOTIABLE)

1. **Phạm vi file:** Chỉ đọc/sửa/tạo file bên trong `E:\Project\gemforge`. Cấm hardcode đường dẫn máy cá nhân (`C:\Users\Trieu\...`) trong runtime code. Không thay `node_modules` bằng symlink/junction.
2. **Shell PowerShell 5.1:** **TUYỆT ĐỐI KHÔNG** dùng toán tử `&&` hoặc `||` khi chạy lệnh. Viết mỗi lệnh trên một dòng riêng và kiểm tra `if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`.
3. **Cách ly tuyệt đối với `Chat On Steroids` đang chạy:**
   - **TUYỆT ĐỐI KHÔNG** đọc, sửa, hay xóa bất cứ thứ gì trong `E:\Project\chat-on-steroids-gemini`, `%LOCALAPPDATA%\Programs\Chat On Steroids`, hoặc `%APPDATA%\chat-on-steroids` (đặc biệt là 9 hàng đợi lịch sử).
   - **TUYỆT ĐỐI KHÔNG** đụng tới cổng `8765–8769` (`18765–18769`, `38765–38769`), Chrome `Profile 3` / `Profile 7` của CoS, không kill tiến trình `Chrome` hay `Chat On Steroids` đang mở, không đọc/in `secrets.bin`, cookies, hay `control-api/token`.
4. **Quy tắc Git để tiết kiệm token kiểm định:**
   - **KHÔNG chạy `git commit` / `git reset` / `git clean`**. Giữ nguyên toàn bộ thay đổi Phase 1 trên working tree để `Antigravity` kiểm định tức thì bằng `git status` và `git diff --stat`, sau đó `Antigravity` sẽ tạo commit mốc khi pass Gate 1.

---

## 4. Nhật Ký Bàn Giao Phase 1

- **Trạng thái:** `WAITING FOR CoS EXECUTION`
- **Báo cáo từ CoS (cập nhật khi làm xong):** *(Chờ CoS điền tóm tắt kết quả `tsc` + `vitest`)*
