# GemForge 1.0.2 — Hướng dẫn cài đặt từ A đến Z (Windows)

Dành cho người mới: từ bộ cài Windows, tạo Chrome profile riêng, ghép Gemini, tới lần kiểm tra đọc tệp đầu tiên. ChatGPT và tunnel là phần mở rộng tùy chọn nếu dùng Gemini làm Prime (AI chính).

Hướng dẫn đối chiếu mã nguồn trên nhánh `main` (GemForge 1.0.2 Unified). Tên nút GemForge tiếng Anh là nhãn trong source; các thao tác Windows, Chrome và trang Google/OpenAI có thể khác nhẹ theo ngôn ngữ, phiên bản hoặc tài khoản. Không cần đọc source để làm theo.

## 1. Hiểu trước khi cài

GemForge là ứng dụng desktop độc lập, điều phối chat, project, quyền công cụ và lịch sử cục bộ. Gemini Web và ChatGPT Web vẫn sử dụng dịch vụ và tài khoản của nhà cung cấp. GemForge **không phải mô hình AI offline**, không thay thế gói đăng ký Google/OpenAI, không bảo đảm model, quota, tốc độ, quyền tạo connector hay khôi phục thành công mọi phiên.

| Nhu cầu | Cần chuẩn bị |
| --- | --- |
| Gemini Prime dùng công cụ cục bộ | GemForge, Chrome, tài khoản Gemini hợp lệ, extension và enrollment |
| Thêm Gemini worker hoặc tài khoản dự phòng | Profile riêng và enrollment cho từng tài khoản; Sub-agents khi cần |
| ChatGPT Prime hoặc GPT worker dùng công cụ máy | Tài khoản ChatGPT phù hợp, browser kết nối, Core connector và tunnel |
| ChatGPT dùng desktop hoặc plugin ngoài | Quyền tương ứng; Desktop và Plugins là connector tùy chọn |

**Bắt đầu với một tài khoản Gemini, quyền đọc và một project thử nghiệm.** Chỉ mở rộng sau khi kiểm tra thành công. Dùng tài khoản của chính mình hoặc được tổ chức cho phép; không đổi tài khoản để né quota, chia sẻ danh tính trái phép hay vượt điều khoản nhà cung cấp.

### Chuẩn bị

- Windows tương thích với bộ cài được phát hành, đúng kiến trúc x64 hoặc ARM64. Không suy diễn mức RAM/CPU tối thiểu hoặc cam kết mọi bản Windows từ tài liệu này.
- Google Chrome **125 trở lên** (yêu cầu manifest); nên dùng Chrome đã cập nhật. Luồng enrollment Gemini dưới đây dùng Chrome chính thức.
- Internet, quyền cài đặt phù hợp, tài khoản Google đã đăng nhập được vào Gemini. Nếu dùng GPT, cần thêm ChatGPT và quyền custom MCP apps/plugins, OpenAI Platform theo workspace.
- Thư mục thử nghiệm không có dữ liệu mật hay khóa API.

## 2. Chuyển từ bản thử nghiệm 2.1.54 hoặc bản 1.0.x cũ sang 1.0.2

Nếu chưa từng cài, chuyển đến mục 3. Số phiên bản chính thức 1.0.2 nhỏ hơn 2.1.54; nếu nâng từ 2.1.54, không coi đây là một lần tự động update thông thường. **Sao lưu trước, gỡ chương trình cũ sau.** (Khi nâng từ 1.0.0/1.0.1 lên 1.0.2 Unified, vẫn khuyến nghị sao lưu trước và đóng Chrome để cập nhật extension sạch.)

Trước cả hai lớp sao lưu bên dưới, ngừng giao việc mới và xác minh công việc đang chạy đã kết thúc an toàn. Nếu bản đang dùng có Operator Recovery Panel (trong 1.0.2 nằm ở **Settings → Agents → Browser → Browser & history**), chọn **Pause new admissions**, sau đó **Refresh**. Chỉ tiếp tục chuyển phiên bản khi thấy **Rollback Quiescence: QUIESCENT (verified current · admissions paused durably)**, các store có thẩm quyền khỏe, không còn công việc chưa giải quyết hoặc kết quả chưa xác định (Unknown). Nếu trạng thái stale/unavailable, draining/blocked, còn pending hoặc Unknown, dừng chuyển phiên bản; đối chiếu tác dụng thực tế của thao tác và giải quyết có chủ đích, không tự gửi lại, xóa ledger hay reset để làm mất cảnh báo. Không giả định bản 2.1.54 có panel này. Nếu không có panel, kiểm tra chat, worker, lịch chạy và thao tác còn dang dở thủ công; nếu không xác minh được trạng thái an toàn, chưa gỡ/cài. Panel không tự backup, restore hay đổi phiên bản.

### 2.1. Sao lưu hai lớp

**A. Export cài đặt:** trong bản đang dùng, nếu có chức năng này, vào **Settings → General → Backup → Export settings → Export…**. Hộp thoại **Export settings** có **Include saved keys**. Chỉ bật nếu cần các khóa được phép xuất. Nhập **Passphrase**, **Passphrase again** (tối thiểu 8 ký tự; nên dài và mạnh), rồi **Export**, lưu JSON ở nơi an toàn.

Ở 1.0.2, JSON backup không mang các approved folders, lịch sử chat đầy đủ, tunnel/connector ID, suffix máy, cổng bridge, bridge token hoặc Gemini enrollment. Các khóa API/plugin thuộc danh sách cho phép mới được xuất tùy chọn, mã hóa bằng passphrase. Mất passphrase thì không thể khôi phục phần khóa. Export cài đặt **không thay thế** sao lưu dữ liệu đầy đủ.

**B. Sao lưu nguyên thư mục dữ liệu:**

