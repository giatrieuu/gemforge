# Hướng dẫn sử dụng GemForge v1.0.2 — từ lần đầu mở app đến làm việc dài hạn

Tài liệu này dành cho người mới, ưu tiên thao tác thật trên giao diện tiếng Anh của GemForge. Bạn có thể dùng tiếng Việt khi đặt câu hỏi và đổi ngôn ngữ tại **Settings → Appearance → Preferences → Language → Tiếng Việt**. Tên nút tiếng Anh được giữ lại để dễ tìm khi đọc hướng dẫn.

Phạm vi: mã nguồn của nhánh `main` (GemForge 1.0.2 Unified), bao gồm **Unified Context & Memory Engine** (`Settings → Agents → Models → Unified Context Engine`, mặc định tắt để tương thích ngược) và **Smart Model Routing** (`Settings → Agents → Models → Smart Model Routing`, mặc định tắt, chỉ gợi ý và không tự đổi model). Những mục phụ thuộc đăng nhập, quyền, hệ điều hành, model, quota hoặc trạng thái extension có thể không xuất hiện trên máy của bạn.

Nếu chưa cài hoặc chưa kết nối trình duyệt, xem [Hướng dẫn cài đặt đầy đủ](HUONG_DAN_CAI_DAT_GEMFORGE_DAY_DU.md). Nếu chuyển sang máy thứ hai, xem [Hướng dẫn thiết lập nhiều máy](MULTI_PC_SETUP_3MIN.md).

## 1. Hiểu GemForge trong vài phút

GemForge là nơi tổ chức cuộc trò chuyện, dự án, công cụ trên máy và các AI thực hiện công việc. Có ba vai trò cần nhớ:

| Vai trò | Công việc |
| --- | --- |
| **Prime** | AI điều phối cuộc trò chuyện chính: hiểu yêu cầu, lập kế hoạch, sử dụng công cụ được phép, giao việc và tổng hợp kết quả. Có thể chọn Gemini Web, ChatGPT Web hoặc Antigravity CLI (AGY) nếu đã thiết lập. |
| **Worker / Sub-agent** | AI được Prime giao một phần việc độc lập. Worker có thể là ChatGPT hoặc Gemini; quyền đọc, sửa và chạy lệnh phụ thuộc cấu hình. |
| **Helper / bộ tạo quyết định** | Nguồn viết chỉ dẫn tiếp theo cho Goal, Loop hoặc tạo Plan. Có thể khác Prime. Không phải worker thực hiện toàn bộ dự án. |

**Core** là các công cụ làm việc với file, lệnh, kế hoạch và worker; **Desktop** liên quan trình duyệt, cửa sổ và điều khiển máy; **Plugins** là các tích hợp bổ sung đã bật. Gemini Web được nối với công cụ cục bộ thông qua bridge và extension; ChatGPT Web cần kết nối phù hợp với các connector GemForge mà bạn bật. AGY là CLI chạy cục bộ, dùng đăng nhập riêng của nó.

GemForge không cấp tài khoản AI, không cấp thêm quota của nhà cung cấp và không làm cho mọi model đều có sẵn. Phần việc có sử dụng provider nào sẽ chịu giới hạn và điều kiện truy cập của provider đó.

### Bản đồ giao diện

| Vị trí | Dùng để làm gì |
| --- | --- |
| Sidebar → **New chat**, **Projects** | Mở chat mới, chọn thư mục dự án và quản lý chat thuộc dự án. |
| Sidebar → **Skills**, **Plugins**, **Scheduled** | Quản lý bộ hướng dẫn tái sử dụng, tích hợp bổ sung và tin nhắn định kỳ. |
| Ô nhập tin nhắn (Composer) | Chọn Normal/Goal/Loop, Plan, Prime, model, reasoning, Project Lock, và các nút theo provider. |
| Các khung công việc **Files**, **Terminal**, **Review**, **Sub-agents** | Xem hoạt động, thay đổi file, lệnh và tiến độ của worker khi các khung đó khả dụng. |
| **Settings → Agents → Goal & Loop / Models / Workers / Tools & access / Browser** | Thiết lập hành vi tự tiếp tục, model, đội worker, quyền và trình duyệt/lịch sử. |
| **Settings → Insight → Usage / Activity** | Theo dõi số liệu sử dụng, giới hạn được báo cáo, nhật ký và chẩn đoán. |

Nếu không tìm thấy một thiết lập, dùng ô **Search settings…**. Khi một nút bị ẩn hoặc vô hiệu hóa, hãy kiểm tra loại chat, quyền, provider và trạng thái kết nối; không nên suy đoán đó là lỗi ứng dụng.

## 2. Thiết lập để bắt đầu

### 2.1. Kết nối extension và tài khoản

1. Hoàn tất **Settings → Setup** theo [hướng dẫn cài đặt](HUONG_DAN_CAI_DAT_GEMFORGE_DAY_DU.md); cài extension đúng profile, đăng nhập provider và kiểm tra kết nối.
2. Với Gemini, vào **Settings → Appearance → Preferences → Gemini accounts and Chrome profiles**, dùng **Pair browser**, hoàn tất ghép nối trong popup rồi **Check** và **Refresh** danh sách model. Với ChatGPT, hoàn tất kết nối connector trong **Setup**.
3. Trước khi giao việc có quyền ghi, thử một yêu cầu đọc file nhỏ trong project. Dùng Chrome profile riêng cho Gemini và ChatGPT.

**Nếu dùng cùng Chat On Steroids (CoS):** GemForge có dữ liệu và bridge riêng; không chọn CoS Profile 3 hoặc Profile 7 để ghép Gemini, không dùng chung profile ChatGPT/Gemini, không lấy lại dữ liệu hoặc token ghép nối của CoS. Trên Windows, dữ liệu mặc định của GemForge là `%APPDATA%\gemforge`. Bridge GemForge dùng nhóm cổng riêng (xem bảng xử lý sự cố).

### 2.2. Tạo project và giới hạn quyền

Ở Sidebar → **Projects**, bấm dấu **+** (**Add a project folder**), chọn một thư mục cụ thể trên máy. Ví dụ: `D:\Projects\website-demo`. Chọn project đó rồi mở **New chat**; kiểm tra chat đã thuộc đúng project trước khi giao AI sửa file. Nếu đã có chat ngoài project, dùng menu của chat hoặc thao tác chuyển vào project khi khả dụng.

- Chỉ chia sẻ thư mục cần cho công việc; tránh cấp cả ổ đĩa, thư mục người dùng hoặc kho chứa bí mật.
- Nếu máy dùng **Trust only selected chats** tại **Settings → Agents → Tools & access**, mở menu **⋯** của chat và chọn **Trust chat** để cấp quyền cho chat đã kiểm tra. Worker và chat tiếp nối theo quyền tin cậy của chat gốc. Không bật **Allow unattributed calls** chỉ để bỏ qua lỗi xác minh danh tính.
- Quyền thực thi và các thư mục được duyệt là hai điều riêng biệt. Có project không đồng nghĩa với có quyền ghi, terminal hay Desktop.
- Bật **Project Lock** trước khi để AI làm việc trong thư mục lâu. Xem mục 6 để hiểu các giới hạn chính xác.

Thử gửi một yêu cầu đơn giản:

> Hãy đọc cấu trúc thư mục của project hiện tại, giải thích mục đích các file chính, không sửa file, không truy cập ngoài project. Nếu công cụ không khả dụng, nói rõ lỗi.

Nếu AI trả về dữ liệu đọc được và nêu đúng thư mục, bạn mới giao nhiệm vụ sửa nhỏ. Với repository Git, tạo checkpoint hoặc commit của chính bạn trước khi cho nhiều worker làm việc.

