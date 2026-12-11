# GemForge 1.0.0

**Không gian làm việc AI trên máy tính — Gemini điều phối, ChatGPT và Gemini cùng thực hiện công việc trên dự án của bạn.**

GemForge là ứng dụng desktop Electron độc lập, kết nối các phiên Gemini Web và ChatGPT Web với công cụ cục bộ qua Model Context Protocol (MCP). GemForge lấy cảm hứng từ kiến trúc bridge/MCP của Chat On Steroids, nhưng được tùy biến theo hướng **Gemini Prime + Hybrid Sub-Agent Swarm**. Đây không phải bản cập nhật hay extension dùng chung của Chat On Steroids; hai ứng dụng có định danh, dữ liệu, connector và cổng kết nối riêng.

## Điểm khác biệt

- **Gemini Prime:** mặc định điều phối phiên mới bằng Gemini. Làm việc với tệp, terminal và kế hoạch trong Project thông qua công cụ được cấp quyền; có thể chọn ChatGPT làm Prime khi phù hợp.
- **Hybrid Swarm:** Prime phân chia nhiệm vụ độc lập cho worker ChatGPT hoặc Gemini, nhận báo cáo và tổng hợp kết quả. Worker chạy trong các tab trình duyệt được quản lý; số worker, quyền chỉnh sửa và khả năng chạy nền phụ thuộc cấu hình, tài khoản và điều kiện trình duyệt.
- **Multi-Account Pool:** ghép nhiều tài khoản Gemini được phép sử dụng, ví dụ Ultra, Pro #1 và Pro #2, với các Chrome Profile riêng. Chọn tài khoản và model đã được xác minh trong native picker. Rotate Prime và Compact & Resume hỗ trợ tiếp tục công việc từ lịch sử cục bộ, không phải chuyển nguyên phiên native hay tăng hạn mức nhà cung cấp.
- **Tự động hóa có kiểm soát:** Normal / Goal / Loop, Plan, Dual-Brain Verify, Project Lock, Skills, Project Memory và Scheduled. Các chế độ Gemini Worker-first, Context Mode và Code Mode là tùy chọn thử nghiệm, không thay thế việc kiểm tra kết quả.

### Chạy song song, tách biệt

| Thành phần | GemForge |
| --- | --- |
| Định danh ứng dụng | `gemforge`, `com.gemforge.app`, tên hiển thị GemForge |
| Dữ liệu Windows | `%APPDATA%\gemforge` (lịch sử, cấu hình và dữ liệu ứng dụng) |
| Browser bridge | Loopback `127.0.0.1`, cổng chính `28765–28769`; Auto có dải dự phòng `29765–29769`, `39765–39769` |
| Companion | `GemForge browser extension`, version `1.0.0`, bridge protocol `15` |
| Connector ChatGPT | `GemForge Core`, `GemForge Desktop`, `GemForge Plugins`; có thể thêm suffix riêng từng máy |
| Chrome | Profile riêng cho từng tài khoản Gemini, profile ChatGPT riêng khi dùng Hybrid Swarm |

Không dùng lại profile, tunnel, extension hoặc thư mục dữ liệu của Chat On Steroids. GemForge loại trừ `Profile 3` và `Profile 7` khi chọn Chrome Profile Gemini; nếu đã có CoS, tiếp tục giữ nguyên mọi profile dành cho CoS. Tính độc lập về định danh không phải một máy ảo hay ranh giới bảo mật tuyệt đối ở cấp hệ điều hành: vẫn phải kiểm soát quyền đọc/ghi, terminal và Desktop.

## Yêu cầu để bắt đầu

- Máy Windows 10/11 64-bit (hướng dẫn này tập trung vào Windows x64); dung lượng và RAM đủ để chạy GemForge cùng Chrome và số tab worker bạn chọn. Không đặt ra mức RAM tối thiểu chưa được kiểm chứng.
- Chrome phiên bản **125 trở lên** (theo manifest extension). Kết nối Internet tới dịch vụ AI; tài khoản Gemini Pro hoặc Ultra cho quy trình trong hướng dẫn. Có thể ghép Education / Student nếu tài khoản đó có model được hỗ trợ; không mặc định model hoặc quyền truy cập nào.
- Tùy chọn: tài khoản ChatGPT có quyền dùng custom MCP connector, và tunnel phù hợp, nếu dùng ChatGPT Prime hoặc worker ChatGPT. Nếu workspace quản lý bởi tổ chức, cần admin cấp quyền khi cần.
- Quyền truy cập thư mục dự án do bạn lựa chọn. Đăng nhập tài khoản trong đúng Chrome Profile; không cung cấp mật khẩu Google/ChatGPT hoặc cookie cho GemForge.

## Cài đặt nhanh trong 5 bước

