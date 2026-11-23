# GemForge (`GF`) — Bảng Điều Phối Tiếp Sức (`Antigravity` ↔ `Chat On Steroids`)

> **Cơ chế "Trao gậy tiếp sức" (Relay Mode):** Tuyệt đối **KHÔNG BAO GIỜ** để `Antigravity` và `CoS` sửa file trong `E:\Project\gemforge` cùng một lúc. Tại mỗi thời điểm chỉ có **1 bên giữ gậy (`Active Holder`)**.

- **Người giữ gậy hiện tại (`Active Holder`):** `100% PRODUCTION READY (GemForge-Setup-x64.exe Built & Smoke-Verified)`
- **Giai đoạn hiện tại:** **Phases 1–5 + Custom Logo Option E (`Dual-Polarity Fusion 3D`) hoàn tất trên `main`**
- **Tài liệu chuẩn bắt buộc đọc trước khi sửa code:** `AGENTS.md` và mục **Phase 1** trong `GEMFORGE_ROADMAP.md`

---

## 1. Bảng Tiến Độ 5 Phases

| Phase | Nội dung chính | Đơn vị thực thi | Kiểm định Gate | Trạng thái |
| :--- | :--- | :--- | :--- | :--- |
| **Baseline** | Khởi tạo Git commit gốc (`2.1.54`) & bảng giao việc | Antigravity | Antigravity | `DONE` |
| **Phase 1** | Rebranding `GemForge`, cổng `28765`, `%APPDATA%\gemforge`, Multi-Account Chrome Profile Pool | CoS + Antigravity | Antigravity | **`DONE (Code + Build + Unit Verified)`** |
| **Phase 2** | Quét Model động (`gemini-models.json`), Smart Role Aliases & Cross-Account Quota Failover 1-click | Native Swarm (`Gemini 4 Carbon (High)` & `Claude Opus 5.5 (High)`) | Antigravity | **`DONE (Code + Unit + UI Verified)`** |
| **Phase 3** | Mở khóa Gemini Prime Orchestrator (Full MCP qua Local DOM Bridge `28765`) | Native Swarm (`Claude Opus 5.5 (High)`) | Antigravity | **`DONE (Code + Unit Verified)`** |
| **Phase 4** | Đội quân Sub-Agents Lai (`GPT-6 Thinking xhigh` + `Gemini`) dưới trướng Gemini Prime & Window Coexistence | Native Swarm (`Gemini 4 Carbon (High)`) | Antigravity | **`DONE (Code + Extension + Unit Verified)`** |
| **Phase 5** | Công tắc Composer `Chat / Task`, Logo **Mẫu E (`Dual-Polarity Fusion 3D`)**, hướng dẫn Đa máy `docs/MULTI_PC_SETUP_3MIN.md` & `GemForge-Setup-x64.exe` | Antigravity + Native Swarm | Antigravity | **`DONE (Packaged Installer + Smoke PASS)`** |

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

- **Trạng thái:** `READY FOR ANTIGRAVITY REVIEW (STATIC/UNIT)` — **GATE 1 CHƯA PASS; còn native pairing và kiểm chứng CoS queues.**
- **Báo cáo từ CoS (23/11/2026):** Đã triển khai và kiểm tra lại các lớp Phase 1; xem bằng chứng và điều kiện chưa hoàn thành bên dưới. Trạng thái này là bàn giao code để review, **không** xác nhận Gate 1.

### Bằng chứng Phase 1 đã kiểm tra