## 3. Chọn đúng loại chat trong Composer

Composer có nhiều công tắc độc lập. **Normal/Goal/Loop** quyết định cách tiếp tục công việc; **Plan** tạo các giai đoạn; **Chat/Task** của Gemini quyết định chế độ phía Google; **Auto/Plan** của AGY quyết định quyền thực thi của CLI. Chọn một mục không mặc nhiên bật các mục còn lại.

### 3.1. Normal — yêu cầu một lượt

Bấm menu chế độ đang hiển thị **Normal** → chọn **Normal**, nhập yêu cầu, gửi như một cuộc trò chuyện thông thường.

Một yêu cầu có thể bao gồm nhiều lần dùng tool trong cùng lượt. Normal không tự viết yêu cầu mới sau khi lượt kết thúc. Cơ chế khôi phục câu trả lời dở dang (**Unfinished answers**) là thiết lập khác; nếu bật, app vẫn có thể tiếp tục lượt bị gián đoạn.

Ví dụ: «Đọc README và cho tôi biết cách chạy project. Không thay đổi gì.» Dùng Normal cho hỏi đáp, kiểm tra một lỗi nhỏ, hoặc mỗi bước bạn muốn tự xác nhận.

### 3.2. Goal — tiếp tục đến khi đạt mục tiêu

1. Chọn **Goal** trong menu chế độ Composer.
2. Dùng biểu tượng bút chì **Edit task** bên cạnh Goal để đặt **This chat's goal**, sau đó bấm **Save task**. Có thể đặt mục tiêu từ yêu cầu trong hội thoại; việc ghi rõ tiêu chí hoàn thành giúp bộ tạo quyết định làm việc chính xác hơn.
3. Gửi yêu cầu. Theo dõi tiến độ, kết quả tool, worker và chỉ dẫn tiếp theo trong chat.
4. Khi Goal đánh giá mục tiêu đã đạt, cơ chế tiếp tục dừng. Bạn có thể chuyển sang Normal hoặc nhấn Stop nếu cần dừng sớm.

Mẫu mục tiêu tốt:

> Sửa lỗi đăng nhập trong project này. Trước tiên tìm cách tái hiện lỗi và nguyên nhân. Chỉ sửa các file liên quan, không đổi dependency nếu chưa hỏi. Chạy test liên quan, ghi lệnh và kết quả. Hoàn thành khi test pass, diff được kiểm tra và không còn lỗi đã tái hiện. Nếu cần thao tác ngoài quyền, dừng và báo tôi.

Goal có thể tạo lượt tiếp theo dựa trên hội thoại và mục tiêu; không phải chứng nhận tự động rằng code đúng. Tại **Settings → Agents → Goal & Loop**, có **Review Goal completion** (mặc định tắt; báo hoàn thành thiếu bằng chứng có thể giữ trạng thái chưa xác minh), **Review each Goal step's changes** (cần worker, tăng sử dụng ChatGPT, chỉ bao phủ chỉnh sửa qua edit tools). Đọc kết quả test/diff trước khi chấp nhận hoàn thành. Các chế độ này khác Dual-Brain Verify ở mục 7.

### 3.3. Loop — lặp công việc cho đến khi bạn dừng

Chọn **Loop**, bấm **Edit task**, nhập phạm vi và bấm **Save task**. Khi hiện **When to continue**, chọn **Session Finish only** hoặc **Also after the turn** theo nhu cầu. Loop được thiết kế tiếp tục cho đến khi bạn tắt/tạm dừng; không có điều kiện tự kết thúc giống Goal.

Ví dụ: «Rà soát các issue chưa xử lý trong thư mục docs. Mỗi vòng chỉ lấy một issue, không sửa nếu chưa có bằng chứng, lưu kết quả theo từng issue. Nếu không còn việc hoặc cần quyền mới, báo trạng thái và chờ tôi; không tự mở rộng phạm vi.»

Loop không đồng nghĩa với lịch giờ cố định. Dùng **Scheduled** nếu chỉ muốn gửi một tin nhắn lúc 9 giờ mỗi sáng. Đặt phạm vi hẹp và giới hạn chi phí/quota; khi hết nhu cầu hãy chuyển về Normal. Stop chấm dứt công việc tự động của chat theo điều kiện thực tế; nếu nút thông báo **Stop requested — click again to force stop**, chỉ dùng lần bấm thứ hai khi thực sự muốn cưỡng chế dừng. Đừng gửi lại một hành động ghi nếu chưa xác minh nó đã chạy hay chưa.

### 3.4. Chọn nguồn sinh chỉ dẫn cho Goal, Loop và Plan

Trong **Settings → Agents → Goal & Loop**:

| Thiết lập | Ý nghĩa |
| --- | --- |
| **Goal response source** | Separate Temporary Chat (browser), API key · Most reliable, hoặc Offline · No API cost (mẫu tin nhắn chuẩn bị sẵn). Offline không phải AI suy luận độc lập; Prime vẫn sử dụng dịch vụ của mình. |
| **Loop response source** | API key hoặc Separate Temporary Chat (browser). Không có lựa chọn Offline như Goal. |
| **Temporary Chat provider** | Match active Prime (Gemini ↔ ChatGPT), Always Gemini Temporary Chat, Always ChatGPT Temporary Chat, hoặc AGY Local Plan (0% browser quota). |
| **Goal, Loop and Plan model / reasoning** | Model và mức suy luận cho chỉ dẫn do ChatGPT tạo. |
| **Plan generation** | ChatGPT (nguồn helper qua browser theo cấu hình) hoặc API provider. |
| **Session finish** | Tính năng giữ lượt mở ở một số model/trường hợp để nhận chỉ dẫn tiếp theo. Bật/tắt có thể cần refresh connector ChatGPT; không phải mọi model đều hỗ trợ. |

Nếu dùng API, thiết lập ở **Settings → Agents → Models → API provider**: OpenRouter hoặc **Custom endpoint** tương thích OpenAI, với model, key và reasoning phù hợp. API có thể tính phí độc lập với gói Web.

Temporary Chat là helper riêng để tạo quyết định, không phải chỉ bật chế độ riêng tư cho chat chính. Browser helper phải được xác nhận đang ở Temporary Chat trước khi gửi; khi hiển thị lỗi **Temporary Chat was not confirmed. Open the helper tab and complete its Temporary Chat introduction.**, mở đúng tab helper và hoàn tất màn giới thiệu, kiểm tra trạng thái rồi mới retry. Không ép gửi như một chat thường. AGY Local Plan có thể giúp tránh quota trình duyệt trong lần quyết định cục bộ thành công, nhưng vẫn dùng quota AGY và mã nguồn có đường fallback sang browser khi AGY không khả dụng/trả quyết định lỗi; không coi đây là bảo đảm 0 quota Web trong mọi tình huống.

### 3.5. Plan — biến yêu cầu lớn thành các giai đoạn

Bấm nút **Plan** ở Composer, nhập yêu cầu chi tiết và bấm gửi để yêu cầu bộ tạo kế hoạch. Khi có **Plan ready**, xem các stage, dùng biểu tượng bút chì sửa nội dung hoặc thùng rác xóa stage không cần thiết. Khi chat mới/rảnh, bấm gửi bản kế hoạch đã duyệt; tin nhắn đầu gồm yêu cầu đầy đủ và kế hoạch, các stage sau là checkpoint được xếp hàng. Nếu chat đang bận, plan được đưa vào hàng đợi khi đã tạo/xác nhận theo luồng UI; kiểm tra hàng đợi trước khi gửi lại. Không gửi stage trùng bằng tay.