1. Sau khi xác minh an toàn như trên và export cài đặt nếu có, thoát hẳn GemForge, kể cả biểu tượng system tray (đóng cửa sổ không nhất thiết đã thoát).
2. Nhấn Win + R, nhập `%APPDATA%`, Enter; tìm thư mục **gemforge**. Đường dẫn Windows thông thường là `%APPDATA%\gemforge`.
3. Sao chép cả thư mục sang nơi riêng có ngày tháng, không nằm trong thư mục nguồn hoặc thư mục chương trình sắp gỡ. Kiểm tra bản sao tồn tại, đọc được và có dữ liệu dự kiến. Không di chuyển/xóa bản gốc. Nếu chưa có bản sao hợp lệ, dừng chuyển phiên bản.
4. Sao lưu riêng các project thực tế bằng Git hoặc phương pháp sao lưu phù hợp. Giữ nguyên Chrome profile riêng; không sao chép cookie/profile của người khác.

Source 1.0.2 đặt `userData` là `appData/gemforge`; `config.json` chứa cài đặt không bí mật, `secrets.bin` chứa dữ liệu được OS bảo vệ. Bản sao toàn thư mục có thể chứa lịch sử và thông tin nhạy cảm; không gửi lên chat, repo hoặc nơi công cộng. Bí mật mã hóa có thể không đọc được ở máy/Windows user khác hoặc khi khóa hệ điều hành thay đổi.

### 2.2. Gỡ chương trình cũ

1. Sau khi sao lưu, mở quản lý ứng dụng của Windows (Settings → Apps; tên Installed apps / Apps & features tùy phiên bản). Tìm đúng GemForge bản thử nghiệm, chọn Uninstall.
2. Chỉ gỡ chương trình. Nếu trình gỡ đưa ra tùy chọn xóa dữ liệu người dùng, không chọn. Không xóa thủ công `%APPDATA%\gemforge`, không xóa Chrome profile.
3. Kiểm tra dữ liệu và bản sao vẫn còn rồi mới cài 1.0.2.

Cấu hình NSIS 1.0.2 có `deleteAppDataOnUninstall: false`. Đây không phải bằng chứng trình gỡ của mọi bản thử nghiệm cũ giữ nguyên dữ liệu; cũng không bảo đảm tương thích khi hạ số phiên bản. Nếu app mới không đọc được dữ liệu, thoát app, giữ riêng cả backup trước chuyển phiên bản và dữ liệu mới, hỏi người phát hành cách phục hồi. Không ghi đè backup khi app mở hoặc bấm `Start fresh…` khi chưa hiểu hậu quả.

*Nguồn:* [electron-builder.yml](../electron-builder.yml), [src/main/index.ts](../src/main/index.ts) (`app.setPath('userData', …)`), [config.ts](../src/main/config.ts) (`initConfigPath`), [secrets.ts](../src/main/secrets.ts), [settings-backup.ts](../src/main/settings-backup.ts), [index.html](../src/renderer/index.html) (Backup và nơi gắn recovery panel), [operator-recovery-panel.ts](../src/renderer/operator-recovery-panel.ts) (safe version-change checklist, verified current quiescence).

## 3. Cài GemForge 1.0.2

### 3.1. Bộ cài đúng

Tên phân phối thủ công là **`GemForge-Setup-1.0.2.exe`**. Chỉ dùng tệp từ nguồn đáng tin cậy, đã xác minh SHA-256 là 1.0.2 đúng kiến trúc. Tên tệp không tự chứng minh phiên bản hay nguồn gốc.

**Phân biệt tên phân phối và tên đầu ra build:** `electron-builder.yml` đặt `GemForge-Setup-${arch}.${ext}`. Đầu ra Windows x64 theo cấu hình là `GemForge-Setup-x64.exe` (ARM64: `GemForge-Setup-arm64.exe`). Tên có `1.0.2` chỉ dùng nếu người phát hành đặt tên đó cho đúng bộ cài đã xác minh. Nếu chưa có tệp đáng tin cậy, xin bộ cài từ người phát hành.

### 3.2. Cài và mở app

1. Đóng GemForge cũ nếu còn chạy. Mở EXE đã xác minh. Nếu Windows cảnh báo bảo mật, kiểm tra nguồn, chữ ký/hash nếu người phát hành cung cấp; không vô hiệu hóa bảo vệ Windows cho tệp không rõ nguồn.
2. Theo trình cài NSIS, chọn vị trí chương trình phù hợp và xác nhận. Cấu hình cho phép chọn thư mục cài, cài theo user (không mặc định per-machine), tạo shortcut Desktop và Start Menu tên GemForge.
3. Mở **GemForge** từ shortcut. Giữ app chạy trong quá trình thiết lập, kiểm tra thông tin phiên bản khi có hiển thị phải là 1.0.2.
4. Nhấn **Settings** ở cuối sidebar. Nếu muốn tiếng Việt: **Appearance → Preferences → Language → Tiếng Việt**. Có thể tìm các mục theo nhãn tiếng Anh bằng **Search settings…** khi giao diện English.
5. Vào **Settings → Agents → Models → New-chat provider**, chọn **Gemini** cho luồng chính. ChatGPT và AGY là các lựa chọn khác khi đã thiết lập tương ứng.

Các trang Setup có thể tự chuyển khi bước hoàn thành; một số nút chỉ xuất hiện theo provider/quyền. Với Gemini, remote tunnel không bắt buộc cho bridge cục bộ.

*Nguồn:* [package.json](../package.json), [version.ts](../src/main/version.ts) (APP_VERSION 1.0.2, BRIDGE_PROTOCOL 15), [electron-builder.yml](../electron-builder.yml), [index.html](../src/renderer/index.html).

## 4. Tạo Chrome profile riêng cho từng tài khoản

Chrome profile chứa phiên đăng nhập, cookie và extension riêng. Nó khác tài khoản Google và khác **Setup profile** trong GemForge (lưu bộ tunnel ID/API key ChatGPT).

