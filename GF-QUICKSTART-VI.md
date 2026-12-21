# GemForge 1.0.2 Unified — Hướng Dẫn Cài Nhanh Trên Laptop / PC Mới (Không Cần Biết Code)

Tài liệu này giúp bạn tự cài **GemForge 1.0.2 Unified** lên một máy Windows mới trong khoảng 10–15 phút.

> **Lưu ý quan trọng trước khi bắt đầu:**
> - **KHÔNG** copy thư mục `AppData`, `secrets.bin`, cookie hay Chrome profile từ máy cũ sang máy mới. Mỗi máy tự đăng nhập và ghép nối (Pair) riêng để tránh xung đột.
> - Nếu máy này cũng cài **Chat On Steroids (CoS)**, hãy tạo **Chrome profile riêng** cho GemForge — tuyệt đối không dùng chung Chrome Profile 3 hoặc Profile 7 của CoS.

---

## Bước 1: Chuẩn bị file cài đặt

Copy đúng 1 file cài từ máy chính sang máy mới:

- File: `GemForge-Setup-1.0.2.exe` (`170,93 MiB`)
- Mã kiểm tra SHA-256 chuẩn:
  ```text
  36e479816fa97b09b2a1f5e7957a4be0ef82e96bf4f43ce6ffa3913f9c0fcd31
  ```

*(Tùy chọn kiểm tra file không bị hỏng)* Mở PowerShell trên máy mới, chạy:
```powershell
Get-FileHash .\GemForge-Setup-1.0.2.exe -Algorithm SHA256
```
Khớp đúng dãy `36e47981...9c0fcd31` là file chuẩn.

---

## Bước 2: Cài đặt GemForge

1. Đóng các cửa sổ GemForge cũ (nếu có).
2. Nhấp đúp `GemForge-Setup-1.0.2.exe`.
   - Nếu Windows SmartScreen hiện cảnh báo *"Windows protected your PC"* (do bộ cài nội bộ chưa ký số Authenticode), bấm **More info** → **Run anyway**.
3. Chọn cài cho người dùng hiện tại (mặc định `%LOCALAPPDATA%\Programs\GemForge`) → bấm **Install** → **Finish**.
4. Mở **GemForge** lần đầu. Ở lần khởi động đầu tiên, ứng dụng sẽ tự giải nén tiện ích trình duyệt (extension) vào thư mục:
   ```text
   %APPDATA%\gemforge\extension
   ```

---

## Bước 3: Tạo Chrome Profile riêng & cài Extension

1. Mở **Google Chrome** → bấm vào ảnh đại diện góc trên phải → **Add (Thêm)** → tạo 1 profile mới cho máy này (ví dụ: `GemForge Laptop`).
   - Có thể dùng 1 profile cho Gemini và 1 profile khác cho ChatGPT (hoặc 1 profile đăng nhập cả hai nếu tiện — khuyến nghị tách riêng 2 profile nếu dùng nhiều tài khoản).
2. Trong cửa sổ Chrome profile vừa tạo, gõ lên thanh địa chỉ:
   ```text
   chrome://extensions
   ```
3. Bật công tắc **Developer mode (Chế độ cho nhà phát triển)** ở góc trên phải.
4. Bấm **Load unpacked (Tải tiện ích đã giải nén)** → dán đường dẫn sau vào ô địa chỉ rồi chọn thư mục đó:
   ```text
   %APPDATA%\gemforge\extension
   ```
5. Kiểm tra thẻ **GemForge** xuất hiện (phiên bản `1.0.2`, build stamp `2ffe281eda74`).

---

## Bước 4: Kết nối Gemini (Prime)

1. Trong Chrome profile dành cho Gemini, mở `https://gemini.google.com` và đăng nhập tài khoản Google (Pro, Ultra hoặc Education/Student).
2. Mở ứng dụng **GemForge** → vào **Settings → Appearance / Preferences** → mục **Gemini accounts and Chrome profiles**:
   - Chọn đúng gói tài khoản (**Pro**, **Ultra / Carbon**, hoặc **Education / Student**).
   - Nhập tên gợi nhớ (ví dụ: `Pro Laptop`).
   - Bấm **Pair browser** và làm theo hướng dẫn trên màn hình để ghép nối đúng Chrome profile vừa tạo.
