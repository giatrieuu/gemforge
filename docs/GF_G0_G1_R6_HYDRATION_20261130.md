# GF G0–G1 — Bản sửa hydrate F5 R6, 30/11/2026

> **Sau native R6: FAIL khi Send kế tiếp xả 8 shard lịch sử.** R7 đã vá ownership của body khi startup và ghép anchor không phụ thuộc thứ tự duplicate. Xem [đối chiếu R7 hiện hành](GF_G0_G1_R7_RECONCILIATION_20261130.md). Chưa ký G0–G1, chưa mở G2; các kết quả R6 dưới đây là lịch sử.

**Trạng thái: đã vá source, kiểm tra tự động và đóng gói R6; CHƯA nghiệm thu native R6, CHƯA ký toàn bộ G0–G1; G2 chưa triển khai.**

## Đối chiếu báo cáo R5

Đã đọc [REPORT.md](../outputs/gf-g0-g1-20261130/r5-native-final/REPORT.md), [evidence.json](../outputs/gf-g0-g1-20261130/r5-native-final/evidence.json) và các snapshot từng bước. Đã xem trực tiếp ảnh picker trước Send: **Neon Cao** trên đúng chat `1274bf2f4e29f390`.

- R5 native dùng đúng 4 Send, 2 `core.read`; không lặp tool/Send, không mở turn ảo, tiếp tục phiên sau F5 đạt. Đây là bằng chứng do Antigravity thực hiện, không phải lượt Computer Use do Codex đã chạy.
- F5 vẫn tạo shard lịch sử mới. Đối chiếu độc lập snapshot bước 1/2: **6/6 hash shard mới trùng hash baseline**, 0 event mới, active turn null. Lần F5 thứ hai báo thêm 9 shard. Không dùng số shard để suy ra Send.
- Source R5 gọi khôi phục anchors một lần khi nhận `/activity`, nhưng DOM rỗng thì thoát mà không giữ anchors. Test mới tái hiện đúng thứ tự `/activity` trước DOM; trước sửa **2/2 ca thất bại**, không chỉ suy luận từ báo cáo.

## Thay đổi R6

Chỉ đổi `extension/content.js`, `test/gemini-content.test.ts` và stamp; không đổi backend, model/High, GPT 6.2/xhigh, CoS, dependency hay service.

1. Giữ `pendingGeminiTranscriptAnchors` cùng conversation ID và navigation epoch. Anchors là metadata quan sát lấy từ journal hiện có, không phải nguồn quyền hay ledger mới.
2. Hai đường `reportMessages` và `refreshFiber` dùng chung hàng rào khôi phục. DOM rỗng hoặc text đang hydrate chưa khớp lịch sử thì chưa phát message; anchors không mất khi những activity reply sau không còn trường đó.
3. Đối chiếu digest một lần cho mỗi snapshot DOM/receipt thay đổi, dùng MutationObserver/vòng observe sẵn có. Không thêm timer, watcher hoặc lượt model. Snapshot ổn định được cache; kết quả hash hoàn tất đánh thức lại cùng observation owner.
4. Giữ anchors trong cache có giới hạn của document để các phần DOM mount sau vẫn được đối chiếu. Xóa khi đổi conversation/epoch hoặc dừng recorder. Kiểm tra lại route/epoch/alive sau await để digest cũ không đi vào hội thoại mới.
5. Send mới có receipt hoặc generation đã chứng kiến vẫn vượt ranh giới lịch sử đúng cách, kể cả lời hỏi lặp và canonical journal còn đuôi duplicate cũ. Không cấp MCP quyền từ chuỗi marker hoặc digest.

## Bằng chứng tự động và nhị phân

Artifact gốc: [r6-reconciliation](../outputs/gf-g0-g1-20261130/r6-reconciliation/).