Ví dụ: tạo website giới thiệu gồm (1) đọc repo và xác định yêu cầu; (2) tạo layout responsive; (3) kiểm tra truy cập bàn phím; (4) chạy test và tổng hợp diff.

Plan ở đây là trình tạo các stage/checkpoint. Khung **Agent task plan** là kế hoạch tiến độ mà agent cập nhật bằng `update_plan`. Cả hai không tự bảo đảm mỗi bước đã làm xong; kiểm tra trạng thái, log và bằng chứng. Nút **Plan** này cũng khác hoàn toàn với AGY Plan chỉ đọc ở mục 4.

## 4. Prime, model, tài khoản và Chat/Task

### 4.1. Chọn Prime cho chat mới

Khi **New chat**, dùng nút **Gemini / AGY / GPT** ở Composer nếu hiển thị, rồi chọn model và thinking effort. Bạn cũng có thể chọn **Settings → Agents → Models → New-chat provider** để đặt mặc định cho chat mới. Model/reasoning mặc định của chat, worker và helper là các cấu hình khác nhau.

| Prime | Khi nào phù hợp | Điều kiện |
| --- | --- | --- |
| Gemini Web | Điều phối công việc cục bộ qua GemForge, hoặc hỏi Google trong Task mode. | Tài khoản/Profile được ghép, extension, model đã xác minh; dùng Chat mode để làm việc với tool. |
| ChatGPT Web (GPT) | Điều phối bằng ChatGPT và các connector GemForge đã bật. | Đăng nhập và kết nối phù hợp; model/effort phải tồn tại trong menu tài khoản. |
| Antigravity CLI (AGY) | Làm việc cục bộ bằng CLI; có thể điều phối worker trình duyệt ở Auto. | CLI `agy` có sẵn và đăng nhập riêng qua OS keyring, bật trong Settings; không phải tab Web. |

Trong **Settings → Agents → Models**, có **Available ChatGPT models → Refresh**, **Default new-chat model / reasoning**, **Default sub-agent model / reasoning**. Composer có menu model riêng và nút reload. Không giả định mọi tài khoản đều có một phiên bản GPT hoặc mức suy luận nhất định.

### 4.2. Gemini: Chat hay Task?

| Chế độ Gemini | Hành vi |
| --- | --- |
| **Chat** | Là chế độ dùng Gemini Prime với Core, Desktop, Plugins, worker theo quyền và cấu hình. Phù hợp đọc repo, sửa file, test, Goal/Loop có tool. |
| **Task** | Dùng tác vụ native của Gemini ở phía Google. Lời nhắn được gửi như nội dung người dùng, không chèn bootstrap MCP cục bộ; không dùng tác vụ này để mong AI sửa file trên máy hay điều phối worker GemForge. Chỉ chat Gemini cấp chính của người dùng mới chọn được; worker/helper không chạy Task. |

Công tắc chỉ hiện trong Gemini cấp chính; nút Dual-Brain ẩn trong Task mode. Nếu cần làm việc với file cục bộ, chọn lại **Chat**, kiểm tra kết nối và quyền trước khi gửi. Task không phải tên khác của Goal hay một stage Plan. Đừng giả định Task mode hỗ trợ mọi kiểu đính kèm/model/reasoning; app có các bước xác minh và có thể từ chối một cấu hình chưa được kiểm chứng.

### 4.3. Quản lý nhiều tài khoản Gemini

Tại **Appearance → Preferences → Gemini accounts and Chrome profiles**, bạn có thể ghép nhiều tài khoản độc lập: **Pro**, **Ultra / Carbon**, **Education / Student**. Mỗi slot cần profile Chrome đã đăng ký riêng phù hợp với tài khoản đăng nhập. Dùng **Active Gemini account** hoặc chọn tài khoản tại Composer khi xuất hiện. Các nút **Pause**, **Unpair**, **Check** tác động tới việc quản lý ghép nối; chọn đúng tài khoản cần quản lý trước khi thao tác.

**Available Gemini models → Refresh** đọc lựa chọn thực tế từ tài khoản. Neon, Hydrogen, Carbon hay các tên Flagship/Fast là ví dụ model/alias có thể xuất hiện tùy tier và menu được quan sát; không có cam kết tier nào luôn có một model nhất định. Đặc biệt với Education, app phát hiện model từ picker native của chính tài khoản đó. Chọn model + effort đang có bằng chứng khả dụng; nếu menu lệch, lỗi model hoặc tài khoản không đúng, refresh và kiểm tra lại thay vì ép đổi sang tier khác.

**Setup profile** ở cùng trang Preferences là nhóm thiết lập tunnel/connector đã lưu, không phải Chrome profile và cũng không phải slot Gemini. Không đổi nhầm setup profile khi mục tiêu chỉ là chọn một tài khoản Gemini đã ghép.

### 4.4. AGY Auto và Plan

Vào **Settings → Agents → Models → Antigravity CLI (AGY) & Prime Rotation**, bật **Antigravity CLI (AGY)**, bấm **Check** để kiểm tra CLI, đăng nhập, model/quota. Chọn **AGY model & effort** từ model hợp lệ do `agy models` cung cấp; giao diện chỉ cho High/Extra high, model dưới High bị chặn.

- **Auto (edits + sandbox)**: cho phép chỉnh sửa workspace, lệnh trong phạm vi sandbox và giao việc cho Chrome worker khi đủ quyền.
- **Plan (read-only)**: chỉ đọc; không sử dụng skip-permissions. Dùng để đánh giá kiến trúc, lập phương án trước khi sửa. Muốn thực thi chỉnh sửa, chủ động chuyển sang Auto sau khi đã kiểm tra phạm vi.

Trong AGY, nút **Auto / Plan** ở Composer là chế độ CLI. AGY không có browser tab của riêng session; nếu app báo **AGY CLI sessions run locally inside GemForge and have no browser tab.** thì đó là hành vi đúng. AGY làm advisor cục bộ không tự chuyển thành Gemini Web hay ChatGPT.

## 5. Làm việc dài: quota, Rotate Prime, Compact & Resume

### 5.1. Đọc quota đúng cách

Mở **Settings → Insight → Usage → Messages and limits**. Phần này hiển thị số tin nhắn app đã quan sát theo model và các giới hạn mà Gemini, ChatGPT, Codex báo cáo (ví dụ cửa sổ 5 giờ, tuần nếu nguồn có dữ liệu). Menu **Rotate Prime** có nút **Refresh quota**; Gemini và AGY cũng có các kiểm tra ở trang thiết lập tài khoản/model. Quota Gemini có nguồn trang `gemini.google.com/usage` khi đọc được. AGY kiểm tra quota qua CLI.

Phân biệt:
- **Số tin nhắn đã quan sát** là số liệu cục bộ, không nhất thiết là toàn bộ usage của tài khoản nếu còn dùng ở nơi khác.
- **Quota** là hạn mức provider báo cáo theo cửa sổ/pool/tier, không phải một phép đếm token cố định.
- **Estimated session context** ở Composer là ước lượng độ dài context của chat. Nó không phải giới hạn usage 5 giờ hay cam kết dung lượng context thật của model.
- Khi app chưa đọc hoặc provider không công bố số liệu, hãy coi là chưa biết. Không coi khoảng trống là quota bằng 0 hoặc không giới hạn. Chi phí quy đổi/ước tính trong Usage không phải hóa đơn.

### 5.2. Rotate Prime — chuyển AI điều phối giữa chừng

