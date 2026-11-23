# GemForge (`GF`) — Lộ trình Kỹ thuật 5 Giai đoạn (Master Roadmap)

Tài liệu này là bản đặc tả chi tiết từng file và tiêu chí nghiệm thu cho dự án **GemForge** tại `E:\Project\gemforge` (kế thừa nền tảng đã kiểm chứng `2.1.54` + `v9` GPT + `gemini-bg-v3` + `gemini-perm-v1`, tách biệt hoàn toàn khỏi `Chat On Steroids`).

> **Nguyên tắc vàng:** Làm tuần tự từng giai đoạn **Phase 1 → Phase 2 → Phase 3 → Phase 4 → Phase 5**. Mỗi phase phải pass trọn vẹn Typecheck + Unit Tests + Nghiệm thu thực tế (Gate) trước khi sang phase tiếp theo.

---

## Tổng quan Kiến trúc Đích

- **Định danh & Cách ly tuyệt đối khỏi CoS:**
  - App: `GemForge` (`com.gemforge.app`), `%LOCALAPPDATA%\Programs\GemForge\GemForge.exe`
  - AppData / `userData`: `%APPDATA%\gemforge`
  - Loopback Bridge Ports: **`28765–28769`** (fallback **`29765–29769`**, **`39765–39769`**)
  - Connector Brand trong ChatGPT: **`GemForge`** → `GemForge Core`, `GemForge Desktop`, `GemForge Plugins` (hỗ trợ hậu tố đa máy `(GT)`, `(Laptop)` qua `connectorSuffix`).
- **Ngôi vương đảo ngược:**
  - **Prime Orchestrator:** Gemini Web (`Neon` / `Hydrogen` / `Carbon` / model động như `Oxygen`) điều phối qua Local DOM-to-MCP Bridge (`28765`) với đầy đủ tool (`Core`, `Desktop`, `Plugins`, `agents.spawn`).
  - **Hybrid Sub-agent Swarm:** Song song gọi **Worker GPT** (`gpt-6-thinking / xhigh` qua Connector `GemForge Core`) và **Worker Gemini** (`gemini-flagship` / `gemini-fast`) chạy ngầm 100% hands-free.
- **Đa máy tính & Chống lỗi thời Model:**
  - Xuất ra 1 bộ cài `release/GemForge-Setup-x64.exe` cài lên mọi máy Windows trong 3 phút.
  - Tự động quét danh sách model từ trang `gemini.google.com` ra file `state/gemini-models.json` ngoài ổ cứng (xử lý trơn tru khi Google đổi `Neon` → `Oxygen`).

---

## Phase 1 — Rebranding, Cách ly Cổng/Dữ liệu & Mở rộng Chrome Profile Đa Máy

### Mục tiêu
Biến bản sao `E:\Project\gemforge` thành ứng dụng **GemForge** độc lập, có icon riêng, cổng `28765` riêng, `%APPDATA%\gemforge` riêng, chạy song song cùng lúc với `Chat On Steroids (8765)` không xung đột, và cho phép chọn **bất kỳ thư mục Chrome Profile hợp lệ nào** (trên mọi máy Windows/macOS/Linux, không còn khóa cứng `Profile 7`).

