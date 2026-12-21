# GemForge 1.0.2 Unified — Hướng Dẫn Sao Lưu, Di Chuyển & Khôi Phục (Backup & Restore)

Tài liệu này phân loại rạch ròi từng nhóm dữ liệu của **GemForge** dựa trực tiếp trên `src/main/settings-backup.ts`, `src/main/config.ts` và cấu trúc `archive/` đã niêm phong.

---

## 1. Bảng phân loại dữ liệu (Cực kỳ quan trọng)

| Nhóm dữ liệu | Đường dẫn / Nguồn | Trạng thái | Ghi chú thực tế từ source |
|---|---|---|---|
| **File Settings Backup xuất từ ứng dụng** | Xuất qua **Settings → Export settings** (`gemforge-settings` v1 JSON) | **Chuyển sang máy khác ĐƯỢC** | Tự động loại bỏ các trường gắn với máy cũ (`connectorSuffix`, `tunnel`, `browserBridgePort`, `persistentUrls`, `roots`, `startAtLogin`). Tùy chọn mã hóa mật khẩu (`scrypt` + `AES-256-GCM`, >= 8 ký tự) cho `openaiApiKey`, `openRouterApiKey`, `customProviderApiKey`, `ntfyToken`, `plugin:*`. |
| **Bộ cài NSIS & Tài liệu** | `release/gemforge-v1.0.2-unified-final/GemForge-Setup-1.0.2.exe`, `GF-QUICKSTART-VI.md`, `docs/` | **Chuyển sang máy khác ĐƯỢC** | Đối chiếu SHA-256 `36e47981...9c0fcd31` trước khi cài. |
| **Source phát triển sạch** | Repo Git root (`src/`, `extension/`, `test/`, `tests/`, `scripts/`, `package-lock.json`) | **Chuyển sang máy khác ĐƯỢC** | Cài lại `node_modules/` bằng `npm ci` trên máy mới; không copy `node_modules/`. |
| **Thư mục lịch sử phiên, dự án & bộ nhớ cục bộ** | `%APPDATA%\gemforge\sessions\`, `%APPDATA%\gemforge\state\project-memory\`, `%APPDATA%\gemforge\config.json` | **Chỉ backup & restore TRÊN CÙNG MỘT MÁY** | Chứa đường dẫn đĩa cục bộ (`E:\...`), Tunnel ID máy này và lịch sử hội thoại riêng. Không nên copy nguyên khối sang máy khác. |
| **Companion extension đã giải nén** | `%APPDATA%\gemforge\extension\` | **Phải để ứng dụng TẠO LẠI** | GemForge tự đồng bộ lại từ `resources/extension` khi khởi động. |
| **OpenAI Tunnel ID, Connector Suffix, ChatGPT Plugins** | OpenAI Platform + `https://chatgpt.com/plugins` | **Phải TẠO LẠI riêng cho từng máy** | Mỗi máy phải có Tunnel ID riêng và Suffix riêng (ví dụ `(LAPTOP)` vs `(GT)`). |
| **Chrome Profile & Gemini / Browser Pairing** | Chrome User Data + `geminiOwner:*` + `bridgeToken` | **Phải TẠO LẠI trên máy mới** | Ràng buộc với Profile directory, `Local State` digest, `browserId` và cổng loopback của từng máy. |
| **Kho bí mật Windows DPAPI** | `%APPDATA%\gemforge\secrets.bin` | **TUYỆT ĐỐI KHÔNG CHIA SẺ / KHÔNG COPY SANG MÁY KHÁC** | Mã hóa bằng DPAPI của tài khoản Windows cục bộ (không giải mã được trên máy khác và chứa khóa bí mật). |
| **Cookie trình duyệt, token, Control API token** | Chrome `Cookies`, `Login Data`, `%APPDATA%\gemforge\control-api\token` | **TUYỆT ĐỐI KHÔNG CHIA SẺ** | Nguy cơ lộ phiên đăng nhập Google/OpenAI và quyền điều khiển ứng dụng. |

---

