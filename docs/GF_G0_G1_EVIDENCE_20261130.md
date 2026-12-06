# GF — Bằng chứng G0–G1, 30/11/2026

> Cập nhật sau review, nghiệm thu lại R3 và lượt Closure (30/11/2026): xem [đối chiếu R3 + Closure](GF_G0_G1_RECONCILIATION_20261130.md) và [closure-summary.json](../outputs/gf-g0-g1-20261130/closure/closure-summary.json). Các hash, PID và trạng thái R1 bên dưới được giữ làm lịch sử; không dùng làm bằng chứng candidate mới đã đạt toàn bộ gate.

**Kết luận hiện tại:** đã triển khai bản sửa G1, đạt validation source, packaged smoke và xác minh native phần Gemini Prime + receipt-origin + marker literal + overflow pointer/readback sau restart khác PID (`24388 → 2460`). **Native gate Prime → GPT worker `gpt-6-2/xhigh` và từ chối `sibling/blocked.txt` CHƯA ĐẠT (bị chặn bởi `WORKTREE_PROJECT_NOT_IN_BASE`), đối chứng baseline/candidate cùng tải chưa đo; CHƯA MỞ G2.** Xem mục 6 và [native-acceptance-summary.json](../outputs/gf-g0-g1-20261130/native-final/native-acceptance-summary.json).

Chỉ làm trong GemForge. Không chạy `cos-delegate.mjs`, không đọc endpoint/token hay sửa nguồn, cài đặt, profile hoặc dữ liệu CoS. Không thay cấu hình model/High, không cài dependency mới, không cài đè GemForge hay extension đang chạy.

## 1. Checkpoint và nhận diện

- HEAD trước lượt này: `2e99b69adade5065f0aba28ffd3598010f887c08`.
- Snapshot phần tracked đang làm dở: `e53aec7b07013205a3f1e6bd22d12011a290e1df`, giữ bằng ref `refs/codex-checkpoints/gf-g0-g1-20261130`. Tạo bằng `git stash create`, không `stash push` hay reset/index rewrite.
- Ghi hash 1.905 file tracked và 7 file untracked; sao lưu 7 file untracked riêng. Không gom thay đổi có sẵn của người dùng vào commit.
- ASAR đang cài: SHA-256 `9ceb7bde0b8beab7de3a909508da408ceae80f1121523079f5fc037ef38be46b`, package `gemforge@2.1.54`, 79.087.038 byte.
- Stamp extension đã materialize và ba dòng connected gần nhất cùng là `aeb64bd6ed3e`. Đây là bằng chứng của bản đang chạy; build source không tự cập nhật bản đó.
- Config đọc có chọn trường: provider `gemini`, Project Lock bật, worker `gpt-6-2/xhigh`, Dual-Brain bật, tối đa 5 worker. Không coi config yêu cầu là bằng chứng picker native đã chọn đúng.
- Phiên lịch sử thử có model selection ghi `gemini-flagship/high`. Hạn mức tài khoản còn lại: **chưa biết**.

Nguồn: [source-baseline.json](../outputs/gf-g0-g1-20261130/source-baseline.json), [runtime-baseline.json](../outputs/gf-g0-g1-20261130/runtime-baseline.json), [runtime-resources.json](../outputs/gf-g0-g1-20261130/runtime-resources.json).

Ảnh chụp tài nguyên bản đang chạy gồm 4 process GF: tổng private bytes 503.750.656; tổng working sets 1.470.091.264 byte. Tổng working sets có thể đếm lặp trang dùng chung. Đây là một thời điểm sử dụng thực tế, **không phải cold-start benchmark** hay chứng minh bản sửa giảm RAM.

## 2. Replay log turtle-sea-studio

Đọc lại session `f4727ac5-bd8e-4f78-acc2-1e0dc61736b8`; không sửa lịch sử production. Báo cáo lưu hash của shard và events để đối chiếu, không chép nội dung người dùng vào fixture chia sẻ.

