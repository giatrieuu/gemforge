# Sổ Tay Toàn Tập GemForge (`GF`) Từ A–Z: Cài Đặt, Sử Dụng & Chuyển Thiết Bị

Tài liệu này được viết theo kiểu **dễ hiểu – thực chiến – khớp chính xác 100% nhãn giao diện Tiếng Anh (English UI)** để bất kỳ ai cũng có thể tự cài đặt, dùng thành thạo **GemForge (`GF`)** và mang sang máy tính khác chỉ trong vài phút.

---

## Mục Lục Nhanh

1. [Hiểu GemForge trong 60 giây](#phần-1--hiểu-gemforge-trong-60-giây)
2. [Cài đặt & Thiết lập lần đầu (Chỉ dùng Gemini — 5 phút)](#phần-2--cài-đặt--thiết-lập-lần-đầu-chỉ-dùng-gemini--5-phút)
3. [(Tùy chọn) Thêm dàn đệ tử `ChatGPT GPT-6 Thinking · xhigh`](#phần-3--tùy-chọn-thêm-dàn-đệ-tử-chatgpt-gpt-6-thinking--xhigh)
4. [Phân biệt `Chat` vs `Task` & Cách chọn Model (`Flagship` / `Fast` / `Carbon` / `Neon` / `Hydrogen`)](#phần-4--phân-biệt-chat-vs-task--cách-chọn-model)
5. [Thực chiến làm việc từ A–Z: Dự án mới vs Dự án có sẵn & 4 chế độ chạy](#phần-5--thực-chiến-làm-việc-từ-az-dự-án-mới-vs-dự-án-có-sẵn)
6. [Làm việc dài không lo đứt mạch: Nén tự động `400k` & Đổi tài khoản 1 chạm](#phần-6--làm-việc-dài-không-lo-đứt-mạch-nén-400k--đổi-tài-khoản-1-chạm)
7. [Các công cụ tăng lực (`Skills`, `Plugins`, `Scheduled`, `Phone notifications`)](#phần-7--các-công-cụ-tăng-lực)
8. [Chuyển & Dùng GemForge trên máy tính / thiết bị khác mượt mà (Multi-PC)](#phần-8--chuyển--dùng-gemforge-trên-thiết-bị-khác-mượt-mà-multi-pc)
9. [Cách Update App & Sửa nhanh các lỗi thường gặp (FAQ)](#phần-9--cách-update-app--sửa-nhanh-lỗi-thường-gặp-faq)

---

## Phần 1 — Hiểu GemForge Trong 60 Giây

Hãy hình dung **GemForge (`GF`)** giống như một **phòng làm việc kỹ thuật** ngay trên máy tính của bạn:

* **Tổng chỉ huy (Gemini Prime):** Chạy trực tiếp bằng tài khoản **Google AI Pro** hoặc **Ultra** trên `gemini.google.com`. Gemini Prime được nối thẳng vào máy tính của bạn qua cổng nội bộ **`127.0.0.1:28765`** nên tự có sẵn trọn bộ quyền **đọc/sửa file, chạy lệnh Terminal, điều khiển trình duyệt/Desktop, chạy Plugins và gọi dàn đệ tử (`agents.spawn`)** mà **KHÔNG cần Tunnel, KHÔNG cần API key**.
* **Đội đệ tử lai (Hybrid Sub-Agents — chạy ngầm song song):**
  1. **Đệ tử Gemini** (`4 Carbon`, `4 Neon`, `4 Hydrogen`…): Chạy ngay trong các tab nền của Chrome Profile Gemini — không cần Tunnel.
  2. **Đệ tử ChatGPT** (`GPT-6 Thinking · Extra high` — *tùy chọn*): Chạy trong Chrome Profile ChatGPT riêng qua một đường hầm bảo mật OpenAI Tunnel (`GemForge Core`).

### Quy tắc cô lập an toàn nếu máy có cài `Chat On Steroids (CoS)`

| Thành phần | GemForge (`GF`) | Chat On Steroids (`CoS`) |
| --- | --- | --- |
| Thư mục dữ liệu | `%APPDATA%\gemforge` | `%APPDATA%\chat-on-steroids` |
| Cổng cầu nối cục bộ | **`28765–28769`** | `8765–8769` |
| Tên plugin trên ChatGPT | **`GemForge Core`** *(Desktop / Plugins)* | `Chat On Steroids Core` |
| Chrome Profile | **Tạo mới riêng cho GemForge** | **Tuyệt đối không đụng `Profile 3` / `Profile 7`** |

> Hai phần mềm có thể mở và chạy song song cùng lúc trên 1 máy mà không bao giờ đụng dữ liệu hay cổng kết nối của nhau.

---

## Phần 2 — Cài Đặt & Thiết Lập Lần Đầu (Chỉ Dùng Gemini — 5 Phút)

### Bước 2.1 — Cài ứng dụng GemForge
1. Chạy file bộ cài **`GemForge-Setup-x64.exe`**.
2. Khi trình cài đặt hỏi phạm vi cài:
   * **Khuyên chọn `Only for me`:** Cài vào `%LOCALAPPDATA%\Programs\GemForge` → những lần cập nhật sau chạy cực nhanh và **không bị hỏi quyền Admin (UAC)**.
   * Nếu chọn `Anyone who uses this computer`: Cài vào `C:\Program Files\GemForge` → mỗi lần cập nhật sẽ hỏi 1 hộp thoại UAC (bấm **Yes**).
3. Mở **GemForge**.

### Bước 2.2 — Tạo Chrome Profile sạch dành riêng cho Gemini
1. Mở Google Chrome → bấm **ảnh đại diện góc trên phải** → chọn **`+ Add`** → đặt tên gợi nhớ (ví dụ **`GF - Gemini`**).
2. Đăng nhập tài khoản Google (**Pro** hoặc **Ultra**) tại `https://gemini.google.com/app`.
3. **Xem tên thư mục thật của profile này:** Gõ **`chrome://version`** lên thanh địa chỉ → `Enter` → ghi nhớ phần cuối dòng **`Profile Path`** (ví dụ `Profile 8` — tuyệt đối tránh `Profile 3` / `Profile 7` của CoS).

### Bước 2.3 — Cài Extension & Kết nối cổng `28765` (`Settings` → `Setup` → `Browser`)
1. Trong GemForge, mở **`Settings` (góc dưới bên trái) → `Setup` → `Browser`** (Phần **A: `Install the extension`**):
   * Chọn **`Chrome`**.
   * Bấm nút **`chrome://extensions`** để copy địa chỉ → dán vào thanh địa chỉ của Chrome **`GF - Gemini`** → `Enter`.
   * Gạt bật **Developer mode** ở góc trên phải Chrome.
   * Quay sang GemForge bấm **`Open extension folder`** → sang Chrome bấm **`Load unpacked`** và chọn đúng thư mục `extension` vừa mở.
   * Bấm nút **`Open Gemini`** trên GemForge để mở `gemini.google.com/app`.
2. Kiểm tra biểu tượng **GemForge** trên thanh tiện ích góc trên phải Chrome:
   * Bình thường nó tự kết nối ngay và hiện **`App reachable · Port 28765`**.
   * Nếu thấy trạng thái **`Disconnected`**, bấm ngay nút **`Connect`** màu nổi ở ngay đầu bảng popup.
3. Khi khung dưới cùng của GemForge sáng xanh **`Extension connected and up to date`**, bấm **`Continue`**.

### Bước 2.4 — Ghép nối tài khoản Google với Chrome Profile (Phần **B: `Where Gemini & workers run`**)
1. Giữ chọn thẻ **`In your browser`** (`Chrome`), sau đó bấm nút **`Pair Gemini Chrome profile`**.
2. GemForge tự mở trang **`Settings` → `Appearance` → `Preferences` → `Gemini accounts and Chrome profiles`**:
   * Chọn gói tài khoản (**`Pro`** hoặc **`Ultra / Carbon`**) và gõ tên gợi nhớ vào ô **`Account name`** (ví dụ `Ultra 1` hoặc `Pro 1`).
   * Bấm **`Pair browser`** → trong cửa sổ chọn thư mục, dán **`%LOCALAPPDATA%\Google\Chrome\User Data`** lên thanh địa chỉ → `Enter` → chọn đúng thư mục **`Profile X`** bạn xem ở Bước 2.2 → bấm **Select Folder**.
   * GemForge hiện **mã 16 ký tự (one-time code)**.
   * Sang cửa sổ Chrome **`GF - Gemini`**, bấm icon **GemForge** → mở mục **`Pair Gemini browser (Pro / Ultra)`** → dán mã 16 ký tự vào ô **`One-time code from GemForge`** → bấm **`Pair this browser`**.
   * Quay lại GemForge bấm **`Check`** (xác nhận đã ghép vĩnh viễn), rồi bấm **`Refresh`** ở dòng **`Available Gemini models`** bên dưới để quét danh sách model thực tế trên web Gemini.

> **Lưu ý quan trọng khi chạy nền:** Giữ cửa sổ Chrome **`GF - Gemini`** **không bị bấm nút `_` Minimize xuống thanh Taskbar** (bạn có thể thu nhỏ gọn ở góc màn hình hoặc để cửa sổ khác che lên trên hoàn toàn bình thường — Chrome vẫn vẽ DOM ổn định).

### Bước 2.5 — Chia sẻ thư mục, Cấp quyền & Bật cầu nối (3 bước cuối trên thanh `Setup`)
Quay lại **`Settings` → `Setup`** và bấm lần lượt trên thanh tiến trình phía trên:

1. **`Folder` (`Pick a folder to share`):** Bấm vòng tròn **`Add`** → chọn thư mục chứa dự án bạn muốn GemForge làm việc (ví dụ thư mục dự án trên ổ đĩa của bạn).
   *(Bắt buộc phải có ít nhất 1 thư mục thì nút `Connect` ở bước sau mới sáng!)*
2. **`Access` (`Choose what GemForge agents can do`):** Chọn **`Full access`** (đọc/sửa file, chạy lệnh Terminal, điều khiển trình duyệt & Desktop). Nếu chỉ muốn làm code + terminal, chọn `Files and terminal`.
3. **`Connect` (`Start the local MCP bridge`):** Bỏ qua `Tunnel` và `API key` (chỉ dùng cho ChatGPT) → bấm vào **`Connect`** trên thanh tiến trình → bấm vòng tròn **`Connect`**.
   * Màn hình tự đánh dấu hoàn tất các bước tùy chọn và chuyển thẳng sang **`Ready` (`You’re all set!`)** → bấm **`Start a chat`** là bắt đầu dùng được ngay!

---

## Phần 3 — (Tùy Chọn) Thêm Dàn Đệ Tử `ChatGPT GPT-6 Thinking · xhigh`

Chỉ làm phần này khi bạn muốn **Gemini Prime** gọi thêm sub-workers **ChatGPT (`GPT-6 Thinking · Extra high`)** cùng sửa code & chạy test song song.

### Bước 3.1 — Tạo Chrome Profile riêng cho ChatGPT
1. Trong Chrome, bấm ảnh đại diện → **`+ Add`** → tạo profile sạch mới (ví dụ **`GF - ChatGPT`** — tuyệt đối không dùng `Profile 3` / `Profile 7` của CoS).
2. Vào `chrome://extensions` trên profile mới này → bật **Developer mode** → bấm **`Load unpacked`** chọn cùng thư mục `extension` của GemForge.
3. Bấm biểu tượng **GemForge** góc trên phải → xác nhận **`App reachable · Port 28765`** (nếu `Disconnected` thì bấm **`Connect`**).
4. Mở `https://chatgpt.com` trên profile này và đăng nhập tài khoản ChatGPT của bạn.

### Bước 3.2 — Tạo OpenAI Tunnel & API key riêng cho GemForge (`Settings` → `Setup`)
1. **`Tunnel` (`Create a tunnel`):**
   * Bấm **`Open Tunnels`** (`platform.openai.com/settings/organization/tunnels`) → tạo **1 Tunnel mới dành riêng cho GemForge** (không dùng chung Tunnel ID của CoS hoặc của máy tính khác).
   * Dán mã `tunnel_...` vào ô **`Tunnel ID — Core plugin`**.
   * **Mục `Desktop control (optional)` (`Tunnel ID — Desktop plugin`):** **Cứ để trống!** Riêng `Core plugin` đã có đầy đủ 100% công cụ lập trình (đọc/sửa/tạo/xóa file, Terminal, Plan, báo cáo cho Gemini Prime).
2. **`API key` (`Create an API key`):**
   * Bấm **`Open API keys`** → tạo Restricted key có quyền **`Tunnels: Read and Use`** → copy và dán vào ô **`Tunnel API key`**.
3. **`Connect`:** Bấm **`Connect`** để bật đồng thời cả Local MCP Bridge (cho Gemini) và OpenAI Tunnel (cho ChatGPT) đến khi trạng thái báo **`Connected`**.

### Bước 3.3 — Thêm `GemForge Core` vào ChatGPT (`Settings` → `Setup` → `ChatGPT`)
1. Tại bước **`ChatGPT`**, bấm **`Open ChatGPT Plugins`** (mở trên cửa sổ Chrome **`GF - ChatGPT`**).
2. Kiểm tra biểu tượng bánh răng **`⚙`** cạnh nút **`Add`**: đảm bảo công tắc **Developer mode** đang bật **ON**.
3. Bấm **`Add` → chọn `Add custom MCP server`** và điền đúng 4 mục:
   * **Name:** Copy y nguyên tên trên thẻ **`GemForge Core`** trong GemForge (bắt buộc đúng từng ký tự).
   * **Description:** Copy mô tả từ thẻ **`GemForge Core`** trong GemForge.
   * **Connection:** Chọn **`Tunnel`**, chọn/dán đúng mã **`Tunnel ID`** vừa tạo.
   * **Authentication:** **Bắt buộc chọn `No authentication`** (vì đường hầm OpenAI Tunnel đã xác thực riêng bằng API key).
   * Tick ô **`I understand and want to continue`** → bấm **`Create as a plugin`**.
4. Nếu ChatGPT hiện trang quyền công cụ (**Permissions**), chọn **Allow all / Always allow** để sub-worker chạy ngầm không bị dừng hỏi xin phép.
   *(Nếu muốn GPT-6 dùng thêm các MCP ngoài cài trong tab `Plugins` của GemForge, vào tab **`Plugins` → `Set up plugins`** để thêm thêm 1 connector **`GemForge Plugins`**).*

### Bước 3.4 — Bật `Sub-agents` và đặt mặc định `GPT-6 Thinking` + `Extra high`
1. **`Settings` → `Workspace`:** Bật công tắc **`Sub-agents`**.
2. **`Settings` → `Agents` → `Models`:**
   * Dòng **`Available ChatGPT models`** → bấm **`Refresh`** để đọc danh sách model từ tab `GF - ChatGPT`.
   * **`Default sub-agent model`** → chọn **`GPT-6 Thinking`**.
   * **`Default sub-agent reasoning`** → chọn **`Extra high`** (`xhigh`).
3. **`Settings` → `Agents` → `Workers`:** Đảm bảo bật **ON** cho cả hai công tắc:
   * **`Allow Gemini workers to edit files and run commands`**
   * **`Allow ChatGPT workers to edit files and run commands`**

---

## Phần 4 — Phân Biệt `Chat` vs `Task` & Cách Chọn Model

### 4.1 — Sự khác nhau cốt lõi giữa `Chat` và `Task` trên Gemini

Trên thanh soạn thảo của Gemini Prime có công tắc chuyển giữa **`Chat`** *(Tiếng Việt: Cuộc trò chuyện)* và **`Task`** *(Tiếng Việt: Nhiệm vụ)*:

| Tiêu chí | Chế độ **`Chat`** (Mặc định) | Chế độ **`Task`** |
| --- | --- | --- |
| Bản chất | Phiên điều phối đầy đủ của **GemForge** trên web Gemini | Chế độ **Tasks đám mây** gốc của Google trên `gemini.google.com` |
| Đọc / Sửa / Tạo file trên máy? | **CÓ (100%)** | **KHÔNG** (GemForge chủ động khóa MCP cục bộ để tránh xung đột thẻ Task) |
| Chạy lệnh Terminal (`npm`, `git`, `python`…)? | **CÓ (100%)** | **KHÔNG** |
| Gọi dàn đệ tử (`GPT-6 xhigh` & `Gemini` workers)? | **CÓ (`agents.spawn`)** | **KHÔNG** |
| Dùng `Plan`, `Goal`, `Loop`, nén tự động `400k`? | **CÓ (100%)** | Không dùng cho luồng MCP |
| **Khi nào nên chọn?** | **99% thời gian: Tạo dự án mới, sửa dự án có sẵn, code, debug, test, điều phối đệ tử** | **Chỉ khi** muốn nhờ Google tự nghiên cứu mạng / tổng hợp báo cáo độc lập trên mây mà **không cần đụng vào file trên máy** |

> **Quy tắc vàng dễ nhớ:**
> * **Tạo dự án mới hay làm dự án có sẵn → LUÔN ĐỂ `Chat`!**
> * Nếu lỡ bấm sang **`Task`**, Gemini sẽ không dùng được bất kỳ công cụ sửa file/terminal nào trên máy — chỉ cần bấm lại nút **`Chat`** ngay trên thanh soạn thảo là khôi phục toàn quyền.

### 4.2 — Hiểu nhanh `Gemini Flagship`, `Gemini Fast` và `4 Carbon` / `4 Neon` / `4 Hydrogen`

* **3 model thực tế của Google (chia tách nghiêm ngặt theo gói tài khoản):**
  * **`4 Carbon`** *(Gói **Ultra**)*: Model suy luận sâu mạnh nhất, chỉ mở cho tài khoản Google AI Ultra.
  * **`4 Neon`** *(Gói **Pro**)*: Model suy luận sâu chủ lực của tài khoản Google AI Pro.
  * **`4 Hydrogen`** *(Gói **Pro**)*: Model nhẹ, tốc độ phản hồi nhanh nhất — hợp tra cứu nhanh, tóm tắt, tác vụ đơn giản.
* **2 bí danh thông minh (Smart Role Aliases — khuyên dùng):**
  * **`Gemini Flagship`:** Tự động chọn **model chủ lực mạnh nhất của đúng tài khoản bạn đang bật** (đang bật tài khoản **Ultra** → tự chọn **`4 Carbon`**; khi chuyển sang tài khoản **Pro** → tự chọn **`4 Neon`**; sau này Google nâng lên thế hệ 5 như `5 Oxygen` → tự nâng cấp mà bạn không phải đổi cài đặt).
  * **`Gemini Fast`:** Tự động chọn model phản hồi nhanh nhất của tài khoản đang bật.
* **Mức độ suy luận (`Low` / `Medium` / `High`):** Để **`High`** khi thiết kế kiến trúc, code phức tạp hoặc sửa bug khó; giảm xuống **`Medium` / `Low`** khi làm tác vụ đơn giản để trả lời nhanh hơn.

---

## Phần 5 — Thực Chiến Làm Việc Từ A–Z: Dự Án Mới vs Dự Án Có Sẵn

### 5.1 — Hiểu 4 chế độ chạy ngay trên thanh soạn thảo

| Nút | Ý nghĩa đơn giản | Khi nào nên dùng |
| --- | --- | --- |
| **`Normal`** | Làm xong 1 lượt rồi dừng chờ bạn xem và ra lệnh tiếp | Làm từng bước, kiểm soát sát từng thay đổi |
| **`Goal`** | Tự động chạy nối tiếp nhiều lượt cho tới khi đạt đúng mục tiêu rồi mới dừng | Giao tính năng hoàn chỉnh, chạy build/test sửa lỗi tới khi pass |
| **`Loop`** | Chạy lặp liên tục theo chỉ dẫn cho tới khi bạn bấm tạm dừng | Tối ưu hóa lặp lại, quét sửa hàng loạt, chạy kiểm thử dài hạn |
| **`Plan`** | Bắt AI lập bảng kế hoạch từng giai đoạn trước khi đụng vào code | **Cực nên dùng trước khi tạo dự án mới hoặc sửa tính năng lớn!** |

### 5.2 — Kịch bản A: Tạo 1 dự án hoàn toàn mới từ con số 0
1. Tạo 1 thư mục trống trên ổ cứng (ví dụ `<thu-muc-lam-viec>\my-new-app`).
2. Trong GemForge, nhìn thanh bên trái ở mục **`Projects`** → bấm dấu **`+`** (`Add a project folder`) → chọn thư mục trống vừa tạo.
3. Bấm **`New chat`** ngay trong Project đó và kiểm tra 3 thứ dưới khung nhập:
   * Công tắc ở **`Chat`** (KHÔNG chọn `Task`).
   * Model ở **`Gemini Flagship`** + **`High`**.
   * Tài khoản đang chọn đúng slot bạn muốn (ví dụ `Ultra 1`).
4. **Bước lập kế hoạch:** Bấm bật nút **`Plan`**, mô tả rõ bạn muốn xây ứng dụng gì (công nghệ, tính năng, giao diện) rồi gửi. Đọc kỹ bảng kế hoạch Gemini đề xuất và chỉnh sửa nếu cần.
5. **Bước thi công:** Khi đã ưng kế hoạch, chuyển sang **`Goal`** (hoặc giữ **`Normal`** nếu muốn duyệt từng bước) và ra lệnh triển khai. Bạn có thể yêu cầu Gemini chia việc cho đội đệ tử, ví dụ:
   > *"Triển khai theo kế hoạch trên. Dùng `agents.spawn` giao 1 ChatGPT worker (`gpt-6-thinking`, `xhigh`) dựng backend & viết test, và 1 Gemini worker dựng giao diện frontend, sau đó tổng hợp và chạy test xác nhận."*

### 5.3 — Kịch bản B: Mở & Phát triển 1 dự án có sẵn
1. Tại thanh trái **`Projects` → bấm `+`** → chọn thư mục gốc dự án có sẵn của bạn.
2. **2 công tắc bảo hiểm khuyên bật trước khi để AI sửa dự án thật:**
   * **`Settings` → `Workspace` → bật `Code checkpoints`:** Tự lưu mốc ảnh chụp code trước khi AI sửa — lỡ không ưng có thể quay lại trong 1 cú click.
   * **`Settings` → `Agents` → `Workers` → bật `Isolate new workers in Git worktrees`:** Nếu dự án có dùng Git, mỗi đệ tử sẽ làm trên một nhánh riêng tách biệt hoàn toàn để không bao giờ ghi đè nhầm code của nhau hay của bạn.
3. Mở chat mới trong Project (luôn giữ chế độ **`Chat`**):
   * Lượt 1: Nhờ Gemini đọc cấu trúc dự án (`README`, `package.json`, các module chính) và tóm tắt hiện trạng trước.
   * Lượt 2: Bấm **`Plan`** để lên phương án nâng cấp/sửa bug → duyệt xong mới cho Gemini + dàn sub-workers (`GPT-6 xhigh` / `Gemini`) tiến hành sửa và chạy test kiểm chứng.

---

## Phần 6 — Làm Việc Dài Không Lo Đứt Mạch: Nén `400k` & Đổi Tài Khoản 1 Chạm

### 6.1 — Tự động nén ở mốc `400,000` tokens (`Compact & Resume`)
* Mặc định tại **`Settings` → `Agents` → `Browser` → `Compact automatically`** đã bật sẵn ở **`400,000` tokens**.
* Khi một phiên chat dài vượt ngưỡng này (hoặc khi bạn bấm vòng tròn **`%`** ở góc dưới khung chat → **`Compact & resume`**), GemForge tự tổng hợp bản bàn giao chuẩn từ kho lịch sử cục bộ (`%APPDATA%\gemforge\sessions\`) và mở phiên mới nối tiếp **giữ nguyên dự án, bảng Plan và ngữ cảnh làm việc** — giúp AI không bị "lú" hay chậm do context quá dài.

### 6.2 — Ghép thêm tài khoản dự phòng & Đổi tài khoản 1 chạm khi chạm Quota
1. Tạo thêm 1 Chrome Profile sạch (ví dụ `GF - Gemini Pro 1`), nạp cùng thư mục `extension` của GemForge và đăng nhập tài khoản Google Pro dự phòng.
2. Vào **`Settings` → `Appearance` → `Preferences` → `Gemini accounts and Chrome profiles`** → chọn **`Pro`**, đặt tên (ví dụ `Pro Backup 1`) → bấm **`Pair browser`** và nhập mã 16 ký tự giống Bước 2.4.
3. Từ giờ bạn có 2 cách đổi tài khoản cực mượt:
   * **Đổi chủ động:** Chọn nhanh ở ô tài khoản ngay trên thanh soạn thảo (`Ultra 1` ↔ `Pro Backup 1`).
   * **Cứu phiên đang chạy dở khi hết Quota:** Ngay khi tài khoản Ultra chạm giới hạn, phía trên khung nhập sẽ tự bật nút 1 chạm **`Switch Account & Resume from Local History`** — bấm 1 cái, GemForge tự đọc lịch sử cục bộ, chuyển sang tài khoản dự phòng và chạy tiếp mạch việc mà không cần tài khoản hết quota phải tóm tắt!

---

## Phần 7 — Các Công Cụ Tăng Lực

* **`Skills` (Thanh bên trái):** Lưu sẵn các bộ hướng dẫn chuyên biệt (chuẩn code, quy trình review, template thiết kế…). Khi chat, gõ `/` hoặc bấm dấu **`+` → `Skills`** để gắn trực tiếp vào câu lệnh.
* **`Plugins` (Thanh bên trái):** Cài thêm các MCP server ngoài (cơ sở dữ liệu, trình duyệt, công cụ chuyên ngành…). Với **Gemini Prime**, cứ bật plugin trong tab này là dùng được ngay cục bộ; nếu muốn **ChatGPT workers** cũng gọi được thì bấm **`Set up plugins`** để đồng bộ `GemForge Plugins`.
* **`Scheduled` (Thanh bên trái):** Hẹn giờ chạy tác vụ định kỳ (ví dụ tự tổng hợp báo cáo, kiểm tra build hằng ngày).
* **`Phone notifications` (`Settings` → `General` → `Phone notifications`):** Gắn **`ntfy`** (miễn phí) hoặc **`Telegram` bot** để điện thoại tự rung báo khi tác vụ dài chạy xong hoặc khi AI cần bạn duyệt quyết định lúc bạn rời khỏi máy.

---

## Phần 8 — Chuyển & Dùng GemForge Trên Thiết Bị Khác Mượt Mà (Multi-PC)

Khi bạn muốn mang GemForge sang **Laptop, PC văn phòng hoặc máy tính mới**, hãy nắm rõ nguyên tắc **tách biệt phần mang theo được và phần gắn riêng từng máy**:

* **Mang sang máy mới tự động bằng file Backup (`Export…` / `Import…`):** Giao diện, ngôn ngữ, chế độ chạy, prompt tùy chỉnh, cài đặt Workers/Compaction, Skills/Plugins, và tùy chọn mang theo API key cá nhân được mã hóa bằng mật khẩu (passphrase ≥ 8 ký tự).
* **KHÔNG copy trực tiếp giữa 2 máy (sẽ thiết lập nhanh trên máy mới trong 2 phút):**
  * File `secrets.bin` (mã hóa bằng khóa DPAPI gắn chặt phần cứng từng máy Windows — copy sang máy khác sẽ không giải mã được).
  * Thư mục dự án cục bộ (`Folder`) và ghép nối Chrome Profile (`Pair browser`).
  * Nếu dùng **ChatGPT workers (`GPT-6 xhigh`)** trên cả 2 máy cùng 1 tài khoản ChatGPT: **mỗi máy BẮT BUỘC có 1 Tunnel ID riêng và 1 `Name for this computer` riêng** (nếu dùng chung 1 Tunnel ID, OpenAI sẽ chia gói tin ngẫu nhiên giữa 2 máy gây lỗi `UNKNOWN_TOOL`!).

### Quy trình 4 bước chuyển sang máy mới siêu mượt (3 phút)

1. **Bước 1 — Xuất Backup trên Máy cũ (30 giây):**
   * Mở **`Settings` → `General` → `Backup` → `Export settings` → bấm `Export…`**.
   * Nếu muốn mang theo các key (API key, token thông báo…), tích tùy chọn kèm key và đặt mật khẩu tối thiểu 8 ký tự → lưu file `.json` mang sang máy mới.
2. **Bước 2 — Cài app & Nhập Backup trên Máy mới (45 giây):**
   * Chạy **`GemForge-Setup-x64.exe`** trên máy mới (nên chọn **`Only for me`**).
   * Vào **`Settings` → `General` → `Backup` → `Import settings` → bấm `Import…`** → chọn file `.json` (nhập mật khẩu nếu có) → xem trước thay đổi và xác nhận.
   * Kéo mã nguồn dự án về máy mới (khuyên đồng bộ code giữa các máy bằng **Git** như GitHub/GitLab thay vì sync thẳng `%APPDATA%\gemforge` qua OneDrive/Google Drive vì dễ khóa file database).
   * Bấm **`Projects` → `+`** (hoặc `Setup → Folder → Add`) để cấp quyền thư mục dự án trên máy mới.
3. **Bước 3 — Ghép Chrome Profile Gemini trên Máy mới (60 giây):**
   * Tạo Chrome Profile sạch mới cho Gemini trên máy mới → nạp extension từ **`Open extension folder`** → vào **`Settings` → `Appearance` → `Preferences` → `Gemini accounts and Chrome profiles`** → bấm **`Pair browser`** ghép profile và bấm **`Refresh`** tại `Available Gemini models`.
   * Vào **`Setup` → `Connect`** → bấm **`Connect`** → dùng Gemini Prime ngay trên máy mới!
4. **Bước 4 — *(Chỉ làm nếu máy mới cũng dùng `GPT-6 xhigh` chung tài khoản ChatGPT với máy cũ)*:**
   * Vào **`Settings` → `Setup` → `ChatGPT`**, bấm mở mục **`Several computers, one ChatGPT account (optional)`** → nhập tên phân biệt cho máy mới vào ô **`Name for this computer`** (ví dụ **`Laptop`**).
   * Tạo **1 Tunnel ID mới riêng cho máy `Laptop`** (không lấy ID của máy cũ) → dán vào **`Setup` → `Tunnel`** → bấm **`Connect`**.
   * Trên ChatGPT (`GF - ChatGPT`), thêm custom MCP server mới với đúng tên **`GemForge Core (Laptop)`** (theo thẻ hiển thị sẵn trong GemForge) → chọn `Tunnel` + `No authentication` → `Create as a plugin`.

> Xem bản rút gọn 3 phút (song ngữ Việt–Anh) tại [MULTI_PC_SETUP_3MIN.md](MULTI_PC_SETUP_3MIN.md).

---

## Phần 9 — Cách Update App & Sửa Nhanh Lỗi Thường Gặp (FAQ)

### 9.1 — Cách Update khi có bản mới (Giữ nguyên 100% dữ liệu & tài khoản)
Toàn bộ tài khoản đã ghép, cài đặt và lịch sử chat nằm trong **`%APPDATA%\gemforge`**, tách rời khỏi thư mục cài app nên cài đè không bao giờ mất dữ liệu:
1. Chạy file bộ cài **`GemForge-Setup-x64.exe`** mới — hoặc nhấn **`Win + R`** chạy lệnh cài đè siêu tốc (bỏ qua các bước Next và tự mở lại app):
   ```text
   "<duong-dan-den>\GemForge-Setup-x64.exe" --updated --force-run
   ```
2. Extension trong Chrome thường sẽ tự nhận bản cập nhật mới; nếu thấy báo phiên bản cũ, chỉ cần mở `chrome://extensions` và bấm nút **Reload (mũi tên xoay tròn)** 1 lần là xong.

### 9.2 — 6 lỗi hay gặp nhất & Cách xử lý trong 5 giây

| Tình huống gặp phải | Nguyên nhân | Cách xử lý ngay |
| --- | --- | --- |
| Nút tròn **`Connect`** ở `Setup` bị mờ, không bấm được | Chưa thêm thư mục nào ở bước **`Folder`** (`0` thư mục) | Bấm mục **`Folder`** trên thanh `Setup` → bấm **`Add`** chọn thư mục dự án → quay lại **`Connect`** |
| Extension trong Chrome báo **`Disconnected`** | Trước đó từng bấm `Disconnect browser` | Bấm biểu tượng **GemForge** góc trên phải Chrome → bấm ngay nút **`Connect`** màu nổi ở ngay đầu popup |
| Gemini trả lời bình thường nhưng **không chịu đọc/sửa file** | Đang gạt nhầm thanh soạn thảo sang chế độ **`Task`** | Bấm đổi công tắc trên thanh soạn thảo từ **`Task`** về lại **`Chat`** |
| Bấm **`Refresh`** danh sách model Gemini báo lỗi | Cửa sổ Chrome của Gemini đang bị bấm **`_` Minimize** xuống Taskbar | Mở lại cửa sổ Chrome Gemini lên màn hình (có thể thu nhỏ gọn hoặc để phía sau app khác, đừng Minimize) rồi bấm **`Refresh`** lại |
| ChatGPT không cho tạo plugin khi chọn OAuth | OpenAI Secure Tunnel không dùng OAuth web công khai | Ở ô `Authentication` bắt buộc chọn **`No authentication`**, tick xác nhận rồi bấm **`Create as a plugin`** |
| Dùng 2 máy chung 1 tài khoản ChatGPT bị báo `UNKNOWN_TOOL` | Hai máy dùng chung 1 Tunnel ID | Tạo **Tunnel ID riêng cho từng máy** và đặt **`Name for this computer`** khác nhau (ví dụ `PC`, `Laptop`) |
