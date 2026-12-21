# Hướng Dẫn Cài Đặt GemForge 1.0.2 Unified Trên Máy Tính Mới

Tài liệu chi tiết dành cho người dùng cài đặt **GemForge (`GF`) 1.0.2 Unified** từ đầu trên một máy Windows mới (laptop hoặc PC thứ hai). Mọi đường dẫn, tên nút menu, cổng bridge và quy trình đều đối chiếu trực tiếp với source chính thức của bản 1.0.2 Unified.

---

## 1. Yêu cầu hệ thống

| Hạng mục | Yêu cầu |
|---|---|
| Hệ điều hành | Windows 10 / Windows 11 (64-bit `x64`) |
| Trình duyệt | **Google Chrome** bản chính thức mới nhất |
| Dung lượng đĩa | Tối thiểu ~1,5 GiB trống (bộ cài `170,93 MiB`, chương trình giải nén ~`500 MiB`, không gian lưu lịch sử session) |
| Quyền hạn | Không cần quyền Administrator (`perMachine: false`, cài vào `%LOCALAPPDATA%\Programs\GemForge`) |
| Mạng & cổng nội bộ | Cho phép loopback `127.0.0.1` trên dải cổng chính `28765–28769` (tự dự phòng sang `29765–29769` và `39765–39769` khi ở chế độ `auto`) |
| Tương thích CoS | Chạy song song hoàn toàn độc lập với `Chat On Steroids` (khác `userData`, khác cổng `28765` vs `8765`, khác tên connector `GemForge *`) |

---

## 2. File cần mang sang máy mới & kiểm tra SHA-256

Chỉ cần mang **đúng 1 file cài đặt**:

- **Bộ cài chính:** `release/gemforge-v1.0.2-unified-final/GemForge-Setup-1.0.2.exe` (`179.230.566` bytes / `170,93 MiB`)
- **SHA-256 chuẩn:**
  ```text
  36e479816fa97b09b2a1f5e7957a4be0ef82e96bf4f43ce6ffa3913f9c0fcd31
  ```
- *(Khuyến nghị mang kèm dự phòng rollback)*: `release/gemforge-v1.0.2-final/GemForge-Setup-1.0.2.exe` (`170,91 MiB`, SHA-256 `e2954689327d2ce76d95c67c51deac45b5b4a5215296cde897b7d77931f25bcc`).

Kiểm tra toàn vẹn trên máy mới bằng Windows PowerShell:

```powershell
$h = (Get-FileHash -LiteralPath '.\GemForge-Setup-1.0.2.exe' -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Host "SHA256 = $h"
if ($h -eq '36e479816fa97b09b2a1f5e7957a4be0ef82e96bf4f43ce6ffa3913f9c0fcd31') { Write-Host 'MATCH OK' } else { Write-Host 'MISMATCH!' }
```

---

## 3. Cài đặt trên Windows & khởi động lần đầu

1. Chạy `GemForge-Setup-1.0.2.exe`.
   - Bộ cài hiện chưa ký số Authenticode (`NotSigned`). Nếu SmartScreen hiện cảnh báo, chọn **More info → Run anyway** sau khi đã kiểm tra khớp SHA-256 ở Bước 2.
2. Trong trình cài đặt NSIS:
   - Thư mục mặc định: `%LOCALAPPDATA%\Programs\GemForge` (có thể đổi nếu muốn).
   - `deleteAppDataOnUninstall` được tắt sẵn (`false`), nên nâng cấp hoặc gỡ cài lại không xóa `%APPDATA%\gemforge`.
3. Khởi động **GemForge** lần đầu:
   - Ứng dụng tạo thư mục dữ liệu riêng tại `%APPDATA%\gemforge`.
   - Ứng dụng tự đồng bộ (materialize) toàn bộ 33 file companion extension cùng file dấu vết `.gemforge-source` ra thư mục cố định:
     ```text
     %APPDATA%\gemforge\extension
     ```
   - Xác minh build stamp của extension trong `%APPDATA%\gemforge\extension\build-stamp.txt` là **`2ffe281eda74`**.

