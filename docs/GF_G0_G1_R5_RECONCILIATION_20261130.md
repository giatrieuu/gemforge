# GF G0–G1 — Đối chiếu R4 và bản sửa R5, 30/11/2026

> **Cập nhật sau native R5:** chuỗi tool/tiếp tục phiên đạt nhưng F5 vẫn ghi trùng lịch sử do anchors bị mất trước khi Angular hydrate DOM. Đã vá và đóng gói R6; xem [hồ sơ R6 hiện hành](GF_G0_G1_R6_HYDRATION_20261130.md). R6 còn native gate, G0–G1 chưa ký toàn bộ, G2 chưa triển khai. Các mục R5 dưới đây giữ làm lịch sử.

**Trạng thái: CHƯA ký nghiệm thu toàn bộ G0–G1. R5 đã qua kiểm tra tự động, đóng gói và đối chứng footprint/p95; còn gate native trên R5. G2 chưa triển khai.**

## Nguồn bằng chứng và giới hạn

- [Native R4 của Antigravity](../outputs/gf-g0-g1-20261130/r4-native-final/REPORT.md) ghi smoke 3 Send/2 read đạt, đồng thời ghi FAIL cho F5 lịch sử và phục hồi sau đổi build. Mid-turn remount tự nhiên vẫn INCONCLUSIVE; không đổi thành PASS từ unit test.
- Thư mục `r4-review-cos` tại thời điểm đối chiếu chỉ có `targeted-r4.log`, `navigation-probe.log`, `navigation-probe-2.log`; **chưa có REVIEW.md hoặc G2_SPEC.md**. Không coi đây là một báo cáo review/đặc tả đã hoàn tất.
- [Probe CoS thứ hai](../outputs/gf-g0-g1-20261130/r4-review-cos/navigation-probe-2.log) đối chiếu R3/R4: R4 gán lại ID của user A vào user B trước kiểm tra route trong `refreshFiber`; R3 không gán. Cả hai có 0 bridge calls. Đây là lỗi ranh giới định danh đã tái hiện, không phải bằng chứng đã khai thác tool qua hội thoại.
- Không sửa source/install/data CoS, không đổi model/High hay cấu hình GPT 6.2/xhigh, không đọc secrets/cookies/token. Không sửa hoặc xóa lịch sử thật để làm sạch số liệu.

## Bản sửa R5

| Lỗi | Sửa tại chủ sở hữu | Kiểm tra |
|---|---|---|
| R4 rebind trước kiểm tra route | Kiểm tra route trước khi đọc/rebind trong `refreshFiber`; helper cũng tự kiểm tra route | Test có Send đã chứng kiến tại A, đổi sang B có cùng user count/nội dung cuối; B giữ ID của B, không bridge call |
| F5 coi synthetic ID mới là Send mới | Gemini cần composer/ACK receipt; chênh ID so với durable anchors không đủ mở turn | Lịch sử không khớp vẫn được ghi như văn bản thường, không `authoredNow`, không MCP hay turn ảo; Send lặp hợp lệ vẫn mở đúng một turn |
| Alias toàn prefix thất bại khi result mất xuống dòng/nhật ký có echo cũ | Store hiện có cung cấp anchor quan sát cho lịch sử ổn định cả khi có active turn; render digest chỉ dành cho dòng có `mcpResult:true`; extension đối chiếu prefix DOM theo thứ tự với canonical journal | Test collapsed result + legacy duplicate; backend phân biệt MCP result và literal/echo không có provenance. Không gán lại quyền hay ID từ các digest này |
| Recorder không phục hồi trên cold wake đã pair khi thiếu install event | Cold startup gọi owner `restoreSilentRecorders` có timeout/cooldown sẵn; không thêm watcher, timer hay ledger | Test không phát `onInstalled`; kiểm tra cả paired/unpaired và maintenance ở khoảng thời gian sau |

Alias chỉ dùng chống ghi lại lịch sử. Nó không khôi phục MCP turn, receipt gửi, document proof hay quyền thực thi. Các bản ghi lỗi của R3/R4 vẫn giữ nguyên. Phiên cũ `aa9d3da2` có active turn ảo tồn tại từ R4 cần được dừng qua luồng Stop bình thường nếu sử dụng lại; chưa thao tác phục hồi phiên thật đó và không tuyên bố đã sửa lịch sử cũ.

## Candidate và kiểm tra tự động

