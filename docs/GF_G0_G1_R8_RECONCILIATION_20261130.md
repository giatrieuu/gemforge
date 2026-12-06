# GF G0–G1 — Đối chiếu R7 và bản sửa cold replay R8, 30/11/2026

> Cập nhật tiếp nối: xem [đối chiếu R9](GF_G0_G1_R9_RECONCILIATION_20261130.md). R8 native lộ lỗi Stop/reload; R9 có sửa Stop và ranh giới provider observation. Giữ báo cáo R8 làm lịch sử, chưa ký toàn bộ G0–G1 hoặc mở G2.

**Trạng thái: đã đối chiếu native R7 và vá lỗi metadata trong R8. Bản sửa qua kiểm tra tự động, gói thực và cold-start cô lập. CHƯA tự ký toàn bộ G0–G1, CHƯA mở G2.**

## Kết luận về báo cáo native R7

Đã đọc [REPORT.md](../outputs/gf-g0-g1-20261130/r7-native-final/REPORT.md), [evidence.json](../outputs/gf-g0-g1-20261130/r7-native-final/evidence.json), snapshot từng bước và xem ảnh UI GF: **Gemini Flagship (4 Neon) · High**, Project Lock bật.

- F5 ba lần, Send kế tiếp và chuỗi `core.read` đã đạt: 41 → 45 shard chỉ thêm đúng 4 dòng của lượt mới; **0 duplicate lịch sử, 0 tool/Send trùng**, 2 Send thực tế, 1 read đúng project/sentinel. R8 không thay extension này.
- Cold restart R7 giữ nguyên body 379 ký tự, authoredText 248 ký tự, origin 98, contentSeq 99. Tuy nhiên một shard bị revise seq 99 → 111, source extension → app. Không bỏ qua FAIL đã ghi trong báo cáo Antigravity.
- [Tái dựng độc lập](../outputs/gf-g0-g1-20261130/r8-reconciliation/r7-metadata-reconstruction.json) từ shard sau restart và thứ tự field của recorder/store khớp **đúng SHA-256 của file trước restart** `d775c66d48ca...`. Kết quả xác nhận thêm một trường bị mất: **`turnId: gemini-turn-pag8kw0802-19` → không còn**. Vì vậy không kết luận đây chỉ là đổi nhãn source vô hại. Đây là tái dựng được kiểm chứng bằng hash đã đóng băng, không phải thao tác sửa phiên thật.

## Sửa R8

Chỉ sửa guard outbox replay đã có trong `src/main/session/store.ts`: cùng inputId/native message ID đã confirmed, body đầy đủ thì giữ **body + source + native turnId** của canonical row. App có thể bổ sung metadata còn thiếu; không blanket-return để bỏ mọi revision. User/browser quan sát thực vẫn có đường cập nhật bình thường.

Không thay `input.ts` để bỏ migration authoredText cho dữ liệu cũ; replay không có metadata mới được dedupe tại chủ sở hữu canonical store. Không thêm watcher/timer/ledger/field runtime/dependency/service. Giữ model/High, GPT 6.2/xhigh; không chạm CoS hay tự gửi prompt provider.

## Kiểm chứng

| Kiểm tra | Kết quả |
|---|---|
| [Reproduction trên source trước sửa](../outputs/gf-g0-g1-20261130/r8-reconciliation/before-fix.log) | FAIL: replay confirmed input làm đổi shard đã có native turn |
| [Hai ca replay cuối](../outputs/gf-g0-g1-20261130/r8-reconciliation/replay-final.log) | PASS: fully-recorded cold replay giữ nguyên toàn bộ bytes; thiếu authored metadata vẫn được repair rồi trở thành no-op ở lần replay sau |
| [Hồi quy cuối](../outputs/gf-g0-g1-20261130/r8-reconciliation/regression-final.log) | **566/566 đạt, 3 file, 0 fail/skip**: backend-recording, session, input-delivery-integration |
| [Typecheck](../outputs/gf-g0-g1-20261130/r8-reconciliation/typecheck-final.log), [build](../outputs/gf-g0-g1-20261130/r8-reconciliation/build-final.log), [package](../outputs/gf-g0-g1-20261130/r8-reconciliation/package.log), [packaged smoke](../outputs/gf-g0-g1-20261130/r8-reconciliation/packaged-smoke.log) | Exit 0; MCP/sharp/PTY/tree-sitter đạt |

### Cold startup bằng executable đóng gói, không tiêu quota Gemini

