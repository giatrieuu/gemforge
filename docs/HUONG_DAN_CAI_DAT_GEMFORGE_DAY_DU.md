# Hướng Dẫn Cài Đặt & Sử Dụng GemForge (`GF`) Từ A–Z (Bao Gồm Tạo Profile Chrome Mới)

Tài liệu này hướng dẫn từng bước đơn giản nhất để cài đặt và sử dụng **GemForge (`GF`)** lần đầu — hoặc thiết lập bộ Chrome Profile hoàn toàn mới — **chạy song song an toàn với `Chat On Steroids (CoS)`** mà không lo đụng cổng hay đè dữ liệu.

---

## 1. Nguyên tắc cô lập an toàn (Rất quan trọng)

* **GemForge** và **`CoS`** là 2 ứng dụng tách biệt hoàn toàn:
  * Thư mục cài app: `%LOCALAPPDATA%\Programs\GemForge\GemForge.exe`
  * Dữ liệu & cấu hình riêng: `%APPDATA%\gemforge`
  * Cổng kết nối nội bộ: **`28765–28769`** (tách biệt khỏi `8765–8769` của `CoS`).
* **TUYỆT ĐỐI KHÔNG dùng chung Profile Chrome của CoS (`Profile 3` và `Profile 7`) cho GemForge.** Hãy tạo riêng tối thiểu **2 Chrome Profile mới** dành riêng cho GemForge để hai hệ thống không giành tab hay ghi đè extension của nhau.

---

## 2. Chạy bộ cài GemForge (2 phút)

1. Mở thư mục phát hành và chạy file **`GemForge-Setup-x64.exe`**.
2. Cài đặt theo mặc định và mở **GemForge**.
3. Ngay lần đầu mở, GemForge tự bật sẵn:
   * Ngưỡng tự động nén & tiếp nối phiên (`Compact automatically`): **`400,000`** tokens (`Settings → Chat`).
   * Toàn quyền thực thi cho cả **Gemini workers** và **ChatGPT workers** (`Settings → Agents → Workers`).

---

## 3. Tạo bộ Chrome Profile mới hoàn toàn cho GemForge (3 phút)

Bạn cần tạo ít nhất **2 Profile Chrome mới** (thêm Profile thứ 3 nếu muốn dùng tài khoản Gemini dự phòng tự động chuyển khi hết quota):

1. Mở Google Chrome -> bấm vào **ảnh đại diện góc trên bên phải** -> kéo xuống chọn **`+ Thêm Chrome`** (`+ Add`).
2. Tạo lần lượt 2 profile sạch (chỉ để dùng cho GemForge):
   * **Profile A:** đặt tên **`GF - Gemini`** (cho Prime `Neon`/`Carbon` và các Gemini Workers).
   * **Profile B:** đặt tên **`GF - ChatGPT`** (cho Hybrid ChatGPT Workers `GPT-6 xhigh`).
   * *(Tùy chọn)* **Profile C:** đặt tên **`GF - Gemini Backup`** (tài khoản Google Ultra/Pro thứ 2 để bấm 1 chạm chuyển phiên khi chạm trần quota).
3. **Cách lấy đúng tên thư mục `Profile X` trên ổ đĩa:**
   * Mở tab mới trong Chrome của Profile vừa tạo, gõ vào thanh địa chỉ: **`chrome://version`** -> `Enter`.
   * Nhìn dòng **`Profile Path`** (ví dụ kết thúc bằng `...\User Data\Profile 8` hoặc `...\User Data\Profile 9`). Ghi nhớ số `Profile X` tương ứng để bước sau chọn trong GemForge.

---

## 4. Nạp Extension GemForge vào từng Chrome Profile mới (2 phút)

> **Lưu ý:** Mỗi lần cập nhật bản cài `GemForge-Setup-x64.exe` mới, nhớ mở `chrome://extensions` ở các Profile GemForge bấm nút **Reload (tải lại)** 1 lần.

1. Trong ứng dụng **GemForge**, vào **Settings → Browser Extension → bấm `Open Extension Folder`** để Windows mở sẵn thư mục `extension` đã đóng gói.
2. Tại cửa sổ Chrome **`GF - Gemini`**:
   * Mở `chrome://extensions`.
   * Bật công tắc **Developer mode** (Chế độ nhà phát triển) ở góc trên bên phải.
   * Bấm **Load unpacked** (Tải tiện ích đã giải nén) -> chọn đúng thư mục **`extension`** vừa mở.
   * Mở tab **`https://gemini.google.com/app`** và đăng nhập tài khoản Google (Ultra hoặc Pro) bạn muốn dùng làm bộ não chính (`Neon` / `Carbon`).
3. Tại cửa sổ Chrome **`GF - ChatGPT`**:
   * Mở `chrome://extensions` -> bật **Developer mode** -> **Load unpacked** trỏ vào **cùng thư mục `extension` của GemForge**.
   * Mở tab **`https://chatgpt.com`** và đăng nhập tài khoản ChatGPT của bạn.
4. *(Nếu có Profile `GF - Gemini Backup`)* lặp lại bước Load unpacked và đăng nhập tài khoản Google dự phòng vào `https://gemini.google.com/app`.

---

## 5. Ghép nối tài khoản Gemini & Quét danh sách Model (1 phút)

