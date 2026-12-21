# GemForge 1.0.2 Unified — Xử Lý Sự Cố Thường Gặp (Troubleshooting)

Các tình huống và cách khắc phục dưới đây bám sát thiết kế thực tế của **GemForge 1.0.2 Unified** (cổng bridge `28765–28769`, extension stamp `2ffe281eda74`, Connector Suffix và Gemini permanent pairing).

---

## 1. Lỗi `App not reachable` hoặc Extension không kết nối tới GemForge

**Nguyên nhân thường gặp:**
- GemForge chưa chạy (hoặc đã đóng hẳn khỏi khay hệ thống).
- Windows / Hyper-V / WSL2 / Docker chiếm một dải cổng loopback.
- Extension nạp từ sai đường dẫn (hoặc đang nạp extension của **Chat On Steroids** cổng `8765` thay vì GemForge cổng `28765`).

**Cách xử lý:**
1. Xác nhận **GemForge** đang chạy (kiểm tra biểu tượng trên taskbar hoặc khay hệ thống).
2. Vào `chrome://extensions` trên Chrome profile của GemForge:
   - Đảm bảo tiện ích mang tên **GemForge** (phiên bản `1.0.2`) và đang ở trạng thái **Enabled**.
   - Kiểm tra đường dẫn nạp phải là `%APPDATA%\gemforge\extension`.
3. Vào **GemForge → Settings → General → Browser bridge port**:
   - Đặt về **`Auto`** để GemForge và extension tự quét đầy đủ `28765–28769`, sau đó tự dự phòng sang `29765–29769` và `39765–39769`.
4. Kiểm tra trong `%APPDATA%\gemforge\app.log` dòng `bridge listening on 127.0.0.1:<port>` để biết chính xác cổng đang nghe.
5. Nếu vẫn không nối được, thử **Reload** extension tại `chrome://extensions` và tải lại tab `gemini.google.com` / `chatgpt.com`.

---

## 2. Lỗi Extension mismatch / Build stamp không khớp

**Triệu chứng:** GemForge báo extension cũ hơn bản ứng dụng sau khi cài đè nâng cấp.

**Nguyên nhân:** Chrome đang mở khi cài đè, hoặc Chrome chưa reload sau khi GemForge cập nhật `%APPDATA%\gemforge\extension`.

**Cách xử lý:**
1. Đóng toàn bộ cửa sổ Chrome đang chạy extension GemForge.
2. Mở lại GemForge (ứng dụng tự kiểm tra `.gemforge-source` và cập nhật `%APPDATA%\gemforge\extension\build-stamp.txt` lên **`2ffe281eda74`**).
3. Kiểm tra nhanh bằng PowerShell:
   ```powershell
   Get-Content "$env:APPDATA\gemforge\extension\build-stamp.txt"
   ```
   Phải trả về `2ffe281eda74`.
4. Mở lại Chrome → vào `chrome://extensions` → bấm nút **Reload (↻)** trên thẻ GemForge.

---

## 3. Lỗi Pairing / Re-pair Gemini hoặc ChatGPT

### 3.1. Gemini không pair được hoặc báo lỗi proof
1. Xác nhận Chrome profile đang dùng cho Gemini **không phải** `Profile 3` hay `Profile 7` (hai profile này bị chặn cứng để tránh đụng `Chat On Steroids`).
2. Đảm bảo đã đăng nhập tài khoản Google tại `https://gemini.google.com` trong đúng Chrome profile đó và thấy biểu tượng tài khoản Google ở góc trên phải.
3. Trong **GemForge → Settings → Appearance → Preferences → Gemini accounts and Chrome profiles**:
   - Nếu tài khoản đã có slot nhưng mới gỡ/cài lại extension: bấm **Pause** → đợi rảnh → bấm **Re-pair** (thay proof mà không mất slot).
   - Nếu đổi hẳn Chrome profile hoặc tài khoản: bấm **Unpair**, sau đó chọn đúng tier (`Pro`, `Ultra / Carbon`, `Education / Student`) và bấm **Pair browser** lại từ đầu.

### 3.2. ChatGPT extension không còn ghép nối đúng
- Vào **GemForge → Settings → General / Browser extension** → bấm **Unpair**, reload extension trên Chrome, rồi mở lại `https://chatgpt.com` để ghép nối lại.

---

## 4. Không thấy model Gemini (`4 Hydrogen High`) hoặc sai tier

