# Hướng Dẫn Cài Đặt & Sử Dụng GemForge (`GF`) Từ A–Z (Chuẩn Giao Diện English UI)

Tài liệu này hướng dẫn từng bước ngắn gọn, chính xác theo đúng nhãn **giao diện tiếng Anh (English UI)** để cài đặt và vận hành **GemForge (`GF`)** từ đầu — bao gồm tạo bộ Chrome Profile sạch chạy **song song an toàn 100% với `Chat On Steroids (CoS)`** mà không đụng cổng hay đè dữ liệu.

---

## 1. Nguyên tắc cô lập an toàn với `CoS` (Bắt buộc)

* **GemForge** và **`Chat On Steroids (CoS)`** hoàn toàn độc lập:
  * Ứng dụng: `%LOCALAPPDATA%\Programs\GemForge\GemForge.exe`
  * Dữ liệu & cấu hình riêng: `%APPDATA%\gemforge`
  * Cổng Local Bridge riêng: **`28765–28769`** (tách biệt hoàn toàn khỏi `8765–8769` của `CoS`).
* **TUYỆT ĐỐI KHÔNG chạm vào, dùng chung hoặc copy `Profile 3` và `Profile 7` của `CoS`.** Hãy tạo mới các Chrome Profile sạch dành riêng cho GemForge.

---

## 2. Cài đặt ứng dụng GemForge (1 phút)

1. Chạy bộ cài **`GemForge-Setup-x64.exe`** (hoặc `GemForge-Setup-2.1.54.exe`) và mở **GemForge**.
2. Mặc định ngay lần đầu mở, GemForge đã đặt sẵn:
   * Giao diện điều phối ưu tiên **Gemini** (`Settings → Agents → Models → New-chat provider: Gemini`).
   * Ngưỡng nén tự động **`Compact automatically`: `400,000` tokens** (`Settings → Agents → Browser`).
   * Toàn quyền thực thi cho cả **Gemini workers** và **ChatGPT workers** (`Settings → Agents → Workers`).

> **Điểm khác biệt cốt lõi:** **Gemini Prime & Gemini Workers chạy 100% nội bộ (Local) qua cổng `28765`** — tự động có đủ bộ công cụ `Core`, `Desktop` và `Plugins` đã cài trong máy mà **KHÔNG cần tạo Tunnel, KHÔNG cần OpenAI API key và KHÔNG cần cài plugin trên ChatGPT**. Các bước `Tunnel` / `API key` / `Add it in ChatGPT` chỉ là **tùy chọn (Optional)** khi bạn muốn chạy thêm dàn sub-agent lai **`GPT-6 xhigh` (ChatGPT workers)**.

---

## 3. Tạo Chrome Profile mới riêng cho GemForge (2 phút)

1. Mở Google Chrome -> bấm **ảnh đại diện góc trên bên phải** -> chọn **`+ Add`** (`+ Thêm Chrome`).
2. Tạo các profile sạch hoàn toàn mới (không copy từ `Profile 3` / `Profile 7`):
   * **Profile A (`GF - Gemini`):** bắt buộc — dùng cho **Gemini Prime** (`Neon`, `Carbon`, `Hydrogen`, `Oxygen`…) và các **Gemini Workers**.
   * **Profile B (`GF - Gemini Backup` — *tùy chọn*):** dùng cho tài khoản Google Pro/Ultra thứ 2 để đổi tài khoản 1 chạm hoặc tự cứu phiên khi chạm trần quota.
   * **Profile C (`GF - ChatGPT` — *tùy chọn*):** chỉ cần nếu bạn muốn dùng thêm Hybrid **`GPT-6 xhigh`** ChatGPT workers.
3. **Xem tên thư mục `Profile X` thực tế của từng profile:**
   * Trong cửa sổ Chrome của profile mới tạo, gõ **`chrome://version`** vào thanh địa chỉ -> nhấn `Enter`.
   * Xem dòng **`Profile Path`** (ví dụ kết thúc bằng `...\Google\Chrome\User Data\Profile 8`) để lát nữa chọn đúng profile khi ghép nối trong GemForge.