Trong chat cấp chính, mở menu **Rotate Prime** (biểu tượng hai mũi tên, dòng **Switch mid-session from local history**), kiểm tra các đích khả dụng và quota; chọn provider/tài khoản/model phù hợp nếu được hiển thị. Chờ app hoàn tất việc chuyển và đọc kết quả/handoff. Nếu báo đang chạy tool hoặc AGY turn, chờ hoàn thành hoặc dừng theo UI trước khi đổi.

Rotate Prime tạo bàn giao từ lịch sử cục bộ đã ghi nhận, dùng cùng session ID cục bộ, project, plan đã lưu và dòng lịch sử; có cơ chế chuyển quyền điều phối đội worker đang hoạt động sang conversation đích. Mã nguồn kiểm tra quyền, provider, khả năng freeze/transfer worker và trạng thái tác vụ trước khi chuyển. Nếu một điều kiện không đạt, thao tác có thể bị từ chối; không coi worker hoặc kế hoạch đã chuyển thành công chỉ vì vừa chọn provider.

Một conversation mới của provider đích nhận bản tóm lược/handoff có giới hạn dung lượng. Lịch sử native, cache context, đăng nhập, tệp đính kèm bên dịch vụ và quota của provider cũ không được bê nguyên sang provider mới. Dữ liệu chưa được ghi nhận cục bộ hoặc vượt ngân sách brief có thể thiếu. Với các file quan trọng hãy bảo agent đọc lại từ workspace, kiểm tra tiến độ và kết quả worker sau bàn giao.

Có thể chọn **Auto-rotate Prime on quota limit** và **Prime rotation priority** ở trang Models. Khi phát hiện giới hạn, thuật toán ưu tiên thử tài khoản Gemini dự phòng đã ghép cùng tier (nếu nguồn là Gemini), hoặc pool AGY còn lại khi nguồn là AGY, trước khi xét thứ tự provider đã chọn. Nếu không có đích đủ điều kiện, vẫn cần người dùng xử lý. **Zero-stop Gemini quota autopilot** tại Appearance là cơ chế chuyển tài khoản Gemini dự phòng từ lịch sử cục bộ; tên tính năng không bảo đảm mọi tình huống sẽ không gián đoạn. Cả hai cơ chế chỉ dùng các tài khoản/pool hợp lệ; không mở thêm quota hay vượt giới hạn provider.

### 5.3. Compact & Resume — thu gọn context và tiếp tục

Mở biểu tượng context hình tròn bên cạnh menu model/Rotate Prime. Xem **This chat (estimate)**, **Filled**, **Compacts automatically at**; nếu hỗ trợ, bấm **Compact & resume**. Có **Cancel compaction** hoặc **Continue in a new chat from the last summary** khi UI thực sự cung cấp lựa chọn đó.

| | Compact & Resume | Rotate Prime |
| --- | --- | --- |
| Mục đích | Giảm context đang phình dài, mở hội thoại tiếp nối. | Thay Prime/provider/model hoặc tài khoản trong quá trình làm việc. |
| Nguồn bàn giao | Gemini: tổng hợp lịch sử cục bộ; ChatGPT: quy trình compaction với bản tóm tắt từ chat, có thể dùng bản tóm tắt đã lưu khi đủ điều kiện; AGY: đường rotate cùng AGY. | Brief tổng hợp từ lịch sử cục bộ. |
| Bảo toàn | Session và lịch sử cục bộ, project, plan/trạng thái và worker theo đường tiếp nối được hỗ trợ và xác nhận. | Cùng session ID, project, saved plan, history lineage và quyền điều phối fleet theo quy trình transfer có guard. |
| Giới hạn | Bản tóm tắt không giữ mọi chi tiết; có thể chờ hoặc bị chặn bởi trạng thái tool/chat/điều kiện an toàn. Worker không tự compact. | Không chuyển toàn bộ hội thoại native; cần đích khả dụng, không chuyển quota hoặc bypass kiểm tra. |

Tại **Settings → Agents → Browser → Compact automatically**, đặt ngưỡng context ước lượng và bật nếu phù hợp. **Handoff length** có Short, Standard, Thorough (dải token trên UI là mức ước lượng của brief). Không mặc định đặt 400k hoặc ngưỡng lớn chỉ vì tài khoản mang tên Pro/Ultra. Thử ở ngưỡng hợp lý với công việc, lưu checkpoint trước khi compact và kiểm tra nội dung handoff. **Include tool details in handoffs** nằm trong Goal & Loop, cho phép giữ chi tiết tool calls/kết quả trong brief; Goal/Loop bình thường chỉ đọc tin nhắn người dùng và cập nhật/câu trả lời của assistant.

**Ví dụ:** đang làm project bằng Gemini Pro #1, context đã dài nhưng tài khoản vẫn còn quota: lưu checkpoint rồi chọn **Compact & resume** trên tài khoản hiện tại để tiếp tục với brief ngắn hơn. Nếu provider báo hết quota hoặc cần đổi Prime, có thể chọn Gemini Pro #2 đã ghép, cùng tier, hoặc ChatGPT đã kết nối trong **Rotate Prime**, chỉ khi đích được phép và UI cho chọn. Chờ tool/turn đang chạy kết thúc và kiểm tra handoff, project, Plan, trạng thái worker sau khi chuyển. Nếu app từ chối, xử lý điều kiện còn thiếu hoặc đợi quota; không tìm cách vượt kiểm tra. Compact không làm mới quota, và cả hai thao tác đều không bảo đảm chuyển nguyên vẹn context phía provider.

Một prompt hữu ích sau khi chuyển/compact:

> Hãy xác nhận project, mục tiêu, plan đang lưu, việc đã làm và các worker còn liên quan. Kiểm tra diff và test mới nhất trước khi tiếp tục. Không chạy lại thao tác có kết quả chưa rõ và không lặp công việc đã hoàn tất.

## 6. Project Lock — làm việc trong project với phạm vi hẹp

Bật **Project Lock** ngay ở Composer (nút ổ khóa) hoặc **Settings → Agents → Tools & access → Project Lock (unattended safe mode)**. Đây là một công tắc cấu hình app; mỗi lần tool gọi được xét theo project của chat đó, không phải tất cả chat dùng chung thư mục đang nhìn thấy. Nút ở Composer cấp chính vẫn có thể truy cập khi Lock tắt.

Khi bật:

- File tools giải quyết phạm vi theo project hiện tại hoặc checkout riêng đã xác minh của worker. Project và related folders cục bộ được phép có thể đọc; sửa file trong related folders bị từ chối, trừ phạm vi ghi của chính project/checkout. Chat không có project bị yêu cầu chọn project trước khi dùng các file/terminal tool chịu Lock.
- Terminal kiểm tra command/workdir; từ chối đường dẫn vượt project, shell tương tác/encoded không thể kiểm tra và các lệnh có nguy cơ thay đổi toàn máy (ví dụ registry, dịch vụ, phân vùng, tắt máy hoặc force push). Bộ kiểm tra command là kiểm tra từ vựng/đường dẫn có ngoại lệ cho thư mục tạm và vị trí chương trình công cụ hệ thống; không phải lớp cách ly hệ điều hành tuyệt đối.
- Runtime chặn các thao tác cần quyền **control** hoặc **clipboardWrite**, bao gồm điều khiển chuột, bàn phím, clipboard ghi và thao tác browser tương ứng; các thao tác đọc còn tùy quyền và loại session. Trong hướng dẫn MCP cấp chính Gemini, app bỏ bề mặt Desktop khi Lock đang bật. Lock không cấp thêm quyền và không thay cho việc duyệt thư mục, tin cậy chat, kiểm tra lệnh hoặc sao lưu.