| Tên hiển thị tự đặt | Tài khoản thật | Profile |
| --- | --- | --- |
| GemForge Ultra | Gemini Ultra hợp lệ | Một profile Chrome mới riêng |
| GemForge Pro #1 | Gemini Pro thứ nhất | Một profile mới riêng |
| GemForge Pro #2 | Gemini Pro thứ hai, nếu được phép | Một profile mới riêng |
| GemForge GPT | ChatGPT, nếu cần | Profile riêng, không phải Gemini |

Đây là ví dụ bố trí Multi-Account Pool, không phải ba slot có sẵn hoặc bắt buộc. Chỉ có Pro thì dùng một Pro. Education / Student cũng có tier riêng.

Thực hiện cho từng tài khoản:

1. Mở Chrome, dùng trình quản lý profile (biểu tượng avatar) để thêm profile mới, đặt tên dễ phân biệt. Không nhập dữ liệu/extension cá nhân không cần thiết vào profile chuyên dụng.
2. Mở đúng cửa sổ profile, truy cập `https://gemini.google.com/app` và đăng nhập Google được phép dùng cho slot đó. Với GPT, truy cập `https://chatgpt.com/` và đăng nhập ChatGPT. Hoàn tất xác minh trực tiếp trên trang nhà cung cấp.
3. Kiểm tra đúng tài khoản và gói. Không chọn Ultra trong GemForge nếu tài khoản thật không có quyền.
4. Trong cửa sổ Gemini đó, mở `chrome://version`, ghi lại **Profile Path**. Thông thường Windows dùng `%LOCALAPPDATA%\Google\Chrome\User Data\Profile N` hoặc `Default`. Tên hiển thị tự đặt không phải tên thư mục.
5. Chọn profile Chrome thật đã đăng ký, không chọn thư mục cha `User Data`, thư mục tự tạo, profile cá nhân hay profile chép từ máy khác. **Các profile dành riêng (`Profile 3` và `Profile 7`) bị loại trừ.** Không đổi tên thư mục để né kiểm tra. Nếu Chrome cấp tên bị loại trừ, dùng profile mới hợp lệ khác.

Giữ riêng các phiên, không trộn GPT vào profile Gemini đã enroll. Google/ChatGPT có thể yêu cầu đăng nhập lại khi phiên hết hạn; GemForge không cung cấp tài khoản và không cần bạn đưa mật khẩu cho AI.

*Nguồn:* [gemini-chrome-profiles.ts](../src/main/gemini-chrome-profiles.ts) (profile registry và tên bị loại trừ), [ipc.ts](../src/main/ipc.ts) (`gemini:enrollmentStart`), [index.html](../src/renderer/index.html).

## 5. Cài extension đúng profile và đúng build

### 5.1. Lấy thư mục chính xác

1. Mở **Settings → Setup → Browser**, chọn **Chrome**. Tại **Install the extension**, nhấn **Open extension folder**.
2. File Explorer mở thư mục được app chọn. Nếu cần xem đường dẫn, mở **Need help?** (có đường dẫn và **Download extension ZIP**). Ưu tiên thư mục app mở cho bản hiện tại, không dùng bản ZIP cũ hoặc không rõ nguồn.
3. Với cài đặt Windows thông thường của source này, thư mục ổn định là **`%APPDATA%\gemforge\extension`**; app materialize từ `resources\extension` của gói cài. Luôn lấy đường dẫn thực tế từ nút mở. Thư mục phải trực tiếp chứa `manifest.json`, version `1.0.2` (build stamp `2ffe281eda74`), manifest v3. Nếu không thấy manifest, kiểm tra cài đặt, đừng chọn thư mục cha.
4. Gói đóng có cơ chế ghi `build-stamp.txt` để so build. Không tự tạo/sửa stamp hoặc manifest để làm mất cảnh báo.

### 5.2. Load unpacked trong từng profile

1. Mở đúng Chrome profile, nhập `chrome://extensions`.
2. Bật **Developer mode**, chọn **Load unpacked**.
3. Chọn thư mục trực tiếp chứa manifest ở mục 5.1, không chọn EXE, ZIP, `resources` hay thư mục cha.
4. Kiểm tra có một extension **GemForge browser extension** (tên rút gọn GemForge) `1.0.2`, đang bật. Nếu đã cài bản GemForge cũ, ưu tiên cập nhật/reload extension hiện có từ đúng thư mục khi không có công việc đang chạy, tránh cài trùng. Không sửa extension của profile khác.
5. Nếu cần, ghim biểu tượng GemForge từ menu extensions (mảnh ghép). Mở trang Gemini/ChatGPT tương ứng; reload trang nhàn rỗi sau cài. Kiểm tra Site access cho đúng website. Lặp các bước ở từng profile được phép.

### 5.3. Kiểm tra chấm trạng thái, version, stamp

Mở popup GemForge trong Chrome:

| Trạng thái | Ý nghĩa và xử lý |
| --- | --- |
| **App reachable · Port …** (pill/chấm xanh) | Bridge truy cập được, pair cơ bản và tương thích; chưa chứng minh enrollment Gemini hay ghi/gửi chat |
| **Looking for the app** / **Port … · connecting** | Đang tìm hoặc ghép bridge; giữ app mở |
| **App not reachable** | Kiểm tra app, extension, cổng; **Try again** nếu có |
| **Disconnected** | Đã ngắt; dùng **Connect** khi muốn nối lại đúng app/profile |
| **Version mismatch** | Cập nhật/reload extension nhàn rỗi từ đúng thư mục, không bỏ qua mismatch |