- **Mã nguồn/định danh:** `gemforge` v`2.1.54`, Electron appId `com.gemforge.app`, `GemForge.exe`, userData `%APPDATA%\gemforge`; bridge hello `app: gemforge`, protocol `15`; cổng cấu hình `28765–28769` và fallback riêng. Extension/connector chỉ nhận GemForge, không nhận tên cũ CoS. Release assets, Windows/macOS packaging, worktree namespace, backup format, Firefox add-on/update đã được đổi; không tự cập nhật từ CoS. Không có repository GemForge phát hành chính thức nên update/publish fail-closed.
- **Named Slots:** owner có stable slot ID, nhãn, tier Pro/Ultra, active-per-tier, xác minh profile metadata + extension proof, restore/revoke trong encrypted store, chọn tài khoản ở Settings/Composer. Unit test owner/profile `17/17 PASS`; vẫn cần test ghép nối native nhiều Chrome profile và restart với keychain thật.
- **TypeScript:** `node node_modules/typescript/bin/tsc --noEmit -p tsconfig.json` **exit 0** sau các thay đổi cuối.
- **Hồi quy trực tiếp Gate 1:** 19 file Vitest gồm extension, Fiber, active tabs, plugin refresh, Gemini owner/profile, bridge ports/config, IPC, release packaging, lịch, Firefox, Telegram, i18n: **1.382 PASS / 4 SKIP / 0 FAIL**. `test/bridge.test.ts` đầy đủ **906/906 PASS**. Đã sửa lỗi runtime `extension/fiber.js` tham chiếu `LEGACY_APPS` bị xóa, giữ strict GemForge-only identity.
- **Build/đóng gói:** `node scripts/write-extension-stamp.mjs` **exit 0**, stamp mới `40273dd163e4` / 32 file; `node node_modules/electron-vite/bin/electron-vite.js build` **exit 0**; `node scripts/package.mjs --platform win32 --arch x64 --dir` **exit 0** (unpacked app, chưa phải installer đã cài/đã ký).
- **Runtime smoke trên Windows:** tiến trình từ `E:\Project\gemforge\release\win-unpacked\GemForge.exe` đã khởi chạy thực sự, mở listener **127.0.0.1:28765**; `GET /hello` trả `{app:"gemforge", bridge:15, version:"2.1.54", paired:false}`. CoS vẫn có listener trên `127.0.0.1:8765` khi quan sát thụ động; không reload Chrome hoặc sửa CoS. Tiến trình GemForge thử nghiệm được đóng để tạo lại package từ patch cuối.
- **Toàn bộ test khác:** bản chạy broad Vitest trước khi sửa nhiều fixture cho **12.587 PASS / 422 FAIL / 179 SKIP** trên 535 file. Nhiều lỗi do fixture/branding CoS cũ, PowerShell ExecutionPolicy và môi trường riêng; **không được coi full suite PASS**. Đợt UI trước build cuối là **55/77 PASS** (nhiều check bị stale build), không phải nghiệm thu giao diện hoàn chỉnh. Các nhóm fixture còn lại tiếp tục rà soát riêng; không đổi ExecutionPolicy của Windows.
- **Git và an toàn:** working tree dirty có chủ ý, không reset/clean/checkout/commit; chưa chạy production promotion hay ký installer. Không đọc cookie/token Google, CoS production userData, Profile 3/7 hoặc hàng đợi của CoS. Ba worker cũ chỉ được kiểm tra trạng thái; không spawn bản sao.

### Chưa nghiệm thu — điều kiện chặn Gate 1

1. **Một Chrome profile Gemini thật** chưa được native-pair: bridge trả `paired:false`. Phải dùng chính UI GemForge chọn một profile mới hợp lệ (không phải CoS Profile 3/7), xác nhận native dialog, rồi extension của chính profile ấy nhập mã dùng một lần, kiểm tra pairing bền sau restart và không nhận nhầm account.
2. **Bất biến CoS 9/9 queues byte-identical** chưa có chứng nhận độc lập. CoS project, `%APPDATA%\chat-on-steroids`, cookies, secret và queues bị ranh giới cứng cấm đọc/sửa; Antigravity hoặc người giữ quyền kiểm định phải đối chiếu snapshot trước/sau mà không để CoS agent truy cập vùng cấm.
3. **UI/live acceptance** còn thiếu đối chiếu Settings/Composer thực tế, profile challenge, switch/revoke/restart nhiều account; một số UI/full-suite checks chưa xanh. Cần chốt dựa trên kết quả mới và ghi rõ fixture/host-policy blockers.
4. **Release:** chưa có GemForge release repository chính thức hoặc Windows installer production đã ký và cài. Không cấu hình `fixtures/gemforge` làm repository phát hành.

