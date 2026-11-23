# GemForge (`GF`) — Hướng Dẫn Chuyển Máy Thứ 2 Trong 3 Phút / 3-Minute Second-PC Setup Guide

Tài liệu rút gọn giúp đồng bộ **GemForge (`GF`)** sang máy tính thứ 2 (Laptop, PC văn phòng, máy mới) trong **3 phút** theo đúng nhãn giao diện Tiếng Anh hiện tại — giữ nguyên cài đặt ưa thích mà **không xung đột** giữa các máy hay với `Chat On Steroids (CoS)`.

*(Cần xem hướng dẫn cài đặt & sử dụng chi tiết từ A–Z? Xem [HUONG_DAN_CAI_DAT_GEMFORGE_DAY_DU.md](HUONG_DAN_CAI_DAT_GEMFORGE_DAY_DU.md).)*

---

## Phần 1 — Tiếng Việt (3 Phút Hoàn Tất)

### Bước 1 (45 giây) — Xuất `Settings` Backup từ Máy 1
1. Trên **Máy 1**, mở **GemForge → `Settings` → `General` → `Backup` → `Export settings` → bấm `Export…`**.
2. Nếu muốn mang theo các key cá nhân (API key, token thông báo…), tích chọn mang theo key và đặt mật khẩu tối thiểu **8 ký tự** (mã hóa `scrypt` + `AES-256-GCM`).
3. Lưu file `.json` mang sang **Máy 2**.
   * **Tự động chống xung đột đa máy:** File backup tự loại trừ thông số gắn riêng từng phần cứng (thư mục `Folder`, tên máy `Name for this computer`, `Tunnel ID`, ghép nối Chrome Profile `secrets.bin` mã hóa DPAPI) nên 2 máy không bao giờ giành nhầm lệnh của nhau.

### Bước 2 (60 giây) — Cài App, Nhập Backup & Thêm Thư Mục trên Máy 2
1. Chạy bộ cài **`GemForge-Setup-x64.exe`** trên **Máy 2** *(khuyên chọn **`Only for me`** để cài vào `%LOCALAPPDATA%\Programs\GemForge`, dữ liệu tại `%APPDATA%\gemforge`, cổng loopback riêng `28765–28769` — chạy song song an toàn 100% cùng `CoS` cổng `8765`)*.
2. Mở **GemForge → `Settings` → `General` → `Backup` → `Import settings` → bấm `Import…`**, chọn file `.json` từ Bước 1 (nhập mật khẩu nếu có), kiểm tra thay đổi và xác nhận.
3. Đồng bộ mã nguồn dự án sang Máy 2 bằng **Git** (không sync trực tiếp `%APPDATA%\gemforge` qua cloud drive), sau đó bấm **`Projects` → `+`** (hoặc **`Settings` → `Setup` → `Folder` → `Add`**) để chia sẻ thư mục dự án của Máy 2.

### Bước 3 (75 giây) — Ghép Chrome Profile Gemini *(và tùy chọn `GPT-6 xhigh`)* trên Máy 2
1. **Ghép Chrome Profile Gemini (bắt buộc):**
   * Tạo 1 Chrome Profile sạch riêng cho GemForge Gemini trên Máy 2 (**không dùng `Profile 3` / `Profile 7` của CoS**).
   * Vào **`Settings` → `Setup` → `Browser`** → bấm **`Open extension folder`** → mở `chrome://extensions` trên profile vừa tạo → bật **Developer mode** → **`Load unpacked`** chọn thư mục `extension` vừa mở → bấm icon GemForge xác nhận **`App reachable · Port 28765`** *(nếu hiện `Disconnected` thì bấm nút **`Connect`** ngay đầu popup)*.
   * Đăng nhập `https://gemini.google.com/app`, sau đó vào **`Settings` → `Appearance` → `Preferences` → `Gemini accounts and Chrome profiles`** → chọn **`Pro`** hoặc **`Ultra / Carbon`** → bấm **`Pair browser`** chọn đúng thư mục Chrome Profile → nhập mã 16 ký tự trong popup Chrome (`Pair Gemini browser (Pro / Ultra)` → **`Pair this browser`**) → bấm **`Check`** và bấm **`Refresh`** tại **`Available Gemini models`**.
   * Vào **`Settings` → `Setup` → `Connect`** → bấm **`Connect`** → hoàn tất dùng Gemini Prime ngay trên Máy 2!