Setup hiển thị **Extension connected and up to date** hoặc **Extension installed and up to date** khi extension được nhận diện. Nếu **Update your extension** / **Extension version could not be verified**, dùng lại thư mục app và reload khi nhàn rỗi. Mục Gemini readiness (mục 6) còn báo **Extension build …, MAIN expects …** nếu có stamp; hai giá trị phải khớp (`2ffe281eda74` trên bản 1.0.2 Unified). `unknown` không phải bằng chứng khớp. Protocol nội bộ là 15; chỉ trùng `1.0.2` hoặc chấm xanh không chứng minh mọi hoạt động đã sẵn sàng.

Mở **Advanced** trong popup nếu cần xem chẩn đoán. Không công khai thông tin nhạy cảm.

### 5.4. Cổng localhost và fallback

Vào **Settings → Agents → Browser → Browser & history → Browser bridge port**; để **Auto**:

- Dải chính: 28765–28769.
- Fallback Auto: 29765–29769, sau đó 39765–39769.
- Chế độ fixed port trong UI chỉ có 28765–28769; không sửa file để ép fallback hoặc cổng staging.

Extension và bridge dùng loopback `127.0.0.1`; Windows đôi khi dành trước cả dải cổng. Không cần mở port ra Internet, port-forward router, tắt firewall hay sửa manifest. Nếu fixed port bị chiếm, chọn Auto hoặc cổng chính còn trống. Khi Setup báo **Browser bridge could not start**, xem lý do cụ thể. Sau đổi cổng, kiểm tra lại popup/enrollment; không đảm bảo kết nối cũ luôn tự phục hồi.

*Nguồn:* [extension-path.ts](../src/main/extension-path.ts) (`extensionDir`, `shippedExtensionBuild`, `preservesSharedExtension` hiện trả false), [manifest.json](../extension/manifest.json), [messages.json](../extension/_locales/en/messages.json) (`extension_name`), [background.js](../extension/background.js), [popup.html](../extension/popup.html), [popup.js](../extension/popup.js), [setup-browser.ts](../src/renderer/setup-browser.ts), [browser-bridge.ts](../src/shared/browser-bridge.ts), [write-extension-stamp.mjs](../scripts/write-extension-stamp.mjs).

## 6. Enrollment Gemini lần đầu

Pair bridge ở mục 5 chưa phải cấp quyền Gemini. Mỗi profile cần người dùng phê duyệt riêng.

### 6.1. Ghép một tài khoản

1. Giữ mở đúng Chrome profile đã cài extension và đăng nhập Gemini bằng tài khoản dự kiến.
2. Vào **Settings → Appearance → Preferences → Gemini accounts and Chrome profiles**. Nếu Setup ở bước chọn nơi chạy Gemini có nút **Pair Gemini Chrome profile**, dùng nút này để tới phần enrollment. Chọn **In your browser** cho luồng Chrome riêng.
3. Chọn tier **Pro**, **Ultra / Carbon** hoặc **Education / Student** đúng với tài khoản. Điền **Account name** (tùy chọn, tối đa 80 ký tự), ví dụ `GemForge Pro #1`.
4. Bấm **Pair browser**. Hộp **Choose a Gemini Chrome profile folder** cho chọn profile thật đã ghi từ `chrome://version`. Hộp **Approve the Gemini browser profile?** xuất hiện. Kiểm tra đúng profile/tier rồi **Approve this exact Gemini profile**; nếu sai chọn Cancel.
5. Hộp **Pair the Gemini extension in the chosen Chrome profile** cung cấp mã 16 ký tự hex dùng một lần, **hết hạn sau 2 phút**. Giữ kín mã. Bấm OK và mở popup GemForge trong chính profile đã chọn.
6. Mở **Pair Gemini browser (Pro / Ultra / Education)**; nhập **One-time code from GemForge**, nhấn **Pair this browser**. Phản hồi thành công có dạng **Paired … permanently (auto-renews across restarts).** Nếu mã hết hạn/bị từ chối, bắt đầu pairing mới trong app, không thử ở profile khác.
7. Trở lại GemForge, nhấn **Check**. Kiểm tra số **paired Gemini accounts · … verified**, tên/tier/profile, trạng thái **Workers active** hoặc **Workers paused (pairings retained)**. Paired nhưng không verified chưa phải sẵn sàng.

### 6.2. Chuẩn bị cửa sổ chuyên dụng và kiểm tra readiness

1. Trong profile Gemini đó, mở `https://gemini.google.com/app` trong cửa sổ sạch chỉ có tab Gemini phù hợp, không có tab ghim hoặc trang khác. Giữ cửa sổ **không thu nhỏ (unminimized)**; có thể ở sau app khác, không cần chiếm focus.
2. Mở popup → **Pair Gemini browser (Pro / Ultra / Education)**. Nếu chưa đăng ký cửa sổ chuyên dụng, bấm **Prepare dedicated Gemini window**. Thao tác chuẩn bị này không gửi prompt. Nếu bị từ chối, kiểm tra grant và cửa sổ.
3. Bấm **Check Gemini placement readiness (read-only)**. Kết quả sẵn sàng có dạng **Gemini placement ready (permanent pairing · runs in background while dedicated window is unminimized).**
4. Nếu **Waiting for a fresh eligible poll**, giữ app/profile mở và kiểm tra lại. Nếu build khác, reload extension nhàn rỗi rồi Check. Nếu cửa sổ thiếu, thay đổi hoặc cần unminimize, khôi phục cửa sổ sạch; nếu worker paused, Resume khi thực sự muốn cho phép chạy.

Readiness kiểm tra grant, build, cửa sổ và poll; không tự khởi động worker hay chứng minh model đã trả lời. Không bấm Pair/Prepare liên tục khi có việc đang chạy.

### 6.3. Enrollment có lưu qua restart?

Main lưu snapshot danh tính, digest bằng chứng, slot và lựa chọn vào **`%APPDATA%\gemforge\secrets.bin`** bằng Electron safeStorage (Windows DPAPI). Main khôi phục snapshot khi khởi động; extension làm mới bằng chứng phiên theo profile được phê duyệt. Bằng chứng phiên không phải mật khẩu Google.

