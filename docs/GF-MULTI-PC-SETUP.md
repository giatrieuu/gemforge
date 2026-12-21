# Hướng Dẫn Thiết Lập GemForge Trên Nhiều Máy Tính (Multi-PC & Gemini Mới)

Tài liệu này mô tả chính xác cách chạy **GemForge 1.0.2 Unified** trên nhiều máy tính (ví dụ: máy bàn chính `GT`, laptop `LAPTOP`, máy phụ `PC2`) dựa trực tiếp trên cơ chế cài đặt thực tế trong `src/shared/connector-names.ts`, `src/main/bridge.ts`, `extension/content.js`, `extension/chatgpt-dom.js` và `src/main/gemini-main-browser-owner.ts`.

---

## 1. Quy tắc cú pháp Connector Suffix (đã kiểm chứng trong source)

Trong `src/shared/connector-names.ts`:

- Nhãn thương hiệu cố định: `CONNECTOR_BRAND = 'GemForge'`.
- Các surface hỗ trợ: `Core`, `Desktop`, `Plugins`.
- **Độ dài tối đa của suffix:** `32` ký tự.
- **Ký tự hợp lệ:** chữ cái (Unicode `\p{L}`), chữ số (`\p{N}`), dấu cách, dấu chấm `.`, gạch ngang `-`, gạch dưới `_` (`/^[\p{L}\p{N} ._-]*$/u`).
- **Ứng dụng tự động thêm cặp ngoặc đơn `(...)`** — bạn chỉ nhập tên máy, **không tự gõ dấu ngoặc**:

| Thiết bị | Nhập ở `Name for this computer` | Tên Connector tạo ra trong ChatGPT |
|---|---|---|
| Máy chính | `GT` | `GemForge Core (GT)` · `GemForge Desktop (GT)` · `GemForge Plugins (GT)` |
| Laptop | `LAPTOP` | `GemForge Core (LAPTOP)` · `GemForge Desktop (LAPTOP)` · `GemForge Plugins (LAPTOP)` |
| Máy khác | `PC2` | `GemForge Core (PC2)` · `GemForge Desktop (PC2)` · `GemForge Plugins (PC2)` |
| Để trống | *(trống)* | `GemForge Core` · `GemForge Desktop` · `GemForge Plugins` |

**Nơi nhập trong giao diện:**
`Setup` → Bước 6 **Add it in ChatGPT** → mở mục **Several computers, one ChatGPT account (optional)** → ô **Name for this computer** (`#connectorSuffix`).

---

## 2. Tạo và kết nối Plugin trong ChatGPT cho từng máy

1. **Mỗi máy BẮT BUỘC dùng một OpenAI Tunnel ID riêng** (tạo trên `platform.openai.com`).
   - Không chia sẻ cùng 1 Tunnel ID giữa 2 máy — hai tiến trình `tunnel-client` cùng kết nối 1 tunnel sẽ tranh chấp hoặc trả nhầm kết quả máy này sang máy kia.
2. Trên máy mới (ví dụ `LAPTOP`):
   - Nhập Tunnel ID riêng của Laptop ở Bước 3, API key ở Bước 4, nhấn **Connect** ở Bước 5 cho đến khi báo **Connected**.
   - Ở Bước 6, nhập `LAPTOP` vào ô **Name for this computer**.
   - Copy **chính xác** tên (`GemForge Core (LAPTOP)`), mô tả và Tunnel ID từ thẻ connector bên dưới.
   - Mở `https://chatgpt.com/plugins` → thêm custom MCP plugin mới với đúng thông tin vừa copy.
   - Nếu có dùng Desktop hoặc Plugins MCP trên máy đó, lặp lại tương ứng cho `GemForge Desktop (LAPTOP)` / `GemForge Plugins (LAPTOP)`.
3. **Nếu đổi suffix sau khi đã tạo plugin:** phải vào ChatGPT → **Settings → Plugins** → chọn từng plugin của máy đó và sửa tên khớp từng ký tự (bao gồm cả khoảng trắng và dấu ngoặc đơn).

---

## 3. Khi nào cần Refresh plugin / Tạo connector mới / Pair lại?

