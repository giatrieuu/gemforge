# GemForge 1.0.2 Unified — Bộ Bàn Giao Gọn Nhẹ (Handover Manifests)

Tài liệu này định nghĩa **hai bộ bàn giao tối giản** bằng cách tham chiếu trực tiếp các file chính thức hiện có trong workspace — **không tạo thêm bản sao installer hay bản sao source gây tốn ổ đĩa**.

---

## 1. Bộ `GF-USER` — Dành cho người dùng cuối cài trên Laptop / PC mới

Chỉ cần copy **1 bộ cài** + **các file hướng dẫn Markdown** (~`171 MiB` tổng cộng; thêm `171 MiB` nếu mang kèm bộ cài rollback):

| Thành phần | Đường dẫn trong workspace | Dung lượng | SHA-256 / Ghi chú |
|---|---|---:|---|
| **Installer chính (bắt buộc)** | `release/gemforge-v1.0.2-unified-final/GemForge-Setup-1.0.2.exe` | `170,93 MiB` | `36e479816fa97b09b2a1f5e7957a4be0ef82e96bf4f43ce6ffa3913f9c0fcd31` |
| **Quick Start không cần biết code** | `GF-QUICKSTART-VI.md` | `< 10 KiB` | Hướng dẫn 7 bước đơn giản tự cài trên laptop |
| **Hướng dẫn cài máy mới đầy đủ** | `docs/GF-INSTALL-NEW-PC.md` | `< 15 KiB` | Cài Windows, extension `%APPDATA%\gemforge\extension`, bridge, Unified Context Engine, Project Lock |
| **Hướng dẫn Multi-PC, Connector Suffix & Gemini** | `docs/GF-MULTI-PC-SETUP.md` | `< 15 KiB` | `GemForge Core (LAPTOP)` / `(GT)` / `(PC2)`, Refresh plugin, giới hạn routing & Pair Gemini |
| **Xử lý sự cố thường gặp** | `docs/GF-TROUBLESHOOTING.md` | `< 10 KiB` | `App not reachable`, stamp mismatch `2ffe281eda74`, pairing, SmartScreen |
| **Backup & Rollback** | `docs/GF-BACKUP-RESTORE.md` | `< 10 KiB` | Phân loại dữ liệu được/không được chuyển giữa các máy |
| *(Dự phòng rollback — tùy chọn)* | `release/gemforge-v1.0.2-final/GemForge-Setup-1.0.2.exe` | `170,91 MiB` | `e2954689327d2ce76d95c67c51deac45b5b4a5215296cde897b7d77931f25bcc` |

> **KHÔNG ĐƯỢC ĐƯA VÀO `GF-USER`:** `%APPDATA%\gemforge\secrets.bin`, `config.json` thật, `control-api\token`, Chrome profile, cookie, lịch sử hội thoại cá nhân.

---

## 2. Bộ `GF-DEVELOPER` — Dành cho kỹ sư phát triển & build trên máy mới

Chuyển bằng `git clone` hoặc copy sạch thư mục gốc `E:\Project\gemforge` **loại trừ** `node_modules/`, `out/`, `resources/`, `build/`, `release/`, `outputs/`, `archive/*.7z`, `gemforge-settings-*.json` (~`160 MiB` gồm cả `.git`, hoặc ~`45 MiB` không kể `.git`):

| Thành phần | Đường dẫn | Vai trò |
|---|---|---|
| **Source chính thức 1.0.2 Unified** | `src/` (`763` file) + `extension/` (`33` file, stamp `2ffe281eda74`) | Source đã xác minh khớp bit-for-bit với `out/main/index.js` (`64742328...`) của bản đang cài |
| **Lockfile & cấu hình build** | `package.json`, `package-lock.json`, `tsconfig.json`, `electron.vite.config.ts`, `electron-builder.yml`, `vitest.config.ts`, `.gitignore` | Cài lại dependency chuẩn bằng `npm ci` (không dùng symlink `node_modules`) |
| **Build, stamp & smoke scripts** | `scripts/` (`package.mjs`, `write-extension-stamp.mjs`, `smoke-packaged-runtime.mjs`, `make-icon.mjs`, ...) | Build NSIS Windows x64 và kiểm chứng runtime |
| **Unit & Acceptance tests** | `test/` + `tests/` (`13` bộ regression Unified/1.0.2 tự chứa, không phụ thuộc `outputs/`) | Kiểm thử hồi quy đầy đủ bằng Vitest |
| **Assets & tài liệu kiến trúc** | `pets/`, `artwork/`, `native/`, `AGENTS.md`, `GEMFORGE_ROADMAP.md`, `docs/COS_UPSTREAM_ARCHITECTURE.md` | Quy tắc kiến trúc, CoS coexistence, assets đóng gói |
| **Tài liệu thiết lập Dev & khôi phục** | `docs/GF-DEVELOPMENT-SETUP.md`, `docs/GF-BACKUP-RESTORE.md`, `archive/RESTORE.md`, `archive/ARCHIVE-MANIFEST.json` | Hướng dẫn `npm ci` → `tsc` → `vitest` → `electron-vite build` → `package.mjs` |
| *(Tùy chọn lưu trữ offline)* | `archive/GF-1.0.2-source-history.7z` (`8,19 MiB`), `GF-1.0.2-evidence.7z` (`6,02 MiB`), `GF-1.0.2-benchmarks.7z` (`22,04 MiB`) | Tổng cộng chỉ `36,24 MiB` cho toàn bộ lịch sử & bằng chứng M0–M10 |
