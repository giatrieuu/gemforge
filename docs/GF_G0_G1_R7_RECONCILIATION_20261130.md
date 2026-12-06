# GF G0–G1 — Đối chiếu native R6 và bản sửa R7, 30/11/2026

> **Sau native R7:** F5/Send/tool và body đã đạt, còn một revision cold replay làm mất native turnId và đổi source. Đã vá R8, kiểm chứng bằng unit và executable đóng gói cô lập; xem [hồ sơ R8 hiện hành](GF_G0_G1_R8_RECONCILIATION_20261130.md). **Chưa tự ký toàn bộ G0–G1, chưa mở G2.** Các mục R7 dưới đây giữ làm lịch sử.

**Trạng thái: R6 FAIL ở tính toàn vẹn alias sau Send. Đã vá source và đóng gói R7; chưa nghiệm thu native R7, chưa ký toàn bộ G0–G1, chưa mở G2.**

## Bằng chứng R6 và reproduction

Đã đọc [REPORT.md](../outputs/gf-g0-g1-20261130/r6-native-final/REPORT.md), [evidence.json](../outputs/gf-g0-g1-20261130/r6-native-final/evidence.json) và các snapshot baseline/F5/Send. Báo cáo Antigravity giữ nguyên, không đổi FAIL thành PASS:

- Ba lần F5 nghỉ không ghi shard/turn/tool mới, nhưng gate chưa đối chiếu xong lịch sử. Send kế tiếp xả **8 shard lịch sử trùng**, gồm 3 result mất provenance. Hai native Send và một `core.read` mới vẫn chạy đúng, picker Neon Cao, không tool/Send trùng.
- Startup outbox replay làm body ba user rows thành 2.721/504/240 ký tự trong khi provider có 6.053/500/236 ký tự. Digest của body khác không đủ đại diện cho bubble; cursor tham lam tiếp tục nhảy vào các nhóm duplicate cũ có thứ tự `U,U,U,A,A,A`.
- [Replay độc lập corpus R6](../outputs/gf-g0-g1-20261130/r7-reconciliation/r6-corpus-replay.json) dùng 29 canonical rows và 14 provider rows được dựng lại từ các shard đã đóng băng trong snapshot; tất cả text đọc từ đĩa phải khớp SHA-256 đã ghi. Đây là **JSDOM offline**, không phải lượt browser native và không gửi provider.

| Cùng corpus, dùng biểu diễn anchor R7 | R6 content | R7 content |
|---|---:|---:|
| Observer sẵn sàng lúc nghỉ | false | true |
| Historical rows phát ra lúc nghỉ | 0 | 0 |
| Historical rows phát ra sau Send | **8** | **0** |
| User mới được ghi đúng receipt | 1 | 1 |
| Bridge calls | 0 | 0 |

Replay R6 tái hiện đúng số 8 trong báo cáo, cho thấy “im lặng lúc nghỉ” không được coi là alias đã hoàn tất. Không sửa/xóa dữ liệu R3–R6 để đạt kết quả.

## Sửa tại chủ sở hữu

1. **Store:** outbox replay của cùng `inputId` + native message ID đã confirmed không thay body canonical đầy đủ bằng bản outbox khác. `authoredText` vẫn giữ văn bản tác giả; body bị truncated vẫn có thể được phục hồi. Không thêm bản sao text hay ledger mới.
2. **Projection:** render digest bỏ whitespace được cung cấp cho MCP result có provenance hoặc input app đã confirmed, không cho literal/unattributed rows. Đây chỉ là bằng chứng quan sát của đúng session, không cấp quyền hay phân loại MCP từ nội dung.
3. **Extension:** bỏ cursor phụ thuộc thứ tự journal. Ghép các occurrence theo role/digest, mỗi anchor chỉ được dùng một lần, có thể chuyển ghép để không tiêu thụ nhầm anchor linh hoạt. Số hàng/anchor vẫn bị giới hạn 80. Tin mới có receipt hoặc generation đã chứng kiến là ranh giới không alias; tiếp tục đối chiếu hết các hàng lịch sử thay vì bỏ đuôi ở mismatch đầu tiên.
4. Giữ gate chờ hydrate, cache snapshot và hàng rào route/epoch/alive của R6. Không thêm timer, watcher, dependency, service hay lượt model. Không đổi model/High, GPT 6.2/xhigh hoặc dữ liệu CoS.