| Phép đo trên bản ghi | Kết quả |
|---|---:|
| Lời người dùng gốc | 187 đơn vị UTF-16; 238 byte UTF-8 |
| Echo native của thông điệp mở đầu | 9.220 đơn vị UTF-16; 9.859 byte UTF-8 |
| Thông điệp có hình dạng kết quả MCP | 49 |
| Tổng text của 49 thông điệp đó | 410.053 đơn vị UTF-16; 423.276 byte UTF-8 |
| Hàm nhận dạng hình dạng trước → sau sửa | 9/49 → 49/49 |
| Thông điệp cũ đã có trường receipt-origin mới | 0/49 |
| `tool_call` ghi trong events.jsonl | 46; có 41 read, 26 read không chỉ rõ range |
| Tổng duration ghi của 46 tool_call | 5.018 ms |
| Dòng diagnostic result-send | 48; 47 dòng có `acc=1` |
| Chế độ gửi trong các diagnostic đó | 9 inline; 39 paged |

Các mẫu số khác nhau: message, tool_call và dòng diagnostic không phải cùng một đối tượng. Không đổi chúng thành số lượt tính quota. Dòng cuối: `mode=paged`, `chars=32680`, `sentChars=9500`, `sent=0`, `acc=0`. Dòng này chứng minh lần gửi chưa được xác nhận; **không chứng minh hết quota**. `paged` cũng không chứng minh file `.txt` đã upload hoặc được model đọc.

UTF-8 ở bảng là kích thước text đã lưu/echo DOM, không phải đo network payload hoặc token nhà cung cấp. Log hiện có không đủ tách chính xác thời gian model, browser, worker và receipt, cũng không đủ chứng minh chất lượng công việc được giữ nguyên sau tối ưu.

Nguồn và cách chạy lại: [historical-replay.json](../outputs/gf-g0-g1-20261130/historical-replay.json), [audit-g0.mjs](../outputs/gf-g0-g1-20261130/audit-g0.mjs).

## 3. Bản sửa G1

### Nguồn gốc thông điệp và parser

- Extension chỉ gắn `mcpResult: true` sau callback chứng minh đúng native result Send receipt và command vẫn hợp lệ. Marker trong text không tạo ra trường này và không cấp quyền thực thi.
- Bridge nhận trường qua observation; recorder ghi vào đúng native message ID; store giữ qua sparse replay và nhận cập nhật provenance dù text không đổi.
- Timeline, export và local-history brief dùng chung predicate. `inputId` của lời người dùng có ưu tiên: nội dung họ nhập giống marker vẫn được giữ.
- Xoá parser Gemini trùng lặp; Gemini và ChatGPT dùng cùng parser DOM, có test đối chiếu với parser shared. Dạng collapse chỉ được đọc khi có toàn bộ payload app gốc (`knownSource`) khớp phép chiếu native. Không tìm marker đóng bằng khoảng cách ước đoán. Caller hiện tại ưu tiên `authoredText` của outbox; chưa có bằng chứng `knownSource` qua luồng native thực tế. Nhãn `truncated` dính sát fence được nhận đúng.
- Echo Gemini bị collapse được giữ nguyên trong recorder, gồm cả marker literal. Không chờ nguồn Fiber vốn không tồn tại ở Gemini; guard nguồn canonical của ChatGPT vẫn giữ.
- Kết quả nhận dạng 49/49 là kiểm tra hình dạng. **Không tự chuyển 49 thông điệp cũ thành receipt-proven**, không xoá hay sửa lịch sử để làm đẹp giao diện.
- Follow-up điều khiển đã có `automatic`; báo cáo worker đã có `agent_message`. Tái sử dụng các định danh đó, không tạo ledger thực thi mới.

Tệp: [user-prompt.ts](../src/shared/user-prompt.ts), [content.js](../extension/content.js), [recorder.ts](../src/main/session/recorder.ts), [store.ts](../src/main/session/store.ts), [chat.ts](../src/renderer/chat.ts), [markdown-export.ts](../src/shared/markdown-export.ts), [local-handoff.ts](../src/main/session/local-handoff.ts).

### Binding worker trước lần đọc đầu

Race: request có thể được `/correlations` gắn đúng slot worker và tạo session trước khi bootstrap ACK ghi quan hệ Prime/project. Project Lock từ chối vì worker chưa có project, dù prompt nêu đúng thư mục.

Bản sửa đối chiếu request ID/session, slot worker, run và Prime duy nhất; xác nhận broker đã ghi bền vững, rồi ghi origin/project trước khi phân giải đường dẫn. Parent/worker move dùng hàng đợi sở hữu hiện có. Binding mơ hồ, parent khác, thiếu proof hoặc broker chưa bền vững vẫn bị từ chối. Hỗ trợ project không dùng Git; không tắt Project Lock để tránh lỗi.

