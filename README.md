# GemForge 1.0.2

**Không gian làm việc AI trên máy tính — Gemini điều phối, ChatGPT và Gemini cùng thực hiện công việc trên dự án của bạn.**

GemForge là ứng dụng desktop Electron độc lập, kết nối các phiên Gemini Web và ChatGPT Web với công cụ cục bộ qua Model Context Protocol (MCP). GemForge kế thừa và tùy biến một số ý tưởng kiến trúc bridge/MCP từ dự án upstream Chat On Steroids theo hướng **Gemini Prime + Hybrid Sub-Agent Swarm**. Đây không phải bản cập nhật hay extension dùng chung của Chat On Steroids; hai ứng dụng có định danh, dữ liệu, connector và cổng kết nối riêng.

## Điểm khác biệt

- **Gemini Prime:** mặc định điều phối phiên mới bằng Gemini. Làm việc với tệp, terminal và kế hoạch trong Project thông qua công cụ được cấp quyền; có thể chọn ChatGPT làm Prime khi phù hợp.
- **Hybrid Swarm:** Prime phân chia nhiệm vụ độc lập cho worker ChatGPT hoặc Gemini, nhận báo cáo và tổng hợp kết quả. Worker chạy trong các tab trình duyệt được quản lý; số worker, quyền chỉnh sửa và khả năng chạy nền phụ thuộc cấu hình, tài khoản và điều kiện trình duyệt.
- **Multi-Account Pool:** ghép nhiều tài khoản Gemini được phép sử dụng, ví dụ Ultra, Pro #1 và Pro #2, với các Chrome Profile riêng. Chọn tài khoản và model đã được xác minh trong native picker. Rotate Prime và Compact & Resume hỗ trợ tiếp tục công việc từ lịch sử cục bộ, không phải chuyển nguyên phiên native hay tăng hạn mức nhà cung cấp.
- **Unified Context & Memory Engine (opt-in):** chia sẻ Read Ledger (kiểm chứng SHA-256 freshness kèm receipt / compact diff), Adaptive Context Compiler, Project Intelligence M9c và Project Memory dùng chung cho cả Gemini và ChatGPT Prime/Worker (`Settings → Agents → Models → Unified Context Engine`).
- **Smart Model Routing (opt-in) & tách bạch Context vs Quota:** gợi ý model phù hợp theo nhu cầu MCP thực tế (`Settings → Agents → Models → Smart Model Routing`, mặc định tắt, không tự đổi model/reasoning hay tự gửi lại prompt), đồng thời hiển thị tách biệt ước tính Context cục bộ với Quota tài khoản do nhà cung cấp báo cáo.
- **Tự động hóa có kiểm soát:** Normal / Goal / Loop, Plan, Dual-Brain Verify, Project Lock, Skills, Project Memory và Scheduled. Các chế độ Gemini Worker-first, Context Mode và Code Mode là tùy chọn hỗ trợ, không thay thế việc kiểm tra kết quả.

### Chạy song song, tách biệt

| Thành phần | GemForge |
| --- | --- |
| Định danh ứng dụng | `gemforge`, `com.gemforge.app`, tên hiển thị GemForge |
| Dữ liệu Windows | `%APPDATA%\gemforge` (lịch sử, cấu hình và dữ liệu ứng dụng) |
| Browser bridge | Loopback `127.0.0.1`, cổng chính `28765–28769`; Auto có dải dự phòng `29765–29769`, `39765–39769` |
| Companion | `GemForge browser extension`, version `1.0.2` (build stamp `2ffe281eda74`), bridge protocol `15` |
| Connector ChatGPT | `GemForge Core`, `GemForge Desktop`, `GemForge Plugins`; có thể thêm suffix riêng từng máy |
| Chrome | Profile riêng cho từng tài khoản Gemini, profile ChatGPT riêng khi dùng Hybrid Swarm |

Không dùng lại profile, tunnel, extension hoặc thư mục dữ liệu của Chat On Steroids. GemForge loại trừ `Profile 3` và `Profile 7` khi chọn Chrome Profile Gemini; nếu đã có CoS, tiếp tục giữ nguyên mọi profile dành cho CoS. Tính độc lập về định danh không phải một máy ảo hay ranh giới bảo mật tuyệt đối ở cấp hệ điều hành: vẫn phải kiểm soát quyền đọc/ghi, terminal và Desktop.

## Yêu cầu để bắt đầu

