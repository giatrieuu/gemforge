# Kế hoạch GemForge G0–G7 — ưu tiên bản dùng hằng ngày

**Cập nhật thiết kế 03/12/2026. Phạm vi thay đổi: tài liệu kế hoạch; chưa triển khai hoặc nghiệm thu thêm.** Giữ model/High đã chọn, GPT 6.2 xhigh, quyền project, dữ liệu và runtime gọn.

G0–G1 giữ quyết định nghiệm thu R10 theo [biên bản chốt](GF_G0_G1_CLOSEOUT_20261130.md), gồm các giới hạn Stop/recovery được ghi nhận. Các bổ sung bên dưới là tiêu chí cho workload/candidate tiếp theo, không tự mở lại hoặc nâng phạm vi nghiệm thu R10.

**G2 do CoS sở hữu.** Trạng thái hiện hành lấy từ [CO_WORK_STATUS.md](../CO_WORK_STATUS.md) và [hồ sơ G2](../outputs/gf-g2-20261130/REPORT-G2-FINAL.md); không suy từ dòng lịch sử “chưa triển khai” hoặc tên file “FINAL”. Mục 8 G2 được giữ nguyên trong lần cập nhật này; không thay source/schema/store, gate, quyền hay công việc đang chạy của CoS. Các hàng tham chiếu G2 chỉ phục vụ phối hợp, không ký lại G2 hoặc Gate 1.

**Đường ưu tiên:** nền R10 + G2 được chủ sở hữu nghiệm thu + G7.1 cho bản dùng hằng ngày; sau đó G3 có đối chứng, G5 cho phiên mới và G6 chuyển thủ công; tiếp đến G6 tự động, G4 nếu có lợi, G7.2 phát hành rộng. Bản dùng hằng ngày đầu tiên không phải chờ AGY, CodeGraph hoặc failover đa backend mới.

G0–G7 là kế hoạch tối ưu bổ sung cho [master roadmap](../GEMFORGE_ROADMAP.md); không đồng nhất với Phase 1–5 của roadmap đó. Lịch sử R6–R10 trước cập nhật được giữ ở mục 18, không phải bảng tiến độ hiện hành. Mỗi thay đổi sau này phải có phạm vi, người sở hữu, bằng chứng và hướng quay lui; tài liệu này không cấp quyền build/package/native/Send hoặc vượt gate đang HOLD.

## 1 Các quyết định thiết kế

| Thành phần | Quyết định đề xuất | Giới hạn |
|---|---|---|
| Gemini Web Prime | Giữ mục tiêu, quyết định kiến trúc, plan và kết luận với người dùng | Không tự hạ model hoặc High; không buộc Prime đọc toàn bộ repo trước khi giao việc |
| GPT 6.2 xhigh | Khảo sát có phạm vi, triển khai, kiểm thử, review độc lập khi cần | Xác nhận bằng model picker và receipt thực; dùng ID đã được catalog quan sát, không suy từ tên trong prompt |
| CodeGraph | Backend thử nghiệm để tìm code, symbol, quan hệ và phạm vi ảnh hưởng | Chỉ đưa vào sản phẩm sau đối chứng; không mặc định chạy cho mọi yêu cầu |
| Cơ chế Context Mode | Giữ output đầy đủ trong kho GF, tìm và trả đúng phần liên quan | Không thay kho phiên, executor hoặc quyền của GF bằng plugin và hooks toàn máy |
| QuickJS | Tận dụng runtime GF đã có để gom thao tác đọc và xử lý dữ liệu cục bộ | Mở cho Prime theo quyền có giới hạn; giữ các thao tác ghi và quản lý worker ở đường gọi trực tiếp trong đợt đầu |
| Trí nhớ và resume | Kho phiên và asset GF là nguồn dữ liệu chính; index là dữ liệu dẫn xuất | Không thêm một hệ memory thứ hai quyết định công việc đã hoàn thành |
| Đóng gói | Lõi GF giữ gọn; CodeGraph thử dưới dạng thành phần tùy chọn được ghim phiên bản | Không thêm Python, model embedding, proxy API hoặc dịch vụ hệ thống làm điều kiện dùng GF cơ bản |

Mọi lựa chọn trên phải bảo toàn AGENTS.md, ranh giới Prime và Worker, quyền project, document/navigation epoch, receipt và idempotency ledger hiện có. Index và nội dung truy xuất là dữ liệu, không được cấp quyền thực thi hoặc ghi đè chỉ dẫn người dùng.

## 2 Căn cứ khảo sát ban đầu và cách đọc bằng chứng

Bảng sau lưu căn cứ khảo sát ban đầu, không khẳng định các lỗi hoặc khoảng trống đó vẫn tồn tại trên candidate hiện tại. Closeout R10 và hồ sơ do chủ sở hữu G2 duy trì xác định phạm vi đã đạt; prototype/lab không tự chứng minh tính năng đã tích hợp vào sản phẩm.

| Căn cứ | Mức bằng chứng | Hệ quả cho kế hoạch |
|---|---|---|
| Phiên Turtle Sea có yêu cầu gõ 187 đơn vị UTF-16; deliveryText trước catalog là 5.925; echo native là 9.220 | Đã đọc log và outbox trong khảo sát trước | Đo riêng phần người dùng, bootstrap và catalog; echo không phải bản sao byte chính xác của payload |
| Có 49 thông điệp kết quả tool, tổng 410.053 đơn vị UTF-16; bộ lọc hiện nhận 9, bỏ sót 40 dạng đã mất khoảng trắng trước nhãn truncated | Đã chạy hàm phân loại trên dữ liệu lưu, chưa kiểm chứng lại giao diện native | Sửa nguồn gốc thông điệp trước khi đánh giá thống kê, trình bày và handoff |
| Log có 39 lần tải kết quả bằng TXT không thành công và chuyển sang gửi từng phần | Đã đọc log | Đánh giá nguyên nhân và chi phí đường upload; gửi tệp không tự chứng minh tiết kiệm quota |
| Worker GPT báo thiếu project binding tại thời điểm đọc file | Đã đọc kết quả tool và báo cáo worker | Binding thực thi phải đúng trước tool đầu tiên; đường dẫn trong brief không thay quyền runtime |
| QuickJS đã có, nhưng Prime Core allowlist chưa có exec | Đã đọc mã nguồn | Mở đường tích hợp có kiểm soát, không xây runtime thực thi thứ hai |
| Ánh xạ attachment của tool overflow nằm trong Map RAM, tối đa 64 tài liệu mỗi phiên | Đã đọc mã nguồn; chưa tái hiện trên app qua restart | Cần kiểm thử restart và eviction trước khi dựa nhiều vào tham chiếu đọc tiếp |
| CodeGraph và cơ chế Context Mode chưa được chạy benchmark trong GF | Chưa có số đo GF | Mọi phần trăm tiết kiệm từ repo bên ngoài chỉ là số liệu do tác giả báo cáo |

Nguồn mã liên quan: [user-prompt.ts](../src/shared/user-prompt.ts), [chat.ts](../src/renderer/chat.ts), [input-history.ts](../src/main/session/input-history.ts), [gemini-prime-instructions.ts](../src/main/session/gemini-prime-instructions.ts), [code-mode-runtime.ts](../src/main/mcp/code-mode-runtime.ts).