---

## 4. Thiết lập Gemini chạy 100% Local theo thanh `Setup` (3 phút)

Trong GemForge, mở **`Settings` (góc dưới bên trái) → `Setup`** và làm lần lượt theo các mục trên thanh quy trình (chỉ cần hoàn tất **`Browser` → `Folder` → `Access` → `Connect`** là lên thẳng **`Ready`**):

### Bước 4.1 — `Setup` → `Browser` (Cài Extension & Ghép nối Chrome Profile Gemini)

**Phần A — `Install the extension` (`Connect your browser`):**
1. Chọn trình duyệt **`Chrome`**.
2. **`Open the extensions page`:** bấm nút **`chrome://extensions`** để copy địa chỉ, dán vào thanh địa chỉ của cửa sổ Chrome **`GF - Gemini`** và nhấn `Enter`.
3. **`Turn on Developer mode`:** gạt bật công tắc **Developer mode** ở góc trên bên phải trang Extensions.
4. **`Click Load unpacked and choose the extension folder`:** bấm nút **`Open extension folder`** ngay trong GemForge để mở thư mục `extension`, sau đó quay sang Chrome bấm **`Load unpacked`** và chọn đúng thư mục `extension` đó.
   *(Lưu ý: mỗi lần cài bản cập nhật GemForge mới, hãy mở lại `chrome://extensions` và bấm nút **Reload** trên tiện ích GemForge).*
5. **`Open Gemini in Chrome`:** bấm nút **`Open Gemini`** (mở `https://gemini.google.com/app` trên **`GF - Gemini`**) và đăng nhập tài khoản Google **Pro** hoặc **Ultra** của bạn.
6. Khi thanh trạng thái bên dưới báo đã nhận diện tiện ích, bấm **`Continue`**.

**Phần B — `Where Gemini & workers run` (`Where should Gemini & workers run?`):**
1. Chọn thẻ **`In your browser`** (`Chrome`), sau đó bấm nút **`Pair Gemini Chrome profile`**.
2. GemForge sẽ mở thẳng tới mục **`Settings → Appearance → Preferences → Gemini accounts and Chrome profiles`**:
   * Chọn gói tài khoản (**`Pro`** hoặc **`Ultra / Carbon`**), nhập tên gợi nhớ vào ô **`Account name`** (ví dụ `Gemini Ultra Main` hoặc `Gemini Pro #1`).
   * Bấm **`Pair browser`** -> chọn đúng thư mục Chrome Profile của **`GF - Gemini`** (đã kiểm tra ở `chrome://version`, **tuyệt đối không chọn `CoS Profile 3/7`**) để nhận **mã 16 ký tự (one-time code)**.
   * Sang cửa sổ Chrome **`GF - Gemini`**, bấm biểu tượng tiện ích **GemForge** trên thanh công cụ -> mở mục **`Pair Gemini browser (Pro / Ultra)`** -> dán mã 16 ký tự vào ô **`One-time code from GemForge`** -> bấm **`Pair this browser`**.
   * *(Khuyên dùng)* Giữ cửa sổ Chrome **`GF - Gemini`** chỉ chứa các tab `gemini.google.com` (không ghim tab khác, không thu nhỏ/minimize xuống thanh tác vụ để nền luôn render mượt) hoặc bấm **`Prepare dedicated Gemini window`** -> **`Check Gemini placement readiness (read-only)`** trong popup tiện ích.
3. Ngay bên dưới tại dòng **`Available Gemini models`**, bấm **`Refresh`**:
   * GemForge tự động quét danh sách model thực tế trên `gemini.google.com` (`Neon`, `Carbon`, `Hydrogen`, hoặc model mới như `Oxygen`, kèm alias **`Gemini Flagship`** / **`Gemini Fast`**) và lưu vào `%APPDATA%\gemforge\state\gemini-models.json`.