---

## 4. Tạo Chrome Profile riêng & nạp Extension đúng đường dẫn runtime

> **Tuyệt đối không hardcode Profile 8 hay Profile 2 trên máy mới**, và **không sao chép Chrome Profile hay `secrets.bin` từ máy cũ**. Mỗi máy tạo profile sạch riêng trên Chrome của máy đó. Nếu máy có cài `Chat On Steroids`, tuyệt đối tránh Chrome `Profile 3` và `Profile 7`.

1. Mở Google Chrome → tạo 1 hoặc 2 Chrome profile mới dành riêng cho GemForge (ví dụ: `GemForge Gemini` và `GemForge ChatGPT`).
2. Trên mỗi Chrome profile dành cho GemForge, truy cập `chrome://extensions`:
   - Bật **Developer mode**.
   - Chọn **Load unpacked** → trỏ **đúng** tới:
     ```text
     %APPDATA%\gemforge\extension
     ```
   - *(Không trỏ tới thư mục tạm hoặc thư mục source khi dùng bản cài đặt, vì GemForge tự cập nhật extension tại `%APPDATA%\gemforge\extension` qua cổng cập nhật của ứng dụng.)*
3. Kiểm tra extension hiển thị tên **GemForge**, phiên bản `1.0.2`.

---

## 5. Pair Gemini và ChatGPT

### 5.1. Pair Gemini (chạy cục bộ qua DOM-to-MCP Bridge, không cần OpenAI tunnel)

1. Đăng nhập tài khoản Google (Pro, Ultra hoặc Education/Student) tại `https://gemini.google.com` trong Chrome profile dành riêng cho Gemini.
2. Trong **GemForge → Settings → Appearance → Preferences → Gemini accounts and Chrome profiles**:
   - Chọn tier phù hợp ở menu chọn (`Pro`, `Ultra / Carbon`, hoặc `Education / Student`).
   - Đặt tên slot ở ô **New Gemini account name** (ví dụ `Pro Laptop`).
   - Nhấn **Pair browser** để thực hiện quy trình enrollment chính thức (lưu mã hóa DPAPI cục bộ trong `secrets.bin` của máy này).
3. Nhấn **Check** để xác nhận trạng thái đã pair thành công.
4. Tại mục **Available Gemini models**, nhấn **Refresh** để quét danh sách model trực tiếp từ picker của tài khoản đó.

### 5.2. Pair & kết nối ChatGPT (cho GPT Prime hoặc GPT Worker)

1. Mở **GemForge → Setup** và hoàn tất các bước 1 → 6:
   - **Folders:** thêm thư mục dự án mà máy này được phép truy cập.
   - **Tunnel:** tạo OpenAI Tunnel ID riêng cho máy này (không dùng chung Tunnel ID với máy khác — xem chi tiết trong [GF-MULTI-PC-SETUP.md](GF-MULTI-PC-SETUP.md)).
   - **API key:** nhập Tunnel API key của máy này.
   - **Connect:** nhấn **Connect** và chờ trạng thái **Connected**.
   - **Add it in ChatGPT:** nếu dùng chung tài khoản ChatGPT trên nhiều máy, mở **Several computers, one ChatGPT account (optional)** và đặt **Name for this computer** (ví dụ `LAPTOP`), sau đó tạo plugin tại `https://chatgpt.com/plugins` với đúng tên `GemForge Core (LAPTOP)` (và tùy chọn `GemForge Desktop (LAPTOP)` / `GemForge Plugins (LAPTOP)`).
2. Mở `https://chatgpt.com` trong Chrome profile đã cài extension. Extension sẽ tự ghép nối loopback với GemForge trên máy này.

---

## 6. Xác minh Browser Bridge

1. Bấm biểu tượng extension **GemForge** trên thanh công cụ Chrome:
   - Trạng thái phải hiển thị đã kết nối tới ứng dụng **GemForge** (cổng mặc định `127.0.0.1:28765`, hoặc một cổng trong `28765–28769` / fallback `29765–29769`, `39765–39769` nếu Windows/Hyper-V chiếm cổng).