1. **Cài GemForge 1.0.0.** Nhận bộ cài Windows x64 đã được nhà phân phối xác minh; tên phân phối dự kiến là `GemForge-Setup-1.0.0.exe`. Xem lưu ý tên tệp bên dưới. Nếu nâng từ bản thử nghiệm, sao lưu và làm theo hướng dẫn cài đặt đầy đủ trước khi gỡ bản cũ.
2. **Kết nối Chrome.** Tạo profile dành riêng cho GemForge. Trong `Settings → Setup → Browser`, dùng `Open extension folder`; tại `chrome://extensions`, bật `Developer mode` rồi `Load unpacked` đúng thư mục. Kiểm tra popup companion và trạng thái Browser trong GemForge.
3. **Ghép tài khoản Gemini.** Đăng nhập Gemini trong profile đã chọn. Vào `Settings → Appearance → Preferences → Gemini accounts and Chrome profiles`, chọn tier/tên tài khoản, `Pair browser`, xác nhận mã trong popup đúng profile rồi `Check` và `Refresh` tại `Available Gemini models`. Làm theo hướng dẫn cài đặt để chuẩn bị cửa sổ Gemini chuyên dụng và kiểm tra `Check Gemini placement readiness (read-only)`. Lặp lại với các tài khoản được phép dùng trên profile khác.
4. **Thiết lập Hybrid Swarm (tùy chọn).** Tạo profile ChatGPT riêng, nạp cùng companion, đăng nhập ChatGPT. Trong `Settings → Setup`, cấu hình tunnel và đặt `Name for this computer` nếu dùng nhiều PC. Sau khi chia sẻ thư mục và kết nối ở bước 5, tạo các connector theo thẻ tên/mô tả của GemForge. Không cần tunnel ChatGPT khi chỉ dùng Gemini qua bridge cục bộ.
5. **Tạo Project, kết nối và kiểm tra.** Bấm `+` ở Projects, chọn thư mục thử nghiệm (hoặc thêm thư mục trong bước Folder của Setup). Chọn `Read only` ở bước Access để bắt đầu. Tại `Settings → Setup → Connect`, bấm `Connect` và kiểm tra `Local MCP bridge ready` khi dùng Gemini. Nếu dùng ChatGPT, hoàn tất bước `Add it in ChatGPT` theo hướng dẫn chi tiết. Mở chat trong Project, chọn Gemini `Chat`, yêu cầu đọc một tệp đã biết và tóm tắt, không sửa tệp. Chỉ mở quyền chỉnh sửa, chạy lệnh và Sub-agents khi công việc cần.

> **Lưu ý về bộ cài:** tên phiên bản chính thức là GemForge 1.0.0. Hiện cấu hình NSIS sinh `GemForge-Setup-x64.exe` cho x64 (`GemForge-Setup-arm64.exe` cho arm64), không tự sinh tên có số phiên bản. Nhà phân phối có thể gắn nhãn bản x64 đã xác minh là `GemForge-Setup-1.0.0.exe` cho cài đặt thủ công, nhưng không thay tên asset mà updater yêu cầu. Tài liệu này không xác nhận bộ cài đã được build, ký số hay tải lên; chỉ sử dụng nguồn phân phối đáng tin và kiểm tra phiên bản sau cài.

## Tài liệu

| Tài liệu | Dành cho |
| --- | --- |
| [Cài đặt GemForge 1.0.0 từ A–Z](docs/HUONG_DAN_CAI_DAT_GEMFORGE_DAY_DU.md) | Cài lần đầu, ghép nhiều profile, kiểm tra kết nối, quyền và Project |
| [Sử dụng GemForge thực chiến](docs/HUONG_DAN_SU_DUNG_GEMFORGE.md) | Composer, worker, Goal/Loop, đổi Prime, Skills, Memory, lịch chạy và xử lý sự cố |
| [Thiết lập nhiều PC](docs/MULTI_PC_SETUP_3MIN.md) | Backup/Import Settings và ghép kết nối độc lập trên máy mới |
| [Ghi chú phát hành 1.0.0](docs/release-notes/v1.0.0.md) | Các thay đổi của phiên bản chính thức |
| [Mục lục tài liệu](docs/README.md) | Tài liệu hiện hành, kỹ thuật và lịch sử phát triển |

## Build từ mã nguồn (dành cho lập trình viên)

Chuẩn bị Git, Node.js 22 (như CI của repository), npm và Windows PowerShell 5.1. Dùng một checkout phát triển riêng, thư mục `node_modules` thật trong checkout (không dùng symlink/junction trỏ tới bản cài khác). Các lệnh sau chỉ là hướng dẫn build, không được chạy khi chỉ cập nhật tài liệu:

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

Giấy phép repository: [MIT](LICENSE). Xem [thông báo bên thứ ba](THIRD-PARTY-NOTICES.txt) và [tài liệu kiến trúc](docs/README.md) để biết thêm.
