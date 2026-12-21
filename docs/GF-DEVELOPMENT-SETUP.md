# Hướng Dẫn Thiết Lập Môi Trường Phát Triển GemForge Trên Máy Khác

Tài liệu này dành cho kỹ sư tiếp tục phát triển, sửa lỗi, kiểm thử và đóng gói **GemForge (`GF`) 1.0.2 Unified** trên một máy phát triển mới.

---

## 1. Source chính thức cần chuyển

Sau bước chuẩn hóa, **source chính thức duy nhất** của GemForge 1.0.2 Unified nằm tại thư mục gốc repository:

```text
E:\Project\gemforge
```

Thành phần cần chuyển sang máy phát triển khác (qua `git clone` hoặc copy sạch **không mang theo `node_modules/`, `out/`, `release/`, `outputs/`, `archive/*.7z`**):

- `src/` (`763` file TypeScript chính thức của bản 1.0.2 Unified)
- `extension/` (`33` file companion extension, build stamp `2ffe281eda74`)
- `test/` + `tests/` (toàn bộ unit test gốc + 13 bộ acceptance/regression test tự chứa của bản 1.0.2 Unified)
- `scripts/`, `pets/`, `artwork/`, `native/`, `docs/`
- `package.json`, `package-lock.json`, `tsconfig.json`, `electron.vite.config.ts`, `electron-builder.yml`, `vitest.config.ts`, `AGENTS.md`, `GEMFORGE_ROADMAP.md`, `.gitignore`

*(Tùy chọn chuyển kèm `archive/GF-1.0.2-source-history.7z`, `GF-1.0.2-evidence.7z`, `GF-1.0.2-benchmarks.7z` nếu cần tra cứu lịch sử M0–M10; không bắt buộc để phát triển hoặc build.)*

---

## 2. Yêu cầu môi trường & cài đặt Dependencies

- **OS:** Windows 10/11 x64 (PowerShell 5.1+ — lưu ý khi chạy script trong PowerShell 5.1 không dùng `&&` hay `||`, tách lệnh bằng `;` và kiểm tra `$LASTEXITCODE`).
- **Node.js:** Node.js **22 LTS hoặc 24 LTS** (máy tham chiếu dùng `Node.js v24.19.0` kèm `npm`).
- **Git:** Git for Windows (bắt buộc cho unit test worktree và lịch sử).
- **Cài dependencies chuẩn từ lockfile:**

```powershell
Set-Location <path-to-gemforge>
npm ci
```

> **Quy tắc bắt buộc khi đóng gói (xem `AGENTS.md`):**
> **TUYỆT ĐỐI KHÔNG** thay `node_modules/` bằng symlink hay Windows directory junction. `electron-builder` sẽ làm rớt các dependency bắc cầu (như `@modelcontextprotocol/core`) bên trong `app.asar` nếu `node_modules/` là symlink/junction.

---

## 3. Lệnh kiểm tra chuẩn (Typecheck, Test, Build, Stamp)

Tất cả lệnh chạy tại thư mục gốc repository:

### 3.1. TypeScript Typecheck
```powershell
node node_modules/typescript/bin/tsc --noEmit -p tsconfig.json
```

### 3.2. Chạy bộ Regression Unified 1.0.2 (`tests/`) & Unit Tests (`test/`)
```powershell
# Chạy 12 bộ kiểm thử nhanh của bản 1.0.2 Unified (~6 giây)
node node_modules/vitest/vitest.mjs run tests/p0-gemini-picker-drift-and-turn-lifecycle.test.ts tests/unified-context-memory.test.ts tests/chatgpt-modern-model-picker.test.ts tests/p0-native-recovery-acceptance.test.ts tests/p0-2-gemini-inline-delivery.test.ts tests/gf-to-web-and-stop-regression.test.ts tests/extension-and-ui-acceptance.test.ts tests/consolidated-acceptance.test.ts tests/barrier-cancellation-ownership.test.ts tests/p0-1-exec-find-correlation.test.ts tests/t4-functional-correctness.test.ts tests/m10-worktree-fixture.test.ts

# Chạy thêm bộ agents.finish (timeout dài hơn ~2 phút do các mốc 20s fail-closed)
node node_modules/vitest/vitest.mjs run tests/agents-finish-attribution.test.ts

# Chạy một unit test cụ thể trong test/
node node_modules/vitest/vitest.mjs run test/extension.test.ts
```