**Số Desktop tools chính xác:** tại commit này, danh mục Windows cơ sở `desktopToolNames()` có tối đa **23 tên tool** khi nền tảng hỗ trợ và bật toàn bộ capability cần thiết: 8 browser, 13 Windows native (4 đọc + 9 điều khiển), 2 clipboard. Con số này chưa tính lớp điều phối `exec` của surface. Canary B trong [test/gf-v12-arm-a-redesign.test.ts](../test/gf-v12-arm-a-redesign.test.ts) dùng 22 dòng Desktop giả lập để đo prompt, không phải danh mục thật. Nếu thiếu quyền/nền tảng, danh mục thực tế có thể ít hơn; Linux/macOS có tập native khác. Khi Lock bật, việc bỏ Desktop khỏi hướng dẫn và catalog MCP của Gemini Prime, cùng với chặn quyền điều khiển tại runtime, không có nghĩa là xóa vĩnh viễn cả 23 công cụ khỏi mọi connector.

**Kích thước bootstrap:** phần hướng dẫn Prime được tạo theo các quyền và cờ tính năng hiện hành, có thể thêm chỉ dẫn Worker-first, Dual-Brain, Code/Context Mode và standing instructions. Nếu mô tả ngắn là «khoảng 5 KB», KB là dung lượng byte (ví dụ 5 KB xấp xỉ 5.000 byte), không phải 5.000 token. Canary B ghi `.length` của chuỗi JavaScript (số đơn vị UTF-16), không phải phép đo byte UTF-8 hay token thực tế của provider; không có mức 5 KB tiết kiệm cố định được xác nhận cho mọi cấu hình. Không dùng con số này để suy ra lượng quota tiết kiệm.

Cách sử dụng thực tế: giữ Lock bật cho job sửa code hoặc đọc project; nếu cần điều khiển một ứng dụng ngoài project, tự thực hiện hoặc chỉ tạm tắt Lock sau khi kiểm tra chính xác bước cần quyền, rồi bật lại. Tránh yêu cầu agent tự gỡ giới hạn để chạy lệnh bị từ chối.

## 7. Hybrid Workers và Dual-Brain Verify

### 7.1. Giao việc song song cho ChatGPT + Gemini

Trước hết bật **Sub-agents** tại **Settings → Workspace**, trong nhóm quyền của công cụ, kết nối extension và các tài khoản/connector cần dùng. Vào **Settings → Agents → Workers**:

- **Sub-agent workers**: giới hạn worker đang chạy đồng thời của một chat (1–8).
- **Workers across all chats**: giới hạn tổng (0 nghĩa là không thêm giới hạn tổng; giới hạn từng chat vẫn áp dụng).
- **Chats working at once**: giới hạn chat làm việc đồng thời áp dụng cho cả sub-agent và tin nhắn tự động; tin nhắn bạn tự gửi có hành vi ưu tiên theo UI.
- **Allow Gemini workers to edit files and run commands** / **Allow ChatGPT workers to edit files and run commands**: mặc định chọn quyền phù hợp với nhiệm vụ; khi tắt, worker của loại đó chỉ đọc và báo cáo.
- **Wait for sub-agents**: Goal/Loop chờ kết quả worker của chat trước khi quyết định bước tiếp theo; không trì hoãn tin nhắn người dùng tự nhập/queue theo cùng cách.
- **Recover other chats’ tabs** và tùy chọn checkout Git riêng nếu hiện: phục vụ khôi phục/isolated checkout. Checkout riêng cần parent folder được duyệt và bạn cần review trước khi tích hợp vào branch chính.

Ví dụ giao việc ở Prime:

> Dùng một ChatGPT worker rà soát độc lập API và một Gemini worker đọc cấu trúc UI. Mỗi worker chỉ đọc file, không sửa. Trả về đường dẫn/dòng, vấn đề có bằng chứng, đề xuất test. Prime tự tổng hợp, không tạo thêm worker nếu đã có worker đang ngủ phù hợp. Sau khi tôi duyệt mới sửa; nếu sửa song song, phân file riêng cho từng người.

Prime thực hiện thông qua cơ chế `agents` (spawn/message/status/finish). Bạn không cần mở hàng loạt cửa sổ hay tự nhập lệnh tool. Theo dõi tại khung **Sub-agents**, đọc báo cáo và chỉ cho phép sửa khi giao việc rõ ràng. Worker dùng model/quota của provider và account tương ứng; không phải một pool miễn phí hoặc lượng worker vô hạn. Nếu không có worker đáp ứng preset/quyền/kết nối thì ghi nhận blocker thay vì tự hạ model hoặc báo đã hoàn thành.

### 7.2. Dual-Brain Verify — kiểm tra chéo trước khi kết luận

Bật **Dual-Brain** ở Composer cấp chính (aria-label **Dual-Brain Verify**). Khi đủ quyền và Sub-agents hoạt động, chỉ dẫn Prime yêu cầu kiểm tra độc lập các thay đổi code/config/file hoặc plan có liên quan:

| Prime | Reviewer |
| --- | --- |
| Gemini Chat | ChatGPT worker đánh giá diff/thay đổi của Gemini. |
| ChatGPT | Gemini worker đánh giá diff/thay đổi của ChatGPT. |
| AGY Auto | Chrome ChatGPT/Gemini worker khi được phép giao việc. |
| AGY Plan | Chỉ đọc; không sinh Chrome reviewer bằng chế độ này. |
| Gemini Task / worker / helper | Không phải luồng Dual-Brain cấp chính; công tắc có thể ẩn. |

Quy trình nên có: Prime làm việc → đưa phạm vi, diff, lệnh test và yêu cầu đánh giá trung lập → reviewer độc lập tìm lỗi, race, thiếu bằng chứng → Prime sửa lỗi xác nhận được và chạy lại kiểm tra liên quan → báo kết quả của hai phía. Câu hỏi thuần túy không nhất thiết phải có reviewer.

Dual-Brain là yêu cầu kiểm tra chéo được đưa vào luồng agent, không phải một chữ ký kiểm định tự động chứng minh code đúng. Khi không thể delegate, cần báo review pending/không có bằng chứng, không tự nhận PASS. Không cho worker tự review rồi xem đó là đánh giá độc lập.

## 8. Ba chế độ Gemini thử nghiệm

Đường dẫn chung: **Settings → Agents → Tools & access**. Bật từng mục và dùng chat mới để so sánh nếu cần; giữ nguyên tài khoản, model, quyền và yêu cầu công việc giữa các lần so sánh. Đừng suy ra hiệu quả từ một lần chạy duy nhất.

### 8.1. Gemini Worker-first (experimental)

Ưu tiên điều phối phần việc độc lập, nhiều file cho worker, dùng báo cáo ngắn kèm chứng cứ thay cho việc Prime tự đọc mọi file và lặp nhiều bước. Công việc nhỏ/không thể chia vẫn do Prime làm. Hướng dẫn hiện tại khuyến khích GPT worker cho phần việc độc lập, có thể sử dụng Gemini Hydrogen cho rà soát thường lệ khi khả dụng; giữ các giới hạn, preset và Dual-Brain đã cấu hình. Không cam kết tiết kiệm bao nhiêu phần trăm token/quota.

### 8.2. Gemini Code Mode (experimental)

Trong Gemini Prime, cung cấp Core tool `exec` để gộp nhiều lần đọc/tìm/kiểm tra độc lập trong QuickJS sandbox cục bộ. Đây là lớp điều phối read-only, khác terminal `exec_command`. Các lần gọi con còn phải qua quyền hiện hành. Những công cụ được phép gộp trong chế độ này gồm `read`, `view_image`, `find`, `read_session_document`, `inspect_session_document` tùy capability.