| Tình huống | Cần làm gì? |
|---|---|
| Bật/tắt quyền công cụ trong **Setup / Permissions**, thêm/xóa plugin ngoài trong tab **Plugins**, hoặc nâng cấp GemForge có thay đổi danh sách tool | **Refresh plugin** trong ChatGPT (`Settings → Plugins` → chọn `GemForge Core (<SUFFIX>)` / `GemForge Plugins (<SUFFIX>)` → **Refresh**). *(Lưu ý: GemForge có tùy chọn tự refresh, nhưng nếu ChatGPT chưa thấy tool mới thì bấm Refresh thủ công.)* |
| Thêm **máy tính mới**, thêm **surface mới** (ví dụ bật thêm Desktop hoặc Plugins), hoặc tạo **Tunnel ID mới** | **Tạo connector mới** trong ChatGPT với tên có suffix riêng của máy đó. |
| Đổi tên suffix của máy hiện tại | Đổi tên connector tương ứng trong ChatGPT **Settings → Plugins** (không cần tạo tunnel mới nếu vẫn giữ Tunnel ID cũ). |
| Gỡ & cài lại extension trên Chrome, đổi Chrome profile, hoặc xuất hiện lỗi proof mismatch | **Pair lại:** với ChatGPT dùng **Settings → Browser extension → Unpair** rồi kết nối lại; với Gemini dùng **Settings → Appearance → Preferences → Gemini accounts and Chrome profiles → Re-pair** (hoặc **Unpair** → **Pair browser**). |
| Nâng cấp GemForge cùng máy (ví dụ 1.0.2 → 1.0.2 Unified) | **KHÔNG cần tạo connector mới**, **KHÔNG cần Pair lại** (chỉ cần đóng Chrome trước khi cài đè để extension cập nhật sạch). |

---

## 4. Cơ chế routing thực tế & hạn chế của Multi-PC (Đọc kỹ!)

Dựa trực tiếp vào implementation trong `src/shared/connector-names.ts`, `src/main/bridge.ts`, `extension/content.js` và `extension/chatgpt-dom.js`:

### Những gì Connector Suffix ĐẢM BẢO:
1. **Nhận diện chính xác theo tên tuyệt đối:** Extension của từng máy nhận danh sách `connectorNames` riêng từ GemForge cục bộ (`bridge.ts:13803`) và chỉ xác thực các lệnh gọi tool có `invocation.server` / `invoked_resource.app_name` khớp **chính xác 100%** với tên connector của chính máy đó (không bao giờ khớp theo tiền tố `GemForge Core`).
2. **Tự động gắn `@mention` đúng máy:** Khi bật `ui.mentionCore` (mặc định **ON**), mỗi prompt gửi từ GemForge trên Laptop sẽ tự chèn mention `GemForge Core (LAPTOP)` thay vì máy khác.
3. **Worker brief gọi tên máy rõ ràng:** `src/main/agents.ts:3651` đưa tên connector có suffix vào ngữ cảnh giao việc của Worker.