- Máy Windows 10/11 64-bit (hướng dẫn này tập trung vào Windows x64); dung lượng và RAM đủ để chạy GemForge cùng Chrome và số tab worker bạn chọn. Không đặt ra mức RAM tối thiểu chưa được kiểm chứng.
- **Đa nền tảng (macOS / Linux):** cấu hình đóng gói hỗ trợ `macOS 13 Ventura or newer` (chưa ký số / chưa notarize). Trên Linux, trình khởi chạy tĩnh của AppImage có cơ chế dự phòng thêm `--no-sandbox` khi hệ thống tắt `unprivileged user namespaces`; trên Debian/Ubuntu có chính sách hạn chế, ưu tiên gói `.deb` (xem chi tiết tại [`SECURITY.md`](SECURITY.md)).
- Chrome phiên bản **125 trở lên** (theo manifest extension). Kết nối Internet tới dịch vụ AI; tài khoản Gemini Pro hoặc Ultra cho quy trình trong hướng dẫn. Có thể ghép Education / Student nếu tài khoản đó có model được hỗ trợ; không mặc định model hoặc quyền truy cập nào.
- Tùy chọn: tài khoản ChatGPT có quyền dùng custom MCP connector, và tunnel phù hợp, nếu dùng ChatGPT Prime hoặc worker ChatGPT. Nếu workspace quản lý bởi tổ chức, cần admin cấp quyền khi cần.
- Quyền truy cập thư mục dự án do bạn lựa chọn. Đăng nhập tài khoản trong đúng Chrome Profile; không cung cấp mật khẩu Google/ChatGPT hoặc cookie cho GemForge.

## Cài đặt nhanh trong 5 bước

1. **Cài GemForge 1.0.2.** Nhận bộ cài Windows x64 đã được xác minh; tên phân phối thủ công là `GemForge-Setup-1.0.2.exe` (xem lưu ý tên tệp bên dưới). Nếu nâng từ bản thử nghiệm hoặc bản 1.0.x cũ, sao lưu và làm theo hướng dẫn cài đặt đầy đủ trước khi gỡ/cài đè.
2. **Kết nối Chrome.** Tạo profile dành riêng cho GemForge. Trong `Settings → Setup → Browser`, dùng `Open extension folder`; tại `chrome://extensions`, bật `Developer mode` rồi `Load unpacked` đúng thư mục. Kiểm tra popup companion và trạng thái Browser trong GemForge (phiên bản `1.0.2`, build stamp `2ffe281eda74`).
3. **Ghép tài khoản Gemini.** Đăng nhập Gemini trong profile đã chọn. Vào `Settings → Appearance → Preferences → Gemini accounts and Chrome profiles`, chọn tier/tên tài khoản, `Pair browser`, xác nhận mã trong popup đúng profile rồi `Check` và `Refresh` tại `Available Gemini models`. Làm theo hướng dẫn cài đặt để chuẩn bị cửa sổ Gemini chuyên dụng và kiểm tra `Check Gemini placement readiness (read-only)`. Lặp lại với các tài khoản được phép dùng trên profile khác.
4. **Thiết lập Hybrid Swarm (tùy chọn).** Tạo profile ChatGPT riêng, nạp cùng companion, đăng nhập ChatGPT. Trong `Settings → Setup`, cấu hình tunnel và đặt `Name for this computer` nếu dùng nhiều PC. Sau khi chia sẻ thư mục và kết nối ở bước 5, tạo các connector theo thẻ tên/mô tả của GemForge. Không cần tunnel ChatGPT khi chỉ dùng Gemini qua bridge cục bộ.
5. **Tạo Project, kết nối và kiểm tra.** Bấm `+` ở Projects, chọn thư mục thử nghiệm (hoặc thêm thư mục trong bước Folder của Setup). Chọn `Read only` ở bước Access để bắt đầu. Tại `Settings → Setup → Connect`, bấm `Connect` và kiểm tra `Local MCP bridge ready` khi dùng Gemini. Nếu dùng ChatGPT, hoàn tất bước `Add it in ChatGPT` theo hướng dẫn chi tiết. Mở chat trong Project, chọn Gemini `Chat`, yêu cầu đọc một tệp đã biết và tóm tắt, không sửa tệp. Chỉ mở quyền chỉnh sửa, chạy lệnh và Sub-agents khi công việc cần.

> **Lưu ý về bộ cài:** phiên bản chính thức hiện hành là **GemForge 1.0.2 Unified**. Cấu hình NSIS mặc định sinh `GemForge-Setup-x64.exe` cho x64 (`GemForge-Setup-arm64.exe` cho arm64); tên `GemForge-Setup-1.0.2.exe` dùng khi đóng gói/gắn nhãn phân phối thủ công, không thay tên asset mà updater yêu cầu. Chỉ sử dụng bộ cài từ nguồn đáng tin cậy và kiểm tra SHA-256 trước khi chạy.

## Tài liệu