Kiểm tra bổ sung trước bàn giao đã tái hiện thêm một ca: user mới đã Send rồi remount trong document còn cache anchors cũ làm observer kẹt. Đã đưa reproof dựa trên receipt và alias của publication hiện tại qua cùng hàng rào trước snapshot, đồng thời không bắt buộc hàng đã có provenance trong document phải xuất hiện trong anchors cũ. Không cấp quyền từ text; vẫn kiểm tra route/epoch. [Test trước sửa cache](../outputs/gf-g0-g1-20261130/r7-reconciliation/remount-before-cache-fix.log) có 1 lỗi; [focused cuối](../outputs/gf-g0-g1-20261130/r7-reconciliation/cache-remount-final.log) đạt 7 ca.

## Kiểm tra và candidate

- Checkpoint trước sửa: `ed29aee4cb69d4dac1d2fc82f3322b4fdd66297c`, ref `refs/codex-checkpoints/gf-g1-r7-before-20261130`.
- Checkpoint source cuối: `7f9ba374ad287f6477994fd9012f67771f91bdd5`, ref `refs/codex-checkpoints/gf-g1-r7-ready-20261130`. Snapshot trước tinh chỉnh cache `5948a4a8...` được giữ riêng tại `refs/codex-checkpoints/gf-g1-r7-before-cache-20261130`; không reset/stash-push hay gom working tree vào commit.
- [Ba test trước sửa](../outputs/gf-g0-g1-20261130/r7-reconciliation/before-fix.log) đều FAIL: corpus legacy thứ tự hỏng khi idle/next-Send và cold outbox replay.
- [Focused sau sửa](../outputs/gf-g0-g1-20261130/r7-reconciliation/after-fix-focused.log): 9 đạt, gồm hydrate, stale route/stop, repeated Send, corpus legacy và cold replay.
- Lượt rộng đầu: 696 đạt, 2 lỗi tại fixture cũ. [Đối chứng với store R6 từ checkpoint](../outputs/gf-g0-g1-20261130/r7-reconciliation/baseline-failures.log) tái hiện cùng hai lỗi, không thay working tree để làm baseline. Test title cũ đòi ẩn marker chưa có provenance; test branch ChatGPT không khai báo provider giữa default GF Gemini. Đã sửa fixture: giữ literal tới khi app bổ sung provenance, chọn rõ ChatGPT cho ca branch. Không sửa runtime để bỏ hàng rào Gemini. [Hai fixture sau sửa](../outputs/gf-g0-g1-20261130/r7-reconciliation/fixture-corrections.log): đạt.
- [Lượt rộng sau sửa fixture](../outputs/gf-g0-g1-20261130/r7-reconciliation/regression-final.log): **698/698 test, 4 file, 0 fail/skip**. Lượt này trước tinh chỉnh cache/remount cuối; toàn file Gemini được chạy lại sau tinh chỉnh và lưu riêng, không mô tả lượt rộng là đã chạy trên source sau mọi tinh chỉnh.
- [Toàn file Gemini trên source cuối](../outputs/gf-g0-g1-20261130/r7-reconciliation/gemini-final.log): **134/134 đạt, 0 fail/skip**. [Replay corpus chạy lại sau tinh chỉnh cuối](../outputs/gf-g0-g1-20261130/r7-reconciliation/r6-corpus-replay-final.log) vẫn tái hiện R6 xả 8 dòng, R7 0 dòng lịch sử và 1 user mới.
- [Typecheck cuối](../outputs/gf-g0-g1-20261130/r7-reconciliation/typecheck-final.log), [build cuối](../outputs/gf-g0-g1-20261130/r7-reconciliation/build-final.log), [package cuối](../outputs/gf-g0-g1-20261130/r7-reconciliation/package-final.log), [packaged smoke cuối](../outputs/gf-g0-g1-20261130/r7-reconciliation/packaged-smoke-final.log): exit 0. Đã xác minh không có process chạy candidate R7 trước khi đóng gói lại; GF R6 đang chạy và Chrome/CoS không bị thao tác.
- [Manifest R7](../outputs/gf-g0-g1-20261130/r7-reconciliation/r7-manifest.json) kiểm tra source extension đóng gói và toàn bộ bundle trong ASAR với build thực.
- Executable: `C:\Users\Trieu\AppData\Local\Temp\gf-g1-final-A03z4f\candidate-r7\win-unpacked\GemForge.exe`; extension cuối **`a71b13336911`** (thay stamp chuẩn bị `1973a6ea000b` sau tinh chỉnh cache/remount).
- ASAR: **`7f20e36948cfcc82e82954c4ebf6d30eea3eddbef2bc38abd5d744f93ae5eef2`**, 79.091.914 byte. Main +501 byte so với R5/R6, preload/renderer không đổi. Backend đã đổi nên không gọi phép đo R5 là phép đo R7.