Bạn chỉ cần yêu cầu bằng tiếng Việt: «Đọc đồng thời README và package.json bằng Code Mode nếu có, trả về bản tóm tắt ngắn có đường dẫn và dòng; không chạy lệnh ghi.» AI sẽ chọn công cụ nếu được cấp. Không dùng `exec` này để ghi file, gọi worker, chạy terminal hay cập nhật plan; giữ `apply_patch`, `exec_command`, `update_plan`, `agents` trực tiếp theo quyền. QuickJS không phải shell Node.js. Tắt Code Mode để trở lại gọi tool trực tiếp.

### 8.3. Gemini Context Mode (experimental)

Dùng đoạn trích có trọng tâm và truy xuất chính xác từ tài liệu đã lưu trong Gemini Prime project chat. Cần bật lưu bản ghi session cục bộ (`config.sessions.record`); nếu tắt, danh mục tool Gemini Prime không cấp phần truy xuất của Context Mode. Khi tài liệu dài, agent dùng `inspect_session_document` để xem outline/tìm từ khóa, sau đó `read_session_document` để đọc phạm vi chính xác theo UTF-16 nếu được phép. Nếu kết quả báo `nextOffset` hoặc chưa đủ phạm vi, phải đọc tiếp trước khi kết luận không tìm thấy. Đoạn trích có thể không đầy đủ, tài liệu gốc và quyền không đổi. Tắt chế độ để dùng cách cung cấp thông thường.

Context Mode không phải việc tăng cửa sổ context native, nén không mất dữ liệu, hoặc cho phép đọc file ngoài project. Tính năng này cũng không phải Project memory. Với tài liệu quan trọng, yêu cầu agent dẫn vị trí và kiểm tra phần còn thiếu.

## 9. Project memory, Skills và Plugins

### 9.1. Project memory — ghi lại quy ước riêng của project

Ở menu **⋯** của project, chọn **Project memory**. Nhập quy ước có giá trị lâu dài, bấm **Save**; có **Clear** để xóa và **Cancel** để hủy. Ví dụ:

```md
# Quy ước dự án
- Chỉ sửa trong thư mục project.
- Dùng npm test cho kiểm tra đơn vị; ghi tên test và kết quả.
- Mọi thay đổi API phải giữ tương thích với client hiện tại.
- Không tự commit, deploy hoặc sửa secrets.
```

Đường dẫn mà agent dùng là **`/memory/MEMORY.md`**, một đường dẫn ảo riêng của project đang gắn với chat. Đây không phải thư mục trong repository hay một thư mục ở gốc ổ đĩa. File thật nằm tại `<userData>/project-memory/<projectId>/MEMORY.md`, mặc định Windows là `%APPDATA%\gemforge\project-memory\<projectId>\MEMORY.md`. App gắn đường dẫn vào project của session, không lấy ID từ lời nhắn AI. Chat ngoài project không dùng được vùng nhớ này. Tool `read`/`apply_patch` xử lý đường dẫn ảo theo quyền, không dùng làm terminal workdir.

Memory được giới hạn 16.384 byte UTF-8, phần đưa vào prompt tối đa 3.000 ký tự theo hằng số hiện hành; giữ nội dung ngắn, chỉ lưu quy ước bền vững. Mã nguồn lọc secret khi ghi nhưng không nên đặt API key, mật khẩu hoặc thông tin riêng tư vào memory. Không dùng làm nhật ký đầy đủ, không đồng bộ tự động sang mọi máy, không đồng nghĩa memory riêng của tài khoản AI. Kiểm tra bản ghi trước khi giao cho agent sửa; dùng repo docs cho tài liệu dài và thông tin cần theo dõi bằng Git.

### 9.2. Skills — bộ hướng dẫn làm việc tái sử dụng

Mở Sidebar → **Skills**. Dùng dấu **+** với **Import folder**, **Import SKILL.md** hoặc **Import from GitHub**. Với GitHub, nhập link folder public hoặc file SKILL.md, xem **Review source**, kiểm tra commit, nguồn, license, nội dung và script trước khi **Approve and import**. Tính năng liên kết skill cục bộ với GitHub (**Link GitHub source**) để kiểm tra cập nhật cũng yêu cầu review/approve; chỉ link file khớp, file cục bộ giữ nguyên vị trí. Cập nhật dùng **Review update** → **Approve and update**, kiểm tra lại nếu nguồn hoặc license thay đổi sau review. Không có script được tự chạy chỉ vì import.

**Project Skill Packs**: mô tả loại project, ví dụ «build a React website», xem các đề xuất; review và cài từng Skill. Đây là gợi ý, không phải một gói quyền hay cài tự động.

Để dùng, mở menu đính kèm (dấu cộng) của Composer → **Skills**, chọn skill phù hợp; hoặc dùng lệnh slash của skill khi Composer cung cấp lựa chọn. **Settings → Agents → Tools & access → Auto-select Skills** chỉ khớp một skill theo tên chính xác trong tin nhắn, không tự chọn theo chủ đề; lựa chọn thủ công được ưu tiên. Skill chỉ cung cấp hướng dẫn và tài liệu hỗ trợ, không cấp quyền file/terminal/plugin mới, không bảo đảm agent làm đúng nếu thiếu tool.

### 9.3. Plugins

Sidebar → **Plugins** để xem/tìm/cấu hình plugin khi cần tích hợp bên ngoài. Kiểm tra nhà cung cấp, quyền và license; chỉ bật plugin liên quan đến công việc. Đối với ChatGPT connector, đổi danh sách tool/quyền có thể cần refresh plugin. **Automatic plugin refresh** tại Settings → Agents → Browser hỗ trợ tự làm mới; khác với cập nhật browser extension. Không dùng plugin không rõ nguồn để bỏ qua Project Lock hay quyền của project.

## 10. Scheduled — tin nhắn định kỳ

Trong menu **⋯** của chat, chọn **Schedule…**; điền **Message**, **Repeat** (Every few hours / Every day / Weekdays / Every week), **At** hoặc các trường thời gian tương ứng, **Until** (Forever / A date). Kiểm tra múi giờ hiển thị rồi bấm **Save schedule**.

Ví dụ: mỗi ngày 09:00 gửi vào chat project báo cáo tiến độ: «Đọc các file báo cáo trong project, tổng hợp những việc chưa xong, không sửa code và không gửi email.»

Mỗi chat có một schedule. Dùng Sidebar → **Scheduled** để theo dõi, vào chat để sửa/tạm dừng, hoặc **Delete schedule**. **Catch up missed runs** tắt theo mặc định: bỏ qua lịch lỡ khi máy tắt/ngủ; bật thì chỉ gửi một lượt muộn để bù, không chạy tất cả lượt lỡ. Schedule chạy trên máy này, **không đánh thức máy**. Tin nhắn đến hạn có thể chờ hàng đợi, provider, extension và giới hạn đồng thời; kiểm tra trạng thái gửi thay vì coi đúng giờ là đã hoàn thành.

Scheduled gửi lời nhắn vào chat; không phải dịch vụ server luôn hoạt động, không đồng nghĩa Goal/Loop, không thực thi một lịch hệ điều hành ngoài ứng dụng.

## 11. Settings Backup / Import và dùng nhiều máy

Trên máy cũ: **Settings → General → Backup → Export settings → Export…**. Nếu chọn xuất API/plugin key được phép, đặt mật khẩu tối thiểu 8 ký tự; phần key được mã hóa bằng scrypt + AES-256-GCM. Trên máy mới: **Settings → General → Backup → Import settings → Import…**, chọn file, nhập mật khẩu nếu cần, xem preview rồi xác nhận.