4. *(Tùy chọn)* Nếu có **`GF - Gemini Backup`**, nạp cùng thư mục `extension` vào profile đó và bấm **`Pair browser`** thêm 1 lần nữa để ghép slot dự phòng.

### Bước 4.2 — `Setup` → `Folder` (`Pick a folder to share`)
* Bấm vòng tròn lớn **`Add`** (hoặc **`Manage folders`**, hoặc vào **`Settings → Workspace → Folders → Add`**) và chọn các thư mục dự án mà bạn cho phép agent của GemForge đọc/sửa code.

### Bước 4.3 — `Setup` → `Access` (`Choose what GemForge agents can do`)
* Chọn **`Full access`** (sửa file, chạy lệnh terminal, điều khiển trình duyệt & desktop), **`Files and terminal`**, hoặc **`Read only`**. Bạn có thể tinh chỉnh từng quyền bất cứ lúc nào tại **`Fine-tune permissions`** hoặc **`Settings → Workspace → Permissions`**.

### Bước 4.4 — `Setup` → `Connect` (`Start the local MCP bridge`)
* **Không cần nhập `Tunnel` hay `API key`!** Chuyển thẳng tới bước **`Connect`** (`Start the local MCP bridge`) và bấm vòng tròn **`Connect`** (hoặc nút **`Connect`** ở góc dưới thanh bên trái).
* Ngay khi trạng thái hiện **`Local MCP bridge ready`** (chạy nội bộ trên cổng `28765`), các bước tùy chọn `Tunnel` / `API key` / `ChatGPT` sẽ tự động được đánh dấu bỏ qua hợp lệ và màn hình chuyển tới **`Ready` (`You’re all set!`)**.
* Bấm **`Start a chat`** để bắt đầu dùng Gemini Prime với đầy đủ `Core`, `Desktop`, `Plugins` và `agents.spawn` (gọi Gemini workers) hoàn toàn nội bộ!

---

## 5. (Tùy chọn) Bật thêm Hybrid `GPT-6 xhigh` ChatGPT Workers & Đa máy

Chỉ thực hiện mục này nếu bạn muốn Gemini Prime có thể gọi thêm các sub-agent **`ChatGPT` (`GPT-6 xhigh`)** chạy song song với Gemini workers:

1. **Chuẩn bị Chrome Profile `GF - ChatGPT`:**
   * Mở `chrome://extensions` trên cửa sổ Chrome **`GF - ChatGPT`** (không dùng `Profile 3` / `Profile 7` của `CoS`) -> bật **Developer mode** -> **`Load unpacked`** cùng thư mục `extension` của GemForge -> mở `https://chatgpt.com` và đăng nhập tài khoản ChatGPT.
2. **Hoàn tất 3 bước tùy chọn trong `Settings → Setup`:**
   * **`Tunnel` (`Create a tunnel`):** bấm **`Open Tunnels`**, tạo tunnel trên OpenAI Platform và dán vào **`Tunnel ID — Core plugin`** *(mở thêm mục **`Desktop control`** và dán **`Tunnel ID — Desktop plugin`** nếu muốn ChatGPT worker điều khiển màn hình/chuột/phím)*.
   * **`API key` (`Create an API key`):** bấm **`Open API keys`**, tạo key khởi chạy tunnel và dán vào **`Tunnel API key`**.
   * **`Connect`:** bấm lại **`Connect`** để bật đồng thời cả Local MCP Bridge lẫn Remote Tunnel.
   * **`ChatGPT` (`Add it in ChatGPT`):**
     * **Nếu cài trên nhiều máy tính dùng chung 1 tài khoản ChatGPT:** mở mục **`Several computers, one ChatGPT account`** -> nhập tên riêng cho từng máy vào ô **`Name for this computer`** (ví dụ `GT`, `Laptop`) và dùng **Tunnel ID riêng cho từng máy**.
     * Bấm **`Open ChatGPT Plugins`** và tạo connector **`GemForge Core`** *(và tùy chọn **`GemForge Desktop`**)* theo đúng tên & mô tả hiển thị trên các thẻ bên dưới (ví dụ `GemForge Core (Laptop)` nếu có đặt tên máy).