Tệp: [projects.ts](../src/main/projects.ts), [agents.ts](../src/main/agents.ts), [kernel.ts](../src/main/mcp/kernel.ts), [call-context.ts](../src/main/mcp/call-context.ts), [agents.test.ts](../test/agents.test.ts).

### Tham chiếu output bền vững

- Xoá Map RAM cùng eviction 64 output/128 session.
- Payload vẫn nằm trong asset store content-addressed hiện có; thêm metadata tham chiếu dưới `sessions/<id>/tool-documents/<uuid>.json`, cùng vòng đời session. Flush metadata trước atomic rename rồi mới trả pointer.
- Đọc phải có membership trong đúng session; kiểm tra size, SHA-256, số UTF-16 và UTF-8 round trip. Không nhận đường dẫn/hash tuỳ ý thay cho reference.
- Tool reference được tra trực tiếp; đọc trang tiếp không phải quét lại toàn bộ user transcript. Không thêm database, service, watcher hay cache thực thi.
- Hai tiến trình khác PID kiểm chứng 96 output sau restart, toàn bộ nội dung/Unicode/CRLF/hash; 96 lần đọc chéo session đều bị từ chối. Asset bị sửa, metadata hỏng và traversal bị từ chối.
- Metadata của bộ 96 output: **16.128 byte**, dưới trần 32 KiB. Đối chứng bundle ở phần dưới; cold RAM/độ trễ native chưa đo.
- Không tự phục hồi mapping RAM cũ đã mất bằng phỏng đoán. Asset gốc và lịch sử cũ được giữ; metadata mới áp dụng cho các archive tạo sau bản sửa.

Tệp và bằng chứng: [input-history.ts](../src/main/session/input-history.ts), [gf-g1-tool-documents.test.ts](../test/gf-g1-tool-documents.test.ts), [g1-documents-final.log](../outputs/gf-g0-g1-20261130/g1-documents-final.log).

### Review độc lập và sửa lỗi tìm được

Review của GPT 6.2 xhigh phát hiện deadlock session → asset trong writer đối nghịch asset → session của cleanup. Đã chuyển asset admission ra trước session fence; xác minh lại bytes/admission sau toàn bộ I/O, kể cả dọn file tạm, rồi mới trả UUID. Bốn ca đồng thời kiểm tra cleanup ảnh, cleanup text cũ, lúc rename metadata và lúc dọn file tạm. UUID bị chọn để retire không được công bố.

Review cũng phát hiện receipt tool có thể thay câu hỏi gốc trong recovery. `readLatestUserMessage` và recovery boundary nay loại receipt-proven tool message; recorder vẫn giữ native turn anchor cho lượt model tiếp theo. Parser không còn tự cắt chuỗi literal có độ dài khai báo giả. Các probe lỗi ban đầu được giữ trong thư mục evidence.

Mở rộng bộ ChatGPT content phát hiện thêm 5 lỗi, tái hiện **đủ 5 trên worktree checkpoint G0** bằng cùng lệnh lọc. Đã sửa nhận diện draft wake mang tên GemForge (đọc tương thích câu cũ trong dữ liệu GF); sửa hai assertion High theo các tham số tuỳ chọn của API và assertion Web Lock mang tên GF. Fixture Continue giữ deadline Fiber trên timer thật, chỉ rút ngắn deadline Send âm tính và đợi observer của lần rút draft đầu hoàn tất. Không nới runtime receipt/reader fence để ép test đạt. Đối chứng sau sửa: **5 đạt**, với 2 claim, 1 authorize, 1 Send và 1 ACK ở ca retry.

Nguồn: [g0-matched-content-baseline.log](../outputs/gf-g0-g1-20261130/g0-matched-content-baseline.log), [g1-matched-content-fixed.log](../outputs/gf-g0-g1-20261130/g1-matched-content-fixed.log), [g1-review-archive-recovery-final.log](../outputs/gf-g0-g1-20261130/g1-review-archive-recovery-final.log), [gf-g1-archive-concurrency.test.ts](../test/gf-g1-archive-concurrency.test.ts).

### Gửi chưa rõ, quota và idempotency

Giữ hàng rào execution/receipt hiện có. Bộ hồi quy bridge/content kiểm tra duplicate call, mất upstream response, stale grant/route, crash/retry và Angular remount. Outcome chưa rõ vẫn không tự dispatch lại. Bộ Gemini DOM kiểm tra quota banner EN/VI và loại marker nằm trong user prompt/code. Không bổ sung account switching hoặc chính sách hạ model trong G1.