Backup là thiết lập, không phải toàn bộ history, memory, lịch hẹn, worker hoặc kho skill. Thư mục được duyệt, tunnel/connector ID, tên/suffix máy, bridge port và bí mật ghép nối riêng không được chia sẻ qua backup. Cần ghép profile/connector lại, thêm project folder và kiểm tra quyền/model trên máy mới. Không sync toàn bộ userData đang chạy hoặc chép token ghép nối giữa máy.

Thực hiện theo [hướng dẫn thiết lập nhiều máy](MULTI_PC_SETUP_3MIN.md) để tránh xung đột giữa các máy.

## 12. Xử lý sự cố thường gặp

| Triệu chứng | Việc nên làm |
| --- | --- |
| Extension chưa kết nối | Kiểm tra GemForge đang mở, đúng Chrome profile và extension GemForge. Trong Setup xem **Connect your browser** / **Review extension**. Với Chrome, dùng đúng thư mục được mở qua **Open extension folder**. Kiểm tra bridge port; không cài CoS extension nhầm cho GemForge. |
| App báo extension cũ hoặc có **Update extension** | Build stamp phân biệt nội dung extension ngay cả khi phiên bản hiển thị giống nhau; app đóng gói có thể so stamp và đưa ra cập nhật. Chờ trạng thái công việc an toàn, dùng **Update extension** nếu có, hoặc reload extension đúng profile tại `chrome://extensions` sau khi app đã cập nhật thư mục extension; kiểm tra lại pairing/status. Không tự chạy script tạo stamp để che lệch bản cài, không chép đè file vào Chrome profile đang chạy. |
| Cổng bridge bị chiếm | **Settings → Agents → Browser → Browser bridge port** chọn **Auto**. Nhóm cổng chính: 28765–28769; Auto thử thêm 29765–29769 rồi 39765–39769. Chọn cố định trong UI chỉ có nhóm chính và cần cổng trống. Không chuyển sang cổng 8765–8769 của CoS. Đây là cổng bridge cục bộ, không phải cổng tunnel/API provider. |
| Không thấy model/effort, lệch picker hoặc Gemini quota | Đăng nhập đúng account/profile, kiểm tra **Active Gemini account**, **Available Gemini models → Refresh**, hoặc reload model ở Composer. Với AGY bấm **Check** trong Models. Nếu provider báo lỗi, đọc thông báo; nếu tin nhắn đã xuất hiện trên trang, đừng gửi lại. Chọn đích Rotate Prime khả dụng hoặc chờ quota reset. |
| Temporary Chat chưa được xác nhận | Mở đúng tab helper, hoàn tất Temporary Chat introduction. Kiểm tra helper đã ở chế độ Temporary Chat thực sự trước khi retry. Không gửi quyết định helper sang chat thường; không gửi trùng khi chưa xác nhận. |
| File/terminal bị từ chối khi bật Project Lock | Xem `PROJECT_LOCK_ACTIVE` hoặc `PROJECT_LOCK_BLOCKED`. Kiểm tra chat gắn đúng project, workdir và đường dẫn nằm trong phạm vi. Related folders chỉ đọc khi Lock bật. Không đổi quyền hoặc tắt Lock để vượt guard một cách máy móc. |
| AI không dùng được tool | Kiểm tra **Trust only selected chats**, **Trust chat**, quyền Core/Desktop/Plugins và setup connector. Với Gemini chọn Chat, không phải Task. Với AGY nếu cần sửa file chọn Auto có quyền. Nếu danh sách plugin tool thay đổi, refresh connector ChatGPT thay vì chỉ reload extension. |
| Worker không bắt đầu | Kiểm tra Sub-agents, giới hạn worker/chat đồng thời, tài khoản, model, quyền và extension. Xem **Sub-agents** để phân biệt đang chờ, đang chạy, ngủ, đã kết thúc. Ưu tiên tái sử dụng worker còn phù hợp thay vì nhân bản. |
| Goal/Loop có vẻ đứng | Xem nguồn quyết định, trạng thái helper, hàng đợi, worker còn chưa báo, quota, **Unfinished answers** và Activity. Có thể đang chờ tiếp nhận tin nhắn hoặc đang giữ turn để kiểm tra. Không tạo chat mới hoặc gửi lại lệnh ghi khi delivery chưa rõ. |
| Compact/Rotate bị chặn | Chờ tool/AGY turn đang chạy, kiểm tra chat cấp chính, trạng thái blocked và đích đủ điều kiện. Đọc lý do từ UI, không xóa lịch sử hoặc đóng tab cưỡng bức để làm mất trạng thái đang chờ. |
| Ghost Browser che cửa sổ cần xác nhận | Nếu được hỗ trợ và đang bật Ghost, dùng **Show Chrome** để hiện cửa sổ khi cần xem đăng nhập/approval/quota; không kill trình duyệt. |
| Lịch không chạy đúng giờ | Mở **Scheduled** kiểm tra pause, ngày kết thúc, múi giờ, lịch missed/late và hàng đợi. Máy ngủ/tắt không được đánh thức; Catch up chỉ bù một lượt. |

### 12.1. Đọc Activity và lưu chẩn đoán

Mở **Settings → Insight → Activity**; lọc **Problems** để xem lỗi hoặc **All** cho cả log. Có nút **JSON**, **Text** để sao chép và **Diagnostics report** để lưu một bản báo cáo gồm version, setting, kết nối và log đã được xử lý thông tin riêng tư. Kiểm tra lại nội dung trước khi gửi cho người khác. **Settings → General → For developers → Developer mode** hiển thị thêm ranh giới turn và recovery event trong chat.

Trên Windows, log chính được khởi tạo tại `%APPDATA%\gemforge\app.log`, có file rotation `app.log.1` khi được tạo. Đây là dữ liệu của GemForge, không phải CoS. Ưu tiên báo cáo chẩn đoán từ UI, không chia sẻ file token, secrets, cookie hoặc log chứa dữ liệu của dự án chưa được phép.

Báo lỗi hữu ích gồm: thời điểm, phiên bản, provider và model được chọn, thao tác gây lỗi, thông báo chính xác, trạng thái nhận tin nhắn, log/diagnostics đã xem lại. Không chỉ ghi «AI bị treo».

### 12.2. Operator Recovery Panel và trạng thái chưa rõ

Trong **Settings → Agents → Browser**, khu vực recovery có các nhãn và hành động chuyên biệt cho trạng thái chưa giải quyết. Nó không phải nút «chạy lại mọi thứ». Trạng thái hiển thị có thể là **Rollback Quiescence: NOT QUIESCENT (admissions active)**, **DRAINING / BLOCKED (unresolved blockers remain)**, **DRAINING / UNRESOLVED ITEMS REMAIN**, **STALE / UNAVAILABLE**, hoặc **QUIESCENT (verified current · admissions paused durably)** với tiền tố Rollback Quiescence theo UI. Quiescent chỉ xác nhận điều kiện nội bộ tương ứng tại thời điểm đọc mới; không chứng minh provider bên ngoài đã hoàn tất mọi thao tác.