[Kết quả đối chiếu gói R7/R8](../outputs/gf-g0-g1-20261130/r8-reconciliation/packaged-replay/result.json) chạy hai **executable thực, ASAR không sửa**, mỗi bản trong userData staging riêng. Dùng canonical shard tái dựng đã khớp native pre-restart hash và receipt outbox tổng hợp; deliveryText tái dựng cũng khớp hash `1a98c879214d...` của báo cáo native. Đây là fixture một shard; không phải clone toàn bộ profile/Chrome hoặc một lượt native provider mới.

| Cùng preimage trước cold-start | R7 executable | R8 executable |
|---|---|---|
| File giữ byte-for-byte | false | **true** |
| source | app | **extension** |
| native turnId | mất | **giữ nguyên** |
| seq trong fixture | 99 → 100 | **99 → 99** |
| origin / contentSeq | 98 / 99 | **98 / 99** |
| Body/authoredText hash | giữ nguyên | **giữ nguyên** |

R8 giữ nguyên SHA-256 toàn file `d775c66d48cab14d8f52aa222796dd7ad197dda06a42858775c2183a9c502cea`. R7 tái hiện lại source/turnId bị thay đổi. Fixture chỉ có một shard nên revision R7 là 100, không phải 111 như phiên thật có 45 shard. Đã xác minh exe/isPackaged/userData; các process thử tự thoát qua app.quit. **0 provider Send, 0 tool gọi từ model, 0 Chrome thao tác, 0 phiên thật bị sửa.**

Pilot đầu không launch app vì harness dùng nhầm tên field executable/ exe; giữ [pilot-error.log](../outputs/gf-g0-g1-20261130/r8-reconciliation/packaged-replay/pilot-error.log) và root chưa chấm trong contract. Sau sửa harness dùng userData mới, không xóa kết quả lỗi hoặc gọi pilot đó là một lượt sản phẩm thất bại.

## Footprint/p95 và candidate

[Manifest](../outputs/gf-g0-g1-20261130/r8-reconciliation/r8-manifest.json) đối chiếu extension trong gói và các bundle ASAR với output build. Candidate:

- `C:\Users\Trieu\AppData\Local\Temp\gf-g1-final-A03z4f\candidate-r8\win-unpacked\GemForge.exe`.
- ASAR `64b4af3d4d117cc1029497b0179af599364f1c51017851aa87bde20a94eaac57`, 79.091.980 byte. Main +66 byte so với R7; preload/renderer không đổi.
- Extension **`a71b13336911`**, trùng R7; không thay model, picker hoặc pipeline browser.
- Checkpoint trước sửa `d918b5036e947fc57f95a21aab669a8109fadfe6`; checkpoint ready `fe76ceab398c444ebde2970b54c4f46a7a21ef44` tại `refs/codex-checkpoints/gf-g1-r8-ready-20261130`. Giữ working tree sẵn có, không reset/stash-push/commit gộp.

[Đối chứng R8 mới](../outputs/gf-g0-g1-20261130/r8-reconciliation/measurement/measurement-result.json), [toàn cây](../outputs/gf-g0-g1-20261130/r8-reconciliation/measurement/measurement-full-tree-v2-result.json): 12 fresh launches, 6/biến thể, 300 read/biến thể, hợp đồng/ngưỡng/thứ tự cũ, private bytes trước workload, CreationDate/whitelist hợp lệ.

| Đại lượng | Baseline | R8 | Kết luận |
|---|---:|---:|---|
| Median RAM toàn cây | 688.363.520 B | 693.522.432 B | +4,920 MiB, không chứng minh giảm RAM |
| Cặp tăng RAM lớn nhất | — | +18,551 MiB | 6/6 dưới +20 MiB |
| p95 MCP read cục bộ | 39,9711 ms | 37,1902 ms | Đạt ngưỡng cũ |
| Payload hash | 300/300 | 300/300 | Khớp |

Đây là cold process/userData, OS/disk cache ấm, không reboot. `providerQuotaSaving`/`providerP95` vẫn null, không suy ra phần trăm tiết kiệm quota. Đợt review R8 không tiêu thêm Send Gemini/GPT.

## Phạm vi còn chờ người dùng duyệt

Native Chrome R7 đã đạt F5/Send/tool/provenance và giữ body qua restart. Lỗi metadata cold replay đã được kiểm chứng sửa bằng **actual packaged R8 trong staging**, không mô tả thành native Chrome/profile thật R8 đã chạy. Nếu người dùng yêu cầu thêm xác minh profile thật, dùng checklist riêng với tối đa một prompt không tool; không cần lặp chuỗi read/GPT worker để kiểm tra guard metadata này.

Không hồi tố sửa shard thật đã bị R7 mất turnId; không xóa duplicate R3–R6. Mid-turn result remount tự nhiên còn INCONCLUSIVE nếu chưa quan sát, dù hồi quy tự động đã có. Chưa tự ký toàn bộ G0–G1 hoặc bắt đầu G2 từ báo cáo này.