3. **(Tùy chọn) Đưa Plugins sang ChatGPT (`Plugins → Set up plugins`):**
   * Gemini Prime đã chạy sẵn mọi plugin cài trong tab **`Plugins`** hoàn toàn cục bộ mà không cần cấu hình thêm.
   * Nếu muốn **ChatGPT (`GPT-6`)** cũng gọi được các plugin này, mở mục **`Plugins`** ở thanh bên trái -> tại khung **`Set up plugins before your first use`**, bấm **`Set up plugins`** để thêm **`GemForge Plugins`** vào ChatGPT (và bấm Refresh trong ChatGPT mỗi khi bật/tắt plugin mới).

---

## 6. Mẹo vận hành quan trọng (Chat vs Task, Quyền Workers & Nén tự động 400k)

1. **Chế độ `Chat` vs `Task` trên thanh soạn thảo Gemini:**
   * Luôn để công tắc ở **`Chat`** khi muốn **Gemini Prime** dùng tool MCP cục bộ (đọc/sửa file, chạy lệnh terminal, Desktop, Plugins, gọi `agents.spawn`).
   * Chỉ chuyển sang **`Task`** khi muốn chạy tác vụ nghiên cứu thụ động thuần giao diện web Gemini (ở chế độ `Task`, GemForge chủ động khóa cầu nối MCP để tránh xung đột).
2. **Công tắc quyền ghi cho từng hệ Workers (`Settings → Agents → Workers`):**
   * **`Allow Gemini workers to edit files and run commands`:** mặc định **bật** — cho phép Gemini sub-agents (`Neon`, `Carbon`…) sửa file, chạy lệnh, dùng Desktop/Plugins trực tiếp. Tắt nếu muốn ép Gemini workers chỉ đọc & báo cáo.
   * **`Allow ChatGPT workers to edit files and run commands`:** mặc định **bật** — cho phép ChatGPT sub-agents (`GPT-6 xhigh`) thực thi đầy đủ.
3. **Tự động nén ở mốc `400,000` tokens & Đổi tài khoản khi chạm trần Quota:**
   * Tại **`Settings → Agents → Browser → Compact automatically`**, mặc định bật ở **`400,000` tokens**. Khi phiên Gemini vượt ngưỡng, ngay sau khi lượt hiện tại hoàn tất, GemForge tự tổng hợp bàn giao từ kho lịch sử cục bộ (`%APPDATA%\gemforge\sessions\`) và mở phiên nối tiếp giữ nguyên dự án, Plan và dàn sub-agent.
   * Nếu tài khoản Gemini đang chạy báo hết hạn mức (quota), thanh thông báo trên khung chat sẽ hiện nút 1 chạm **`Switch Account & Resume from Local History`** để chuyển ngay phiên đang làm dở sang tài khoản Gemini dự phòng đã ghép nối mà không mất mạch công việc.

---

## 7. Kiểm tra nhanh trước khi chạy thực tế

* Mở popup tiện ích **GemForge** trên Chrome **`GF - Gemini`** *(và **`GF - ChatGPT`** nếu dùng hybrid)*: dòng trạng thái hiện **`App reachable · Port 28765`**.
* Bấm **`New chat`** trong GemForge -> chọn model ở góc dưới bên phải khung chat (ví dụ **`Gemini Flagship`**, `Neon` hoặc `Carbon`, giữ chế độ **`Chat`**) -> giao thử một lệnh đọc file hoặc gọi sub-agent -> thấy hoạt động ghi nhận trực tiếp trên Timeline là hoàn tất!
* *(Cần thiết lập nhanh cho máy tính thứ 2 trong 3 phút? Xem thêm [MULTI_PC_SETUP_3MIN.md](MULTI_PC_SETUP_3MIN.md).)*