- **Refresh**: lấy snapshot hiện tại. Nếu snapshot stale/unavailable, không xem trạng thái cache là xác nhận an toàn.
- **Pause new admissions**: ngừng nhận công việc mới theo cơ chế admission; công việc đã nhận vẫn cần giải quyết. **Resume admissions** bật nhận lại khi phù hợp.
- **Reconcile now**: chạy đối soát khi panel cho phép; đọc kết quả và số còn lại. Các mục **Authoritative Store Health**, **Unresolved Parent Call Outcomes**, **Provisional / In-Flight Delivery Custody**, **Ambiguous Delivery Custody Overlays**, **Committed Pending Report Consumption** giúp xác định điều gì còn chưa rõ.
- Mục barrier có thể hiện **Retry (new attempt)**, **Retry blocked: cancel outcome ambiguous**, **Dismiss**; mục Goal Send có thể hiện **Retry (new draft)** hoặc **Dismiss**. Chỉ thao tác theo trạng thái/hành động thực tế được cung cấp. Retry là lần thử/nháp mới, không được coi là phát lại an toàn một side effect đã có thể xảy ra. Dismiss xử lý mục hiển thị theo quy trình, không chứng minh thao tác ngoài app chưa chạy hay đã hoàn tất.

Khi một hành động sửa file, thanh toán, xuất bản hoặc gửi tin nhắn chưa có xác nhận, trước hết tự kiểm tra đích thực tế. Không nhấn Retry liên tục. Nếu tình trạng không giải quyết được, giữ log, pause công việc mới nếu cần và báo kỹ thuật viên.

## 13. Một quy trình sử dụng hằng ngày gợi ý

1. Mở GemForge, kiểm tra kết nối/profile, chọn đúng project và Prime. Bật Project Lock và giữ quyền tối thiểu.
2. Hỏi Normal để hiểu cấu trúc. Với việc lớn, chọn Plan, xem các stage. Sau đó dùng Goal nếu cần tự tiếp tục đến tiêu chí hoàn thành.
3. Đặt phạm vi file, điều không được sửa, kiểm tra bắt buộc và điều kiện dừng. Với nhiệm vụ độc lập, dùng worker ChatGPT/Gemini vừa đủ; tránh hai worker sửa cùng một file. Bật Dual-Brain nếu cần review chéo và đủ quyền.
4. Theo dõi **Review**, **Terminal**, **Sub-agents** và **Usage**; yêu cầu bằng chứng test/diff. Kiểm tra queue nếu đang chờ.
5. Khi chat dài hoặc quota thay đổi, kiểm tra trạng thái rồi Compact & Resume hoặc Rotate Prime theo mục đích. Xác nhận plan, worker và việc đã hoàn tất sau bàn giao.
6. Kết thúc: chuyển Normal/tắt Loop khi không cần nữa, xác nhận không còn lượt ghi chưa rõ, đọc diff và test, cập nhật Project memory nếu có quy ước mới. Tự quyết định commit/deploy sau review.

Một mẫu yêu cầu đầy đủ để sao chép:

> Mục tiêu: sửa [lỗi/tính năng] trong project đang chọn. Chỉ thay [phạm vi]. Không sửa cấu hình, dependency hoặc dữ liệu bên ngoài khi chưa hỏi. Bắt đầu bằng kiểm tra cách tái hiện và lập plan. Dùng worker đọc độc lập nếu cần, phân quyền tối thiểu. Chạy [lệnh test phù hợp], báo exit code, file thay đổi, giới hạn chưa xác minh. Nếu dùng Dual-Brain, yêu cầu reviewer độc lập kiểm tra diff và test sau khi sửa. Dừng khi tiêu chí được đáp ứng hoặc có blocker rõ ràng. Không tự commit hoặc deploy nếu tôi chưa cho phép.

## 14. Căn cứ đối chiếu mã nguồn

Các liên kết sau trỏ tới file trong repository, để người đọc có thể kiểm tra chính xác nhãn và giới hạn khi nâng cấp:

| Chủ đề | Nguồn và vùng liên quan |
| --- | --- |
| Giao diện, Composer, thiết lập | [renderer/index.html](../src/renderer/index.html) (sidebar 40–96, tài khoản 371–396, Goal/Loop 1152–1208, Models 1282–1325, Workers/Tools 1400–1529, Browser 1570–1625, Composer 1631–1755); [renderer/chat.ts](../src/renderer/chat.ts) (Plan 3982–4103, công tắc Dual-Brain/Lock 4481–4540). |
| Gemini Task, bootstrap, Dual-Brain và Worker-first | [session/prompt.ts](../src/main/session/prompt.ts) (268–300, 574–599), [session/input.ts](../src/main/session/input.ts) (1416–1425), [gemini-prime-instructions.ts](../src/main/session/gemini-prime-instructions.ts) (20–90, 180–245). |
| Goal, Loop và helper Temporary Chat | [goal.ts](../src/main/goal.ts) (4394–4448, fallback AGY), [extension/content.js](../extension/content.js) (18838–18849, xác nhận Temporary Chat); [renderer/index.html](../src/renderer/index.html) (1182–1208, nguồn quyết định và review). |
| Project Lock và số Desktop tool | [project-lock.ts](../src/main/project-lock.ts) (25–115, 430–453), [kernel.ts](../src/main/mcp/kernel.ts) (1611–1650, 1865–1867), [bridge.ts](../src/main/bridge.ts) (1691–1707), [surfaces.ts](../src/main/mcp/surfaces.ts) (178–192), [browser-control.ts](../src/shared/browser-control.ts) (2–4), [windows-computer.ts](../src/shared/windows-computer.ts) (2–4), [Canary B](../test/gf-v12-arm-a-redesign.test.ts) (395–421, 456–459). |
| Worker và quyền | [agents.ts](../src/main/agents.ts) (4487–4535, kiểm tra provider/model), [gemini-prime-instructions.ts](../src/main/session/gemini-prime-instructions.ts), [renderer/main.ts](../src/renderer/main.ts) (967–993), [renderer/index.html](../src/renderer/index.html) (1400–1456). |
| Rotation, compaction, local handoff | [prime-rotation.ts](../src/main/prime-rotation.ts) (224–312), [bridge.ts](../src/main/bridge.ts) (11054–11075, 11149–11267), [local-handoff.ts](../src/main/session/local-handoff.ts). |
| Code Mode, Context Mode | [code-mode-tool.ts](../src/main/mcp/code-mode-tool.ts), [code-mode-runtime.ts](../src/main/mcp/code-mode-runtime.ts), [context-inspection.ts](../src/main/session/context-inspection.ts), [gemini-prime-instructions.ts](../src/main/session/gemini-prime-instructions.ts) (20–27, 232–233), [bridge.ts](../src/main/bridge.ts) (1675–1688, điều kiện recording). |
| Memory, Skills | [project-memory.ts](../src/main/project-memory.ts) (1–136), [skills-library.ts](../src/renderer/skills-library.ts), [renderer/index.html](../src/renderer/index.html) (426–449, 1526–1529, 1883–1891). |
| Scheduled, backup | [scheduled-runs.ts](../src/main/scheduled-runs.ts) (1–13), [settings-backup.ts](../src/main/settings-backup.ts) (1–67), [renderer/index.html](../src/renderer/index.html) (276–280, 1893–1916). |
| Quota, bridge, extension, Activity và recovery | [usage.ts](../src/renderer/usage.ts) (92–145), [browser-bridge.ts](../src/shared/browser-bridge.ts), [extension-path.ts](../src/main/extension-path.ts) (323–378), [operator-recovery-panel.ts](../src/renderer/operator-recovery-panel.ts), [logger.ts](../src/main/logger.ts), [index.ts](../src/main/index.ts) (180–181, 492). |

Các hành vi mô tả trên là những gì code/UI hỗ trợ tại commit được nêu ở đầu tài liệu. Việc ghép nối thật, hành vi picker, quota, điều kiện mạng, kết quả review và kiểm tra runtime vẫn cần xác minh theo máy, tài khoản và lần chạy cụ thể.