1. Mở tab `https://gemini.google.com/app` trong Chrome profile đã pair, mở thử nút chọn model trên web để chắc chắn tài khoản đó thực sự được Google cấp **4 Hydrogen** (hoặc **4 Neon** / **4 Carbon**).
2. Trong **GemForge → Settings → Appearance → Preferences → Available Gemini models**, bấm **Refresh**.
3. Kiểm tra đúng **tier** của slot (`Pro`, `Ultra / Carbon`, `Education / Student`): GemForge không tự trộn model giữa tài khoản Pro và Ultra khác tier.
4. Với bản 1.0.2 Unified (`2ffe281eda74`), nhãn tiếng Việt ghép liền như `HydrogenCao` đã được chuẩn hóa đúng thành `hydrogen / high` (không còn `picker_drift` giả). Nếu vẫn thấy `picker_drift` thật (ví dụ Gemini tự hạ từ `Hydrogen High` xuống `Hydrogen Thấp` hoặc `Neon`), đó là cảnh báo thật từ provider — hãy kiểm tra hạn mức tài khoản hoặc mở picker chọn lại `High`.

---

## 5. ChatGPT không gọi được tool hoặc gọi nhầm máy (Multi-PC)

1. **Tool mới bật chưa xuất hiện trong ChatGPT:** Mở `https://chatgpt.com/plugins` → **Settings → Plugins** → chọn `GemForge Core (<SUFFIX>)` (hoặc `GemForge Plugins (<SUFFIX>)`) → bấm **Refresh**.
2. **Đổi `Name for this computer` (`connectorSuffix`) nhưng tool không chạy:** Tên plugin trên ChatGPT phải khớp **chính xác từng ký tự** (kể cả dấu cách và ngoặc đơn, ví dụ `GemForge Core (LAPTOP)`). Sửa lại tên plugin trong ChatGPT → **Settings → Plugins**.
3. **ChatGPT gọi sang máy khác khi 2 máy cùng bật:**
   - Kiểm tra nhãn connector trong thẻ tool call (phải có đúng `(<SUFFIX>)` của máy đang ngồi).
   - Bật **Project Lock** + **Trust only selected chats** trên máy còn lại, hoặc **Disconnect** tunnel trên máy không dùng.
   - Đảm bảo không tắt tùy chọn tự chèn `@GemForge Core (<SUFFIX>)` (`ui.mentionCore`) nếu làm việc trên nhiều máy.

---

## 6. Unified Context Engine bật xong nhưng không thấy tiết kiệm context

1. Kiểm tra trong **Settings → Agents → Tools & access** công tắc **Unified Context & Memory Engine (Gemini · GPT · AGY)** đang ở trạng thái **ON**.
2. Lưu ý cơ chế tiết kiệm context hoạt động rõ rệt nhất khi:
   - Đọc lặp cùng file trong cùng phiên/lượt (trả receipt `unchanged` ngắn ~300 ký tự thay vì gửi lại toàn bộ file), hoặc
   - Dùng `project_evidence` / truy xuất nhiều file trong dự án, hoặc
   - Chạy lệnh `exec_command` trả output dài (nén lossless).
3. Khởi động lại GemForge một lần sau khi bật nếu chat cũ đang mở từ trước khi kích hoạt.

---

## 7. Windows SmartScreen cảnh báo khi chạy `GemForge-Setup-1.0.2.exe`

- Bộ cài 1.0.2 Unified hiện ở trạng thái chưa ký số Authenticode (`NotSigned`).
- Luôn kiểm tra khớp SHA-256 (`36e479816fa97b09b2a1f5e7957a4be0ef82e96bf4f43ce6ffa3913f9c0fcd31`) trước, sau đó chọn **More info → Run anyway** trên hộp thoại SmartScreen.

---

## 8. Đụng độ với Chat On Steroids (CoS)

GemForge 1.0.2 Unified được cô lập hoàn toàn để chạy song song với CoS:
- `userData`: `%APPDATA%\gemforge` (CoS dùng `%APPDATA%\chat-on-steroids`).
- Cổng bridge: `28765–28769` (CoS dùng `8765–8769`).
- Tên connector: `GemForge Core/Desktop/Plugins` (CoS dùng tên khác).
- **Quy tắc duy nhất người dùng cần giữ:** Không nạp extension GemForge vào Chrome `Profile 3` hoặc `Profile 7` của CoS — luôn dùng Chrome profile riêng cho GemForge.