- Checkpoint trước sửa: `refs/codex-checkpoints/gf-g1-r4-review-20261130`, SHA `4fdd015640d9bca10aa3817d83da4af6ba84056d`.
- Checkpoint R5 đã kiểm chứng: `refs/codex-checkpoints/gf-g1-r5-ready-20261130`, SHA `934259c820e45c883b1d32c3cffd22ed4c20c4e2`. Chỉ tracked files nằm trong Git snapshot; các tài liệu/artifact mới được giữ riêng trên đĩa.
- [Manifest R5](../outputs/gf-g0-g1-20261130/r5-reconciliation/r5-manifest.json): ASAR `3fcca35733d2f5250376b4006cfa43954625f7ad5da02c2ac1af95f0b7b6a178`, 79.091.413 byte; extension `118202de62cf`. Đã đối chiếu từng bundle trong ASAR và source extension đóng gói.
- Executable: `C:\Users\Trieu\AppData\Local\Temp\gf-g1-final-A03z4f\candidate-r5\win-unpacked\GemForge.exe`.
- Typecheck exit 0; build exit 0; [package](../outputs/gf-g0-g1-20261130/r5-reconciliation/package.log) exit 0; [packaged smoke](../outputs/gf-g0-g1-20261130/r5-reconciliation/packaged-smoke.log) exit 0, MCP/sharp/PTY/tree-sitter đạt.
- [Hồi quy cuối ba file đã sửa](../outputs/gf-g0-g1-20261130/r5-reconciliation/final-regression.log): **647 đạt, 0 lỗi, 0 skip**. Bao gồm Gemini content, extension và backend recording.
- [Lịch sử kiểm tra](../outputs/gf-g0-g1-20261130/r5-reconciliation/verification-runs.json) giữ cả lần lỗi: lượt rộng 11 file có 2 test maintenance thất bại, 2.698 đạt/1 skip; sau đó sửa fixture clock và chạy lại đủ ba file trên. Tám file còn lại đạt trong lượt rộng trước đó. Không gọi đây là một lượt 11 file hoàn toàn xanh.
- Child process restart trong lượt rộng: PID 6440, 96/96 output khớp hash, 96/96 sai phiên bị chặn; metadata 16.128 byte.
- Main bundle +151 byte so với R4, +6.265 byte so với G0; preload không đổi; renderer −1.890 byte so với G0. Không thêm dependency/service.

## Đối chứng mới cho R5

Không kế thừa phép đo R3 vì backend/ASAR R5 đã đổi. [Hợp đồng](../outputs/gf-g0-g1-20261130/r5-reconciliation/measurement/measurement-contract.json) giữ nguyên thứ tự 12 lần khởi động, 6 baseline/6 candidate, 5 mẫu RAM trước workload mỗi lần, 300 read/biến thể và các ngưỡng cũ. Cùng fixture/config tổng hợp, Project Lock/read-only bật, userData staging mới; không gọi provider.

| Đại lượng | Baseline | R5 | Kết luận |
|---|---:|---:|---|
| Median private bytes toàn cây | 690.501.632 | 698.513.408 | +7,641 MiB; không chứng minh giảm RAM |
| Cặp tăng RAM lớn nhất | — | +17,527 MiB | 6/6 cặp dưới ngưỡng +20 MiB |
| p95 MCP read cục bộ | 42,4897 ms | 39,3168 ms | Đạt ngưỡng cũ; không phải provider p95 |
| Payload đọc khớp hash | 300/300 | 300/300 | Đạt |

[Kết quả read/p95](../outputs/gf-g0-g1-20261130/r5-reconciliation/measurement/measurement-result.json), [kiểm tra toàn cây](../outputs/gf-g0-g1-20261130/r5-reconciliation/measurement/measurement-full-tree-v2-result.json): đủ Electron PIDs, whitelist executable đúng, CreationDate con không trước cha/root, 0 process lạ trong mẫu được chấm. “Lạnh” là process/userData mới; OS/disk cache ấm, không reboot.

Lượt 10 ban đầu bị ngắt trước khi lưu kết quả, log staging ghi shutdown lúc `06:53:26.541Z`, cùng khoảng người dùng đổi candidate. Giữ nguyên log/profile đó và [biên bản gián đoạn](../outputs/gf-g0-g1-20261130/r5-reconciliation/measurement/interrupted-run-10.json); chỉ tiếp tục ba mẫu chưa có bằng userData mới, không chọn lại chín mẫu đã lưu. Đây là đợt đo có gián đoạn, không phải 12 lần liên tục trong môi trường nền bất biến.

`providerQuotaSaving = null`, `providerP95 = null`: chưa đo, không công bố phần trăm tiết kiệm quota.