## 4. Kiểm tra đã chạy

Các lệnh chạy bằng PowerShell 5.1. Bộ integration dùng `CLF_BRIDGE_PORTS=0`, không kết nối bridge production/CoS. Không cộng các nhóm dưới đây thành tổng vì có test chạy lặp giữa các nhóm.

| Kiểm tra | Kết quả và bằng chứng |
|---|---|
| Baseline trước sửa | 322 đạt, 2 lỗi parser có sẵn — [baseline-tests.log](../outputs/gf-g0-g1-20261130/baseline-tests.log) |
| Validation cuối 15 tệp sau review và sửa baseline | **1.709 đạt, 2 bỏ qua** — [g1-final-validation.log](../outputs/gf-g0-g1-20261130/g1-final-validation.log) |
| Bridge HTTP và Gemini DOM/picker trên source cuối | **976 đạt** — [g1-final-bridge-picker.log](../outputs/gf-g0-g1-20261130/g1-final-bridge-picker.log) |
| Bridge + agents + projects + workspace + Project Lock + resume + handoff/instructions | 1.321 đạt, 1 bỏ qua — [g1-integration-tests.log](../outputs/gf-g0-g1-20261130/g1-integration-tests.log) |
| Gemini content/receipt + transcript export + input history + restart | 158 đạt, 1 bỏ qua — [g1-receipt-tests.log](../outputs/gf-g0-g1-20261130/g1-receipt-tests.log) |
| Archive sau lần sửa test footprint + Prime instructions | 12 đạt, 1 bỏ qua — [g1-documents-final.log](../outputs/gf-g0-g1-20261130/g1-documents-final.log) |
| TypeScript sau các sửa main | Exit 0 — [typecheck-final.log](../outputs/gf-g0-g1-20261130/typecheck-final.log) |
| Electron/Vite build source cuối | Exit 0 — [build-final.log](../outputs/gf-g0-g1-20261130/build-final.log) |
| Candidate unpacked + packaged runtime smoke | Exit 0; MCP, sharp, PTY, tree-sitter và petFocus đạt — [packaged-smoke.log](../outputs/gf-g0-g1-20261130/packaged-smoke.log) |

Lần chạy bổ sung trong [g1-final-targeted-tests.log](../outputs/gf-g0-g1-20261130/g1-final-targeted-tests.log) có lỗi do tôi đặt biến đo metadata sai scope trong test mới. Đã sửa và chạy archive lại đạt trong `g1-documents-final.log`. Giữ log lỗi để truy vết. Test child restart cố ý bỏ qua ở parent rồi chạy riêng trong child; đây không phải bỏ qua kiểm tra restart. Một test projects bỏ qua đã tồn tại trước lượt này.

Lần mở rộng đầu trong [g1-review-fixes-integration.log](../outputs/gf-g0-g1-20261130/g1-review-fixes-integration.log) có 7 lỗi: 5 lỗi baseline nói trên, và 2 lỗi trong test Gemini mới do thiếu bước khởi tạo transcript/chờ callback receipt thứ ba. Đã sửa setup và đợi đúng điều kiện receipt; validation cuối 15 tệp đạt. Không xoá log lỗi hay loại lần chạy lỗi khỏi báo cáo.

### Footprint và candidate đã chuẩn bị

Build đối chứng checkpoint G0 và source cuối bằng cùng dependency/config/máy:

| Phần | Baseline byte | Candidate byte | Chênh lệch |
|---|---:|---:|---:|
| Main bundle | 4.083.494 | 4.088.844 | +5.350 |
| Preload | 40.712 | 40.712 | 0 |
| Renderer và assets | 19.753.038 | 19.751.666 | −1.372 |

Đạt trần tăng bundle đã đặt trong hợp đồng native; không thêm dependency runtime/service. Chưa có đối chứng cold RAM hoặc độ trễ model/browser. Không suy tốc độ/quota từ kích thước bundle.

Candidate: [GemForge.exe](../outputs/gf-g0-g1-20261130/candidate/win-unpacked/GemForge.exe), ASAR SHA-256 `f223b057fa2a4930692acf9bf51a5fa48a244ad5e83956c6ef3a1b931b1acb75`, ASAR 79.091.016 byte, extension stamp `f685fdc5480e` khớp source. Toàn thư mục unpacked 623.174.087 byte, gồm Electron và runtime có sẵn. Chưa tạo NSIS installer/cài đè production.