## 2. Backup an toàn trên cùng máy tính (trước khi nâng cấp lớn hoặc cài lại Windows)

1. Thoát hoàn toàn **GemForge** (khay hệ thống → **Quit**).
2. **Cách khuyến nghị (di chuyển cấu hình sạch sang máy khác):** Mở GemForge → **Settings → Export settings** → lưu file `.json` (có thể bật mật khẩu >= 8 ký tự nếu muốn mang theo API key).
3. **Backup đầy đủ cho cùng máy tính (khi sửa Windows/ổ đĩa):**
   - Sao lưu riêng thư mục `%APPDATA%\gemforge\sessions\` và `%APPDATA%\gemforge\config.json` ra ổ đĩa cá nhân được bảo vệ.
   - Ghi chú rằng `secrets.bin` chỉ mở lại được trên **cùng tài khoản Windows + cùng máy** (nếu cài lại Windows mới hoàn toàn, hãy xuất Settings Backup có mật khẩu trước, rồi tạo lại pairing sau khi cài Windows).

---

## 3. Phương án Rollback bộ cài GemForge 1.0.2

Workspace luôn bảo toàn **đúng 2 bộ cài đã kiểm chứng**:

| Vai trò | Đường dẫn | SHA-256 | Build stamp |
|---|---|---|---|
| **Bản Unified hiện hành** | `release/gemforge-v1.0.2-unified-final/GemForge-Setup-1.0.2.exe` | `36e479816fa97b09b2a1f5e7957a4be0ef82e96bf4f43ce6ffa3913f9c0fcd31` | `2ffe281eda74` |
| **Bản Rollback dự phòng** | `release/gemforge-v1.0.2-final/GemForge-Setup-1.0.2.exe` | `e2954689327d2ce76d95c67c51deac45b5b4a5215296cde897b7d77931f25bcc` | `662958055b68` |

### Các bước Rollback về bản `1.0.2-final` (`662958055b68`)
1. Thoát hoàn toàn **GemForge** và đóng toàn bộ cửa sổ **Chrome** đang nạp extension GemForge.
2. Chạy `release/gemforge-v1.0.2-final/GemForge-Setup-1.0.2.exe` vào đúng thư mục cài đặt hiện tại (`%LOCALAPPDATA%\Programs\GemForge`).
3. Toàn bộ dữ liệu `%APPDATA%\gemforge` (`config.json`, `secrets.bin`, lịch sử session, pairing) được giữ nguyên (`deleteAppDataOnUninstall: false`).
4. Khởi động lại GemForge → ứng dụng tự đồng bộ `%APPDATA%\gemforge\extension` về stamp `662958055b68` → mở lại Chrome.

---

## 4. Khôi phục Archive Source History, Evidence & Benchmarks (`archive/`)

Mọi hồ sơ lịch sử M0–M10, preimages rollback nguồn 1.0.2, báo cáo nghiệm thu và dữ liệu benchmark đã được nén LZMA2 kèm đối chiếu SHA-256 100% trong thư mục `archive/`:

- `archive/GF-1.0.2-source-history.7z` — lịch sử source tiền-Unified, 38 preimages rollback + `rollback-to-102.cjs`, diff working tree trước đồng bộ, `PROGRAM-SOURCE-MAP.json`, tham chiếu extension `9fb`/`629`.
- `archive/GF-1.0.2-evidence.7z` — toàn bộ báo cáo M10, Unified Context Engine, Installer Verification, Rollback Proof và QA receipts.
- `archive/GF-1.0.2-benchmarks.7z` — toàn bộ benchmark Unified (`BENCHMARK-OFF-ON`, `ABC`, `FINAL-PER-ROLE`, `RAW-SAMPLES-FINAL.jsonl`) và M0–M10b Project Intelligence.
- `archive/ARCHIVE-MANIFEST.json` — danh mục đầy đủ đường dẫn gốc → đường dẫn trong archive cùng SHA-256 từng file.
- `archive/RESTORE.md` — lệnh kiểm tra toàn vẹn `7za t` và giải nén khôi phục từng gói.