Cơ chế dài hạn **không bảo đảm tuyệt đối**: cần cùng môi trường bảo mật Windows, dữ liệu còn đọc được, profile/extension đúng, tài khoản không đổi và bridge hoạt động. Đổi máy/user, xóa profile/extension storage, đổi tài khoản, revoke, hỏng dữ liệu hoặc mismatch có thể đòi xác minh/ghép lại. Không sửa hay chia sẻ `secrets.bin` để chữa lỗi.

- **Pause / Resume**: trạng thái tạm dừng/cho phép Gemini workers chung, không riêng slot đang chọn; giữ pairing. Popup cũng có **Pause Gemini workers (keep pairing)** khi grant được chấp nhận.
- **Unpair**: chọn đúng slot ở danh sách quản lý (Gemini account to unpair), nhấn **Unpair**, xác nhận **Unpair browser**. Chỉ bỏ bằng chứng tài khoản đó theo logic revoke, không dùng để đổi tài khoản thường ngày.
- Nếu app báo khóa đã lưu không đọc được, thử restart bình thường. **Start fresh…** là lựa chọn reset có hậu quả; giữ backup và chỉ dùng khi hiểu rõ.

*Nguồn:* [index.html](../src/renderer/index.html) (Preferences), [main.ts](../src/renderer/main.ts) (`paintGeminiEnrollmentStatus` và handler), [ipc.ts](../src/main/ipc.ts) (enrollmentStart/Status/Select/Revoke), [gemini-main-browser-owner.ts](../src/main/gemini-main-browser-owner.ts) (`beginNativePairing`, snapshot/restore), [bridge.ts](../src/main/bridge.ts) (enroll claim/challenge và lưu secrets trước trả proof), [secrets.ts](../src/main/secrets.ts), [src/main/index.ts](../src/main/index.ts) (restore), [popup.js](../extension/popup.js) (Pair/Prepare/Check).

## 7. Multi-Account Pool: Ultra, Pro #1, Pro #2

Chỉ làm nếu có nhiều tài khoản hợp lệ được phép sử dụng. Lặp mục 4–6 cho từng profile riêng, lần lượt hoàn tất một enrollment trước khi mở lần khác. Tier Ultra dùng **Ultra / Carbon**, hai Pro dùng **Pro** và tên riêng. Không dùng một profile cho nhiều slot.

Giao diện thực tế là **Gemini accounts and Chrome profiles**, không có nút/slot cứng mang tên “Multi-Account Pool”, “Ultra”, “Pro #1”, “Pro #2”. Danh sách động sinh từ enrollment; source cho phép nhiều slot cùng tier với profile khác nhau. Không thấy trần số enrollment cố định được trình bày trong UI; không suy diễn vô hạn hay tối đa ba tài khoản.

### 7.1. Chọn account và model

- Trong Preferences, danh sách **Active Gemini account** chỉ chứa slot verified. Danh sách quản lý Unpair có thể chứa slot không khả dụng.
- Trong composer của New chat Gemini, danh sách có aria-label **Choose active Gemini account** phản ánh lựa chọn này. Chọn trước khi gửi chat mới; đổi dropdown không có nghĩa chuyển toàn bộ chat đang chạy sang tài khoản khác.
- Tại **Available Gemini models**, nhấn **Refresh**. Pro có tuyến Neon/Hydrogen, Ultra có Carbon; Education / Student khám phá model từ native picker. Chọn model thực sự có trong picker; tên, quyền và availability phụ thuộc nhà cung cấp.
- Kiểm tra quota ở account/model/Usage nếu có. **Unknown** không có nghĩa còn quota hoặc quota bằng 0.

### 7.2. Dự phòng và giới hạn thực tế