### 3.3. Đồng bộ Extension Build Stamp
Chạy **trước** mỗi lần build/test extension hoặc đóng gói:
```powershell
node scripts/write-extension-stamp.mjs
Get-Content extension\build-stamp.txt
```
*(Bản 1.0.2 Unified chuẩn cho stamp `2ffe281eda74` trên 32 file nguồn extension.)*

### 3.4. Build Development (Main + Preload + Renderer)
```powershell
node node_modules/electron-vite/bin/electron-vite.js build
```

### 3.5. Đóng gói Windows x64 NSIS Installer & Packaged Runtime Smoke
Pipeline đóng gói chính thức của dự án tự chạy toàn bộ bước `electron` runtime check, `generate-third-party-notices`, `make-icon`, `write-extension-stamp`, `electron-vite build`, tải `tunnel-client` + `ripgrep`, chuẩn bị native prebuilds, chạy `electron-builder --win --x64 --publish never` và tự động chạy `smoke-packaged-runtime.mjs`:

```powershell
node scripts/package.mjs --platform win32 --arch x64
```

Kiểm tra độc lập một bản `win-unpacked` bất kỳ bằng smoke script:
```powershell
node scripts/smoke-packaged-runtime.mjs --platform win32 --arch x64 --root <path-to-win-unpacked>
```

---

## 4. Phân biệt Development và Production & tránh ghi đè Extension đang chạy

| Khía cạnh | Production (Bản cài hằng ngày) | Development / Staging cô lập |
|---|---|---|
| Binary | `%LOCALAPPDATA%\Programs\GemForge\GemForge.exe` | `node_modules\electron\dist\electron.exe` chạy trên `out/` |
| `userData` | `%APPDATA%\gemforge` | Bắt buộc cách ly qua `COS_GEMINI_STAGING=1`, `COS_GEMINI_STAGING_DATA=<temp>\gemini-staging-runtime-*`, `CLF_BRIDGE_PORTS=48765` |
| Extension Chrome | `%APPDATA%\gemforge\extension` | Load riêng từ `<repo>\extension` trong một Chrome profile test riêng |
| Cổng bridge | `28765–28769` (Auto fallback `29765–29769`, `39765–39769`) | `48765` (hoặc `CLF_BRIDGE_PORTS=0` trong Vitest) |

### Quy tắc tránh làm hỏng Extension / App đang chạy
1. **KHÔNG BAO GIỜ** ghi vào `%APPDATA%\gemforge\extension` hoặc chạy installer đè khi Chrome hoặc GemForge production đang mở.
2. Khi chạy thử nghiệm tự động bằng Electron, luôn dùng cờ cách ly chuẩn trong `src/main/gemini-staging.ts` (`COS_GEMINI_STAGING=1`, `COS_GEMINI_STAGING_DATA` có basename bắt đầu bằng `gemini-staging-runtime`, `CLF_BRIDGE_PORTS=48765`) để không bao giờ đụng `config.json`, `secrets.bin`, hay lịch sử chat thật trong `%APPDATA%\gemforge`.
3. Dùng Chrome profile riêng cho từng tài khoản GemForge (tránh các profile đã dành riêng `Profile 3` và `Profile 7`).

---

## 5. Quy tắc giữ Workspace nhẹ lâu dài

1. **Một source chính thức duy nhất** tại root repository (`src/`, `extension/`, `test/`, `tests/`). Không tạo các bản sao candidate chứa nguyên cây `src/` hay `node_modules/` trong `outputs/`.
2. **Mọi dữ liệu thử nghiệm tạm thời** chỉ tạo trong `%TEMP%` (như `os.tmpdir()` trong các bộ test) và dọn trong `finally` / `afterEach`.
3. **Thư mục `release/`** chỉ giữ tối đa **2 bộ cài**: 1 bản đang dùng (`gemforge-v1.0.2-unified-final`) và 1 bản rollback đã xác minh (`gemforge-v1.0.2-final`). Xóa thư mục `win-unpacked` sau khi `smoke-packaged-runtime.mjs` đã xác nhận bộ cài.
4. **Thư mục `archive/`** lưu nén `.7z` LZMA2 các bằng chứng cũ (đã đưa vào `.gitignore` phần `*.7z`) — không giải nén lưu song song lâu dài.
5. **Không commit** `gemforge-settings-*.json`, `/outputs/`, `/release/`, `/release-*/`, `/out/`, `/node_modules/`, `/archive/*.7z`.