### Hạn chế THỰC TẾ của Multi-PC routing (KHÔNG tự động giải quyết chỉ bằng suffix!):
1. **Suffix không khóa ChatGPT Web gọi nhầm máy khác ở chat gõ tay:** Nếu cả máy `GT` và `LAPTOP` đều đang bật tunnel vào cùng 1 tài khoản ChatGPT, một cuộc trò chuyện bạn tự mở trực tiếp trên trình duyệt web mà không mention rõ `@GemForge Core (LAPTOP)` vẫn có thể bị ChatGPT tự chọn connector của `GT` nếu mô tả khớp.
2. **Không mở cùng 1 cuộc trò chuyện trên cả 2 máy đồng thời:** Nếu 2 máy cùng chạy extension trên cùng 1 URL hội thoại ChatGPT, trạng thái ghi nhận và auto-delivery có thể xung đột.
3. **Mỗi máy có lịch sử session cục bộ riêng (`%APPDATA%\gemforge\sessions\`):** GemForge không tự đồng bộ session hay Read Ledger giữa 2 máy qua đám mây.

### Cách xác minh GPT đang điều khiển đúng máy & tránh nhầm project / terminal / filesystem
1. **Kiểm tra tên thẻ tool call trên giao diện ChatGPT / Timeline GF:** phải ghi đúng `GemForge Core (LAPTOP)` (không phải `(GT)`).
2. **Kiểm tra tên root ảo / đường dẫn thật:** ở đầu phiên làm việc hoặc khi nghi ngờ, yêu cầu đọc đường dẫn workspace dự án — nếu sai máy, đường dẫn gốc hoặc tên thư mục sẽ không khớp và bị chặn ngay.
3. **3 lớp bảo vệ bắt buộc khi dùng chung 1 tài khoản ChatGPT trên nhiều PC:**
   - **Lớp 1:** Bật **Project Lock (unattended safe mode)** trên mọi máy (chặn tuyệt đối sửa file & shell ngoài thư mục dự án).
   - **Lớp 2:** Bật **Trust only selected chats** (`Settings → Agents → Tools & access`) trên máy không làm việc chính — mọi chat mở từ máy khác sẽ mặc định không được cấp quyền tool trên máy đang nghỉ.
   - **Lớp 3:** Khi không cần điều khiển từ xa máy cũ, bấm **Disconnect** tunnel (hoặc thoát GemForge) trên máy đó.

### Cách thu hồi quyền máy cũ (khi thanh lý, đổi máy hoặc không dùng nữa)
1. Trên **ChatGPT Web** (`https://chatgpt.com/plugins` → **Settings → Plugins**): xóa các plugin `GemForge Core (<OLD>)`, `GemForge Desktop (<OLD>)`, `GemForge Plugins (<OLD>)`.
2. Trên **OpenAI Platform** (`https://platform.openai.com/settings/organization/api-keys` & mục Tunnels): **Revoke** API key và xóa Tunnel ID của máy cũ.
3. Trên máy cũ (nếu còn truy cập): vào **GemForge → Setup** bấm **Remove stored API key**, vào **Settings → Appearance → Preferences** bấm **Unpair** các tài khoản Gemini, và **Unpair** Browser extension.

---

## 5. Thiết lập Gemini trên máy mới

Quy trình cho **Gemini Web** (`gemini.google.com`) hoàn toàn độc lập với OpenAI tunnel và chạy qua loopback bridge nội bộ của máy đó:

1. **Tạo Chrome profile độc lập** trên máy mới (không hardcode `Profile 8` hay `Profile 2`, tuyệt đối không dùng chung `Profile 3` / `Profile 7` của CoS).
2. Nạp extension từ `%APPDATA%\gemforge\extension` vào Chrome profile đó (`chrome://extensions` → Developer mode → Load unpacked).
3. Mở `https://gemini.google.com` trong profile đó và đăng nhập tài khoản Google muốn dùng cho máy này.
4. Vào **GemForge → Settings → Appearance → Preferences → Gemini accounts and Chrome profiles**:
   - Chọn đúng tier tài khoản (**Pro**, **Ultra / Carbon**, hoặc **Education / Student**).
   - Đặt tên gợi nhớ (ví dụ `Pro Laptop` hoặc `Ultra Laptop`).
   - Bấm **Pair browser** → hoàn tất xác thực profile challenge chính thức.
   - **Không bao giờ** copy `secrets.bin`, `browserId` hay dữ liệu pairing từ máy khác sang — mỗi máy có khóa DPAPI và profile digest riêng.
5. **Kiểm tra Model Discovery & Tier:**
   - Nhấn **Refresh** tại **Available Gemini models** để GemForge quét trực tiếp menu picker của tài khoản vừa pair.
   - Xác nhận đúng tier (`Pro` / `Ultra` / `Education`) và các model khả dụng (ví dụ **4 Hydrogen — High**, **4 Neon — High**).
   - Nếu có nhiều tài khoản Gemini trên cùng 1 máy (ví dụ 1 Ultra + 1 Pro), lặp lại Bước 1–4 với Chrome profile thứ hai để ghép thêm slot dự phòng và tùy chọn bật **Zero-stop Gemini quota autopilot**.
6. **Xử lý sự cố thường gặp:** xem chi tiết `App not reachable`, `pairing`, `extension mismatch` tại [GF-TROUBLESHOOTING.md](GF-TROUBLESHOOTING.md).