3. Ở mục **Available Gemini models**, bấm **Refresh** để đọc danh sách model thực tế (ví dụ **4 Hydrogen — High** hoặc **4 Neon — High**).

---

## Bước 5: Kết nối ChatGPT (nếu dùng thêm GPT Prime hoặc GPT Worker)

1. Mở **GemForge** → tab **Setup**:
   - **Chọn thư mục làm việc** (chỉ cấp quyền thư mục bạn muốn AI đọc/sửa).
   - **Tạo Tunnel & API key** trên OpenAI Platform (làm theo từng bước đánh số 1 → 5 trong tab Setup) → bấm **Connect** và chờ trạng thái **Connected**.
2. Ở **Bước 6 (Add it in ChatGPT)**:
   - Mở mục **Several computers, one ChatGPT account (optional)** → nhập **Name for this computer** thật gọn, không trùng máy khác (ví dụ: `LAPTOP` hoặc `PC2`).
   - GemForge sẽ hiển thị tên plugin tương ứng: **`GemForge Core (LAPTOP)`** (và `GemForge Desktop (LAPTOP)` nếu bạn bật Desktop tunnel).
   - Bấm **Open ChatGPT Plugins** (`https://chatgpt.com/plugins`), tạo plugin với **đúng chính xác tên, mô tả và tunnel ID** mà GemForge hiển thị.
3. Mở `https://chatgpt.com` trong Chrome profile đã cài extension → bấm biểu tượng extension **GemForge** để kiểm tra đã báo kết nối tới ứng dụng (cổng nội bộ `28765`).

---

## Bước 6: Bật tối ưu bộ nhớ & khóa an toàn

1. Trong **GemForge → Settings → Agents → Tools & access**:
   - Bật **Unified Context & Memory Engine (Gemini · GPT · AGY)** *(mặc định đang Tắt để giữ hành vi 1.0.2 cũ; bật lên để giảm 45–90% context khi đọc lặp và dùng chung bộ nhớ dự án)*.
   - Bật **Project Lock (unattended safe mode)** để AI chỉ được sửa file và chạy lệnh bên trong đúng thư mục dự án của cuộc trò chuyện.
   - *(Khuyến nghị nếu dùng chung tài khoản ChatGPT trên nhiều máy)* Bật **Trust only selected chats**.
2. *(Tùy chọn)* Vào **Settings → Agents → Models**: giữ **Smart Model Routing** ở trạng thái Tắt (hoặc bật nếu muốn nhận gợi ý model tiết kiệm — không tự đổi model của bạn).

---

## Bước 7: Kiểm tra nhanh sau khi khởi động lại

1. Đóng hẳn cửa sổ GemForge (chuột phải biểu tượng khay hệ thống → **Quit**) rồi mở lại.
2. Vào **Settings → Agents → Tools & access** kiểm tra **Unified Context & Memory Engine** vẫn đang **Bật**.
3. Tạo 1 cuộc trò chuyện mới với **Gemini Hydrogen High**, hỏi 1 câu đơn giản (ví dụ: *"Hãy kiểm tra phiên bản Node trên máy hoặc đọc file README"*). Nhận được câu trả lời **Final** và nút **Stop** trở về **Send** là hoàn tất!

---

**Cần hướng dẫn chi tiết hơn?** Xem:
- [docs/GF-INSTALL-NEW-PC.md](docs/GF-INSTALL-NEW-PC.md) — Cài đặt chi tiết từng bước & kiểm tra bridge
- [docs/GF-MULTI-PC-SETUP.md](docs/GF-MULTI-PC-SETUP.md) — Dùng nhiều máy tính với Connector Suffix & quy tắc an toàn
- [docs/GF-TROUBLESHOOTING.md](docs/GF-TROUBLESHOOTING.md) — Xử lý nhanh các lỗi thường gặp