2. ***(Tùy chọn) Nếu Máy 2 cũng dùng Sub-workers `ChatGPT GPT-6 Thinking · xhigh` chung 1 tài khoản ChatGPT với Máy 1:***
   * Tạo thêm 1 Chrome Profile sạch riêng cho ChatGPT trên Máy 2, **`Load unpacked`** cùng thư mục `extension`, đăng nhập `https://chatgpt.com`.
   * Vào **`Settings` → `Setup` → `ChatGPT`** → mở dòng **`Several computers, one ChatGPT account (optional)`** → nhập tên riêng cho Máy 2 vào ô **`Name for this computer`** (ví dụ **`Laptop`**). Tên connector của Máy 2 sẽ tự động trở thành **`GemForge Core (Laptop)`**.
   * Vào **`Settings` → `Setup` → `Tunnel`** → tạo **1 Tunnel ID mới hoàn toàn riêng cho Máy 2** (**tuyệt đối không dùng chung Tunnel ID với Máy 1** để tránh lỗi `UNKNOWN_TOOL`), dán vào **`Tunnel ID — Core plugin`** *(bỏ trống `Desktop plugin` nếu chỉ cần code/terminal)*, nhập **`API key`** nếu chưa kèm trong backup, rồi bấm **`Connect`**.
   * Trên ChatGPT của Máy 2, bấm **`Add` → `Add custom MCP server`** → dán đúng tên **`GemForge Core (Laptop)`**, mô tả, chọn **`Tunnel`** + Tunnel ID của Máy 2, chọn **`No authentication`**, tick xác nhận → **`Create as a plugin`**.
   * Vào **`Settings` → `Agents` → `Models`** → bấm **`Refresh`** tại **`Available ChatGPT models`** → đặt **`Default sub-agent model`** = **`GPT-6 Thinking`** và **`Default sub-agent reasoning`** = **`Extra high`**.

---

## Part 2 — English (3-Minute Second-PC Setup)

### Step 1 (45s) — Export Settings on PC #1
1. On **PC #1**, open **GemForge → `Settings` → `General` → `Backup` → `Export settings` → `Export…`**.
2. Optionally include saved keys with an **8+ character passphrase** (`scrypt` + `AES-256-GCM`), then transfer the `.json` file to **PC #2**.
   * Machine-specific bindings (local folders, `Name for this computer`, Tunnel IDs, DPAPI-encrypted `secrets.bin`, and Chrome profile pairings) are automatically excluded so two PCs never collide.

### Step 2 (60s) — Install, Import & Add Local Folders on PC #2
1. Run **`GemForge-Setup-x64.exe`** on **PC #2** *(prefer **`Only for me`** to install into `%LOCALAPPDATA%\Programs\GemForge` with isolated data in `%APPDATA%\gemforge` and bridge ports `28765–28769`, coexisting safely alongside `Chat On Steroids` on `8765–8769`)*.
2. Open **`Settings` → `General` → `Backup` → `Import settings` → `Import…`**, pick the `.json` backup, review changes, and confirm.
3. Sync repositories via **Git** and add PC #2's local folder(s) via **`Projects` → `+`** (or **`Settings` → `Setup` → `Folder` → `Add`**).

### Step 3 (75s) — Pair Chrome Gemini Profile *(and Optional Hybrid `GPT-6 xhigh` Workers)* on PC #2
1. **Chrome Gemini Profile (Prime + Gemini Workers):**
   * Create a dedicated Chrome profile on PC #2 (never reuse CoS `Profile 3` / `Profile 7`).
   * In **`Settings` → `Setup` → `Browser`**, click **`Open extension folder`**, open `chrome://extensions` in that profile, turn on **Developer mode**, click **`Load unpacked`**, and verify the toolbar popup reports **`App reachable · Port 28765`** (click the top **`Connect`** button if shown as `Disconnected`).
   * Sign in at `https://gemini.google.com/app`, then open **`Settings` → `Appearance` → `Preferences` → `Gemini accounts and Chrome profiles`** → click **`Pair browser`** → enter the 16-character one-time code in the extension popup (**`Pair this browser`**) → click **`Check`** and **`Refresh`** under **`Available Gemini models`**.
   * Open **`Settings` → `Setup` → `Connect`** and click **`Connect`** to start the local MCP bridge.
2. ***(Optional) Hybrid `GPT-6 Thinking · xhigh` Workers on PC #2 sharing one ChatGPT account:***
   * Create a separate dedicated Chrome profile for ChatGPT on PC #2, load the same unpacked extension, and sign in at `https://chatgpt.com`.
   * In **`Settings` → `Setup` → `ChatGPT`**, expand **`Several computers, one ChatGPT account (optional)`** and set **`Name for this computer`** (for example **`Laptop`**) so this PC publishes **`GemForge Core (Laptop)`**.
   * Provision a **dedicated Secure Tunnel ID for PC #2** (never share a Tunnel ID across PCs), paste it into **`Tunnel ID — Core plugin`**, enter your **`Tunnel API key`** if not imported, and click **`Connect`**.
   * In ChatGPT Plugins, click **`Add` → `Add custom MCP server`**, enter **`GemForge Core (Laptop)`** + description, choose **`Tunnel`** + PC #2's Tunnel ID, choose **`No authentication`**, check consent, and click **`Create as a plugin`**.
   * In **`Settings` → `Agents` → `Models`**, click **`Refresh`** under **`Available ChatGPT models`**, and set **`Default sub-agent model`** to **`GPT-6 Thinking`** and **`Default sub-agent reasoning`** to **`Extra high`**.