| Kiểm tra | Kết quả |
|---|---|
| [Reproduction trước sửa](../outputs/gf-g0-g1-20261130/r6-reconciliation/before-fix.log) | 2 ca hydrate thất bại, giữ log |
| [Hydrate/security cuối](../outputs/gf-g0-g1-20261130/r6-reconciliation/hydration-security-final.log) | 4 đạt: DOM muộn, DOM từng phần, route thay đổi trong lúc hash, recorder dừng trong lúc hash |
| [Hồi quy rộng](../outputs/gf-g0-g1-20261130/r6-reconciliation/regression.log) | 3 file / 1.721 test đạt; chạy trước hai tinh chỉnh cuối về await ownership và boundary Send |
| [Toàn file Gemini trên source cuối](../outputs/gf-g0-g1-20261130/r6-reconciliation/gemini-final.log) | 132/132 đạt, 0 lỗi, 0 skip; kiểm tra lại toàn bộ vùng vừa tinh chỉnh |
| [Typecheck cuối](../outputs/gf-g0-g1-20261130/r6-reconciliation/typecheck-final.log) | Exit 0 |
| [Build cuối](../outputs/gf-g0-g1-20261130/r6-reconciliation/build-final.log) | Exit 0 |
| [Package](../outputs/gf-g0-g1-20261130/r6-reconciliation/package.log) | Exit 0, output cô lập, không cài production |
| [Packaged smoke](../outputs/gf-g0-g1-20261130/r6-reconciliation/packaged-smoke.log) | Exit 0; MCP/sharp/PTY/tree-sitter đạt |

[Manifest R6](../outputs/gf-g0-g1-20261130/r6-reconciliation/r6-manifest.json) đối chiếu hash source với extension đóng gói và từng bundle ASAR với output build:

- Executable: `C:\Users\Trieu\AppData\Local\Temp\gf-g1-final-A03z4f\candidate-r6\win-unpacked\GemForge.exe`.
- Extension stamp: **`11822c2d69cd`**.
- ASAR SHA-256: `3fcca35733d2f5250376b4006cfa43954625f7ad5da02c2ac1af95f0b7b6a178`, 79.091.413 byte; **trùng byte với R5**. Backend/main/preload/renderer không đổi; không chạy lại benchmark app chỉ vì thay extension.
- Phép đo RAM/p95 app của R5 giữ nguyên phạm vi bằng chứng; nó không đo phần overhead Chrome của cache/digest R6. Không công bố tiết kiệm quota hay provider p95 từ phép đo đó.

## Native gate R6 còn phải chạy

Không dùng PASS chuỗi tool R5 thay thế bằng chứng hydrate R6. Chưa sửa/xóa bất kỳ shard lịch sử bị ghi trùng nào của R3–R5.

1. Người dùng tự thoát riêng GF/Chrome GF trước khi mở candidate R6; AGENTS.md cấm ghi extension/AppData đang được Chrome dùng. Không tự kill Chrome và không đụng CoS.
2. Xác minh executable/hash/stamp thực trên profile Gemini. Lưu baseline mới của phiên `d46ba884-5c23-4870-b0ab-a10dfe56b7f3`, chat `1274bf2f4e29f390`: dùng số lượng/ID/hash hiện tại, không dùng lại baseline R5 sáu shard vì lịch sử đã tăng sau kiểm thử.
3. F5 hai lần, mỗi lần đợi hydrate xong và snapshot lại: **0 ID lịch sử mới, 0 tool/Send, 0 turn ảo**, active turn null; phân biệt revision cùng ID với shard mới. Ghi rõ nếu nội dung vẫn thay đổi dù ID không đổi.
4. Xác minh picker model/High trước một prompt đọc-only gọi đúng một `core.read` với `{"paths":["/selected/README.txt"]}`, sau đó chỉ trả sentinel. Ngân sách R6 mới tối đa **2 Send gồm prompt và result-send**, 0 worker, 0 Goal/Loop; không tự retry khi Send chưa rõ.
5. Kiểm tra canonical result có `mcpResult:true`, đọc đúng `GF_NATIVE_G1_OK_v1`, lượt kết thúc sạch. F5 lần cuối với 0 Send, không phát lại lịch sử mới. Ghi REPORT.md/evidence.json dưới `outputs/gf-g0-g1-20261130/r6-native-final/`.

Ca mid-turn remount chính xác vẫn ghi INCONCLUSIVE nếu không quan sát tự nhiên. Chỉ chốt những gate có chứng cứ; không bắt đầu G2 từ báo cáo source/package này.