## Đối chứng RAM/p95 R7

[Hợp đồng](../outputs/gf-g0-g1-20261130/r7-reconciliation/measurement/measurement-contract.json) đóng băng trước chạy: 12 lần khởi động fresh process/userData, 6 mỗi biến thể, 5 mẫu RAM trước workload mỗi lần, 300 read/biến thể, thứ tự và ngưỡng cũ; không gọi provider. [Kết quả read/p95](../outputs/gf-g0-g1-20261130/r7-reconciliation/measurement/measurement-result.json) và [toàn cây](../outputs/gf-g0-g1-20261130/r7-reconciliation/measurement/measurement-full-tree-v2-result.json):

| Đại lượng | Baseline | R7 | Gate |
|---|---:|---:|---|
| Median private bytes toàn cây | 690.055.168 | 689.252.352 | Delta −0,766 MiB; không chứng minh giảm RAM thực |
| Cặp tăng RAM lớn nhất | — | +19,301 MiB | 6/6 cặp dưới ngưỡng +20 MiB |
| p95 MCP read cục bộ | 39,0681 ms | 37,6094 ms | Đạt ngưỡng đã đóng băng |
| Payload khớp hash | 300/300 | 300/300 | Đạt |

Đủ Electron PIDs, kiểm tra CreationDate và whitelist toàn cây, không process lạ trong mẫu chấm. OS/disk cache ấm, không reboot. Phép đo dùng gói R7 trước tinh chỉnh extension cuối; ASAR/backend được giữ byte-identical sau đóng gói cuối. Đây là bằng chứng footprint/độ trễ app, **không đo overhead extension trong Chrome**, không phải provider quota/p95. Các process benchmark đã tự thoát; không kill Chrome/GF thật/CoS.

## Native gate và giới hạn

R7 chưa chạy native, chưa có model Send mới. Người dùng phải Quit GF hẳn thay vì chỉ đóng xuống tray, thoát Chrome GF rồi mở R7; kiểm tra process path/stamp trước Send. Không tự kill Chrome hay ghi live extension.

Dùng baseline mới của phiên `d46ba884-5c23-4870-b0ab-a10dfe56b7f3`/chat `1274bf2f4e29f390`, không xóa 41 shard cũ để thử. F5 hai lần rồi một prompt `core.read /selected/README.txt` với ngân sách mới tối đa 2 Prime Send, 0 worker/Goal/Loop. Picker phải giữ model/High. Sau Send phải **0 historical ID mới, 0 buffer lịch sử được xả, 0 tool/Send trùng**, chỉ có user/result/assistant của lượt mới, sentinel đúng và active turn null. F5 sau lượt mới không thêm lịch sử.

Lưu hash body và `authoredText` của input vừa gửi; sau user Quit/mở lại cùng R7, kiểm tra startup không thay body ấy bằng outbox representation. Ghi REPORT.md/evidence.json mới dưới `outputs/gf-g0-g1-20261130/r7-native-final/`. Mid-turn remount tự nhiên vẫn INCONCLUSIVE nếu không quan sát; không dùng offline replay để thay native gate.

Không công bố phần trăm tiết kiệm quota hoặc provider p95. Các duplicate cũ vẫn giữ nguyên để kiểm toán; R7 chưa được xác minh là migration sửa lịch sử cũ hay bản production đã cài.