**Zero-stop Gemini quota autopilot** trong Preferences là tùy chọn, mặc định tắt. Source chọn slot verified khác **cùng tier**, chưa được ghi nhận exhausted (Pro #1 → Pro #2, Ultra → Ultra khác). Riêng chức năng này không tự chuyển Pro sang Ultra. Có thể tiếp tục từ local history khi đủ điều kiện, không đảm bảo phục hồi hoàn hảo, không đảm bảo “zero-stop”. Không có slot phù hợp thì xử lý thủ công. **Auto-rotate Prime on quota limit** và **Prime rotation priority** trong Models là cài đặt chuyển provider riêng. Để tắt cả hai trong lần thử đầu.

Trong **Settings → Agents → Workers**:

| Mục | Giá trị UI |
| --- | --- |
| Chats working at once | Off hoặc 1–10 (giới hạn lượt tự động, không phải quota provider) |
| Sub-agent workers | 1–8 worker đồng thời mỗi chat |
| Workers across all chats | 0–64; 0 = không thêm giới hạn chung, vẫn giới hạn mỗi chat |

Đây là giới hạn điều phối chat/worker, **không phải số tài khoản** hay cam kết concurrency từ Google/OpenAI. Bắt đầu một worker. Nếu gặp quota, xác minh giới hạn và chờ hoặc đổi cách làm được phép; không sử dụng chuyển tài khoản để né chính sách.

*Nguồn:* [main.ts](../src/renderer/main.ts) (slot động), [index.html](../src/renderer/index.html) (account/model/Workers), [config.ts](../src/main/config.ts) (autopilot mặc định false), [bridge.ts](../src/main/bridge.ts) (`selectGeminiQuotaAutopilotTarget`, `runGeminiQuotaAutopilot`).

## 8. Tùy chọn: ChatGPT và MCP connector

Bỏ qua mục này nếu chỉ dùng Gemini với tool cục bộ. Main có bridge MCP local để Gemini dùng Core, Desktop, Plugins theo quyền đã cấp. Setup coi các bước remote tunnel/key/ChatGPT là tùy chọn khi dùng Gemini và chưa cấu hình tunnel. Không cần OpenAI API key chỉ để enrollment Gemini. GPT dùng tool máy cần đường truy cập phù hợp; đăng nhập ChatGPT chưa phải Core connector.

### 8.1. Kết nối ChatGPT

Dùng Chrome GPT riêng ở mục 4, load extension theo mục 5, đăng nhập ChatGPT. Khi chọn provider GPT, **Settings → Setup → Browser** có **Install the extension** và **Where should ChatGPT run?**; chọn **In your browser**, dùng **Sign in to ChatGPT** nếu cần. Có lựa chọn **In GemForge** (browser tích hợp dành cho ChatGPT); luồng này ưu tiên Chrome riêng.

Trong **Settings → Agents → Browser → ChatGPT browser**, chọn **Google Chrome / Chromium** nếu muốn app mở bằng Chrome. Kiểm tra đúng profile GPT/tài khoản trước khi bắt đầu; không dùng chung với profile Gemini đã enroll.

### 8.2. Core qua OpenAI Secure MCP Tunnel

**GemForge Core** là connector chính cho tệp, lệnh và điều phối worker theo quyền. **GemForge Desktop** tách riêng công cụ desktop; **GemForge Plugins** gom công cụ plugin ngoài đã bật. Chỉ thêm bề mặt cần thiết.

1. Trong **Settings → Setup → Tunnel / Create a tunnel**, dùng **Open Tunnels** để vào OpenAI Platform. Chọn đúng organization/workspace được phép, cùng workspace ChatGPT dùng custom app. Tạo Secure MCP Tunnel, sao chép ID vào **Tunnel ID — Core plugin**.
2. Tại **API key / Create an API key**, dùng **Open API keys**. Tạo restricted key có **Tunnels: Read và Use** trong organization/project phù hợp. Dán trực tiếp vào **Tunnel API key**; không dán vào chat, repo hoặc ảnh. Đây là key tunnel, không phải cam kết quyền model API.
3. Tại **Connect / Connect the tunnel**, nhấn **Connect**, kiểm tra Connected hoặc trạng thái riêng của Core. Nếu dùng Gemini Prime, phải kiểm tra remote Core thực sự online; Local MCP bridge ready không chứng minh tunnel đã chạy.
4. Tại **ChatGPT / Add it in ChatGPT**, nhấn **Open ChatGPT Plugins**. Dùng giao diện tạo custom MCP app/plugin nếu workspace cho phép. Làm theo ảnh trong Setup: sao chép chính xác **Name**, **Description**, Tunnel ID từ card Core, chọn kết nối **Tunnel**, tùy chọn không xác thực bổ sung theo hướng dẫn Secure Tunnel nếu xuất hiện; xem consent rồi Create. Tên mặc định không suffix: **GemForge Core**.
5. Tạo chat mới trong đúng ChatGPT workspace, chọn/mention app Core đúng tên khi cần, chấp thuận tool đọc đơn giản nếu hiểu yêu cầu. Kiểm tra GemForge nhận tool call thật. Nếu đổi quyền/tools, refresh app trong ChatGPT rồi mở chat mới nếu cần.

Đây là hướng dẫn theo Setup và ảnh trong repo, không cam kết nút OpenAI hiện tại giống mọi workspace. Nếu thiếu custom MCP app/Tunnels hoặc quyền quản trị, hỏi admin. Không lách xác thực hoặc mở bridge ra Internet thay tunnel.

### 8.3. Desktop và Plugins

- **Desktop (tùy chọn):** chỉ cấp screen/control khi thực sự cần. Với OpenAI Secure MCP Tunnel, tại Tunnel mở **Desktop control (optional)**, tạo tunnel riêng, điền **Tunnel ID — Desktop plugin**. Card Desktop xuất hiện tùy quyền; tạo custom app với Name/Description/Tunnel ID tương ứng. Không trùng tunnel Core.
- **Plugins (tùy chọn):** sidebar **Plugins → Set up plugins** (hoặc **Plugin setup** nếu đã cấu hình). Với OpenAI tunnel, tạo tunnel riêng, điền **Plugins tunnel ID**, dùng key restricted đã lưu nếu có, rồi **Save & connect**. Tạo custom app theo **Name in ChatGPT**, **Description** và tunnel đó (hoặc MCP server URL nếu phương thức khác). Chỉ bật plugin tin cậy, xác thực dịch vụ nếu cần. Sau thay đổi plugin, dùng **Open ChatGPT plugins** để refresh tools. Plugin ngoài có thể có phí, quyền và điều khoản riêng.

Không dùng chung Secure Tunnel ID giữa các connector hoặc máy. Cloudflare/manual URL là luồng nâng cao khác; không cần cho lần cài đầu. Không bật **Keep plugin URLs across restarts** chỉ để chữa lỗi; URL ổn định có hệ quả bảo mật.

### 8.4. Suffix cho nhiều máy

Nếu chỉ một máy, có thể để trống. Nếu nhiều máy chung tài khoản ChatGPT:

1. Trong **Setup → ChatGPT / Add it in ChatGPT**, mở **Several computers, one ChatGPT account (optional)**.
2. Điền **Name for this computer**, ví dụ `Windows-A`: tối đa 32 chữ cái, chữ số, dấu cách, chấm, gạch ngang/gạch dưới. App tự thêm ngoặc.
3. Tạo/đổi tên theo card: **GemForge Core (Windows-A)**, **GemForge Desktop (Windows-A)**, **GemForge Plugins (Windows-A)**. Setup hướng dẫn vào ChatGPT **Settings → Plugins**, chọn từng app để đổi tên cho khớp. Mỗi máy suffix, tunnel/connector riêng.
4. Xác minh chat gọi đúng máy. Người được dùng connector chia sẻ trong workspace có thể dùng máy theo quyền bạn cấp; giới hạn đối tượng nếu workspace hỗ trợ.

**Setup profile** (Appearance → Preferences) lưu bộ tunnel/API key, không phải Chrome profile hoặc suffix. Khi đổi setup profile, kiểm tra lại browser, workspace, connector và quyền.

Xem thêm [MULTI_PC_SETUP_3MIN.md](MULTI_PC_SETUP_3MIN.md) cho nhiều máy.

*Nguồn:* [index.html](../src/renderer/index.html) (Setup, suffix), [main.ts](../src/renderer/main.ts) (Gemini local ready, optional hybrid, `connectorCards`), [setup-guide.ts](../src/renderer/setup-guide.ts), [plugins.ts](../src/renderer/plugins.ts) (`showConnection`), [connector-names.ts](../src/shared/connector-names.ts), [connection.ts](../src/main/connection.ts).

## 9. Chọn Project và quyền an toàn

### 9.1. Tạo thư mục demo

Dùng File Explorer tạo thư mục riêng, ví dụ `Documents\GemForge-demo`. Dùng Notepad tạo tệp UTF-8 `hello.txt` có đúng một dòng: `Xin chao GemForge 1.0.2`. Lưu đúng đuôi .txt, không có dữ liệu thật.

- **Approved folder:** vào **Setup → Folder / Pick a folder to share → Add**, hoặc **Settings → Workspace → Folders → Add**. Chọn đúng thư mục demo, không chọn ổ C:, toàn bộ thư mục user hoặc thư mục chứa secret. Xem bí danh đường dẫn ngắn thực tế mà app gán.
- **Project:** quay về chat, tại sidebar **Projects** nhấn dấu + (**Add a project folder**) → **Folder on this computer…**; chọn thư mục demo. Có thể dùng **Share a folder** ở composer. Project cục bộ không nhất thiết là ChatGPT Project; nếu được đề nghị liên kết ChatGPT Project, không cần cho bài thử Gemini. Kiểm tra project và approved folder đúng chỗ. Chọn **New chat in this project** (dấu + hoặc New chat trong menu project).

### 9.2. Cấp quyền vừa đủ

Tại **Setup → Access**, chọn **Read only**. Vào **Settings → Workspace → Permissions** để kiểm tra nút **Read-only** và các nhóm/capability:

| Nhãn quyền | Mục đích |
| --- | --- |
| Browse folders / Search files / Read files / File metadata | Đọc/tìm kiếm trong thư mục duyệt; bật phần cần cho bài thử |
| Create files / Edit files | Tạo/sửa tệp; chỉ cấp khi có nhu cầu và backup |
| Move / rename / Delete files | Để tắt lúc mới học |
| Run commands | Chạy chương trình bằng quyền OS của user; không cần bài đọc |
| See the screen / Control mouse and keyboard / Read clipboard / Write clipboard | Quyền desktop riêng, có thể ngoài project; để tắt lúc thử |

Read-only chặn hiệu lực ghi/chạy lệnh/control, không chỉ là lời dặn AI. Sau này muốn sửa code mới bỏ Read-only và bật Create/Edit cần thiết; muốn chạy terminal thì bật Run commands sau khi hiểu phạm vi. **Files and terminal** / **Full access** cấp nhiều quyền hơn, không bắt buộc cho cài đặt. Approved folder giới hạn công cụ tệp, terminal chạy quyền OS: **không phải OS sandbox**. Giữ **Hide secrets from ChatGPT** ở General → Privacy nếu không có lý do khác.

Trong **Settings → Agents → Tools & access**, giữ **Allow unattributed calls** tắt nếu không có nhu cầu đã đánh giá. Nếu **Trust only selected chats** bật, chỉ trust chat demo qua menu **Trust chat**. **Project Lock (unattended safe mode)** thêm giới hạn project, không thay thế quyền tối thiểu, backup và giám sát.

### 9.3. Multi-agent sau khi sẵn sàng

Bật/tắt điều phối Prime và worker tại **Settings → Workspace → Permissions → Sub-agents** (checkbox nhóm). Đây không phải nút enrollment. Có thể tắt Sub-agents cho bài đọc một chat.

Nếu muốn thử worker: bật Sub-agents, vào **Settings → Agents → Workers** đặt **Sub-agent workers** bằng 1. Để **Allow Gemini workers to edit files and run commands** và **Allow ChatGPT workers to edit files and run commands** tắt lúc đầu; worker chỉ đọc và báo lại. Không bật Goal/Loop, unattended automation hay quyền ghi chỉ để thử cài đặt. Nếu dùng Core ChatGPT, refresh connector khi thay đổi tool surface nếu cần.

*Nguồn:* [index.html](../src/renderer/index.html) (Projects, Workspace, Access, Workers), [chat.ts](../src/renderer/chat.ts) (`addLocalProject`, New chat in this project), [main.ts](../src/renderer/main.ts) (Sub-agents/`homeMaEnabled`), [types.ts](../src/shared/types.ts) (`CAPABILITY_LABELS`), [config.ts](../src/main/config.ts) (Read-only/capability enforcement).

## 10. Smoke test đọc tệp đầu tiên

1. Giữ GemForge và Chrome Gemini đã pair hoạt động; kiểm tra readiness mục 6.2. Setup có **Local MCP bridge ready** khi bridge sẵn sàng.
2. Mở **New chat in this project** tại project demo. Chọn provider **Gemini**, account verified, model khả dụng, chế độ **Chat** (không chọn Task vì source chặn MCP calls ở Gemini Task mode). Tắt Goal/Loop và quyền ghi nếu đang bật.
3. Gửi đúng một prompt:

   > Chỉ dùng công cụ đọc tệp của GemForge trong project hiện tại. Hãy mở hello.txt, trả lời chính xác nội dung một dòng của tệp và nói tệp nào bạn đã đọc. Không sửa/tạo/xóa tệp, không chạy lệnh, không dùng worker.

4. Xem tool call trong chat và mục **Activity** (ở trang Workspace hoặc trang Activity trong Settings). Phải có thao tác đọc thật trong đúng project, nội dung `Xin chao GemForge 1.0.2`, không có thao tác ghi/chạy lệnh. Kiểm tra tệp không đổi bằng Notepad nếu cần. Nếu AI chỉ đoán, không có bằng chứng đọc, bài thử chưa đạt.
5. Nếu dùng GPT sau mục 8, mở chat mới đúng project, chọn **GPT**, model có quyền và Core connector đúng máy, gửi cùng prompt; xác nhận Core nhận call thật. Gemini thành công không chứng minh GPT/tunnel hoạt động.

**Thử worker tùy chọn:** bật Sub-agents và giữ worker read-only theo mục 9.3; yêu cầu một worker đọc hello.txt, báo về Prime bằng chứng, không ghi/chạy lệnh. Xác nhận worker thật được tạo và báo lại. Nếu không đủ quyền/provider/quota, dừng; không ép gửi lặp hoặc đổi account để né lỗi.

### Checklist tự nghiệm thu

- [ ] Đúng GemForge 1.0.2 và extension từ thư mục app (stamp `2ffe281eda74`).
- [ ] Popup bridge xanh, cổng đúng; stamp không mismatch.
- [ ] Mỗi Gemini profile verified và readiness đạt; account/model đúng.
- [ ] Project demo đúng thư mục; Read-only và quyền đọc phù hợp.
- [ ] Đọc hello.txt bằng tool thật, nội dung đúng, tệp không đổi.
- [ ] Nếu dùng GPT: tunnel/connector đúng workspace, suffix, máy; có tool call thật.
- [ ] Nếu dùng worker: một worker thử nghiệm được phép, không nới quyền bất thường.
- [ ] Đã backup trước khi chuyển phiên bản và biết cách dừng an toàn.

Đây là checklist để người cài tự xác nhận trên máy, không phải kết quả runtime hay chứng nhận EXE/provider đã chạy trong cuộc soạn tài liệu.

## 11. Xử lý sự cố và cài lại

| Triệu chứng | Xử lý |
| --- | --- |
| Chưa có EXE đúng hoặc app không mở | Xác minh nguồn, kiến trúc, bản phát hành; không tải tệp giả hoặc tắt bảo vệ Windows |
| App not reachable / Version mismatch | App đang chạy? Auto port? đúng profile và thư mục extension? Reload nhàn rỗi, Try again; mục 5 |
| Local bridge ready nhưng GPT không gọi tool | Kiểm tra remote tunnel, workspace, key, tên Core và quyền theo mục 8 |
| Pair bị từ chối/hết mã | Đúng profile đã đăng ký (tránh Profile 3/7 dành riêng), không trùng slot, đúng tài khoản; tạo mã mới mục 6 |
| Paired nhưng chưa ready | Check read-only, xem stamp, paused, cửa sổ sạch unminimized và fresh poll |
| Thiếu model/usage unknown | Refresh đúng account, kiểm tra native picker/quota nhà cung cấp; không ép model |
| Tool bị từ chối | Kiểm tra approved folder, project, Read-only, capability và trust chat; không bật Full access/Allow unattributed calls tùy tiện |
| Không tạo được OpenAI connector | Xem quyền workspace, organization, custom apps, tunnel riêng và restricted key; hỏi admin |
| Khóa không đọc được sau cài lại/đổi máy | Giữ backup, restart; DPAPI có thể không đọc trên môi trường khác; ghép lại/nhập key hợp lệ nếu được phép |
| Mất lịch sử/cài đặt | Dừng thay đổi; giữ cả dữ liệu hiện tại và backup, xử lý theo mục 2 |

Để nhập backup cài đặt: **General → Backup → Import settings → Import…**, chọn JSON, xem **Review changes**, đặc biệt quyền được mở rộng. Nếu có khóa và muốn nhập, chọn tùy chọn khóa, dùng passphrase đúng; bấm **Import** sau khi đồng ý. Thiết lập lại approved folders, Chrome profiles, enrollment, tunnel/connector riêng máy theo các mục trên. Không dùng `secrets.bin` để chuyển bí mật đa máy. Nếu import không tương thích, dừng và giữ file gốc.

Khi báo lỗi, dùng mục **Activity** trong Workspace hoặc trang Activity của Settings, trạng thái kết nối và popup/readiness; ghi phiên bản, stamp, cổng và lý do lỗi. Loại bỏ nội dung chat, key và dữ liệu cá nhân trước khi chia sẻ. Không gửi lại khi chưa biết lượt cũ đã thực hiện hay chưa.

## 12. Bước tiếp theo

- [Cài đặt nhanh trên máy mới](GF-INSTALL-NEW-PC.md) (kèm hướng dẫn bật Unified Context Engine & Project Lock).
- [Thiết lập nhiều máy & Connector Suffix](GF-MULTI-PC-SETUP.md).
- [Sao lưu & khôi phục dữ liệu](GF-BACKUP-RESTORE.md).
- [Hướng dẫn sử dụng GemForge](HUONG_DAN_SU_DUNG_GEMFORGE.md): chat, project, model, Prime/worker, quyền và điều phối công việc.
- [Hướng dẫn nhiều máy (tổng quan ngắn)](MULTI_PC_SETUP_3MIN.md).

Bắt đầu từng chat nhỏ, cấp quyền vừa đủ, kiểm tra kết quả tool thật và lưu backup. GemForge hỗ trợ điều phối; bạn vẫn quyết định quyền truy cập, xác nhận thay đổi quan trọng và tuân thủ giới hạn nhà cung cấp.
