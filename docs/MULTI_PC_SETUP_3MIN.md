# GemForge (`GF`) — Hướng Dẫn Cài Đặt Máy Thứ 2 Trong 3 Phút / 3-Minute Second-PC Setup Guide

Tài liệu ngắn gọn giúp đồng bộ **GemForge** sang máy tính thứ 2 (Laptop, PC văn phòng, máy phụ) trong **3 phút**, giữ nguyên toàn bộ cấu hình ưa thích mà **không xung đột** giữa các máy hoặc với `Chat On Steroids (CoS)`.

---

## Phần 1 — Tiếng Việt (3 Phút Hoàn Tất)

### Bước 1 (45 giây) — Xuất `Settings Backup` từ Máy Chính (PC #1)
1. Trên **Máy 1**, mở **GemForge → Settings → Backup & Restore → Export Settings Backup**.
2. Nếu muốn mang theo các API Key / Plugin Key cá nhân (`openaiApiKey`, `openRouterApiKey`, `ntfyToken`, `plugin:*`), tích chọn **Include saved keys** và đặt mật khẩu tối thiểu **8 ký tự** (mã hóa `scrypt` + `AES-256-GCM`).
3. Lưu file `.json` (`format: "gemforge-settings"`, `version: 1`) sang máy thứ 2.
   - **An toàn đa máy tự động:** File backup tự động **loại trừ** các thông số gắn riêng theo từng phần cứng (`connectorSuffix`, `tunnel`, `roots`, `ui.browserBridgePort`, `mcp.persistentUrls`, `ui.startAtLogin`) để 2 máy không bao giờ giành nhầm lượt gọi tool của nhau.

### Bước 2 (60 giây) — Cài Đặt, Nhập Backup & Đặt `Connector Suffix` trên Máy Thứ 2 (PC #2)
1. Chạy bộ cài **`GemForge-Setup-x64.exe`** trên **Máy 2** (cài độc lập vào `%LOCALAPPDATA%\Programs\GemForge\GemForge.exe`, dữ liệu tại `%APPDATA%\gemforge`, cổng loopback riêng `28765–28769` — chạy song song an toàn 100% cùng `CoS` cổng `8765`).
2. Vào **Settings → Backup & Restore → Import Settings Backup**, chọn file `.json` từ Bước 1 (nhập mật khẩu nếu có kèm keys) và bấm **Import**.
3. Thêm thư mục dự án (`Approved Folders / Roots`) trên ổ cứng của Máy 2.
4. Tại **Settings → Connection → Connector Suffix**, nhập tên định danh riêng cho Máy 2 — ví dụ: **`Laptop`** hoặc **`Office`** (tối đa 32 ký tự chữ/số/khoảng trắng/`._-`, GemForge tự bọc ngoặc đơn):
   - Tên connector xuất bản cho Máy 2 sẽ tự động thành:
     - **`GemForge Core (Laptop)`**
     - **`GemForge Desktop (Laptop)`** *(tùy chọn)*
     - **`GemForge Plugins (Laptop)`** *(tùy chọn)*
5. *(Nếu dùng Sub-agents ChatGPT trên Máy 2)* Tạo một **Secure Tunnel ID mới riêng cho Máy 2** (tuyệt đối **không dùng chung Tunnel ID** với Máy 1 để tránh OpenAI chia tải round-robin gây lỗi `UNKNOWN_TOOL`), dán vào **Settings → Connection** và tạo connector tương ứng mang đúng tên **`GemForge Core (Laptop)`** trên ChatGPT.