Google mô tả hạn mức Gemini theo mức sử dụng tính toán, xét độ phức tạp, tính năng và độ dài chat; High tiêu hao nhiều hơn. Chỉ số byte, lượt Send hoặc token ước lượng của GF là chỉ báo kỹ thuật, không phải phép đo quota Google. Nguồn: [Gemini model access and limits](https://support.google.com/gemini/answer/17004136?hl=en).

## 3 Kiến trúc và nơi chịu trách nhiệm

| Dữ liệu hoặc hành động | Nơi chịu trách nhiệm |
|---|---|
| Yêu cầu gốc, các chỉnh hướng, plan, lịch sử và trạng thái phiên | Session store GF hiện có |
| Nội dung tool và tài liệu được phép lưu | Asset store GF hiện có, kèm manifest và hash |
| Hàng đợi input, dispatch và xác nhận native | Outbox và receipt hiện có |
| Prime và worker, wakeup, report, workspace | Agents broker hiện có |
| Quyền, phạm vi project và chống thực thi trùng | Bridge, MCP kernel và ledger hiện có |
| Code map, tìm symbol và quan hệ | Một backend index được chọn cho project; dữ liệu có thể xây lại |
| Chọn đoạn output hoặc tài liệu liên quan | Lớp truy xuất của GF trên dữ liệu thuộc phiên và project |
| Gom thao tác đọc | QuickJS hiện có, qua cùng MCP dispatcher |

Luồng công việc đề xuất:

1. GF lưu nguyên yêu cầu và lựa chọn model/effort.
2. Prime chọn làm trực tiếp hoặc giao GPT dựa trên phạm vi nhiệm vụ. Nhiệm vụ nhỏ không cần graph hay worker.
3. Bên thực hiện truy xuất code và dữ liệu có giới hạn; nội dung lớn giữ trong kho GF.
4. Các thao tác đọc độc lập có thể gom trong một lần QuickJS. Kết quả trung gian không tự đi vào chat Gemini.
5. Worker trả phát hiện, thay đổi và bằng chứng gọn. Prime đọc sâu phần quyết định hoặc chưa rõ, kiểm tra theo mức rủi ro và kết luận.

GF không yêu cầu Prime khảo sát xong toàn repo rồi mới được spawn worker. Worker có thể tự truy xuất map và đọc phần thuộc phạm vi của mình.

### 3.1 Hợp đồng của kết quả truy xuất

Kết quả đọc hoặc tìm kiếm cần mang: nguồn, project/session/workspace hợp lệ, file hoặc artifact ID, hash hoặc thế hệ index, symbol hoặc khoảng dữ liệu, trạng thái đầy đủ hay một phần, đường lấy tiếp và lỗi nếu có.

Ngân sách trả lời là giới hạn mềm theo loại tác vụ. Khi thiếu chỗ, giữ đơn vị dữ liệu có nghĩa, nêu phần bị lược và cách lấy bản gốc. Không cắt mất lỗi, ghép hai lần đọc khác phiên bản thành một kết quả, hoặc trình bày đoạn trích như toàn bộ tài liệu.

### 3.2 Quyền và độ mới của index

GF chỉ truy vấn index của project đang được phép. Cache hoặc index cũ không làm sống lại quyền đã bị thu hồi. Kết quả phải đối chiếu được với file hiện tại trước khi dùng để sửa. Đường dẫn dùng định danh project và đường dẫn tương đối; đường thật được giải bằng cơ chế OS và approved roots hiện có.

Với IPC, DOM, dispatch theo chuỗi và code sinh động, graph phải cho biết chỗ chưa lần được. Agent tiếp tục đọc nguồn và kiểm tra hành vi ở các ranh giới đó.

## 4 Phân việc cho GPT 6.2 xhigh

| Loại nhiệm vụ | Cách phân công đề xuất |
|---|---|
| Hỏi đáp, giải thích ngắn, sửa nhỏ có vị trí rõ | Prime trực tiếp |
| Khảo sát nhiều file hoặc lần nguyên nhân | Một GPT worker sở hữu câu hỏi khảo sát; Prime nhận kết luận và bằng chứng |
| Triển khai phần thay đổi có phạm vi rõ | GPT worker triển khai và tự chạy kiểm tra liên quan; Prime quyết định và xác minh điểm quan trọng |
| Hai phần độc lập | Tối đa hai worker ban đầu; tăng trong giới hạn cấu hình khi có phạm vi độc lập và lý do rõ |
| Thay đổi quyền, receipt, worker lifecycle, resume hoặc phát hành | Có review độc lập theo phạm vi thay đổi; không dùng riêng lời báo hoàn thành của người thực hiện |
| Tác vụ không thể tách có ích | Giữ một bên thực hiện để tránh cả Prime và worker cùng đọc lại |

Mức hai worker là đề xuất khởi đầu cho việc phân công, không thay giới hạn maxWorkers của app trong lượt lập kế hoạch. Giữ và tận dụng worker ngủ phù hợp trước khi spawn mới. Gemini worker không phải lựa chọn mặc định để tiết kiệm ngân sách của chính tài khoản Gemini; chỉ dùng khi chính sách tài khoản và lợi ích công việc cho phép.

### 4.1 Brief giao việc

Mỗi brief có một mục tiêu kiểm chứng được, phạm vi file hoặc workspace, điều không được thay đổi, dữ kiện và tham chiếu cần đọc, tiêu chí hoàn thành, kiểm tra cần chạy và định dạng trả về. Chỉ đưa giả thuyết khi gắn nhãn giả thuyết; brief review cần trung lập.

Broker hiện giới hạn context dùng chung và task thường ở 4.000 đơn vị UTF-16 mỗi trường. Brief phải vừa giới hạn đó. Dùng đường dẫn được phép và phần trích có nguồn; tài liệu phiên chỉ Prime được đọc không tự trở thành tài liệu worker được quyền đọc.

Ví dụ brief cho giai đoạn bảo toàn output:

```text
Mục tiêu: giữ tham chiếu tool overflow đọc lại được sau restart và cache eviction.
Phạm vi: session/input-history, asset/session metadata và test liên quan được giao.
Giữ nguyên: Project Lock, quyền Prime/Worker, byte gốc, receipt và ledger.
Đọc: AGENTS.md, hợp đồng lưu asset, test archive hiện có và phần kế hoạch này.
Hoàn thành: đọc đúng hash sau restart và trên 64 tài liệu; chặn sai phiên/quyền.
Trả về: kết quả, file thay đổi, lệnh kiểm tra cùng exit code, bằng chứng, phần chưa rõ.
```

### 4.2 Báo cáo và đánh thức Prime

Worker trả trạng thái đúng phạm vi, kết luận gọn, file hoặc symbol cùng bằng chứng, thay đổi, kiểm tra thực sự đã chạy và blocker. Đề xuất mục tiêu báo cáo thường khoảng 2.000 đơn vị UTF-16; chi tiết dài giữ ở artifact/workspace được phép truy cập, không bỏ bằng chứng để đạt con số này.

Không gửi toàn bộ stdout, bản diff lớn hoặc bản sao nguồn vào mọi thông điệp broker. Prime kiểm tra phần quyết định và các điểm chưa được chứng minh; review độc lập tập trung vào thay đổi, không khảo sát lại toàn repo theo thói quen.

Trong lúc chờ, dùng trạng thái chờ và revival của broker hiện có. Không gửi câu hỏi tiến độ để polling. Gom các báo cáo đã sẵn sàng tại cùng ranh giới tiếp nhận của outbox; không thêm timer hoặc watcher đánh thức độc lập.

Nếu GPT hết hạn mức hoặc model/effort chưa được xác nhận, báo trạng thái thực và dùng chính sách dự phòng đã cấu hình. Không tự hạ xhigh hay âm thầm chuyển cả phần việc về Prime. Thời gian suy nghĩ dài của xhigh phải được phân biệt với lỗi transport bằng chính sách worker hiện có.

## 5 Tổng quan giai đoạn và thứ tự bàn giao

| Giai đoạn | Bàn giao và ưu tiên | Phụ thuộc | Trạng thái/nguồn xác nhận |
|---|---|---|---|
| G0 | P0: baseline, kết quả công việc, mức can thiệp và ngân sách đo | Không | R10 đã chốt theo scope; bổ sung hợp đồng đo cho workload/backend mới trước khi thử |
| G1 | P0: định danh, dữ liệu bền vững, lifecycle và hồi quy phục hồi | G0 | R10 đã chốt; các giới hạn native vẫn theo biên bản, candidate mới có hồi quy theo tác động |
| G2 | P0: nhận bàn giao truy xuất output/điều phối theo scope CoS | G1 | CoS sở hữu; xem CO_WORK_STATUS và hồ sơ G2; không đặt hoặc sửa gate trong cập nhật này |
| G3 | P1: QuickJS chỉ đọc, giảm vòng tool khi có lợi | G1 và hợp đồng G2 đã bàn giao | Đặc tả; chưa triển khai/đạt gate Prime trong cập nhật này |
| G4 | P2: prototype tìm code, chỉ tích hợp sau đối chứng | G0, G1; dùng lớp truy xuất G2 khi tích hợp | Lab không tương đương CodeGraph đã tích hợp; giữ tùy chọn |
| G5 | P1: chọn Prime cho phiên mới và kiểm chứng từng adapter | G1; dùng G2 đã bàn giao; G3/G4 chỉ khi đạt gate | Đặc tả; đổi Prime phiên hiện tại phải qua G6, kể cả khi idle |
| G6 | P1: chuyển thủ công; P2: tự chuyển khi hết quota | G2 và G5 | Đặc tả; chỉ mở từng mốc đã kiểm chứng, giữ giao thức bàn giao chung |
| G7 | P0/P1: bản dùng hằng ngày; P2: phát hành rộng | Gate của những tính năng thực sự đưa vào candidate | Chưa có nghiệm thu mới từ lần cập nhật tài liệu này |

### 5.1 Ý nghĩa P0/P1/P2 và ranh giới sở hữu

- **P0:** điều kiện cho bản dùng hằng ngày có kiểm soát: giữ đúng model/effort, không mất hoặc gán nhầm việc, không thực thi lặp ngoài ý định, có bằng chứng và đường phục hồi an toàn.
- **P1:** tăng hiệu quả và mở rộng chức năng sau nền P0; quyền và tính toàn vẹn của mỗi chức năng vẫn bắt buộc trước khi bật chức năng đó.
- **P2:** thành phần tùy chọn, tự động hóa rộng và phân phối nhiều nền tảng sau đối chứng. Hoãn ưu tiên không có nghĩa miễn nghiệm thu hoặc bỏ phạm vi đã cam kết.

P0/P1/P2 là ưu tiên kế hoạch, không phải severity của một lỗi đã tái hiện. Không chuyển một prerequisite an toàn đang chặn native G2 sang G7 chỉ bằng đổi nhãn. Nếu cần đường kiểm thử tương đương, chủ sở hữu phải chứng minh dependency, phạm vi và quyền đã được duyệt; chưa đủ thì giữ HOLD. Không mở rộng A2/V13/PREP hoặc dừng tiến trình CoS theo tài liệu này.

Một người giữ quyền sửa tại mỗi ranh giới bridge/kernel/agents/store; dùng hợp đồng đã bàn giao, không tạo executor, kho history, ledger hoặc watcher cạnh tranh. Đặc tả/lab riêng có thể song song; sửa file giao thoa phải phối hợp trước.

### 5.2 Ba mốc sản phẩm

| Mốc | Điều kiện và phạm vi |
|---|---|
| M1 — dùng hằng ngày có kiểm soát | Nền G0–G1 theo R10 và hồi quy cần thiết trên candidate chọn; G2 do CoS nghiệm thu theo phạm vi của họ; G7.1 đạt trên Windows/cấu hình được công bố. Giữ Gemini Web Chat High và GPT 6.2 xhigh; không phụ thuộc G3/G4/AGY hoặc auto failover mới. |
| M2 — tăng hiệu quả và lựa chọn | Bật riêng G3 khi có đối chứng; G5 cho phiên mới theo adapter đạt gate; G6 thủ công sau kiểm chứng. Các phần chưa đạt giữ tắt/không nhận việc, không gọi M2 là toàn bộ G5–G6 đã hoàn tất. |
| M3 — mở rộng và phát hành | G6 tự động khi giao thức đã đạt; G4 chỉ nếu đủ chất lượng và lợi ích; G7.2 nghiệm thu phát hành, dữ liệu, footprint và từng nền tảng. Chỉ công bố những tính năng/nền tảng đã thử. |

### 5.3 Quy tắc ghi nhận tiến độ

Tài liệu này định nghĩa gate và dẫn bằng chứng; trạng thái thực thi giữ ở hồ sơ hiện có do người sở hữu duy trì. Không lập thêm sổ quyền hoặc trạng thái runtime. Mỗi dòng nghiệm thu phải nêu source/candidate/extension hash, phạm vi/platform, preset yêu cầu và xác nhận, lệnh/exit code hoặc receipt thực, kết quả, giới hạn, người xác minh và bước còn thiếu.

Phân biệt **PLANNED**, **SOURCE/FIXTURE PASS**, **PACKAGED SMOKE PASS**, **NATIVE PASS**, **FAIL**, **BLOCKED/NOT RUN** và **UNKNOWN**. PASS của lớp trước không thay lớp sau; số test không phải tỷ lệ công việc người dùng hoàn thành. Một mốc con PASS không tự đóng cả giai đoạn. Không tự nâng trạng thái Gate 1 lịch sử hoặc G2.

Giữ bằng chứng lỗi cũ; chỉ thay kết luận bằng kết quả mới đúng artifact/phạm vi. Không chạy lại suite không đổi chỉ để tăng số lượng; lỗi mới, source drift hoặc độ biến động chưa rõ mới quyết định kiểm tra bổ sung.

## 6 G0 Baseline và hợp đồng đo

**Công việc:** xác định đúng bản app và extension đang chạy, stamp, protocol, cấu hình đã làm sạch và snapshot nguồn. Phân loại thay đổi đang có để tạo checkpoint hoặc môi trường triển khai riêng; không reset hay gom toàn bộ working tree vào commit.

Đóng băng bộ tác vụ, nguồn dữ liệu và cách chấm trước khi thử các biến thể. Tách thời gian chuẩn bị input, chờ browser, chạy tool, chờ receipt, chờ model và chờ worker. Đo attempts và receipt đã xác nhận riêng; lỗi và nhiệm vụ chưa hoàn thành vẫn phải nằm trong báo cáo.

**Nghiệm thu:**

- Có bản ghi nhận diện bản chạy, extension và nguồn, không suy từ tên phiên bản chung.
- Có bộ dữ liệu hồi quy đã loại thông tin nhạy cảm cho lỗi phân loại, binding và receipt.
- Có baseline byte thực gửi, lượt Prime, tool calls, thời gian và tài nguyên của workload được chọn.
- Chốt ngân sách native test, ngưỡng chất lượng và footprint trước khi so sánh; không dịch ngưỡng sau khi biết kết quả.
- Không đọc hoặc xuất secrets, cookie, browser proof/token thô; không đụng dữ liệu CoS.

**Phạm vi dự kiến:** diagnostics, startup timing, session usage và trace hiện có. Các trường đo mới tham chiếu cùng input/call/receipt ID, không trở thành ledger thực thi thứ hai.

### 6.1 Bổ sung P0 cho workload/backend mới

Giữ hợp đồng R10 đã chốt. Trước đối chứng mới, khóa đề bài, dữ liệu/oracle, model/effort, quyền, ngân sách và tiêu chí; không dùng kết quả đã biết để chọn lại ngưỡng.

| Phép đo | Yêu cầu nghiệm thu |
|---|---|
| Kết quả thực | Xác minh artifact/hành vi cuối, không chỉ lời agent báo xong. Phân loại hoàn thành đúng, một phần, lỗi, bị chặn và người dùng hủy; mọi lần thử đều có lý do và kết quả trong báo cáo. |
| Mức can thiệp | Ghi số lần nhắc lại, gửi lại, sửa kết quả hoặc mở Console để phục hồi; tách approval đúng thiết kế khỏi can thiệp vì lỗi. Kết quả có trợ giúp không gộp thành thành công tự chủ. |
| Thời gian | Tách chuẩn bị, chờ provider/tool/worker, thời gian model và thời điểm kết quả được chấp nhận. Ghi cỡ mẫu/phân bố và lý do chạy lại, không chỉ chọn lượt nhanh nhất. |
| Chi phí | Ghi actual bytes, attempts, receipt và lượt Prime theo từng backend; token ước lượng và quota provider quan sát được là hai loại khác nhau. Quota không có nguồn xác minh để UNKNOWN. |
| Footprint | Đo cold/idle/workload/cooldown, RAM và số tiến trình đúng ownership, disk của archive/journal/index/cache/log. Không gộp CoS hoặc Chrome dùng chung; nêu giới hạn sampling/shared pages. |

Trần RAM/disk/độ trễ, mức can thiệp và ngưỡng tỷ lệ hoàn thành cho máy/workload mới phải ghi số cụ thể vào hợp đồng đo trước thử. Nếu chưa chốt hoặc chưa đủ mẫu thì chưa ký đạt hiệu năng/độ tin cậy. Không phát sinh lượt thực thi sai quyền, sai preset hoặc lặp ngoài ý định trong bộ ca bắt buộc. Mục tiêu phần trăm ở mục 14.2 vẫn là mục tiêu thiết kế nếu chưa có hợp đồng tương ứng.

Đo qua diagnostics/trace/usage hiện có và collector thử hữu hạn; không thêm telemetry service, polling model hoặc ledger runtime mới.

## 7 G1 Sửa nền định danh và bảo toàn dữ liệu

**Công việc:**

1. Ghi nguồn gốc thông điệp từ nơi tạo và receipt: người dùng, kết quả tool, điều khiển nội bộ, báo cáo worker. Timeline, handoff và phép đo cùng dùng thông tin này.
2. Sửa tương thích dạng native bị mất xuống dòng, khoảng trắng và nhãn truncated. Nội dung người dùng gõ giống marker vẫn là lời người dùng.
3. Hoàn tất parent session, project, workspace và proof của worker trước tool đầu tiên; hỗ trợ cả project không phải Git repo.
4. Lưu manifest tool overflow bền vững qua cơ chế session/asset hiện có. Cache RAM chỉ tăng tốc; eviction không xóa quyền tìm bản gốc còn trong thời hạn lưu.
5. Phân biệt lỗi gửi, chưa xác nhận, lỗi công cụ và hết quota; không phát lại thao tác khi kết quả Send chưa rõ.

**Phạm vi dự kiến:** shared/user-prompt, session/input-history, recorder/store, renderer/chat, agents, workspace, project-lock, bridge/kernel. Đọc diff hiện tại của từng file trước khi sửa.

**Nghiệm thu:**

- Bộ đối chứng nhận đúng 49 thông điệp tool và giữ nguyên yêu cầu người dùng; có kiểm tra native cho trường hợp collapse.
- Worker đúng project đọc được trong phạm vi, bị chặn ngoài phạm vi; thiếu binding báo trước khi làm việc.
- Ít nhất 96 output trong một phiên vẫn đọc lại được theo đúng tham chiếu và hash khi còn trong thời hạn lưu; có kiểm tra restart thật của môi trường thử.
- Sai phiên, sai vai trò, stale grant và dữ liệu bị sửa bị từ chối.
- Crash/retry/DOM remount không làm tool thay đổi dữ liệu chạy trùng trong các ca hồi quy.

**Quay lui:** giữ tương thích đọc dữ liệu cũ và bản asset gốc. Không xóa lịch sử để sửa lỗi. Một lỗi toàn vẹn dữ liệu hoặc quyền chặn việc mở rộng tính năng tiếp theo.

### 7.1 Bổ sung P0 cho candidate kế tiếp, giữ nghiệm thu R10

Đây là yêu cầu hồi quy/lifecycle cho bản sẽ dùng hằng ngày, không tuyên bố R10 đã xác minh mọi tình huống. R10 ghi rõ Stop local khi provider đã idle, chưa trực tiếp chứng minh cancellation khi provider còn chạy và chưa phục hồi toàn bộ assistant sinh ra lúc app offline. Chỉ mở lại kết luận cũ khi có lỗi mới đúng scope; không chạy lại toàn bộ G0–G1 mặc định.

| Ca của candidate mới | Tiêu chí nghiệm thu |
|---|---|
| Send chưa có ACK/mất kết nối | UI phân biệt đang gửi/đã nhận/đang chạy/chưa xác định; giữ ID và đối chiếu receipt trước retry. Không gửi trùng hoặc biến timeout thành quota. |
| Stop khi provider còn chạy | Phân biệt đã yêu cầu dừng và đã quan sát dừng đúng turn. Chặn việc mới; ACK muộn không tự tiếp tục. Không coi đổi nút Send là bằng chứng provider đã ngừng. |
| F5, remount, extension lệch build | Giữ dữ liệu đã thu, không tạo turn/shard ảo; xác nhận app/extension/recorder tương thích. Dùng cơ chế handshake/reinjection hiện có, không thêm watcher song song. |
| Restart, sleep/resume, renderer/preload lỗi | Giữ draft/trạng thái đã lưu theo policy, phục hồi đúng phiên hoặc hướng dẫn rõ bước cần làm; không auto Send từ trạng thái chưa chắc. Phần assistant chưa thu được phải báo thiếu. |
| Hết disk hoặc ghi bị gián đoạn | Fixture trong vùng thử; không làm đầy ổ thật. Báo lưu thất bại/chưa rõ, bảo toàn dữ liệu đã commit và không xác nhận lưu thành công giả. |

Chọn hồi quy theo phần thay đổi và dùng evidence cũ còn đúng hash/phạm vi. Các ca cần native thật được ghi riêng trong G7.1; fixture không thay native proof. Phân biệt data recovery do session/store hiện có sở hữu với quy trình backup/restore ở G7; không tạo kho dữ liệu thứ hai. Bộ thử và quyền cho từng ca phải được chốt trước, không giao thêm việc hoặc sửa file G2 của CoS từ mục này.

## 8 G2 Truy xuất output theo cơ chế Context Mode

**Công việc:** dùng asset store làm nơi giữ payload đầy đủ đã qua lớp redaction hiện có. Lập chỉ mục dẫn xuất theo session/project/workspace và call ID; tìm theo từ khóa, nguồn hoặc vị trí, trả đoạn có giới hạn và đường đọc tiếp.

Tách cách chọn dữ liệu theo loại: JSON lấy trường hoặc phần tử liên quan; log giữ lỗi, exit code và vùng cần thiết; code giữ khối hoặc symbol; kết quả kiểm thử giữ assertion và vị trí thất bại. Khi chưa biết câu hỏi cần phần nào, trả outline và lựa chọn truy xuất, không tự tạo một kết luận chất lượng thay cho dữ liệu.

Không thêm lượt gọi model để tóm tắt mỗi tool result. Chọn backend tìm kiếm bằng benchmark: tận dụng tìm kiếm GF hiện có trước; chỉ thêm SQLite FTS khi có lợi và xác nhận runtime Electron/đóng gói hỗ trợ. Chỉ mục có thể xây lại, không giữ trạng thái nghiệp vụ riêng.

**Ngân sách đề xuất ban đầu:** output thông thường dùng mục tiêu mềm khoảng 6 KiB UTF-8; kết quả vượt mục tiêu được lưu và truy xuất tiếp. Đây không thay hard limit truyền hiện có hoặc cho phép cắt yêu cầu người dùng, patch và lỗi quan trọng.

**Nghiệm thu:**

- Khôi phục payload được phép lưu đúng SHA-256 và byte sau restart, paging và resume.
- Tìm được lỗi cài ở đầu, giữa và cuối log dài; giữ tên file, assertion và exit code.
- Dữ liệu tiếng Việt, emoji, CRLF và chuỗi giống marker không bị biến đổi âm thầm.
- Kết quả nêu rõ phạm vi đã đọc và phần còn lại; không coi preview là tài liệu đầy đủ.
- Chặn truy xuất chéo project/session và quyền đã thu hồi, kể cả index vẫn tồn tại.
- Trên bộ tác vụ nhiều dữ liệu đã chốt, đạt mục tiêu giảm byte trong mục 14 cùng điều kiện chất lượng.

**Quay lui:** có thể tắt cách trả output gọn; dữ liệu gốc và lịch sử vẫn đọc được. Lỗi index được báo rõ, dùng đường đọc thông thường hiện có khi còn quyền, không dựng kết quả thay thế.

## 9 G3 QuickJS cho Prime

**Công việc:** mở exec có giới hạn cho Prime bằng runtime hiện tại. Danh sách child tools do host và quyền thực quyết định, không nhận từ script. Giai đoạn đầu chỉ gom thao tác đọc, truy xuất tài liệu, tìm kiếm và tính toán trên dữ liệu được phép.

Các lệnh ghi, terminal tùy ý, quản lý plan, agents spawn/message/finish và plugin có side effect tiếp tục đi đường gọi trực tiếp đã có. Không coi readOnlyHint của plugin là quyền đủ để chạy trong nhóm chỉ đọc. GPT connector vẫn giữ hợp đồng hiện tại; hạn chế mới của Prime không được làm đổi ngầm công cụ GPT đang dùng.

Giữ giới hạn runtime hiện có trong lần thử đầu: 64.000 ký tự source, 32 MiB JS memory, 2 giây CPU chủ động, 60 giây tổng, tối đa 32 lời gọi con, 8 lời gọi đồng thời và giới hạn output hiện có. Mục tiêu output gọn của G2 nằm bên trong các hard limit này.

**Nghiệm thu:**

- Một nhóm bốn lần đọc độc lập hoàn thành trong một trao đổi kết quả native ở ca kiểm thử tương ứng; vẫn ghi được từng child call.
- Thu hồi capability, đổi document/epoch hoặc hủy phiên ngăn lời gọi mới; không dựa duy nhất vào lần kiểm tra đầu script.
- Script không có Node, filesystem hoặc network trực tiếp, không lách sang tool ngoài allowlist.
- Đúng hạn CPU, memory, wall time và output; không in base64 ảnh thành văn bản.
- Nested calls không bị đếm thành nhiều lượt model trong thống kê; byte đưa vào model được đo ở payload thực.
- Retry outer call đã hoàn tất không chạy lại children. Trạng thái chưa rõ được giữ và phân giải, không chạy lại cả script tự động.

**Quay lui:** tắt exec dành cho Prime, giữ các tool trực tiếp; không thay đổi kết quả đã được ghi. Chỉ mở nhóm có side effect ở một thiết kế sau nếu chứng minh được vòng đời và chống replay cho từng child.

### 9.1 Mốc P1 và nghiệm thu lỗi từng phần

Chỉ triển khai sau hợp đồng G2 đã bàn giao. Dùng runtime/kernel và ledger hiện có; chỉ nhóm đọc/tính toán được phép. Giới hạn nêu trên là trần, không phải mức đồng thời mặc định cho mọi máy.

- Đối chứng nhóm bốn phép đọc độc lập với đường trực tiếp: kết quả và quyền tương đương, ghi từng child ID nhưng giảm vòng kết quả tới model; bài một file không phải đi qua batch.
- Một child lỗi/hết hạn không làm kết quả child đã hoàn thành biến mất. Trả rõ completed/failed/unknown và phần chưa chạy, không dùng một cờ thành công chung che lỗi.
- Stop/revoke/deadline ngăn child mới; lời gọi đã được nhận phải đối chiếu outcome, không hứa cancel là rollback. Retry outer call không phát lại child đã hoàn thành.
- Đo queue, CPU, memory, wall time và output cả lỗi; kiểm không có đường Node/filesystem/network trực tiếp hoặc tool ngoài quyền.

Chỉ bật cho workload đã chứng minh lợi ích theo hợp đồng G0. Không thêm runtime/daemon, không làm thay đổi công cụ GPT hiện có. Có thể tắt G3 và giữ công việc đã nhận, quay về tool trực tiếp mà không chạy lại.

## 10 G4 Prototype CodeGraph

**Công việc:** chọn release/commit cụ thể và kiểm tra giấy phép, Node/SQLite/WASM trên các nền tảng đích. Bản 1.6.5 đã được xem manifest là điểm xuất phát khảo sát, chưa phải bản đã được GF chứng nhận tương thích.

Prototype dùng nguồn thử và cấu hình riêng. Không chạy installer tự cấu hình editor, hooks hoặc AGENTS.md toàn máy. Xác nhận vị trí index, điều khiển auto-sync/daemon, cách cập nhật thủ công và hành vi khi code đổi. Ưu tiên index trong vùng cache GF; nếu engine chưa đáp ứng cách ly hoặc vị trí dữ liệu cần thiết, giữ ở mức prototype.

Adapter GF chỉ công bố truy vấn cần thiết như outline, tìm symbol, references và phạm vi ảnh hưởng. Chặn thao tác sửa hoặc truy cập repo tùy ý của engine. Mọi yêu cầu gắn project của phiên và đi qua surface/dispatcher hiện có; catalog và handler phải khớp nhau.

Một project có một chủ thể cập nhật index. Chọn cập nhật theo yêu cầu/sự kiện đã có hoặc cơ chế watcher của backend, không thêm cả hai. Có thể tái dùng index giữa Prime và worker được phép nhưng không chia sẻ quyền đọc giữa các project.

**Đối chứng:** tìm kiếm/range read hiện tại so với CodeGraph. Serena là ứng viên bổ sung khi cần kiểm tra references theo kiểu dữ liệu và phép thử cho thấy graph chưa đủ; không mặc định bật đồng thời nhiều backend.

**Nghiệm thu:**

- Tìm đủ các file/symbol quan trọng đã xác lập cho luồng send, worker binding, resume và caption Turtle Sea.
- Code thay đổi, đổi nhánh, rename, delete, dependency và file sinh ra được xử lý hoặc báo index thiếu/chưa mới rõ ràng.
- Tham chiếu nguồn khớp file/hash; không dùng line number cũ để sửa code mới.
- Điểm chưa lần qua IPC/DOM/dynamic dispatch được nêu, không biến suy đoán thành quan hệ đã xác minh.
- Đo riêng chi phí build index lạnh, truy vấn ấm, RAM, disk, số tiến trình và schema/output đưa vào model.
- Tác vụ nhỏ không phải trả thêm lượt model cho index không cần thiết.
- Tắt tính năng thì GF cơ bản hoạt động; không còn tiến trình index chạy không có công việc thuộc quyền GF.

**Quyết định sau gate:** tích hợp nếu đạt chất lượng và chi phí đã chốt; giữ tùy chọn hoặc bỏ nếu không đạt. Không tự chuyển sang nhập cả một framework khác để giữ tên tính năng.

### 10.1 Mốc P2 — giữ lab độc lập đến khi có lợi

Bằng chứng lab search/read L2-v7 ngày 02/12/2026: primary proxy tăng 199.170 → 220.923 byte (+10,922%); hai nhánh cùng 6/8 tiêu chí và 1/2 bài hoàn chỉnh. Đây là biến thể lab, chưa phải CodeGraph đã tích hợp hoặc phép đo Gemini Web/quota thật; không dùng kết quả này để bật mặc định. Khi bàn giao cần kèm manifest/report của lab ngoài repo, không coi tên prototype là evidence.

Tiếp tục so với search/range read hiện có trên bài mới không cung cấp locator. Chỉ mục theo nhu cầu, tiến trình/parser chỉ tải khi cần; không dựng cả repo cho bài đơn giản. Freshness sau sửa/rename/delete/đổi nhánh và quan hệ IPC/DOM chưa chứng minh phải được báo rõ; metadata không thay body/source proof.

**Gate tích hợp:** đủ các tiêu chí chất lượng đã khóa, nguồn/hash mới đúng, phạm vi quyền đúng; lợi ích context hoặc thời gian đạt ngân sách G0 sau tính chi phí index/RAM/disk/schema. Báo tất cả lỗi/blocked và chi phí cold/warm. Nếu không đạt, giữ lab hoặc loại khỏi build; bản M1 và thiết kế G5 không phụ thuộc G4.

## 11 G5 Prime đa backend, quyền chọn thủ công và luồng worker

**Cập nhật đặc tả 03/12/2026 — chưa triển khai hoặc nghiệm thu.** Phần này mở rộng thiết kế Prime; không thay trạng thái app hiện tại, không sửa code/config và không giao lại G2 đang do CoS phụ trách. G0–G7 ở đây là kế hoạch tối ưu, không phải các Phase của master roadmap.

### 11.1 Quyền lựa chọn của người dùng

| Điều khiển | Phạm vi và hành vi bắt buộc |
|---|---|
| Prime mặc định | Chọn backend, tài khoản và preset cho phiên mới. Đổi mặc định không tự chuyển các phiên đang tồn tại. AGY là lựa chọn ưu tiên của thiết kế đích, không phải thay đổi mặc định đã áp dụng vào app. |
| Prime của phiên hiện tại | Người dùng được yêu cầu đổi backend/tài khoản/preset bất kỳ lúc nào, kể cả khi còn usage. Phiên đang bận phải qua giao thức bàn giao G6, không đổi nhãn rồi tiếp tục dùng quyền cũ. |
| Tự chuyển khi hết usage | Bật/tắt độc lập với quyền đổi thủ công; có danh sách đích và thứ tự do người dùng cấu hình. Không tự bật khi nâng cấp hoặc vì vừa chọn Prime mặc định. |
| Phạm vi thay đổi | Hiển thị rõ lựa chọn áp dụng cho phiên hiện tại hay phiên mới. Yêu cầu đổi phiên không tự sửa mặc định toàn app; sửa danh sách dự phòng không tự chuyển Prime đang chạy. |

Lựa chọn thủ công không phụ thuộc việc đã hết quota hoặc bật tự chuyển. Yêu cầu thủ công được ưu tiên khi tranh chấp với một yêu cầu tự chuyển chưa commit; quy tắc tuần tự và hủy ở G6. Không tự chọn một đích khác thay cho đích cụ thể người dùng vừa yêu cầu nếu preflight thất bại.

### 11.2 Backend và preset

| Backend đích | Preset và điều kiện |
|---|---|
| AGY chính thức | Prime ưu tiên, model được người dùng chọn và effort High. Nếu người dùng chọn riêng preset xhigh thì giữ nguyên xhigh; không tự tăng/giảm effort. Xác minh phiên bản CLI, đăng nhập, catalog/entitlement và preset thực trước khi nhận công việc. |
| Gemini Web — Cuộc trò chuyện | Neon High/Cao trên tài khoản đã chọn, hoặc mapping model khác được người dùng cấu hình rõ. Xác nhận lại sau mọi thay đổi mode/model/account và trước Send. |
| ChatGPT Web qua GF | GPT 6.2 xhigh, ID lấy từ catalog đã quan sát; cùng yêu cầu xác nhận cho vai trò Prime và worker. Không thay bằng model gần tên hoặc effort khác. |

Thứ tự dự phòng đề xuất là AGY → Gemini Web Chat → GPT 6.2 xhigh; danh sách thực có thể đổi thứ tự, loại đích hoặc thêm tài khoản/preset đã được phê duyệt. Đổi provider là đổi model theo mapping được cho phép, không phải tuyên bố các preset có năng lực tương đương.

Mọi preset có trạng thái phân biệt giữa yêu cầu, quan sát đã xác nhận và chưa xác minh. Tên trong prompt, cấu hình gửi đi hoặc nhãn UI cũ không tự chứng minh preset thực thi. Nếu model/effort bắt buộc không có hoặc không xác minh được, dừng trước tác vụ thực thi và báo đích chưa đủ điều kiện; không dùng effort đầu tiên có sẵn để lấp chỗ thiếu. Neon Tasks hiện không thuộc đích bắt buộc High vì chưa xác minh được effort.

### 11.3 Hợp đồng adapter và nơi giữ quyền

GF giữ nguồn dữ liệu chuẩn cho công việc, project, plan, artifact, quyền, ledger và broker worker. Mỗi adapter phải cung cấp định danh backend/tài khoản, binding phiên native, khả năng công cụ, bằng chứng preset, receipt gửi/nhận, tiến độ, kết quả, lỗi/quota, Stop và trạng thái kết quả chưa rõ.

Backend execution identity phải tách khỏi URL và conversation ID của native chat. Không đưa AGY qua normalizer chỉ hỗ trợ chatgpt/gemini, không giả lập browser proof cho tiến trình CLI. Một công việc GF có lịch sử chuẩn duy nhất và các binding/lần chạy backend có nguồn gốc riêng; chuyển backend không ghi đè provider của sự kiện lịch sử. Thiết kế migration/binding phải được review trước triển khai.

Ưu tiên khảo sát ACP chính thức cho adapter AGY Prime; headless JSON/stream chỉ dùng làm spike/đối chứng khi thích hợp. Chốt một đường vận hành chính sau lab, không dựng hai executor cho cùng công việc. Không dùng exit code 0 hay câu trả lời "done" thay receipt công cụ và kiểm chứng kết quả. Phiên bản CLI thực tế phải chứng minh hành vi khi permission bị từ chối, process mất kết nối và Stop chưa được xác nhận.

Nguồn khảo sát giao thức: [AGY ACP](https://antigravity.google/docs/cli/acp/), [headless](https://antigravity.google/docs/cli/headless/) và [effort](https://antigravity.google/docs/cli/commands/effort). Tài liệu upstream không thay phép thử binary/version trên máy đích; thay đổi phiên bản phải được kiểm chứng lại trước nghiệm thu.

Mọi thao tác có tác động phải chịu quyền project, approval và ledger GF. Việc nối GF MCP vào AGY không tự chặn công cụ filesystem/shell/desktop riêng của AGY; cần chứng minh đã giới hạn hoặc điều phối mọi đường đó. Prompt, working directory và allowlist MCP riêng lẻ không phải bằng chứng cách ly. Nếu chưa chứng minh được, AGY chỉ được thử plan/read-only trong lab, chưa được Prime có quyền ghi. Không ghi đè cấu hình AGY toàn máy để đáp ứng tích hợp GF.

Mỗi phiên có tối đa một Prime được phép thực thi. GF sở hữu Goal/Loop, trạng thái nhiệm vụ và broker; giai đoạn đầu không bật thêm tầng /goal, Orchestrator hoặc /swarm độc lập của AGY cho cùng công việc. GPT dự phòng nhận Prime binding riêng; worker không tự được nâng vai trò.

### 11.4 Phân việc và ranh giới G2

Áp dụng brief ở mục 4, binding của G1 và wakeup broker hiện có. Worker nhận phạm vi file/worktree rõ; phần xung đột có một người giữ quyền sửa. Tái sử dụng worker phù hợp trước khi spawn mới, giữ GPT 6.2 xhigh và báo cáo có bằng chứng. Prime không đọc lại toàn bộ phần việc trước/sau khi giao. Không polling bằng tin nhắn hoặc tạo watcher đánh thức thứ hai.

Trong lúc worker chạy, Prime làm quyết định hoặc phần việc độc lập hữu ích nếu còn. Nếu không còn phần độc lập, chuyển sang chờ có ghi nhận qua broker hiện có; không tạo việc giả hoặc đọc lại phần worker chỉ để giữ hoạt động.

G2 vẫn do CoS sở hữu. G5–G6 dùng hợp đồng truy xuất được bàn giao; không sửa source/schema/store của G2, không gọi runtime CoS để làm adapter GF và không tạo kho output/index song song. Nếu thiếu dữ kiện giao diện, ghi yêu cầu phối hợp cho CoS. QuickJS G3 và graph G4 chỉ được dùng khi đạt gate; G4 chưa đạt không tự chặn thiết kế hoặc spike AGY cô lập.

Giữ setting Dual-Brain hiện tại. Review độc lập tập trung vào quyền, dữ liệu, dispatch/receipt, worker lifecycle, chuyển Prime và phát hành; không kích hoạt hai reviewer trùng phạm vi.

### 11.5 Nghiệm thu G5

- Chọn Prime mặc định không ảnh hưởng phiên cũ; đổi phiên không tự đổi mặc định. Thử đổi thủ công khi idle, busy, còn quota và khi tắt tự chuyển.
- Từng adapter xác nhận đúng backend/account/project/model/effort; thiếu High/xhigh hoặc entitlement phải bị chặn, không hạ preset hoặc gán nhầm danh tính.
- AGY adapter chứng minh quyền công cụ và Stop bằng phiên bản CLI thực; permission-denied, authentication, transport và kết quả công cụ chưa rõ không bị báo thành hoàn thành hoặc hết quota.
- Worker nhận scope thật; thử lỗi, ngủ/tái sử dụng, Prime đổi phiên và hai worker cùng xong; không mất/gán nhầm báo cáo, không nâng worker thành Prime.
- Tất cả thao tác bị từ chối/thu hồi quyền và việc đọc ngoài project được kiểm chứng; chưa chứng minh kiểm soát native tools của AGY thì không mở quyền ghi.
- Đo riêng workload và quota/proxy của từng backend/worker; không coi GPT miễn phí hoặc quy byte thành quota. Không đổi model/effort giữa hai nhánh đối chứng để làm đẹp kết quả.

**Quay lui G5:** tắt adapter/policy mới cho công việc mới; giữ lịch sử, worker và giao thức GF hiện có. Phiên dùng adapter bị tắt đi qua G6 hoặc trạng thái chờ có giải thích, không tự phát lại task.

### 11.6 Mốc P1 của G5 — mở dần từng khả năng

| Mốc con | Bàn giao và điều kiện |
|---|---|
| Phiên mới | Chọn backend/account/preset và mặc định cho phiên mới; không đổi phiên cũ hoặc tự bật auto. Adapter chưa xác minh không nhận tác vụ. |
| Từng adapter | Chạy luồng đại diện thực trên phiên bản native xác định: Send, công cụ đúng quyền, receipt, kết quả, Stop, mất kết nối/auth/quota và phục hồi. GPT worker đạt không tự chứng minh GPT Prime đạt. |
| Phiên đang tồn tại | Chỉ nhận đổi thủ công qua G6 đã kiểm chứng, cả idle lẫn busy. G5 không có đường tắt đổi nhãn/backend mà bỏ bàn giao. |

Giữ toàn bộ tiêu chí 11.5; các mốc con không tự đóng G5. AGY là mục tiêu adapter, không prerequisite cho M1. Chưa kiểm soát được mọi đường công cụ native của AGY thì giữ plan/read-only lab; không dùng prompt thay quyền host. Một adapter chọn một đường vận hành chính, một owner công việc, không bật tầng swarm/goal cạnh tranh.

Trước Send hiển thị và lưu đúng phân biệt preset yêu cầu/đã xác nhận/chưa xác minh; thiếu High/xhigh bắt buộc phải dừng. Auth, entitlement, permission, timeout và quota có nguyên nhân/hướng xử lý khác nhau. Quota/budget và mức đồng thời theo policy hiện có; không hạ effort hoặc tự tăng worker để đạt tốc độ đẹp. Khi một adapter đủ gate mới mở cho công việc thật; các đích còn lại giữ chưa đủ điều kiện và báo rõ.

## 12 G6 Compact và chuyển Prime bảo toàn công việc

**Phạm vi:** một giao thức bàn giao dùng chung cho đổi Prime thủ công và tự chuyển khi hết usage, áp dụng giữa backend, tài khoản hoặc preset đã cấu hình. Đây là đặc tả, chưa triển khai; không sửa G2 của CoS.

### 12.1 Kích hoạt và phân xử yêu cầu

| Tình huống | Hành vi |
|---|---|
| Người dùng chọn Prime/đích mới | Cho phép yêu cầu chuyển dù chưa hết usage hoặc đã tắt tự chuyển. Ghi đích và preset cụ thể; preflight lỗi thì giải thích, không tự lấy một đích khác thay thế. |
| Có bằng chứng hết quota | Chỉ tự chuyển khi policy đã bật; chọn đích đủ điều kiện theo danh sách và phiên bản policy đã ghi nhận. |
| Timeout, mất receipt, lỗi mạng/auth/quyền/context | Phân loại và xử lý theo trạng thái thực; không coi đây là bằng chứng hết quota. Không dùng chuyển Prime để phát lại thao tác chưa rõ. |
| Người dùng Stop/dừng công việc | Dừng theo yêu cầu; không tự tiếp tục ở backend khác. Stop không phải tín hiệu quota hoặc xác nhận mọi tác động đã bị hủy. |
| Không còn đích đáp ứng preset/quyền/quota | Giữ công việc và báo đang chờ/hết lựa chọn; không giảm model/effort hoặc lặp chuyển qua lại. |

Mỗi phiên có một yêu cầu bàn giao đang xử lý. Yêu cầu thủ công thay thế ý định tự chuyển chưa commit; yêu cầu thủ công mới nhất thay ý định chưa commit trước đó và phải được lưu rõ. Nếu đích cũ đã được dispatch, phải đối chiếu receipt/outcome trước khi gửi sang một đích khác; thay ý định không được giả định đã hủy Send. Handler phải kiểm lại ý định người dùng trước commit: đích bị thay thế chỉ được lưu receipt, không được công bố hoặc cấp quyền Prime. Khi bàn giao đã commit, yêu cầu mới là một lần bàn giao tiếp theo, không rollback bằng cách phục hồi grant cũ. Các bước dispatch/commit đang diễn ra phải được đối chiếu theo transaction ID, không tạo hai transaction thực thi cạnh tranh.

Ý định chuyển có phiên bản (`intentRevision`), policy có phiên bản và yêu cầu Stop có cờ chặn được lưu bền vững trong cơ chế phiên/continuation hiện có. Kiểm các phiên bản và cờ Stop phải cùng fence điều phối với commit/cấp quyền/publish; không được check một lần rồi dùng kết quả đó sau một lần chờ ghi dữ liệu. Phải chỉ rõ điểm quyết định thứ tự: ý định mới đến trước điểm này làm đích cũ mất điều kiện được kích hoạt; đến sau là một yêu cầu kế tiếp. Nếu manual, tắt auto hoặc Stop đến trong lúc durable write đang chờ, handler phải vô hiệu hóa việc cấp quyền/publish theo snapshot cũ ngay khi nhận yêu cầu, rồi đối chiếu sau I/O. Receipt đến muộn chỉ được lưu. Stop tiếp tục chặn admission sau ACK/commit đến muộn; chỉ yêu cầu tiếp tục rõ ràng của người dùng mới gỡ trạng thái dừng.

Không xác nhận yêu cầu đổi/Stop là đã lưu thành công trước khi phần lưu bền vững tương ứng hoàn tất. Khi lưu chưa rõ, UI phải giữ pending và admission vẫn bị chặn. Restart phải đối chiếu phiên bản ý định, trạng thái Stop và transaction đã lưu; không tự dựng lại quyền từ bản ghi prepared hoặc commit chưa được đối chiếu.

Hủy trước dispatch đích có thể kết thúc ý định chuyển và chỉ giữ nguồn tiếp tục nếu quyền nguồn vẫn hợp lệ. Sau khi đã dispatch mà chưa rõ receipt, hủy chỉ ghi ý định dừng, chờ đối chiếu; không giả định chưa gửi hoặc tự cho nguồn chạy lại. Tắt tự chuyển chặn việc tự chọn/dispatch đích mới, không xóa công việc hoặc biến trạng thái đã nhận thành chưa nhận.

Tắt auto cũng làm một ý định auto chưa commit mất điều kiện được kích hoạt; nếu đã gửi thì vẫn đối chiếu/lưu receipt, không publish Prime đích chỉ vì ACK đến muộn. Hành động này không hủy một lần chuyển thủ công độc lập hoặc tự dừng Prime đã commit trước đó.

Theo dõi usage theo service, tài khoản và quota group quan sát được. Các model có chung pool không được coi là các đích có quota độc lập. Lưu thời điểm/nguồn của bằng chứng quota; counter chưa biết phải ghi chưa biết. Không tự mua credits hoặc bật overage để thay chính sách failover. Khi nguồn có usage lại, không tự chuyển ngược giữa lượt; mặc định giữ Prime hiện tại, người dùng vẫn có quyền đổi thủ công.

### 12.2 Giao thức bàn giao

1. **Ghi nhận ý định:** lưu nguồn, đích hoặc policy dự phòng, preset, lý do manual/quota, yêu cầu người dùng và ID bàn giao. Retry tiếp nhận cùng ID không tạo một lần chuyển mới.
2. **Preflight đích:** xác nhận adapter, đăng nhập, quyền tài khoản, preset, project và eligibility. Preflight không cấp quyền thực thi hay gửi một tác vụ có tác động cho Prime mới. Nếu thất bại trước freeze, nguồn chỉ được tiếp tục khi vẫn đủ điều kiện và ý định người dùng cho phép.
3. **Freeze nguồn:** chặn admission/dispatch tác động mới, thu hồi quyền Prime cũ và yêu cầu Stop/cancel nếu adapter hỗ trợ. Đối chiếu các thao tác host đã nhận; timeout hoặc cancel ACK không tự chứng minh tác động đã dừng. Worker vẫn thuộc broker; báo cáo đang tới được lưu nhưng không kích hoạt Prime cũ.
4. **Checkpoint bền vững:** lưu trạng thái nhất quán từ GF; xác minh các thao tác có thể xung đột trước khi cho đích sửa tiếp. Nguồn đang ghi chưa rõ thì HOLD; không vừa ghi nguồn vừa cho đích thực hiện lại hoặc sửa cùng dữ liệu.
5. **Gửi brief cho đích:** gắn đúng công việc/project và giữ tham chiếu source. Đích chưa có quyền thực thi cho đến khi receipt/binding hợp lệ. Send chưa rõ phải được đối chiếu, không chuyển tiếp sang đích khác hoặc gửi lại mù.
6. **Commit và tiếp tục:** lưu binding đích và thế hệ quyền mới theo cơ chế continuation/ledger hiện có rồi công bố active Prime. Grant nguồn không còn hiệu lực; đích chỉ tiếp tục công việc chưa xong. Việc publish hoặc khôi phục sau crash phải giữ bất biến tối đa một Prime có quyền.

Checkpoint gồm yêu cầu gốc và chỉnh hướng, mục tiêu/plan, quyết định và dữ kiện đã xác minh, việc còn thiếu/blocker, project/workspace và quyền, artifact tham chiếu/hash/phiên bản, trạng thái input/tool cùng receipt, và trạng thái/ID/report của worker. Bản brief phải ghi omissions và đường đọc bản gốc; không dùng một giới hạn byte tùy ý để bỏ mất ràng buộc. Kết quả tool và điều khiển nội bộ không trở thành yêu cầu mới của người dùng.

Checkpoint/brief/log chỉ giữ tham chiếu enrollment và quyền cần thiết, không sao chép secret, cookie hoặc token thô. Provider/tài khoản đích được xác thực qua cơ chế credential hiện có phù hợp backend, không lấy credential từ dữ liệu CoS.

Không cần provider đã hết usage viết summary. Tiếp tục công việc dựa trên checkpoint GF, không hứa sao chép hidden reasoning/context/cache của provider. Các conversation/backend có provenance riêng nhưng liên kết với cùng công việc GF; đổi provider không được ghi đè attribution của sự kiện cũ.

### 12.3 Chống phát lại và giữ worker

Mở rộng liên kết nghiệp vụ trong ledger hiện có để cùng một thao tác vẫn nhận diện được sau khi đổi conversation/backend; không tạo ledger quyền hạn thứ hai. Không chỉ dựa vào namespace conversation mới để coi thao tác là mới.

- **Completed:** giữ kết quả/receipt và đọc lại bằng chứng khi cần, không chạy lại.
- **Chưa dispatch:** chỉ đích có quyền mới được nhận thực thi; không để queue nguồn và queue đích cùng sở hữu.
- **Accepted/running/unknown:** đối chiếu tác động và bằng chứng; chưa xác định thì HOLD hoặc hỏi người dùng đúng điểm cần quyết định, không đánh dấu completed/cancelled hoặc retry tự động.
- **Worker:** giữ ID, assignment, scope, trạng thái và báo cáo; không tái spawn từ nội dung brief. Báo cáo đến trong lúc chuyển được lưu và tiếp nhận đúng Prime mới sau commit, không mất hoặc giao hai lần về mặt nghiệp vụ. Nếu worker không còn quyền tiếp tục, ghi rõ và dừng/chờ qua broker.

Adapter AGY, browser và GPT có bằng chứng danh tính riêng. Grant cũ, sai project/session, worker hoặc helper không được mượn quyền Prime mới. Cần phân biệt hoàn tất công cụ, hoàn tất lượt model và hoàn tất mục tiêu; một câu trả lời cuối hoặc process exit 0 không thay receipt và kiểm chứng.

### 12.4 Nghiệm thu G6

- Chuyển thủ công cả hai chiều giữa các đích đủ điều kiện, khi còn usage; thử idle/busy và khi auto tắt. Bảo toàn lịch sử, project, mục tiêu, plan, artifact và worker.
- Thử đổi mặc định phiên mới, override phiên hiện tại, sửa thứ tự/tắt auto, manual tranh chấp auto, hai yêu cầu manual liên tiếp và hủy trước/sau dispatch. Không sai đích, không lấn lựa chọn người dùng hoặc tạo hai Prime có quyền.
- Xác nhận đúng preset từng đích. Chặn khi preset đích chưa xác định/xác minh, đích không có High/xhigh bắt buộc, hoặc mapping kế thừa cần source effort nhưng thiếu dữ kiện. Nếu người dùng đã chọn rõ một preset đích và đích được xác minh, source effort chưa biết không tự chặn chuyển; giữ lịch sử source là chưa xác minh, không sửa thành High. Không chọn effort đầu tiên như fallback.
- Mô phỏng quota và pool chung trước; không cố làm cạn quota thật. Timeout, permission-denied, auth và Stop không được kích hoạt failover quota.
- Gây lỗi trước Send, sau accepted, sau tool completed nhưng trước lưu receipt, trong capture/dispatch/ACK/commit và sau restart. Completed không thực thi lại; unknown không bị đổi thành thành công; quyền nguồn không sống lại.
- Chèn manual mới, tắt auto và Stop đúng lúc durable write đã bắt đầu nhưng chưa kết thúc, giữa kiểm ý định và publish, và khi receipt đến muộn. Phiên bản/cờ Stop phải thắng snapshot cũ theo điểm quyết định đã đặc tả; không có stale publish, tự tiếp tục sau Stop hoặc khôi phục grant sai sau restart.
- Worker hoàn tất đồng thời bàn giao/restart, báo cáo lặp hoặc đến muộn vẫn giữ đúng assignment và attribution; worker không tự thành Prime, fleet không nhân đôi.
- Thiếu checkpoint, artifact sai hash/quyền, đích mất eligibility hoặc Save/Send chưa rõ phải dừng có giải thích và giữ dữ liệu. Không ký PASS từ unit test hoặc lời báo "done"; native gate theo từng adapter còn bắt buộc ở G7.

**Quay lui G6:** tắt tự chuyển và giữ lựa chọn thủ công cho các đích đã nghiệm thu. Transaction chưa rõ tiếp tục được đối chiếu/chờ, không bị reset bởi thao tác tắt tính năng hoặc quay lui app. Giữ continuation/checkpoint, lịch sử và ledger; không phục hồi grant đã thu hồi.

### 12.5 Thứ tự P1/P2 của G6

1. **P1 — thủ công khi idle:** chuyển cả hai chiều trên các cặp adapter đủ điều kiện, bảo toàn công việc và preset, theo đầy đủ giao thức 12.2. Không chờ hết quota và không phụ thuộc bật auto.
2. **P1 — thủ công khi busy:** thử tool/worker đang chạy, Stop, manual mới, late ACK, ghi durable đang chờ và crash/restart; áp dụng nguyên vẹn 12.1–12.4. UI nêu đang chuẩn bị/chờ đối chiếu/đã chuyển hoặc HOLD, không báo active sớm.
3. **P2 — tự chuyển quota:** chỉ sau hai mốc trước và bằng chứng quota thật hoặc fixture hợp lệ; opt-in theo policy người dùng, nhận diện pool dùng chung, không ping-pong hoặc tự mua overage. Không cố làm cạn quota thật để thử.

Đây là thứ tự thực hiện, không rút bớt hợp đồng cuối. Với mỗi mốc phải có hồi quy fault injection và native receipt của adapter thực sự được mở; kết quả completed không chạy lại, unknown không biến thành thành công, Stop giữ hiệu lực, worker không nhân đôi. Tắt auto không xóa transaction chưa rõ hoặc quyền chọn thủ công. M1 không chờ failover đa backend mới; không thay policy dự phòng hiện có của người dùng trong lúc nâng cấp.

## 13 G7 Vận hành hằng ngày, footprint và phát hành

G7 có hai mốc trong cùng giai đoạn: **G7.1 cho M1 dùng hằng ngày có kiểm soát** và **G7.2 cho M3 phát hành rộng**. Chỉ đưa thành phần đã đạt gate vào candidate; không đợi hết G3–G6 mới kiểm tra an toàn dữ liệu, identity hay khôi phục. Native prerequisite của G2 vẫn theo chủ sở hữu; không dùng cách chia này để xóa HOLD hoặc quyền còn thiếu.

### 13.1 G7.1 — P0 và phần P1 cần cho M1

Mục tiêu đầu tiên là Windows/cấu hình đã nghiệm thu, Gemini Web Chat High và GPT 6.2 xhigh. Đường cơ bản không cần CodeGraph, AGY, Python/model embedding/proxy hoặc dịch vụ hệ thống mới. Tận dụng diagnostics, settings backup, updater, session store và cơ chế cleanup hiện có; không xây bản sao chỉ vì thêm gate.

| Nhóm nghiệm thu | Tiêu chí và bằng chứng bắt buộc cho phạm vi công bố |
|---|---|
| Artifact và môi trường | Source/candidate/ASAR/extension/recorder/protocol khớp; đúng userData, port, owner, capability và profile được duyệt. Unpacked không mặc định là portable. N0 chưa đủ thì không launch/Send. |
| Thiết lập và việc đầu tiên | Hướng dẫn ghép nối, chọn project/model/effort và chạy việc mẫu trên dữ liệu thử. Người dùng biết cách kiểm tra đúng bản, xử lý auth/entitlement/profile/extension mismatch; không cần sửa mã hoặc tìm token. Ghi số bước, thời gian và can thiệp theo G0. |
| Trạng thái và phục hồi | Send/Stop/final/follow-up đúng lượt; lỗi mạng, F5, sleep/resume, renderer/preload/IPC hoặc extension lệch build không làm mất dữ liệu đã lưu hay auto replay. Thông báo đúng provider, hướng xử lý khả dụng ngay cả khi UI chính lỗi; giữ unknown khi chưa xác nhận. |
| Dữ liệu và backup | Nghiệm thu export/restore trên snapshot thử đúng phiên/asset/hash, gián đoạn import, đường dẫn cần ánh xạ và rollback. Phân loại dữ liệu được chuyển và quyền/credential phải ghép nối lại. Không đọc/copy secrets, cookie hoặc proof thô để chứng minh backup. |
| Disk và phiên dài | Đo tổng archive/journal/index/cache/log trên workload có thời lượng/ngân sách khóa trước. Quota asset/log rotation hiện có không tự chứng minh trần toàn bộ disk. Hết disk/cleanup đồng thời ghi phải báo đúng và bảo toàn dữ liệu commit; không xóa lịch sử ngầm hoặc làm hỏng tham chiếu còn hiệu lực. |
| RAM/CPU và tiến trình | Cold/idle/workload/cooldown theo G0; thu đúng process tree GF/worker/helper có owner, tách Chrome ngoài nếu attributable và được phép. Ghi cỡ mẫu, missing PID, peak/p95 và giới hạn shared pages; không gộp cả CoS/browser dùng chung. |
| Diagnostics và quyền riêng tư | Dùng báo cáo scrub hiện có; thử bằng dữ liệu synthetic, giữ build/preset/error/receipt cần điều tra nhưng không lộ secret/token/email hoặc nội dung dự án ngoài scope. Người dùng xem trước khi chia sẻ; nêu rõ dữ liệu lưu cục bộ và dữ liệu gửi provider. |
| Cập nhật trong M1 | Nếu M1 cho phép apply update, phải có bằng chứng kênh/artifact GF xác thực và tương thích app/extension/protocol/schema trong scope được duyệt. Nếu chưa đủ, giữ apply bị chặn theo policy hiện có; không lấy quyền M1 để vượt fence. Kiểm tra tải/tính sẵn sàng không tự cấp quyền cài hoặc migration. Ma trận installer/phát hành rộng vẫn ở G7.2. |
| Thoát và quay lui | Dừng đúng app/helper thuộc test, listener/child cleanup có chứng cứ; policy/feature OFF dừng việc mới nhưng giữ việc đã nhận. Khôi phục settings thử nghiệm không ghi đè thay đổi mới của người dùng. Không tự kill Chrome, cài đè, xóa dữ liệu hoặc đọc protected CoS. |

[Settings Backup](../src/main/settings-backup.ts) hiện phục vụ settings và tùy chọn một số khóa mã hóa, loại định danh riêng máy; không được gọi là backup đầy đủ sessions/assets/pairing. Thử phục hồi dữ liệu là gate cần thực hiện, không phải tính năng mới đã có trong cập nhật này. Mọi dữ liệu thử/bản sao phải ở scope được duyệt; không chạm production để tạo chứng cứ.

Lập checklist cho chính candidate sẽ dùng M1. P0 bắt buộc đều PASS trên phạm vi đó, không có lỗi an toàn/quyền/toàn vẹn bắt buộc còn mở, giới hạn khác được ghi rõ; thiếu nguồn hoặc native evidence giữ BLOCKED/NOT RUN. Không dùng fixture thay provider thật hoặc coi click Stop là cancellation đã xác nhận. G2 vẫn cần biên bản bàn giao của CoS; checklist M1 không ký thay họ.

M1 không bắt buộc tạo/cài NSIS nếu candidate unpacked có route chạy an toàn đã được duyệt. Build/package/smoke chỉ chạy khi có source mới hoặc provenance chưa đủ và quyền tương ứng; không tự chạy từ kế hoạch này.

### 13.2 G7.2 — P2 phát hành rộng, sau M1

- **Cài đặt và update:** thử installer/apply update, lỗi tải/cài/gián đoạn, tương thích source–app–extension–protocol–schema; xác thực hash không tự chứng minh tương thích GF. Chỉ kênh/artifact GF được duyệt; không để bản upstream khác thay runtime Gemini ngoài ý định. Không sửa hoặc cài vào CoS.
- **Migration/quay lui:** snapshot dữ liệu thử; nâng phiên bản, lưu gián đoạn và mở lại bằng bản cũ. Schema chưa hỗ trợ phải từ chối an toàn/hướng dẫn phục hồi, không ghi hỏng. Giữ lịch sử, asset, identity và quyền theo thiết kế; không khôi phục grant đã bị thu hồi.
- **Nền tảng và vận hành:** công bố Windows/macOS/Linux/arch nào đã thử thực; ma trận cửa sổ nền/che khuất, worker/resume, tải dài ngày và nhiều project theo ngân sách. Một build Windows không chứng nhận đa nền tảng.
- **Footprint:** installer/unpacked size, RAM core/backend/helper, tổng disk và số tiến trình. Thành phần tùy chọn ghim phiên bản/hash, chỉ nạp khi cần và quản lý tài nguyên thuộc GF. Không thêm cả watcher backend và watcher GF cho cùng sự kiện.
- **Phân phối và hỗ trợ:** quyết định publisher signing/notarization theo nền tảng; kiểm hành trình bàn phím, thông báo và ngôn ngữ ở các thao tác quan trọng, hướng dẫn thiết lập/phục hồi, privacy và kênh hỗ trợ. Notices/nguồn phụ thuộc và liên kết release phải đúng bản GF, giữ attribution upstream hợp lệ.

### 13.3 Kiểm chứng candidate và đóng mốc

Typecheck, test mục tiêu và các regression suite giao thoa bắt buộc đạt trên source cuối. Stamp extension trước kiểm thử/đóng gói khi extension đổi; build và packaged runtime smoke dùng node_modules thật. Candidate đã đóng băng, evidence đúng hash và dependency không đổi được tái sử dụng; không rebuild chỉ để tạo thêm một kết quả xanh.

Native xác nhận app/extension, Send/tool/final/worker/Stop/restart và các tính năng thực sự được bật, với đúng model/effort và quyền. Mỗi nền tảng/adapter có phạm vi riêng. So sánh full feature sau tích hợp G3–G6 thuộc G7.2; G7.1 chỉ cần ma trận M1 và những prerequisite an toàn thực sự liên quan.

Biên bản nêu gate bắt buộc PASS, ca FAIL/BLOCKED/NOT RUN, residual risk, bằng chứng/lệnh/exit/receipt, cỡ mẫu, giới hạn và rollback đã thử. Không gọi M1 là G7 đầy đủ hoặc release đa nền tảng. Các lệnh tsc/electron-vite/Vitest/write-extension-stamp/package/smoke hiện có chỉ là công cụ triển khai sau này; cập nhật tài liệu này không thực thi chúng.

## 14 Bộ đo và ngưỡng nghiệm thu đề xuất

### 14.1 Các trường phải ghi

Bổ sung task/outcome ID, oracle/artifact được chấp nhận, số lần can thiệp do lỗi và approval đúng thiết kế, sửa lại/gửi lại, kết quả đúng/một phần/lỗi/blocked/người dùng hủy và lý do. Báo cả toàn bộ lần thử lẫn nhóm hoàn thành đúng có chất lượng tương đương; không loại failure/blocked ra khỏi bức tranh tổng thể hoặc gọi việc có trợ giúp là tự chủ.

Ghi byte UTF-8 của payload thực gửi ở từng thời điểm, tách authored/bootstrap/catalog/tool/worker report. Đếm native Send attempts, receipt đã commit, lượt gọi tool và thời gian chờ riêng. Đo lượng nội dung mới đưa vào chat và tổng ngữ cảnh còn tích lũy; giảm một lần đọc không tự xóa lịch sử Gemini.

Token ước lượng phải có phương pháp và nhãn estimate. Quota Google chỉ hiển thị từ nguồn nhà cung cấp quan sát được kèm thời điểm; không có nguồn thì ghi chưa biết. Model/High và điều kiện tài khoản giữ tương đương giữa các nhánh so sánh.

### 14.2 Ngưỡng mục tiêu để chốt ở G0

| Nhóm | Mục tiêu đề xuất |
|---|---|
| Chất lượng và an toàn | Không mất yêu cầu; không bỏ sót file quan trọng trong bộ đối chứng; không regression ở các kiểm tra quyền/toàn vẹn/receipt bắt buộc |
| Nhiệm vụ nhiều file và output lớn | Giảm ít nhất 30% byte tool/report đưa vào Gemini và 20% số lượt Prime trên nhóm tác vụ hoàn thành đúng |
| Nhiệm vụ nhỏ | Không thêm lượt Prime chỉ để lập index hoặc hỏi một worker không cần thiết |
| Bản gốc | Khôi phục đúng hash trong thời hạn lưu và với quyền hợp lệ, kể cả sau restart/eviction |
| Worker | Không tạo bản sao task hoặc report nghiệp vụ; không mất binding và không tự hạ model/effort |
| Footprint | Bản cơ bản không cần backend index; không thêm dịch vụ hệ thống, proxy API hoặc model cục bộ bắt buộc |

Các tỷ lệ trên là mục tiêu thiết kế, chưa phải kết quả. G0 phải chốt thêm trần RAM/disk/installer dựa trên baseline và máy đích, trước khi chạy so sánh. Nếu không đạt, báo cả chất lượng và chi phí, không loại bỏ lần chạy lỗi để giữ phần trăm đẹp.

### 14.3 Workload cố định

| Ca | Nội dung | Điều cần kiểm tra |
|---|---|---|
| B1 | Hỏi đáp ngắn, không cần tool | Không thêm graph/worker/lượt Send |
| B2 | Một file, vị trí đã biết | Chọn đọc trực tiếp, không dựng cả repo |
| B3 | Tìm luồng gửi Gemini qua renderer, bridge, extension và receipt | Đủ ranh giới, không chỉ call graph import tĩnh |
| B4 | Worker thiếu project binding | Định danh đúng tại runtime, không lách Project Lock |
| B5 | Tool output chứa lỗi hiếm ở giữa hoặc cuối | Giữ lỗi và truy xuất bản gốc |
| B6 | JSON EP01/EP02 và số liệu QA | Trích đúng trường; không suy chất lượng video chỉ từ vài chỉ số |
| B7 | Phân tích caption hoặc motion có TypeScript và Python | Tìm đủ code/dữ liệu; đọc và xem artifact liên quan |
| B8 | Hơn 64 output, restart và đọc lại | Manifest bền vững và scope đúng |
| B9 | Hai worker, một worker bị lỗi hoặc báo xong trùng | Chủ thể sửa rõ, wakeup/report đúng |
| B10 | Hết quota, mất receipt và lỗi mạng riêng biệt | Chẩn đoán đúng, không chuyển tài khoản hoặc replay sai |
| B11 | Compact khi worker đang làm việc | Giữ family, queue và công việc đã chạy |
| B12 | Thu hồi quyền hoặc thay file sau index | Không rò dữ liệu cache, không sửa theo code cũ |

Bắt đầu bằng fixture/replay ngoại tuyến và kiểm tra deterministic. Native test đi từ smoke ngắn tới các ca đại diện, với ngân sách riêng đã chốt ở G0. Không mặc định lặp ba lần toàn bộ tác vụ nặng. Chỉ mở rộng số lần chạy khi độ biến động hoặc lỗi chưa rõ đòi hỏi; báo nhiệm vụ chưa đủ dữ liệu thay vì suy diễn.

Đối chứng kết hợp cần tách từng tác động: baseline, output gọn, QuickJS, CodeGraph, phân công GPT và cấu hình kết hợp cuối. Dùng ablation để biết phần nào có ích, phần nào làm thêm schema/round trip. Không thay nhiều phần rồi gán toàn bộ lợi ích cho một repo.

### 14.4 Hồ sơ đo tối thiểu trước mỗi đối chứng mới

| Trường cần chốt trước chạy | Quy tắc |
|---|---|
| Nguồn/candidate và môi trường | Hash, platform/hardware, toggles, model/effort, quyền, account/pool alias đã scrub và trạng thái xác nhận |
| Workload và chất lượng | Đề bài, dữ liệu/oracle, kết quả cần đạt, cách chấm độc lập và phân loại outcomes/can thiệp |
| Ngân sách | Số lượt/thời lượng tối đa, caps tool/worker, trần RAM/disk/p95 và điều kiện Stop; số cụ thể lấy baseline/máy đích trước khi đo |
| Kết quả | Raw samples/receipt/exit code, artifact/hash, mọi failure/blocked/cancel, chi phí đã dùng và giới hạn quan sát |

Không gán quota tiết kiệm từ byte/token proxy, không tính hai model cùng pool là hai nguồn độc lập. So sánh sản phẩm bên ngoài cần workload/oracle và mức hỗ trợ tương đương, công bố khác biệt model/effort/quyền; không suy xếp hạng quốc tế từ số test nội bộ hoặc danh sách tính năng.

## 15 Điều kiện đưa vào sản phẩm

M1/M2/M3 theo mục 5.2, không bắt mọi tính năng phải đi cùng một bản. P0 cho tập tính năng đang công bố phải đạt trước dùng hằng ngày; tính năng P1/P2 chưa đạt giữ tắt/không nhận việc và không làm đường cơ bản phụ thuộc backend của nó.

Giữ app gọn bằng owner/runtime/UI hiện có, nạp thành phần theo nhu cầu, ngân sách lưu trữ và tiến trình rõ ràng. Không thêm dịch vụ, database/index/memory/ledger/watchers trùng chức năng hoặc bắt người dùng cài runtime toàn máy chỉ để dùng lõi GF. Giảm dữ liệu và vòng gọi thừa; không hạ High/xhigh, cắt bằng chứng hoặc giảm quyền bảo vệ để làm đẹp số đo.

Một tính năng chỉ được bật mặc định khi đạt chất lượng, quyền và phép đo chi phí tương ứng. CodeGraph không đạt gate vẫn có thể giữ ở mức tùy chọn thử nghiệm hoặc bỏ khỏi build; các cải thiện archive, receipt, QuickJS và phân công worker vẫn có giá trị độc lập.

Không chấp nhận đổi lấy phần trăm đẹp bằng cách hạ High/xhigh, bỏ yêu cầu, bỏ xác minh bắt buộc, cắt lỗi hoặc gửi lại thao tác chưa rõ kết quả. Cũng không coi mọi lời báo hoàn thành của agent là nghiệm thu native.

Mỗi giai đoạn bàn giao danh sách file thực sự đổi, kiểm tra và exit code đã chạy, bằng chứng native nếu có, lỗi còn mở và hướng quay lui. Chỉ đánh dấu hoàn tất phạm vi thực sự đạt. Ưu tiên hiện tại là giữ nền G0–G1, nhận G2 từ CoS và nghiệm thu G7.1 cho M1; tiếp theo G3 có đối chứng, G5 và G6 thủ công. G4 và G6 tự động theo gate P2, G7.2 cho phát hành rộng.

## 16 Phạm vi file và kiểm tra hồi quy

Các file dưới đây là nơi cần review khi triển khai, không phải danh sách file đã được sửa. Chọn test theo phần thực sự thay đổi rồi chạy các suite giao thoa trước gate; không chạy native benchmark nặng cho mỗi chỉnh sửa nhỏ.

| Giai đoạn | Nơi tích hợp dự kiến | Kiểm tra hiện có cần xem và mở rộng |
|---|---|---|
| G0 | diagnostics, startup-timing, session/usage; đo tại input, bridge và receipt hiện có | startup-timing, session-usage, input-delivery-integration |
| G1 | shared/user-prompt, session/input-history, recorder/store, renderer/chat; agents/workspace/project-lock | user-prompt, renderer-prompt-visual, input-delivery-integration, agents, project-lock, gemini-prime-instructions |
| G2 | session/input-history và asset/store; session/search; mcp/tools-core và bridge | gemini-long-text, gemini-prime-instructions, session-search, bridge; bổ sung trường hợp tool overflow qua restart/eviction |
| G3 | mcp/code-mode-tool, code-mode-runtime, code-mode-worker, kernel; bridge và Prime instructions | code-mode-runtime, code-mode-mcp, code-mode-unknown-tools, gemini-content, bridge |
| G4 | Adapter CodeGraph nội bộ, dự kiến một module hẹp; project/sandbox và surface hiện có | Test adapter mới về scope/freshness/cap/budget; project-lock, mcp, bridge |
| G5 | Adapter Prime/định danh backend đề xuất; agents, workspace, shared/worker-brief; lựa chọn Prime tại config/UI và outbox/revival hiện có | agents, backend-recording, gemini-worker-instructions, gemini-content, background-window |
| G6 | session/continuation, local-handoff, handoff; ledger/binding hiện có và routing Prime đa backend đề xuất; config/UI policy thủ công/tự động | continuation, gemini-local-handoff, gemini-cross-account-resume, gemini-account-routing, input-delivery-integration |
| G7 | Config/UI của tính năng đã đạt, build/packaging và smoke scripts hiện có | Các suite bắt buộc theo AGENTS.md, native acceptance và smoke packaged runtime |

Ba điều khiển phải độc lập theo owner của tính năng: cách trả output gọn của G2, QuickJS chỉ đọc của Prime và CodeGraph theo project. Kế thừa cài đặt multi-agent, model/effort và tài khoản dự phòng hiện có. Trạng thái triển khai key/UI của G2 theo hồ sơ CoS; các mô tả G3/G4 trong kế hoạch là dự kiến, không khẳng định code hiện tại đã có hoặc chưa có mọi điều khiển.

Tắt một điều khiển phải dừng phát sinh công việc mới của tính năng đó và giữ nguyên dữ liệu/công việc đã nhận. Không dùng thao tác tắt/bật để phát lại một input hay tool chưa rõ receipt. Khi quay lui ứng dụng, kiểm tra dữ liệu và schema thực tế trên snapshot trước khi công bố tương thích.

## 17 Nguồn thiết kế

- [CodeGraph](https://github.com/colbymchenry/codegraph) và [residual context occupancy](https://github.com/colbymchenry/codegraph/blob/main/docs/benchmarks/residual-context-occupancy.md): truy xuất graph và sự khác nhau giữa tổng công việc với ngữ cảnh còn lưu.
- [Context Mode](https://github.com/mksglu/context-mode) và [phương pháp benchmark](https://github.com/mksglu/context-mode/blob/main/bench/README.md): archive, tìm output và phạm vi phép đo byte; giấy phép hiện tại là Elastic 2.0, không mặc định nhập nguyên plugin vào GF.
- [MCP client best practices](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/docs/2026-07-28/develop/clients/client-best-practices.mdx): discovery tăng dần và gom gọi tool khi có ích.
- [Serena symbol tools](https://github.com/oraios/serena/blob/main/src/serena/tools/symbol_tools.py): đối chứng truy xuất symbol bằng language server.
- [AGENTS.md](../AGENTS.md), [roadmap](../GEMFORGE_ROADMAP.md) và mã GF được liên kết trong từng phần là hợp đồng triển khai tại repo này.

## 18 Lịch sử mở đầu trước cập nhật ưu tiên 03/12/2026

Các đoạn sau giữ nguyên nội dung mở đầu cũ để truy vết. Cụm “hiện hành”, “mới nhất” và “G2 chưa triển khai” trong lịch sử chỉ có giá trị tại checkpoint tương ứng; trạng thái thực thi hiện tại theo nguồn chủ sở hữu dẫn ở đầu tài liệu. Không dùng các đoạn lịch sử này để phủ nhận closeout R10 hoặc ký lại G2.

> **Đã chốt G0–G1 trên R10, 30/11/2026**, theo scope/gate và các giới hạn quan sát trong [biên bản chốt](GF_G0_G1_CLOSEOUT_20261130.md). Native recorder v23 do người dùng kiểm tra; startup/idle F5 giữ nguyên 51 shard/43 events, activeTurnId null; 96 output được kiểm tra lại bằng child process. **G2 chưa triển khai.** Các cập nhật R1–R10 bên dưới là lịch sử trước quyết định chốt; không biến giới hạn full assistant recovery/native cancellation chưa quan sát thành PASS.

> **Native R9 sau kiểm tra tự động: FAIL Stop/recovery và đồng bộ assistant final.** Input cold replay giữ nguyên bytes, 49 shard lịch sử bất biến; native gate chưa đạt, chưa ký toàn bộ G0–G1 và chưa mở G2. [Bằng chứng native R9](../outputs/gf-g0-g1-20261130/r9-native-final/REPORT.md) thay trạng thái “còn native” trong lịch sử bên dưới.

Ngày: 30/11/2026. Trạng thái hiện hành: **R9 final đã qua 3.208 test, typecheck, build, packaged smoke và đối chứng RAM/p95; còn native Stop/reload/cold replay, chưa ký toàn bộ G0–G1, chưa triển khai G2**. Xem [đối chiếu R9](GF_G0_G1_R9_RECONCILIATION_20261130.md). Các cập nhật R1–R8 bên dưới là lịch sử, không thay gate hiện hành. Giữ model/High và GPT gpt-6-2/xhigh; không thêm dependency/service.

**Cập nhật R6:** native R5 xác nhận lỗi F5/hydrate còn mở. R6 đã giữ anchors qua hydrate và qua kiểm tra tự động/package, **còn native gate, chưa chốt G0–G1**. Trạng thái mới nhất nằm tại [hồ sơ R6](GF_G0_G1_R6_HYDRATION_20261130.md); G2 chưa triển khai.

**Cập nhật R7:** native R6 phát hiện gate bị giữ khi nghỉ và xả lịch sử trùng lúc Send. R7 đã sửa source, replay corpus R6 đạt và đóng gói; [hồ sơ R7](GF_G0_G1_R7_RECONCILIATION_20261130.md) là trạng thái mới nhất. **Chưa ký G0–G1, chưa triển khai G2.**

**Cập nhật R8:** native R7 xác nhận F5/Send đạt, còn revision metadata khi cold replay. R8 đã giữ canonical source/turnId và được kiểm chứng bằng actual packaged startup fixture, 0 Send provider. [Hồ sơ R8](GF_G0_G1_R8_RECONCILIATION_20261130.md) là trạng thái hiện hành; **chưa tự ký toàn bộ G0–G1, chưa mở G2**.

GemForge tiếp tục dùng Gemini Web làm Prime, giữ đúng model và mức High người dùng chọn. GPT 6.2 xhigh nhận phần việc có thể giao độc lập. Ưu tiên giảm dữ liệu và số vòng Prime phải xử lý, giữ chất lượng công việc, rồi mới tối ưu CPU hoặc bổ sung thành phần chạy cùng app.

Tài liệu này bổ sung hướng tối ưu cho [roadmap hiện có](../GEMFORGE_ROADMAP.md), không thay trạng thái nghiệm thu của roadmap hoặc những thay đổi đang có trong working tree.