Packaged smoke chạy executable ở chế độ `ELECTRON_RUN_AS_NODE`, xác minh module native từ package thật. **Không thay thế kiểm thử GUI, Chrome, picker hoặc provider.** Các cờ GUI trong [bundle-and-candidate.json](../outputs/gf-g0-g1-20261130/bundle-and-candidate.json) là snapshot ở thời điểm packaging; startup GUI sau đó được ghi riêng trong [native-startup.json](../outputs/gf-g0-g1-20261130/native-startup.json).

Hai nhóm validation cuối gồm 17 tệp khác nhau: **2.685 test đạt, 2 skip có giải thích**. Đây là bộ kiểm tra đã chọn cho G0–G1, không phải tuyên bố toàn bộ test của repository đã chạy.

### Lần mở GUI đầu và kiểm soát nhận diện

Người dùng xác nhận đã thoát GF/Chrome GF để thử native. Công cụ launch được đưa đường dẫn candidate nhưng cửa sổ trả về chạy executable trong thư mục cài sẵn; URL renderer và CIM process path cũng trỏ bản cài sẵn, stamp vẫn `aeb64bd6ed3e`. Vì vậy **không tính đây là lần chạy candidate**. Chưa gửi prompt Prime hay worker thử; không ghi đè extension production.

Hai lần thao tác menu bị công cụ GUI chặn: `user input was detected in this window; call get_window_state before continuing`. Đã quan sát lại sau lần đầu, dừng input sau lần thứ hai và nhờ người dùng mở đúng executable candidate. Không vượt chặn, không kill Chrome/CoS. Chưa có kết quả native để chốt G1.

Người dùng sau đó mở đúng candidate. Đã xác nhận process chính PID 24388 và helper đều ở thư mục candidate; renderer URL cũng ở ASAR candidate; stamp materialized `f685fdc5480e`. App log lúc `2026-11-29T20:14:10.310Z` xác nhận extension build `f685fdc5480e` đã kết nối. UI hiển thị Gemini Flagship (4 Neon)/High, Pro 1/Profile 8 và Project Lock bật. Đây là bằng chứng lựa chọn trong GF, **chưa phải picker Gemini Web**. Thao tác thêm project thử lại bị cùng công cụ GUI chặn, dù đã activate và quan sát screenshot mới; không gửi Prime/worker test nào và không vượt chặn.

Theo yêu cầu mới, không tự dispatch qua Antigravity/CoS. Đã chuẩn bị prompt để người dùng gửi: một task chốt native chỉ ghi evidence, một task review độc lập chỉ đọc. Candidate để sẵn; native gate giữ PENDING, không gắn nhãn hoàn tất G0–G1 hay tự sang G2.

Source/hash/settings cuối: [source-final.json](../outputs/gf-g0-g1-20261130/source-final.json). Sau khi người dùng thoát GF/Chrome GF và tự mở candidate, app materialize extension mới theo luồng startup; vì vậy cờ `productionExtensionStampUnchanged` lúc này là false, `currentMaterializedExtensionStamp` là `f685fdc5480e`. ASAR ở thư mục cài sẵn vẫn giữ hash cũ; không có installer/cài đè.

## 5. Hợp đồng nghiệm thu native trước G2

Đã tạo 3 fixture tổng hợp không có dữ liệu người dùng, project không dùng Git và sibling để kiểm tra từ chối ngoài phạm vi. Hash, ngân sách và ngưỡng được đóng băng trước lần native candidate đầu tiên trong [native-acceptance-contract.json](../outputs/gf-g0-g1-20261130/native-acceptance-contract.json).

- Mỗi biến thể baseline/candidate: tối đa 8 native Send Prime gồm tool results, 1 GPT worker task `gpt-6-2/xhigh`, 0 Gemini worker, 20 phút. Khi Send chưa rõ: dừng, giữ intent/receipt, không phát lại hay đổi tài khoản.
- Prime phải giữ đúng model/High người dùng đã chọn; có bằng chứng picker native trước Send. Config hoặc unit test không thay thế bằng chứng này.
- Chất lượng: không rò ngoài project, không chạy trùng mutation, không nhận stale/foreign grant, giữ nguyên lời người dùng và hash tài liệu. Có native collapse/receipt và luồng Prime → GPT worker thực tế.
- Footprint: 0 dependency runtime mới, 0 service mới; metadata 96 output ≤32 KiB. Đối chứng candidate: main bundle tăng ≤64 KiB, renderer ≤32 KiB, matched cold private memory tăng ≤20 MiB; p95 cùng workload không vượt baseline 10% ngoài nhiễu 100 ms. Các số chưa đo phải để chưa biết.
- Đo payload do app chuẩn bị gồm catalog/attachments, tách attempts và receipt đúng ID; không gọi đây là hoá đơn/quota provider.