2. Trong **GemForge → Setup → Bước 7 ("You’re all set!")**:
   - Xác minh danh sách kiểm tra đều báo xanh; nếu dùng ChatGPT, kiểm tra mục **Browser extension** đã kết nối.
3. Trong **GemForge → Settings → General → Browser bridge port**: giữ mặc định `Auto` trừ khi bạn cần ghim cố định 1 cổng trong `28765–28769`.

---

## 7. Chọn model Prime & Worker

- **Prime (mặc định khuyến nghị):** `Gemini` → **4 Hydrogen** (hoặc **4 Neon**) — Reasoning **High** — **Chat Mode**.
  - Kiểm tra đúng model & nỗ lực `High` trước khi bấm Send.
- **Worker (ChatGPT Sub-agent):** vào **Settings → Agents → Models** (hoặc chọn trên từng chat):
  - Chọn **GPT-6.2 Sol** (effort `medium` / `high` / `xhigh` tùy nhu cầu & hạn mức tài khoản).
  - Bật **Multi-agent / Sub-agents** nếu muốn Gemini Prime giao việc cho GPT Worker.
- **Tùy chọn Smart Model Routing:** giữ mặc định **OFF** trong **Settings → Agents → Models → Smart Model Routing** (chỉ bật nếu bạn muốn xem gợi ý model tiết kiệm cho tác vụ đơn giản; tính năng chỉ gợi ý, không tự đổi model hay tự gửi lại).

---

## 8. Bật Unified Context Engine & cấu hình Project Lock

1. Vào **GemForge → Settings → Agents → Tools & access**:
   - Bật **Unified Context & Memory Engine (Gemini · GPT · AGY)** (`ui.unifiedContextEngine = true`).
     - Mặc định khi cài mới là **OFF** để bảo toàn tương thích tuyệt đối với hành vi 1.0.2 cũ.
     - Khi bật, cả Gemini, ChatGPT và AGY (Prime & Worker) dùng chung Read Ledger dedup/diff, M9c grouped retrieval, adaptive budgeting, nén output `exec_command` lossless và scoped Project/Session Memory.
   - Bật **Project Lock (unattended safe mode)** (`ui.projectLock = true`):
     - Khóa cứng mọi thao tác sửa file và lệnh terminal vào đúng thư mục dự án đã gắn với cuộc trò chuyện, chặn đường dẫn ngoài dự án và tạm dừng điều khiển chuột/bàn phím hệ thống.
     - *(Cũng có nút bật/tắt nhanh Project Lock trực tiếp trên thanh composer.)*
   - Khuyến nghị bật **Trust only selected chats** nếu tài khoản ChatGPT của bạn còn có các chat không liên quan tới máy này.

---

## 9. Kiểm tra hoạt động sau khi khởi động lại

1. Thoát hoàn toàn GemForge (khay hệ thống → **Quit**), chờ 3 giây rồi mở lại GemForge.
2. Mở **Settings → Agents → Tools & access** và xác minh:
   - **Unified Context & Memory Engine** vẫn giữ trạng thái **ON**.
   - **Project Lock** vẫn giữ trạng thái **ON**.
   - **Smart Model Routing** giữ đúng lựa chọn của bạn.
3. Mở **Settings → Appearance → Preferences → Gemini accounts and Chrome profiles** → nhấn **Check**: xác nhận tài khoản Gemini vẫn ở trạng thái paired vĩnh viễn mà không cần pair lại.
4. Tạo 1 cuộc trò chuyện mới trong thư mục dự án thử nghiệm, yêu cầu Gemini đọc 1 file nhỏ 2 lần liên tiếp:
   - Xác nhận trả về đúng **1 Final** sạch, không lộ payload nội bộ, composer chuyển từ **Stop** về **Send**, và không phát sinh cảnh báo `picker_drift` giả.