1. Mở **GemForge → Settings → Gemini Accounts**:
   * Chọn đúng thư mục **Chrome Profile** của **`GF - Gemini`** (xem ở `chrome://version` bước 3) và đặt tên gợi nhớ (ví dụ `Gemini Ultra Chính` hoặc `Gemini Pro #1`), hoàn tất xác nhận **ghép nối vĩnh viễn (`gemini-perm-v1`)**.
   * Nếu có **`GF - Gemini Backup`**, ghép thêm slot thứ 2. Từ giờ bạn có thể đổi tài khoản Gemini active chỉ bằng 1 click mà không cần ghép lại.
2. Bấm nút **`Refresh Gemini Models`** trong Settings:
   * GemForge sẽ quét tự động menu model trên `gemini.google.com` (`Neon`, `Carbon`, `Hydrogen`, hoặc các thế hệ mới như `Oxygen`) và lưu vào `%APPDATA%\gemforge\state\gemini-models.json`.
   * **Mẹo quan trọng:** Muốn dùng `Neon Cao` hoặc `Carbon Cao`, hãy chọn sẵn model tương ứng trong phần chọn model và giữ **nhân vật/tác vụ chạy ở chế độ Chat bình thường** (không chuyển sang chế độ Task nghiên cứu thụ động nếu muốn AI dùng tool MCP sửa code).

---

## 6. Kết nối ChatGPT Workers (`GPT-6 xhigh`) & Đa máy (2 phút)

1. Trong **GemForge → Settings → Connection**:
   * Nếu chỉ dùng trên 1 máy: giữ `Connector Suffix` mặc định hoặc đặt tên máy (ví dụ `PC-Chinh`).
   * Nếu cài thêm trên máy khác (Laptop / PC văn phòng): **bắt buộc đặt `Connector Suffix` riêng cho từng máy** (ví dụ `Laptop`) và dùng **Secure Tunnel ID riêng cho mỗi máy** (tuyệt đối không dùng chung 1 Tunnel ID cho 2 máy cùng lúc).
2. Trên trang **ChatGPT Settings → Connectors** (bên trong Profile **`GF - ChatGPT`**):
   * Tạo/nối connector trỏ về endpoint Tunnel của GemForge với đúng tên hiển thị trên màn hình Connection của GemForge:
     * **`GemForge Core`** *(hoặc `GemForge Core (Laptop)` nếu có Suffix)* — bắt buộc cho đọc/sửa file, terminal, sub-agent.
     * **`GemForge Desktop`** *(tùy chọn)* — điều khiển màn hình/chuột/phím.
     * **`GemForge Plugins`** *(tùy chọn)* — chạy các plugin tích hợp.

---

## 7. Cấu hình quyền thực thi, thư mục làm việc & cơ chế nén 400k

1. **Thư mục được phép truy cập (`Approved Folders / Roots`):**
   * Vào **Settings → Folders**, thêm các thư mục dự án bạn muốn AI đọc/sửa code (ví dụ thư mục chứa source code của bạn).
2. **Công tắc toàn quyền thực thi cho 2 hệ Workers (`Settings → Agents → Workers`):**
   * **`Gemini workers` (`Neon` / `Carbon`):** Đã có công tắc **ON / OFF** độc lập. Khi **ON**, Gemini workers được full quyền sửa file, chạy terminal, `update_plan`, Desktop, Plugins ngang hàng hoàn toàn với GPT-6 workers *(chỉ chặn tự `spawn` thêm worker con)*. Nếu gạt **OFF**, Gemini worker quay về chế độ chỉ đọc/review an toàn.
   * **`ChatGPT workers` (`GPT-6 xhigh`):** Đã có công tắc **ON / OFF** độc lập. Mặc định **ON** với toàn quyền thực thi; gạt **OFF** bất cứ lúc nào nếu muốn ép GPT-6 worker về chế độ chỉ đọc/kiểm tra.
3. **Tự động nén & sang phiên mới ở mốc `400k` (`Settings → Chat → Compact automatically`):**
   * Mặc định bật **ON** ở **`400,000`** tokens cho cả ChatGPT Prime lẫn Gemini Prime.
   * Khi **Gemini Prime** vượt mốc `400k`, ngay khi kết thúc lượt trả lời/tool đang chạy (không cắt ngang giữa chừng), GemForge sẽ **tự động tổng hợp bản bàn giao từ lịch sử cục bộ (`Local-History`)** rồi tự mở tab Gemini mới giữ nguyên toàn bộ session, Plan và dàn sub-agent — không bị kẹt DOM và không tốn lượt prompt nặng 400k token.
   * Nút bấm tay **`Compact & Resume`** trên Gemini cũng dùng chung đường nén cục bộ siêu nhanh này; khi cạn quota giữa chừng, bạn chỉ cần chọn tài khoản Gemini Backup để chuyển tiếp ngay tức thì.

---

## 8. Kiểm tra nhanh trước khi chạy thực tế

* Mở popup **GemForge extension** trên Chrome của **`GF - Gemini`** và **`GF - ChatGPT`**: cả hai đều báo đã kết nối tới cổng **`28765`**.
* Giao thử 1 tác vụ nhỏ trong GemForge chọn model Gemini Prime -> gõ lệnh gọi đọc file hoặc mở sub-agent GPT-6 / Gemini -> thấy tool chạy mượt trong terminal/dự án là hoàn tất!
* *(Cài sang máy thứ 2 siêu nhanh trong 3 phút? Xem thêm [MULTI_PC_SETUP_3MIN.md](MULTI_PC_SETUP_3MIN.md).)*