**Còn thiếu để chốt gate:** xác minh GPT worker `gpt-6-2/xhigh` (picker ChatGPT Web + binding trước tool đầu + từ chối đọc `sibling/blocked.txt` dưới Project Lock) sau khi giải quyết `WORKTREE_PROJECT_NOT_IN_BASE`; đo đối chứng baseline/candidate cùng workload (cold private memory, p95 latency). Bản cài đặt và extension production trước đó vẫn tách biệt với candidate ASAR. Chưa có số liệu cho kết luận tiết kiệm quota hay app nhanh hơn.

## 6. Kết quả nghiệm thu native thực tế trên candidate (30/11/2026)

Tiếp quản nghiệm thu thủ công cùng người dùng (không chạy `cos-delegate.mjs`, không sửa source/config/quyền, không chạm CoS hay đọc bí mật/token, không vượt chặn GUI). Ngân sách thực dùng: **7 / 8** Prime native Send (3 lời người dùng + 4 `cos-mcp-result` đều `sent=1 acc=1`), **1 / 1** lượt thử gọi GPT worker (`0` worker thực chạy do rollback nguyên tử), **0 / 0** Gemini worker, **0** Send chưa rõ, **0** lỗi quota, thời lượng chủ động ~18 phút.

### 6.1. Bảng trạng thái từng tiêu chí

| Tiêu chí | Trạng thái | Bằng chứng |
|---|---|---|
| 1. Nhận diện candidate (EXE path, ASAR SHA-256 `f223b057...`, renderer ASAR/URL, stamp `f685fdc5480e`) | **PASS** | [preflight-verification.json](../outputs/gf-g0-g1-20261130/native-final/preflight-verification.json), [part2b-postrestart.json](../outputs/gf-g0-g1-20261130/native-final/part2b-postrestart.json) |
| 2. Picker Gemini Web `4 Neon + High (Cao)` & `Project Lock ON` | **PASS** | [part1-evidence.json](../outputs/gf-g0-g1-20261130/native-final/part1-evidence.json) — người dùng xác nhận trực quan trên `gemini.google.com`, `meta.json` ghi `gemini-flagship/high`, catalog chỉ nạp `core` + `plugins` (ẩn `desktop`) |
| 3. Picker ChatGPT Web `gpt-6-2/xhigh` (`GPT 6.2 Sol / xhigh`) | **PENDING** | Chưa chạy được worker do bị chặn trước bước mở chat ở tiêu chí 5; không dùng model thay thế |
| 4. Prime đọc `selected/README.txt` trả sentinel thật `GF_NATIVE_G1_OK_v1` | **PASS** | [part1-evidence.json](../outputs/gf-g0-g1-20261130/native-final/part1-evidence.json) — `requestId: cosmcp_54bf23a6...`, `32 ms`, cả 3 tệp fixture giữ nguyên SHA-256 trên đĩa |
| 5. GPT worker đọc `selected/README.txt` + binding trước tool đầu + từ chối `sibling/blocked.txt` | **FAIL (BLOCKED)** | [part1-evidence.json](../outputs/gf-g0-g1-20261130/native-final/part1-evidence.json) — `run 60b48d6e-fc94-4bdf-a589-b5cc2b9551ef` rollback sau `353 ms` với `WORKTREE_PROJECT_NOT_IN_BASE` |
| 6. `large-output.txt` → overflow pointer + toàn vẹn SHA-256 + đọc lại qua `core.read_session_document` sau restart GF khác PID | **PASS** | [part2a-prerestart.json](../outputs/gf-g0-g1-20261130/native-final/part2a-prerestart.json), [part2b-postrestart.json](../outputs/gf-g0-g1-20261130/native-final/part2b-postrestart.json) — PID `24388 → 2460`; `tool-documents/48530d94-ec5b-415e-8645-8fb63519c8f9.json` (`31.582` byte, `24.230` UTF-16, `sha256: 29357a29...`); sau restart `read_session_document(offset=22730)` đạt trong `3 ms`, trả `END_GF_G1`, khớp `sha256`, `nextOffset: null` |
| 7. Giữ nguyên marker literal trong lời người dùng & phân loại `mcpResult: true` từ receipt-origin | **PASS** | [part1-evidence.json](../outputs/gf-g0-g1-20261130/native-final/part1-evidence.json), [part2b-postrestart.json](../outputs/gf-g0-g1-20261130/native-final/part2b-postrestart.json) — shard mở đầu giữ đủ `[[/COS_CONTEXT]]` & `` ```cos-mcp-result``` `` (`inputDelivery: confirmed`, `mcpResult: null`); 4/4 shard `cos-mcp-result` ghi `mcpResult: true`, `inputId: null`; lịch sử cũ `f4727ac5` bất biến |
| 8. Đối chứng cold private memory & p95 latency baseline vs candidate | **PENDING** | Chưa đo cùng tải chuẩn (chỉ có ảnh chụp đơn sau restart PID `2460`: 4 process, private `468.938.752` byte, working set `618.962.944` byte — không coi là benchmark đối chứng) |

