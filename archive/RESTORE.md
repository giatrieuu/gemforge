# Hướng Dẫn Kiểm Chứng & Khôi Phục Archive GemForge 1.0.2 Unified

Thư mục `archive/` lưu toàn bộ lịch sử source tiền-Unified, bằng chứng nghiệm thu M0–M10 / Unified Context Engine / NSIS Installer và dữ liệu benchmark đã được nén bằng **7-Zip LZMA2 (`-mx=7`)** và kiểm chứng toàn vẹn **12.240/12.240 file SHA-256**.

---

## 1. Danh mục gói Archive

| File | Số file | Dung lượng gốc | Dung lượng nén | Tỷ lệ nén | SHA-256 |
|---|---:|---:|---:|---:|---|
| `GF-1.0.2-source-history.7z` | `982` | `56,06 MiB` | `8,19 MiB` | `6,85×` (`−85,40%`) | `f57fdedf048540000b442cba7d1bf30ecb532c8833b27b746c12193cb3e7b63d` |
| `GF-1.0.2-evidence.7z` | `2.288` | `108,93 MiB` | `6,02 MiB` | `18,11×` (`−94,48%`) | `98cf3746bbef772c883a741a01f7d26302f47540ee00d20b3e9583920b1cbcc1` |
| `GF-1.0.2-benchmarks.7z` | `8.970` | `1.607,46 MiB` | `22,04 MiB` | `72,93×` (`−98,63%`) | `67ec4c47f6a2d20841e6218a9adcf476548468b917bbb7a9f3ed16647460c52a` |
| **Tổng cộng** | **`12.240`** | **`1.772,46 MiB`** | **`36,24 MiB`** | **`48,90×` (`−97,96%`)** | Chi tiết từng file nằm trong `ARCHIVE-MANIFEST.json` |

---

## 2. Kiểm tra toàn vẹn trước khi giải nén

Dùng `7z.exe` hoặc `7za.exe` có sẵn trong cache `electron-builder`:

```powershell
$sevenZa = "$env:LOCALAPPDATA\electron-builder\Cache\7zip@1.0.0\7zip-win-x64-a34pt\bin\7za.exe"
& $sevenZa t .\archive\GF-1.0.2-source-history.7z
& $sevenZa t .\archive\GF-1.0.2-evidence.7z
& $sevenZa t .\archive\GF-1.0.2-benchmarks.7z
```

Kiểm tra nhanh SHA-256 của 3 file archive:
```powershell
Get-FileHash .\archive\*.7z -Algorithm SHA256
```

---

## 3. Khôi phục từng nhóm dữ liệu

Luôn giải nén ra một thư mục tạm (ví dụ `C:\Temp\gf-restore`) để tránh làm phình lại workspace chính:

```powershell
$sevenZa = "$env:LOCALAPPDATA\electron-builder\Cache\7zip@1.0.0\7zip-win-x64-a34pt\bin\7za.exe"

# Khôi phục lịch sử source & 38 rollback preimages
& $sevenZa x -y -o"C:\Temp\gf-restore\source-history" .\archive\GF-1.0.2-source-history.7z

# Khôi phục toàn bộ bằng chứng M10 / Unified / Installer Verification
& $sevenZa x -y -o"C:\Temp\gf-restore\evidence" .\archive\GF-1.0.2-evidence.7z

# Khôi phục toàn bộ benchmark M0-M10b & Unified OFF/ON/ABC
& $sevenZa x -y -o"C:\Temp\gf-restore\benchmarks" .\archive\GF-1.0.2-benchmarks.7z
```

Đối chiếu đường dẫn gốc (`originalPath`) và đường dẫn trong archive (`archivePath`) cùng SHA-256 từng file tại `archive/ARCHIVE-MANIFEST.json`.

---

## 4. Lưu ý quan trọng về dữ liệu đã loại trừ & khả năng replay

1. **Không chứa dữ liệu nhạy cảm:** Mọi `secrets.bin`, cookie, token, `config.json` thật, `control-api/`, `native-trial-backup/`, Chrome profile và lịch sử hội thoại cá nhân đều bị loại trừ tuyệt đối.
2. **Không chứa binary/dependency có thể tái tạo:** Các bản sao `node_modules/`, `win-unpacked/`, `GemForge.exe`, `electron.exe`, `app.asar`, `out/` và 11 symlink fixture an toàn (`safety-tests/`, `memory-path-tests/`) không được đưa vào archive.
3. **Giới hạn replay lịch sử:** Các harness M0–M10b cũ vốn trỏ tới `candidate/node_modules` hoặc bản `win-unpacked` lịch sử không thể chạy replay nguyên trạng ngay sau khi giải nén nếu không tái tạo lại `node_modules` (`npm ci`) và biên dịch lại (`electron-vite build`) từ source chính thức ở root repository. Toàn bộ số liệu, manifest, oracle, raw samples và báo cáo đã niêm phong đều nguyên vẹn 100% để đối chiếu độc lập.