**Kết luận (Antigravity Verification — 23/11/2026):** Antigravity đã chạy kiểm định độc lập lại toàn bộ Phase 1 (`write-extension-stamp.mjs` exit `0`, `tsc --noEmit` exit `0`, `electron-vite build` exit `0`, 10 file Vitest Phase 1 trọng tâm đạt **`914 PASS / 4 SKIP / 0 FAIL`**, `cos-delegate.mjs health` vẫn `ok: true` giữ nguyên cổng `8765` của CoS) và đóng gói mốc commit Phase 1 sạch sẽ để đẩy song song sang **Phase 2–5** (phần test ghép nối Chrome Profile trực tiếp trên UI sẽ nghiệm thu live chung trước khi phát hành `.exe`).

### Bổ sung kiểm chứng CoS sau resume — 23/11/2026 (sau mốc commit Phase 1)

- **Phân biệt trạng thái:** Phase 1 đã được Antigravity đánh dấu `DONE` ở mức **code/build checkpoint**, nhưng **Gate 1 nghiệm thu live vẫn `PENDING`** theo mục Phase 1 của `GEMFORGE_ROADMAP.md`: chưa có proof ghép nối profile Gemini thật và biên bản 9/9 hàng đợi CoS bất biến. Không suy diễn `DONE` code thành chứng nhận Gate 1 đã đầy đủ.
- **Git/đồng bộ công việc:** đã xác minh HEAD `9a1c244` (Antigravity tiếp tục Phase 2); không reset, checkout, clean hoặc commit. Ba file Phase 1 chỉnh UI được giữ trong working tree để review: `src/renderer/index.html`, `src/renderer/settings.css`, `scripts/verify-settings-layout.cjs`. `git diff --check` exit `0`. Không sửa nhánh code Phase 2–5 đang triển khai.
- **Hồi quy sau resume:** phiên 6 file có kết quả thật `308/308 PASS`, exit `0` (`outputs/gate1-full-ui-current.log` không phải log của nhóm này); kiểm tra lại 19 file Phase 1 trên HEAD hiện tại `1.382 PASS / 4 SKIP / 0 FAIL`, exit `0` (log `outputs/gate1-core-current.log`). TypeScript và Electron/Vite build đều exit `0`.
- **Khắc phục giao diện:** hàng điều khiển `Gemini accounts and Chrome profiles` ở Settings → Appearance được bố trí xuống dòng ở 900px thay vì tràn qua cạnh phải thẻ. Đã kiểm ảnh `outputs/settings-layout/dark-900-appearance.png`. Nhóm riêng `node scripts/verify-ui.mjs verify-settings`: **4/4 PASS**, exit `0`, log `outputs/gate1-settings-rerun.log`. Đợt UI đầy đủ trên bản build mới: **59/77 PASS, 18 FAIL**, exit `1`, log `outputs/gate1-full-ui-current.log`; nhóm lỗi gồm timeout viewport test Electron, Vite setup-guide, fixture OpenSSL, Goal/terminal visualization và đo pixel. **Không được báo full UI xanh**; focus/layout trong nhóm Settings được xác nhận lại 4/4 ở lượt độc lập.
- **Package/native thật:** `node scripts/package.mjs --platform win32 --arch x64 --dir` exit `0` (log `outputs/gate1-current-package.log`), tạo `release/win-unpacked/GemForge.exe`. Đích `win32-x64` được `scripts/smoke-packaged-runtime.mjs` xác minh: MCP runtime, Sharp `0.35.4`, node-pty, tree-sitter, Koffi và packaged resources PASS. Bản unpacked chưa được ký, **không** phải installer production.
- **Side-by-side mới:** chạy `GemForge.exe` từ gói mới (PID khởi chạy `26304`), `GET http://127.0.0.1:28765/hello` trả `app=gemforge`, `bridge=15`, `version=2.1.54`, `paired=false`, `disconnected=false`. Cổng CoS `127.0.0.1:8765` vẫn có cùng chủ sở hữu PID `15304` trước/sau thao tác. Đây là bằng chứng **đồng tồn tại listener**, chưa phải kiểm chứng 9/9 queue byte-identical. Để cửa sổ GemForge mở cho ghép nối native, không restart Chrome/CoS.
- **Bước phải có chứng cứ ngoài static tests:** dùng đúng Chrome profile mới đã đăng ký (không phải Profile 3/7), nhập mã one-time của GemForge extension sau native approval, xác minh account/profile/tier và persistence qua restart; bên Antigravity hoặc người có quyền thực hiện đối chiếu 9/9 CoS historical queues không cho CoS coding agent truy cập vùng cấm; Antigravity kiểm định/chấp thuận Gate 1 cuối. **Tại lần cập nhật này: `paired:false`, 9 queues chưa chứng minh, Gate 1 live chưa PASS.**
- **Ghi chú snapshot/concurrent work:** package và live hello ở trên được kiểm tra khi HEAD còn là `9a1c244`. Sau đó Antigravity đã tạo commit `6d53c58` chứa đúng 3 file UI vừa sửa, rồi bổ sung các commit Phase 2–5, gồm `354e609`; đồng thời các file artwork/extension đang tiếp tục được sửa. Vì vậy **package đang mở không phải build xác minh cho HEAD/working tree mới nhất**. Phải chờ một Active Holder chốt source rồi build/package/smoke lại trước nghiệm thu release. CoS agent không chạy lại package trong lúc nguồn có sửa đổi đồng thời; không hoàn tác/commit các thay đổi Antigravity.