## Gate native còn thiếu

Người dùng đã xác nhận thoát GF/Chrome GF và mở R5. Đã đọc trực tiếp process: main PID 19868 và ba child đều chạy executable R5. Log thực `06:53:45.963Z` ghi extension build `118202de62cf` kết nối; đây chưa phải chứng minh Gemini profile đã tự nhận một input sau reload.

[Audit độc lập phiên R4 trên đĩa sau khởi động R5](../outputs/gf-g0-g1-20261130/r5-reconciliation/r4-session-independent-audit.json) còn đúng 3 user rows, 2 dòng `mcpResult:true`, 0 result không phân loại, 3 assistant final, active turn null. Tuy nhiên canonical rows đã được cập nhật thành seq 25–27, giữ nguyên ID/origin; hai result từ 282/1.942 ký tự trong báo cáo R4 còn 280/1.940 ký tự, mất hai newline ở dạng hiển thị. LastWriteTime thực là `06:53:46.714–724Z`, ngay sau tự reload build. Không mô tả phiên là không thay đổi từng byte, không gọi đây là test F5 hoặc một input R5 đã gửi thành công. Đây là baseline hiện tại để đối chiếu lượt native tiếp theo; không sửa bản ghi để khớp báo cáo cũ.

Computer Use từ chối truy cập cả cửa sổ GemForge và Google Chrome với `Computer Use was not approved to use ...`. Người dùng chọn sẽ cấp quyền nhưng lần kiểm tra tiếp theo chưa có hiệu lực. Chưa tự gửi prompt, chưa thực hiện F5 hay thao tác Stop trên phiên thật trong đợt R5. Không suy từ lựa chọn trong chat rằng quyền công cụ đã thay đổi.

Cập nhật **14:06 ngày 30/11/2026 (UTC+7)**: người dùng đã xác nhận cấp quyền cho cả hai app. Đã reset/reinitialize kernel Computer Use, lấy inventory mới và chọn đúng cửa sổ GF R5 `264500` cùng Gemini Chrome `526760`, nhưng runtime vẫn trả cùng lỗi từ chối. Hash ASAR/stamp được đọc lại và khớp manifest; phiên vẫn `activeTurnId:null`, metadata `gemini-flagship/high`. Không thực hiện F5/Send và không đổi model. [Biên bản kiểm tra lại quyền](../outputs/gf-g0-g1-20261130/r5-reconciliation/native-access-recheck-20261130T070616Z.json). Quyền filesystem không được dùng để thay thế hoặc vượt quyền Computer Use; gate native vẫn chờ khả năng truy cập thực tế hoặc báo cáo chạy thủ công.

Để ký gate:

1. Trên phiên sạch có lịch sử MCP `d46ba884-5c23-4870-b0ab-a10dfe56b7f3`, chat `1274bf2f4e29f390`, ghi snapshot seq/ID/active turn trước thử. Meta hiện `activeTurnId:null`, `gemini-flagship/high`, cùng project fixture G1.
2. Kiểm tra picker thực trước Send; giữ nguyên High. Không dùng metadata để thay thế bằng chứng picker.
3. F5 tab Gemini, không gửi gì: không xuất hiện user/result lịch sử mới, không mở turn ảo, không gọi tool/Send. Nếu DOM không đổi dạng thì ghi đúng giới hạn đó.
4. Chạy một prompt đọc-only hai lần `core.read` như R4, tối đa 3 Send bao gồm result-send; 0 worker, 0 Goal/Loop. Ghi receipt/message ID/provenance và sentinel.
5. F5 lại khi đã hoàn tất, rồi tối đa một prompt chỉ trả sentinel, không tool: phiên tiếp tục được, không Send/tool lặp. Tổng ngân sách mới tối đa 4 Send; dừng nếu Send chưa rõ hoặc model không xác nhận.
6. Đánh giá riêng cold/self-reload: cần bằng chứng recorder Gemini đã nhận input đúng stamp sau thay build, không lấy một dòng kết nối profile ChatGPT làm bằng chứng Gemini. Ghi rõ nếu vẫn cần reload tab/extension thủ công.

Mid-turn remount + newline collapse đã có hồi quy tự động và smoke R4, nhưng ca tự nhiên chính xác vẫn INCONCLUSIVE cho đến khi quan sát được. Báo cáo cuối phải tách điều đó khỏi kết quả F5/native mới. Không mở G2 khi còn lỗi toàn vẹn dữ liệu/quyền.