| Tài liệu | Dành cho |
| --- | --- |
| [Bắt đầu nhanh (Quickstart VI)](GF-QUICKSTART-VI.md) | Cài đặt & chạy thử nhanh GemForge 1.0.2 Unified trên máy mới |
| [Cài đặt trên máy mới](docs/GF-INSTALL-NEW-PC.md) | Checklist cài đặt Windows, pair Gemini/ChatGPT, bật Unified Engine & Project Lock |
| [Thiết lập Multi-PC & Suffix](docs/GF-MULTI-PC-SETUP.md) | Dùng chung tài khoản ChatGPT trên nhiều PC với Connector Suffix & bảo vệ routing |
| [Sao lưu & khôi phục](docs/GF-BACKUP-RESTORE.md) | Export/Import cài đặt, dữ liệu cần sao lưu và quy trình rollback |
| [Xử lý sự cố](docs/GF-TROUBLESHOOTING.md) | Chẩn đoán lỗi bridge, extension stamp, pairing, model picker và Multi-PC |
| [Thiết lập môi trường phát triển](docs/GF-DEVELOPMENT-SETUP.md) | Cấu trúc repo, chuẩn build, kiểm thử và quản lý artifact |
| [Cài đặt GemForge 1.0.2 từ A–Z](docs/HUONG_DAN_CAI_DAT_GEMFORGE_DAY_DU.md) | Hướng dẫn chi tiết từng bước: nhiều profile, connector, quyền và smoke test |
| [Sử dụng GemForge thực chiến](docs/HUONG_DAN_SU_DUNG_GEMFORGE.md) | Composer, worker, Goal/Loop, đổi Prime, Skills, Memory, lịch chạy và xử lý sự cố |
| [Thiết lập nhiều PC (tổng quan ngắn)](docs/MULTI_PC_SETUP_3MIN.md) | Backup/Import Settings và ghép kết nối độc lập trên máy thứ hai |
| [Ghi chú phát hành 1.0.2](docs/release-notes/v1.0.2.md) | Các thay đổi của phiên bản 1.0.2 Unified |
| [Mục lục tài liệu](docs/README.md) | Tài liệu hiện hành, kỹ thuật và lịch sử phát triển |

## Build từ mã nguồn (dành cho lập trình viên)

Chuẩn bị Git, Node.js 22 (như CI của repository), npm và Windows PowerShell 5.1. Dùng một checkout phát triển riêng, thư mục `node_modules` thật trong checkout (không dùng symlink/junction trỏ tới bản cài khác).

```powershell
# Mo PowerShell tai thu muc goc repository
npm ci
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node scripts/write-extension-stamp.mjs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm run typecheck
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node node_modules/vitest/vitest.mjs run test/issue-version.test.ts test/whats-new.test.ts test/extension-path.test.ts test/packaging.test.ts
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm run build
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
```

Để tạo bộ cài Windows x64 trên checkout phát triển đã sẵn sàng (cần Internet cho các dependency/tài nguyên đóng gói):

```powershell
npm run dist:x64
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
```

`dist:x64` gọi `scripts/package.mjs`, chuẩn bị native resources, stamp, build, đóng gói và chạy packaged runtime smoke check. Đầu ra theo cấu hình hiện tại là `release/GemForge-Setup-x64.exe`; chỉ phát hành sau khi kiểm định artifact, không coi một lần typecheck hay build thành công là nghiệm thu sản phẩm. Chạy thêm các bộ test phù hợp với thay đổi, chẳng hạn `npm run verify:ci` trên môi trường kiểm thử riêng. Có thể dùng `npm run dev` để phát triển giao diện, nhưng app dev có thể dùng chung dữ liệu GemForge của người dùng hiện tại; không chạy song song với bản cài trên cùng dữ liệu.

Đối chiếu kỹ thuật: [`package.json`](package.json), [`electron-builder.yml`](electron-builder.yml), [`scripts/package.mjs`](scripts/package.mjs), [`src/main/version.ts`](src/main/version.ts), [`src/shared/browser-bridge.ts`](src/shared/browser-bridge.ts), [`src/shared/connector-names.ts`](src/shared/connector-names.ts), [`extension/manifest.json`](extension/manifest.json).

## Sử dụng có trách nhiệm

GemForge điều phối công cụ thực trên máy và tương tác với giao diện web của nhà cung cấp. MCP, ghép tài khoản và các chế độ tự động không cấp thêm quota, không bảo đảm quyền truy cập dịch vụ, và không phải API tự động hóa web chính thức. Chỉ dùng tài khoản, dữ liệu và tác vụ bạn được phép; tuân thủ điều khoản và giới hạn của Gemini, ChatGPT và dịch vụ liên quan. Không đổi tài khoản hoặc dùng worker để né hạn chế tài khoản, rate limit hay quyết định an toàn. Kiểm tra prompt, kế hoạch, diff, lệnh và kết quả; tắt quyền không cần, giữ bí mật và không chia sẻ connector/tunnel với người không tin cậy.

Bản quyền: [All Rights Reserved](LICENSE) — mã nguồn độc quyền, không cho phép sao chép, chỉnh sửa hay phân phối lại khi chưa được phép. Xem [thông báo mã nguồn bên thứ ba & upstream](THIRD-PARTY-NOTICES.txt) và [mục lục tài liệu](docs/README.md).