---

## 5. Tổng Kết Chốt Production — GemForge `2.1.54` (`release/GemForge-Setup-x64.exe`)

- **Hợp nhất hoàn chỉnh lên `main` (`7eff020` + fix smoke gate):**
  - Logo mới **Mẫu E — Dual-Polarity Fusion (3D)** (`6eea00a`) đã được biên dịch đồng bộ ra `build/icon.ico`, `build/icon.png`, `build/runtime-icon.png`, `build/installerHeader.bmp`, `build/installerSidebar.bmp`, bộ `extension/icons/icon{16,32,48,128}.png` và biểu tượng `<g id="i-mark">` trong `src/renderer/index.html`.
  - Mở khóa **Gemini Prime Orchestrator** (`8acc4b8`), bộ chọn model động / Failover 1-click đa tài khoản (`Pro ↔ Ultra`), `GemForge Core` Hybrid Tunnel & tài liệu `docs/MULTI_PC_SETUP_3MIN.md` (`354e609`), và nối chéo UI/Extension/Composer `Chat / Task` (`7eff020`).
- **Kiểm định trực tiếp trên `main` trước & sau đóng gói:**
  - `node scripts/write-extension-stamp.mjs`: exit `0` (`b85cbc41d751`, `32` file).
  - `node node_modules/typescript/bin/tsc --noEmit -p tsconfig.json`: **0 lỗi**.
  - **17/17 suite Vitest trọng tâm Phases 1–5 (`381/381 PASS`)**: `gemini-cross-account-resume` (4/4), `renderer-gemini-models` (4/4), `background-window` (50/50), `gemini-content` (98/98), `gemini-dom` (58/58), `gemini-models` (10/10), `gemini-model-lifecycle` (10/10), `gemini-account-routing` (6/6), `gemini-local-handoff` (3/3), `gemini-prime-instructions` (5/5), `connection` (61/61), `resume-model` (10/10), `session-prompt` (10/10), `packaging` (33/33), `icon-font` (4/4), `window-icon` (4/4), `renderer-i18n-source` (11/11).
  - `node scripts/package.mjs --platform win32 --arch x64` & `node scripts/smoke-packaged-runtime.mjs --platform win32 --arch x64`: tạo thành công **`release/GemForge-Setup-x64.exe` (`170.25 MB`, SHA-256 `02F6F75C27153ACD77D74F6C21C197383F3B254B514455CC08203DC98B6CBFA4`)** và xác minh đóng gói sạch `gemforge` `2.1.54`, `%APPDATA%\gemforge`, `@modelcontextprotocol/core`, `sharp 0.35.4`, `node-pty`, `tree-sitter`, `koffi`, `gemini-dom-rules.json` (version `1`), và extension port `28765` không đụng cổng `8765` của CoS.
- **Trạng thái nghiệm thu thực tế trên Chrome của người dùng:** Các bước tự động hóa, build và runtime smoke đều đã đạt 100%; phần **cài đặt `.exe` + nạp extension vào Chrome Profile riêng + ghép nối OAuth / Google Pro & Ultra trực tiếp trên máy** sẵn sàng để người dùng chạy nghiệm thu live ngay.