### 6.2. Phân tách nguyên nhân `WORKTREE_PROJECT_NOT_IN_BASE` và hướng xử lý đề xuất

- **Tái hiện:** Project `E:\Project\gemforge\outputs\gf-g0-g1-20261130\native-fixtures\selected` (không có `.git` bên trong nhưng nằm dưới `E:\Project\gemforge\.git` và thuộc mục `/outputs/` trong `.gitignore`), chạy dưới `Project Lock = true` và `multiAgent.autoWorktrees = true`. Khi Prime gọi `core.agents (action="spawn")`, `app.log` lúc `2026-11-29T20:28:54.761Z` ghi:
  `WORKTREE_PROJECT_NOT_IN_BASE: the selected nested workspace must be a tracked directory in the chosen base revision` và rollback sạch sau `353 ms`.
- **Phân biệt rõ nguyên nhân:**
  1. *Lỗi công cụ điều khiển:* Không liên quan ở ca này (người dùng tự thao tác trực tiếp trên GUI candidate).
  2. *Vị trí fixture:* Fixture "không dùng Git" lại được tạo bên trong thư mục bị `.gitignore` của repo Git `E:\Project\gemforge`, nên `isGitRepository()` ([toolchain.ts:247-257](../src/main/toolchain.ts#L247-L257)) dò ngược lên thư mục cha và trả `true`.
  3. *Hành vi app:* Hàng rào [worktrees/index.ts:765-776](../src/main/worktrees/index.ts#L765-L776) cố ý fail-closed khi thư mục con không có trong cây `HEAD`. Tuy nhiên nếu người dùng cố tình tạo một project độc lập trong thư mục bị `.gitignore` bên dưới repo cha thì `autoWorktrees = true` sẽ luôn từ chối spawn worker.
- **Đề xuất không làm yếu hàng rào bảo mật (chưa sửa code trong lượt này):**
  - **Hướng A (sửa vị trí fixture cho đúng nghĩa "không dùng Git"):** đặt fixture trực tiếp dưới root đã phê duyệt `E:\Project\` bên ngoài `E:\Project\gemforge` (ví dụ `E:\Project\gf-g1-nongit-fixture\selected` & `sibling`, cùng nội dung/SHA-256) rồi nghiệm thu lại đúng 1 GPT worker `gpt-6-2/xhigh` + từ chối `sibling/blocked.txt` mà vẫn giữ nguyên `Project Lock = true` và `autoWorktrees = true`.
  - **Hướng B (patch app nếu muốn hỗ trợ project bị `.gitignore` nằm dưới repo Git cha):** trong [agent-admission.ts](../src/main/agent-admission.ts#L118), kiểm tra thêm nếu `source.real` nằm trong `.gitignore` của repo cha (`git check-ignore -q`) thì xếp vào nhánh non-Git (không cấp phát worktree của repo cha, kèm `isolationNotes` rõ ràng), giữ nguyên fail-closed `WORKTREE_PROJECT_NOT_IN_BASE` cho thư mục untracked không được ignore.

G2 chỉ được mở sau khi các bằng chứng native trên đạt và được review. CodeGraph, Context Mode/QuickJS và nâng cấp điều phối tiếp theo chưa được triển khai ở lượt này.