### Bước 3 (75 giây) — Ghép Nối Cặp Chrome Profile (Gemini + ChatGPT)
1. Trong **GemForge → Settings → Browser Extension**, bấm **`Open Extension Folder`** để mở thư mục extension đóng gói sẵn (`resources/extension`).
2. **Tạo / Mở Chrome Profile dành riêng cho Gemini** (ví dụ `Profile 8` — không dùng chung Profile 3/7 của CoS):
   - Mở `chrome://extensions`, bật **Developer mode**, bấm **Load unpacked** → trỏ vào thư mục vừa mở ở mục 1.
   - Đăng nhập Google (`gemini.google.com/app`). Trong **GemForge → Settings → Gemini Accounts**, chọn đúng thư mục Chrome Profile đó để **ghép nối vĩnh viễn (`gemini-perm-v1`)**.
   - *(Tùy chọn Multi-Account Failover)* Có thể ghép nối thêm Profile thứ 2 (ví dụ Slot 1 = `Ultra`, Slot 2 = `Pro Dự phòng`) để chuyển đổi 1-click hoặc `Compact & Resume` từ lịch sử cục bộ khi chạm trần quota.
   - Bấm **`Refresh Gemini Models`** để GemForge quét danh sách model động (`Neon`, `Hydrogen`, `Carbon`, `Oxygen`, …) vào `%APPDATA%\gemforge\state\gemini-models.json`.
3. *(Nếu dùng Hybrid ChatGPT Workers)* **Mở Chrome Profile dành riêng cho ChatGPT** (ví dụ `Profile 9`):
   - Vào `chrome://extensions` → **Load unpacked** cùng thư mục extension GemForge và đăng nhập `chatgpt.com`.
   - Profile không mang khóa Gemini sẽ tự động kết nối cổng `28765` ở vai trò **ChatGPT Worker** và gọi đúng connector **`GemForge Core (Laptop)`**!

---

## Part 2 — English (3-Minute Second-PC Setup)

### Step 1 (45s) — Export `Settings Backup` on PC #1
1. On **PC #1**, open **GemForge → Settings → Backup & Restore → Export Settings Backup**.
2. Optionally enable **Include saved keys** with an **8+ character passphrase** (`scrypt` + `AES-256-GCM`) to carry portable API/plugin keys (`openaiApiKey`, `openRouterApiKey`, `ntfyToken`, `plugin:*`).
3. Copy the `.json` backup (`gemforge-settings` v1) to **PC #2**.
   - Machine-specific fields (`connectorSuffix`, `tunnel`, `roots`, `ui.browserBridgePort`, `mcp.persistentUrls`, `ui.startAtLogin`) are automatically stripped so two PCs never intercept each other's tool calls.

### Step 2 (60s) — Install, Import Backup & Set `Connector Suffix` on PC #2
1. Run **`GemForge-Setup-x64.exe`** on **PC #2** (isolated runtime under `%APPDATA%\gemforge` and loopback ports `28765–28769`, coexisting safely alongside `Chat On Steroids` on `8765–8769`).
2. Open **Settings → Backup & Restore → Import Settings Backup**, select the backup `.json`, review any wider-access notice, and confirm.
3. Add PC #2's local workspace folder(s) under **Approved Folders**.
4. In **Settings → Connection → Connector Suffix**, set a unique tag for PC #2 such as **`Laptop`** (GemForge formats the parentheses automatically):
   - **`GemForge Core (Laptop)`**
   - **`GemForge Desktop (Laptop)`** *(optional)*
   - **`GemForge Plugins (Laptop)`** *(optional)*
5. *(For hybrid ChatGPT workers)* Provision a **separate Secure Tunnel ID** (or Cloudflare tunnel) dedicated to PC #2 — **never share one Tunnel ID across two PCs** — and register the connector in ChatGPT under the exact name **`GemForge Core (Laptop)`**.

### Step 3 (75s) — Pair Dedicated Chrome Gemini & Chrome GPT Profiles
1. Click **`Open Extension Folder`** in **GemForge → Settings** to open the packaged `extension` directory.
2. **Chrome Gemini Profile (Prime + Gemini Workers):**
   - Open a dedicated Chrome profile for GemForge Gemini, visit `chrome://extensions` → enable **Developer mode** → **Load unpacked** → select the GemForge `extension` folder.
   - Sign in at `gemini.google.com/app`, pair the profile folder permanently in **GemForge → Settings → Gemini Accounts** (add backup Pro/Ultra slots as needed for 1-click quota failover), and click **`Refresh Gemini Models`**.
3. **Chrome ChatGPT Profile (Hybrid GPT Workers, optional):**
   - Open a separate dedicated Chrome profile for ChatGPT, **Load unpacked** the same GemForge `extension` folder, and sign in at `chatgpt.com`. It automatically binds to port `28765` as the ChatGPT worker surface using **`GemForge Core (Laptop)`**.