### Danh sách File cần chỉnh sửa
1. **Định danh Packaging & App Runtime:**
   - [`package.json`](file:///E:/Project/gemforge/package.json): đổi `name: "gemforge"`, `author: "GemForge"`, `desktopName: "com.gemforge.app.desktop"`, description phù hợp với GemForge.
   - [`electron-builder.yml`](file:///E:/Project/gemforge/electron-builder.yml): đổi `appId: com.gemforge.app`, `productName: GemForge`, `nsis.shortcutName: GemForge`, `nsis.uninstallDisplayName: GemForge`, `nsis.artifactName: GemForge-Setup-${arch}.${ext}`, `mac.artifactName: GemForge-macOS-${arch}.${ext}`, `linux.executableName: gemforge`, `linux.artifactName: GemForge-Linux-${env.COS_PACKAGE_ARCH}.${ext}`.
   - [`scripts/make-icon.mjs`](file:///E:/Project/gemforge/scripts/make-icon.mjs) & [`artwork/`](file:///E:/Project/gemforge/artwork): chuyển bảng màu icon từ đen-trắng monochrome sang tông màu nhận diện riêng của **GemForge** (ví dụ nền xanh lam sâu / ngọc bích & dải ruy-băng ánh tím-lục) để phân biệt rõ 100% dưới khay hệ thống Windows & icon Chrome Extension.
   - [`src/main/index.ts`](file:///E:/Project/gemforge/src/main/index.ts): đặt title cửa sổ, tên tray, notification sang `GemForge`; đảm bảo `app.getPath('userData')` trỏ vào `%APPDATA%\gemforge`.
   - [`src/main/version.ts`](file:///E:/Project/gemforge/src/main/version.ts): giữ `APP_VERSION = '2.1.54'` & `BRIDGE_PROTOCOL = 15` đồng bộ với [`extension/manifest.json`](file:///E:/Project/gemforge/extension/manifest.json); thêm guard định danh `"app": "gemforge"` hoặc giữ tương thích nâng protocol sạch sẽ (lưu ý `extension/background.js` kiểm tra trường `app` trên `/hello` — nếu đổi `app: 'gemforge'` ở [`src/main/bridge.ts`](file:///E:/Project/gemforge/src/main/bridge.ts) thì cập nhật đồng bộ check trong [`extension/background.js`](file:///E:/Project/gemforge/extension/background.js) và unit tests liên quan!).
2. **Cách ly Cổng Bridge & Thương hiệu Connector:**
   - [`src/shared/browser-bridge.ts`](file:///E:/Project/gemforge/src/shared/browser-bridge.ts): đổi `BROWSER_BRIDGE_PORTS = [28765, 28766, 28767, 28768, 28769]`, `BROWSER_BRIDGE_FALLBACK_PORTS = [29765..29769, 39765..39769]`.
   - [`extension/manifest.json`](file:///E:/Project/gemforge/extension/manifest.json): cập nhật `host_permissions` sang `28765–28769`, `29765–29769`, `39765–39769` và tên extension hiển thị `"GemForge"`.
   - [`src/shared/connector-names.ts`](file:///E:/Project/gemforge/src/shared/connector-names.ts): đổi `CONNECTOR_BRAND = 'GemForge'`.
   - [`extension/background.js`](file:///E:/Project/gemforge/extension/background.js): cập nhật `PORTS` khớp `BROWSER_BRIDGE_AUTO_PORTS`, và cập nhật regex `cleanOwnCoreApp` / `cleanConnectorNames` nhận dạng `"GemForge Core|Desktop|Plugins"` thay vì `"Chat On Steroids ..."`.
   - [`extension/content.js`](file:///E:/Project/gemforge/extension/content.js) & [`extension/chatgpt-dom.js`](file:///E:/Project/gemforge/extension/chatgpt-dom.js): rà soát mọi chuỗi `"Chat On Steroids ..."` dùng để nhận diện connector ChatGPT sang `"GemForge ..."`.
3. **Mặc định Gemini & UI:**
   - [`src/main/config.ts`](file:///E:/Project/gemforge/src/main/config.ts): đặt `defaultConfig().ui.newChatProvider = 'gemini'`; bảo đảm chạy được ngay từ đầu với `backgroundChats: true`.
   - [`src/renderer/index.html`](file:///E:/Project/gemforge/src/renderer/index.html), [`src/renderer/main.ts`](file:///E:/Project/gemforge/src/renderer/main.ts), [`extension/popup.html`](file:///E:/Project/gemforge/extension/popup.html): cập nhật copy UI sang **GemForge** và hướng dẫn chọn Profile bất kỳ.
4. **Mở rộng Ghép nối Mọi Chrome Profile & Kho Nhiều Tài Khoản (`Multi-Account Pool`):**
   - [`src/main/gemini-main-browser-owner.ts`](file:///E:/Project/gemforge/src/main/gemini-main-browser-owner.ts):
     - Nâng cấp `verifiedApprovedChromeProfile7(candidate)` thành `verifiedApprovedChromeProfile(candidate, tier)`:
       - Trên Windows (hỗ trợ luôn macOS/Linux): kiểm tra thư mục người dùng chọn trong hộp thoại duyệt là một Chrome Profile thực (`Default`, `Profile 1..99`, ...) nằm trực tiếp trong Chrome `User Data` (`%LOCALAPPDATA%\Google\Chrome\User Data`, không symlink/junction).
       - Đọc `Local State -> profile.info_cache[<folderName>].user_name` để lấy email Google đã đăng nhập và băm vào `markerDigest` (khóa chặt ghép nối vào đúng Profile + đúng tài khoản Google đó; vẫn hỗ trợ cả hồ sơ staging có marker `.cos-staging-profile.json` nếu test).
       - Hỗ trợ **Multi-Account Named Slots (`geminiOwner:<slotId>`, tương thích ngược với `pro`/`ultra`)**: cho phép ghép nối vĩnh viễn **nhiều tài khoản Google song song cùng lúc** (ví dụ: `Acc 1 — Ultra`, `Acc 2 — Pro`, `Acc 3 — Pro Dự phòng`), mỗi slot gắn cố định với Chrome Profile + email Google riêng trong `secrets.bin` và kèm bộ chọn **Active Account / Profile Selector (1-click)** ngay trên Settings & thanh Composer!
   - [`src/main/extension-path.ts`](file:///E:/Project/gemforge/src/main/extension-path.ts): đổi fingerprint marker `.gemforge-source` và điều chỉnh logic phù hợp cho GemForge (sẽ phân tích kỹ hơn ở Phase 4 nếu tách 2 extension Gemini vs GPT).

### Tiêu chí Nghiệm thu Phase 1 (Gate 1)
- `tsc --noEmit` đạt 0 lỗi; toàn bộ test đổi cổng/thương hiệu/profile pass 100%.
- Mở `GemForge` (`npm run dev` hoặc bản build unpacked) **cùng lúc với `Chat On Steroids.exe` đang chạy**:
  - `GemForge` lắng nghe cổng `28765`, ghi dữ liệu vào `%APPDATA%\gemforge`.
  - `CoS` giữ nguyên cổng `8765`, `%APPDATA%\chat-on-steroids` và `9/9` hàng đợi không thay đổi 1 byte.
  - Ghép nối vĩnh viễn thành công một Chrome Profile mới (ví dụ `Profile 8`) mà không đụng Profile 3/7 của CoS.

---

## Phase 2 — Hệ thống Quét Model Động & Chống Lỗi Thời (`Neon -> Oxygen`)

### Mục tiêu
Loại bỏ sự phụ thuộc cứng vào 4 cái tên (`neon`, `hydrogen`, `argon`, `carbon`) trong `app.asar`. Khi Google đổi tên model (ví dụ xóa `4 Neon` → thay bằng `5 Oxygen` hoặc `Oxygen`), người dùng chỉ cần bấm **Quét lại Model (`Refresh Models`)** trong app để dùng ngay **không cần build lại app hoặc viết lại prompt**.

### Thiết kế Kiến trúc 3 Lớp
1. **Lớp 1 — Dynamic Catalog (`src/main/gemini-models.ts` + `%APPDATA%\gemforge\state\gemini-models.json`):**
   - Thiết kế tương tự [`src/main/chat-models.ts`](file:///E:/Project/gemforge/src/main/chat-models.ts) (dành cho ChatGPT):
     - Lưu danh sách model quét trực tiếp từ menu `bard-mode-menu-button` / `gem-mode-menu` trên `gemini.google.com`.
     - Mỗi entry lưu: `id` (slug ổn định hoặc `pro:<modeId>`), `modeId` (`data-mode-id` thật từ Angular DOM), `label` (vd. `4 Neon`, `5 Oxygen`, `Oxygen`), `generation` (`number | null`), `nativeName`, `supportsThinking` (`boolean`), `efforts` (`['low','medium','high']`), `accountTier` (`'pro' | 'ultra'`), `status` (`'available' | 'disabled' | 'retired'`), `observedAt`.
   - Thêm nút **Refresh Gemini Models 🔄** trên Settings & bộ chọn model ở Composer + tự động làm mới thụ động khi mở tab Gemini sạch.
2. **Lớp 2 — Parser DOM Thế hệ mới & File Override ngoài Ổ cứng:**
   - Nâng cấp [`extension/chatgpt-dom.js`](file:///E:/Project/gemforge/extension/chatgpt-dom.js):
     - Cho phép [`parseGeminiNativeModelLabel`](file:///E:/Project/gemforge/src/shared/gemini-model-lifecycle.ts#L44) và `geminiModelInventory()` đọc được **cả nhãn có số đời** (`4 Neon`, `5 Oxygen Mới`) **lẫn nhãn không có số đời** (`Oxygen`, `Gemini Pro New`), cắt sạch các hậu tố tiếng Việt/Anh (`Mới`, `New`, dòng mô tả phụ).
     - Khi chọn model (`selectModelSettings`), ưu tiên khớp chính xác `data-mode-id` đã quét được (miễn dịch hoàn toàn với đổi ngôn ngữ hiển thị Anh/Việt), sau đó mới fallback đối chiếu `generation + nativeName`.
     - Đọc cấu hình đè tùy chọn `%APPDATA%\gemforge\gemini-dom-rules.json` (gửi an toàn từ main → content qua IPC/bridge status) cho các selector nhạy cảm (`modePicker`, `modeMenu`, `thinkingTrigger`, `taskModePill`) để vá nóng DOM nếu Google đổi layout.
3. **Lớp 3 — Vai trò Thông minh (`Smart Role Aliases`) & Chuyển tiếp Tên cũ:**
   - Nâng cấp [`src/shared/gemini-account-routing.ts`](file:///E:/Project/gemforge/src/shared/gemini-account-routing.ts) & [`src/shared/gemini-model-lifecycle.ts`](file:///E:/Project/gemforge/src/shared/gemini-model-lifecycle.ts):
     - Giữ 4 ID lịch sử (`neon`, `hydrogen`, `argon`, `carbon`) để mọi session cũ không bị vỡ hiển thị.
     - Admits bất kỳ model hợp lệ nào nằm trong `gemini-models.json` đã được xác thực trên profile đã ghép nối.
     - Bổ sung alias chuẩn: **`gemini-flagship`** (mặc định cho Prime & worker suy luận sâu) và **`gemini-fast`** (worker nhanh) + tùy chọn ánh xạ kế nhiệm trong Settings (ví dụ nếu `neon` ở trạng thái `missing`, cho phép ánh xạ sang `5 Oxygen` khi người dùng cấu hình).
4. **Lớp 4 — Chuyển Đổi Tài Khoản Khi Hết Quota (`Ultra → Pro` / `Pro #1 → Pro #2` Cross-Account Failover & Local-History Resume):**
   - **Với phiên chat mới:** Cả Chrome Profile Ultra và các Chrome Profile Pro được giữ ghép nối vĩnh viễn song song. Khi tài khoản Ultra hết lượt `Carbon` hoặc hết hạn gói, người dùng chỉ cần bấm chọn sang tài khoản **Pro (`Neon — High`)** ngay trên thanh Composer (1 cú click, không cần hủy ghép nối hay nhập lại mã 16 ký tự) — mọi phiên mới lập tức chạy bên Chrome Profile Pro.
   - **Với dự án đang chạy dở dang giữa chừng (`Switch Account & Resume from Local History`):** Vì cuộc hội thoại cũ nằm trên tài khoản Google Ultra (tài khoản Google Pro không thể mở URL chat riêng tư của tài khoản Ultra, và lúc hết lượt thì Gemini Ultra cũng không thể tự trả lời để viết tóm tắt nữa), `GemForge` bổ sung luồng bàn giao từ bộ nhớ cục bộ:
     1) Đóng gói bản tóm tắt bàn giao trực tiếp từ **lịch sử đã lưu trên ổ cứng `%APPDATA%\gemforge\sessions\`** (cắt lọc user prompts, kết quả tool, plan hiện tại và lời cuối — hoặc nhờ helper GPT/Pro tóm tắt nếu được cấu hình).
     2) Mở một cuộc trò chuyện mới bên **Chrome Profile Pro (`Neon High`)** mang theo bản bàn giao đó, rồi **gắn nối vào đúng Local Session ID, cùng thư mục dự án, cùng Plan và các Sub-agents đang chạy** như một pha `Compact & Resume` xuyên tài khoản.
   - **Nhận diện chạm trần Quota (`gemini_quota_exhausted`):** Quét thông báo hết lượt trên DOM Gemini để báo rõ trong `GemForge` kèm nút 1-click **`Chuyển tiếp sang tài khoản Pro (Neon High)`** (và tùy chọn tự động chuyển tiếp khi đang bật chế độ chạy tự động `Goal / Loop`).

### Tiêu chí Nghiệm thu Phase 2 (Gate 2)
- Unit test mới cho `gemini-models.ts`, `gemini-model-lifecycle.ts`, `gemini-dom.test.ts` chứng minh: khi mock DOM đổi `4 Neon` -> `5 Oxygen` (có số đời) và `Oxygen` (không số đời), catalog cập nhật động, `selectModelSettings` chọn đúng `data-mode-id` và `High`, và alias `gemini-flagship` tự động chạy trên `Oxygen` mà không cần sửa code.
- Unit test cho Cross-Account Local-History Failover chứng minh một phiên Ultra hết lượt vẫn bàn giao trơn tru sang slot Pro dự phòng giữ nguyên Local Session ID, Project và Plan mà không cần tab Ultra tự viết handoff.
- Test thực tế trên `gemini.google.com`: bấm `Refresh Models` trong `GemForge` đọc được danh sách model đang có trên tài khoản Google của bạn và chọn thành công `Neon — High`.

---

## Phase 3 — Mở khóa Quyền "Gemini Prime Orchestrator" (Full MCP qua Local DOM Bridge)

### Mục tiêu
Giải phóng giới hạn chỉ-đọc hiện tại của Gemini (`GEMINI_BRIDGE_CORE_TOOLS = ['read', 'view_image', 'agents']` bị khóa `spawn`) dành riêng cho **phiên Gemini Prime / Top-level** trong `GemForge`, cho phép Gemini Prime đọc/sửa/tạo file, chạy lệnh terminal (`exec_command`), lập kế hoạch (`update_plan`), hỏi người dùng chạy lệnh (`ask_user_to_run`), gọi **`agents.spawn`**, dùng **Desktop** và **Plugins** (như Blender)!

### Danh sách File & Logic Cần Xây dựng
1. **Phân biệt Quyền Prime vs Worker trong [`src/main/bridge.ts`](file:///E:/Project/gemforge/src/main/bridge.ts):**
   - Hiện tại `/mcp-bridge/tools` và `/mcp-bridge/call` kiểm tra `geminiWorkerLease(...)` (yêu cầu chat phải là worker thuộc một run đang chạy).
   - Mở rộng thành `authorizeGeminiBridgeSession(...)`:
     - **Nhánh A — Gemini Worker Lease (Giữ nguyên bảo mật chặt):** Chat là worker thuộc `agents.ts` (`geminiWorkerLease`), dùng bảng quyền worker (`read`, `view_image`, `agents(message/status/finish)`, cộng tùy chọn mở quyền edit cho Gemini worker nếu người dùng bật trong Settings `multiAgent.geminiWorkerWrites`).
     - **Nhánh B — Gemini Prime / Top-level Session Lease (Mới cho GemForge):** Chat được mở/gửi từ giao diện `GemForge` (không phải worker), có gắn session + active browser document custody hợp lệ (`browserId`, `tab`, `documentId`, `navigationEpoch`), `mainGeminiRequestPermitted(req) === true`, và có `agentCommandId` / active turn lease khớp trình duyệt:
       - `/mcp-bridge/tools` trả về **đầy đủ schema các surface được bật** (`core` gồm `read`, `view_image`, `search`, `find_files`, `create`, `edit`, `move`, `delete`, `exec_command`, `write_stdin`, `update_plan`, `ask_user_to_run`, `agents` full schema gồm `spawn`; cộng `desktop` và `plugins` nếu các capability/plugin đó đang bật trong Config!).
       - `/mcp-bridge/call` dẫn qua `performMcpBridgeCall` với đầy đủ:
         1) Root sandbox & permission check (`effectiveCapabilities`, `approved roots`, `commandAllowlist`, `secretsShield`).
         2) `requestCorrelation` gắn đúng `requestId` vào phiên Gemini đang mở để timeline của `GemForge` ghi lại mọi tool call + output hệt như ChatGPT!
         3) Idempotency ledger (`state/mcp-bridge-calls.json`) chống thực thi trùng lệnh nếu DOM render lại.
2. **Tiêm Prompt Điều phối MCP & Phản hồi Lượt (`src/main/session/input.ts` + `extension/content.js`):**
   - Trên lượt đầu tiên của phiên Gemini Prime (hoặc sau Compact & Resume), gắn kèm khối hướng dẫn ngắn gọn giao thức `cos-mcp` (chỉ liệt kê các tool đang bật theo Config để tiết kiệm context của Gemini) để Gemini Prime luôn biết cách gọi `Core.*`, `Desktop.*`, `Plugins.*`, `agents.spawn` chuẩn JSON.
   - Đảm bảo `extension/content.js` giải phóng `cos-mcp` stability scan + auto-send `cos-mcp-result` cho cả phiên **Gemini Top-level / Prime** (không chỉ bó hẹp cho `worker` hay `revival`).

### Tiêu chí Nghiệm thu Phase 3 (Gate 3)
- Unit tests trong `test/bridge.test.ts` & `test/gemini-content.test.ts` chứng minh:
  - Phiên Gemini Prime gọi được `edit`, `exec_command`, `agents.spawn`, `desktop` qua `/mcp-bridge/call` khi hợp lệ; nhưng vẫn bị chặn fail-closed nếu sai `documentId` / `navigationEpoch` / tài liệu bị điều hướng / Capability tắt / lặp `callId`.
  - Phiên Gemini Worker mặc định vẫn không thể tự gọi `agents.spawn`.
- **Test thực tế trực tiếp:** Nhắn 1 prompt từ UI `GemForge` cho Gemini `Neon High` dùng `Core.read` + `Core.create` tạo 1 file thử nghiệm trong thư mục dự án tạm & dùng `Core.exec_command` kiểm tra → Gemini tự làm trọn chu trình rảnh tay trong nền và hiển thị timeline chuẩn trên `GemForge`.

---

## Phase 4 — Đội quân Sub-Agents Lai (`GPT-6 Thinking xhigh` + `Gemini`) dưới trướng Gemini Prime

### Mục tiêu
Cho phép **Gemini Prime** dùng 1 lệnh `agents.spawn` gọi cùng lúc **Sub-agent GPT (`gpt-6-thinking / xhigh`)** (qua Chrome Profile GPT với Connector `GemForge Core`) và **Sub-agent Gemini (`gemini-flagship / high`)** (mở tab ngay cạnh trong Chrome Profile Gemini), chạy song song ngầm 100%, và tự đánh thức **Gemini Prime** khi xong!

### Chi tiết Kỹ thuật
1. **Quản lý Song song Cặp Extension (`GemForge Gemini` vs `GemForge GPT`):**
   - Trong [`src/main/bridge.ts`](file:///E:/Project/gemforge/src/main/bridge.ts) & [`src/main/extension-path.ts`](file:///E:/Project/gemforge/src/main/extension-path.ts):
     - Giữ cơ chế split-extension sạch (hoặc cấp 2 thư mục rõ ràng khi bấm "Open Extension Folder" trong `GemForge Setup`: 1 cho **Chrome Profile Gemini**, 1 cho **Chrome Profile GPT** nếu cần tách stamp, hoặc 1 extension thông minh tự phân biệt theo `mainGeminiGrantPresent()` đã gắn hay chưa!).
     - Lưu ý quan trọng: Hiện tại trong CoS, `mainGeminiRequestTier(req)` chỉ trả tier trên Profile đã pair Gemini, nên Profile GPT không mang `x-extension-gemini-proof` sẽ tự nhận `chatgpt` placement (`/status` / `/activity`), trong khi Profile Gemini mang `x-extension-gemini-proof` sẽ nhận `gemini` placement (`/placement/poll`). Khi tách sẵn **cặp Chrome Profile riêng cho GemForge** (không dùng chung với CoS Profile 3/7), cả hai cùng trỏ vào cổng **`28765`** siêu gọn nhẹ!
     - Đảm bảo nút **`Open Extension Folder`** hỗ trợ tải unpacked cleanly trên máy khác bất kỳ.
2. **Đồng bộ Trạng thái Prime ↔ Worker Gemini trong Cùng 1 Cửa sổ Dedicated:**
   - Kiểm tra [`foregroundGeminiBusy`](file:///E:/Project/gemforge/src/main/bridge.ts#L14507) và [`placeMainGeminiWorker`](file:///E:/Project/gemforge/extension/background.js#L2263):
     - Đảm bảo tab **Prime Gemini** nằm yên tại `geminiOwnedWindowId` (hoặc có cơ chế tự nhận diện cửa sổ chứa cả tab Prime + các tab worker Gemini) mà không làm `verifiedGeminiOwnedWindow()` báo lỗi `'changed'`.
     - Đặc biệt chú ý: khi Prime đang chờ sub-agent (`dormant`/`waiting`), `autoAdoptCleanMainGeminiWindow()` & `placeMainGeminiWorker()` phải coi mọi tab `https://gemini.google.com/*` thuộc Prime + Worker là hợp lệ, và khi worker gọi `agents.finish`, lệnh đánh thức **`revive` gửi về đúng tab Prime Gemini** phải hoạt động mượt mà dù Prime đang mở sẵn ở tab #1 còn Worker mở ở tab #2!
3. **Đấu nối `GemForge Core` Tunnel cho GPT Sub-agents:**
   - Hỗ trợ đầy đủ `tunnel-client` / `cloudflared` (cấu hình trong `%APPDATA%\gemforge`) để phát URL MCP cho Connector **`GemForge Core`** (kèm `Connector Suffix` khi cài trên máy thứ 2).

### Tiêu chí Nghiệm thu Phase 4 (Gate 4 — End-to-End Hybrid Swarm)
- Mở **1 phiên Gemini Prime (`Neon High`)** trên ứng dụng `GemForge` giao nhiệm vụ:
  - Tạo **Worker 1 (`provider: "chatgpt", model: "gpt-6-thinking", reasoning_effort: "xhigh"`)** thực hiện phần A (đọc + viết file).
  - Tạo **Worker 2 (`provider: "gemini", model: "neon", reasoning_effort: "high"`)** thực hiện phần B (đọc + review chéo).
- Xác nhận tự động 100% dưới nền:
  - Worker GPT chọn đúng `GPT-6 Thinking — Extra High`, dùng Connector `GemForge Core`, gửi báo cáo `agents.message` + `agents.finish`.
  - Worker Gemini mở tab mới trong cửa sổ Gemini, chọn `Neon High`, đọc file, gửi báo cáo `agents.message` + `agents.finish`.
  - Tab **Prime Gemini** tự động nhận cả 2 báo cáo và hoàn tất câu trả lời tổng hợp trên `GemForge`.

---

## Phase 5 — Nút Chế độ `Nhiệm vụ` (Gemini Native Tasks) & Bộ Cài Đa Máy (`GemForge-Setup-2.1.54.exe`)

### Mục tiêu
1. Khảo sát DOM thực tế của pill **`Cuộc trò chuyện`** vs **`Nhiệm vụ`** dưới ô nhập liệu Gemini, bổ sung công tắc tùy chọn an toàn trên Composer của `GemForge` cho các tác vụ Gemini Cloud Task thuần túy.
2. Đóng gói **GemForge** thành **1 bộ cài đặt Windows hoàn chỉnh (`GemForge-Setup-x64.exe`)** có thể cài sang mọi máy Windows khác cực nhanh trong 3 phút.

### Công việc Chi tiết
1. **Khảo sát & Hỗ trợ Pill `Nhiệm vụ`:**
   - Đo selectors DOM thật khi bấm **`Nhiệm vụ`** trên `gemini.google.com/app`: cấu trúc container kết quả, trạng thái `busy` khi Gemini chạy tác vụ nền nhiều phút, và cơ chế đọc câu trả lời cuối về lịch sử `GemForge`.
   - Thêm selector `geminiChatMode: 'chat' | 'task'` trên Composer (chỉ kích hoạt cho phiên Top-level, mặc định luôn là `'chat'` / `Cuộc trò chuyện` cho công việc lập trình & điều phối Sub-agents; `'task'` ẩn hoặc tắt công cụ local nếu không tương thích DOM).
   - Cập nhật cấu trúc `gemini-dom-rules.json` (mô tả trong Phase 2) để cho phép điều chỉnh selector nút `Nhiệm vụ` từ ngoài nếu Google đổi UI.
2. **Đóng gói Portable Multi-PC Installer:**
   - Chạy kiểm tra đầy đủ:
     ```powershell
     Set-Location 'E:\Project\gemforge'
     node scripts/write-extension-stamp.mjs
     node node_modules/typescript/bin/tsc --noEmit -p tsconfig.json
     node node_modules/vitest/vitest.mjs run
     node scripts/package.mjs --platform win32 --arch x64
     ```
   - Xác nhận sinh ra `release/GemForge-Setup-x64.exe` (và `release/win-unpacked/GemForge.exe`), chạy qua `scripts/smoke-packaged-runtime.mjs` chứng minh `@modelcontextprotocol/*`, `sharp`, `node-pty`, `tree-sitter`, `koffi`, `tunnel-client`, `rg`, `extension` đều hoạt động chuẩn 100% không thiếu dependency.
   - Viết hướng dẫn **Cài đặt trên Máy Thứ 2 trong 3 Phút** (kèm mẹo dùng `Connector Suffix` theo từng máy + xuất/nhập file `Settings Backup`).

### Tiêu chí Nghiệm thu Phase 5 (Gate 5)
- Toàn bộ test suite + `smoke-packaged-runtime.mjs` + đóng gói `.exe` pass 100%.
- Cài `GemForge-Setup-x64.exe` vào `%LOCALAPPDATA%\Programs\GemForge\`, mở **cùng lúc với `Chat On Steroids.exe`** trên máy hiện tại và kiểm chứng vận hành song song trơn tru.
