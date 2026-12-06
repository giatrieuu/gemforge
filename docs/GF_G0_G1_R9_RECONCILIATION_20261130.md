# GF G0–G1 — Tiếp quản Antigravity và đối chiếu R9 final, 30/11/2026

> **Followup sau Reload extension:** đã có turn_end stopped, activeTurnId null; R9 held-turn Stop đạt ở lần sau. R10 tăng recorder revision 23 để phân biệt và thay instance cũ. Xem [hồ sơ R10 hiện hành](GF_G0_G1_R10_RECONCILIATION_20261130.md). Giữ các lần FAIL cũ làm lịch sử; chưa ký toàn bộ G0–G1 hoặc mở G2.

> **Cập nhật native R9: FAIL Stop/recovery và đồng bộ assistant final.** Người dùng đã chạy một Send, Quit/F5/reopen R9; Chrome có GF_R9_OK nhưng GF giữ Thinking, Stop hết hạn 120 giây. Canonical user shard qua restart giữ nguyên từng byte; 49 shard cũ bất biến. Xem [REPORT native](../outputs/gf-g0-g1-20261130/r9-native-final/REPORT.md) và [evidence](../outputs/gf-g0-g1-20261130/r9-native-final/evidence.json). Phần dưới là kiểm tra trước native. Chưa ký toàn bộ G0–G1 hoặc mở G2.

**Trạng thái: kiểm tra tự động/gói đã đạt; đo đối chứng đạt. Native R9 chưa chạy được. CHƯA ký toàn bộ G0–G1, CHƯA triển khai G2.**

## Gemini/Antigravity đã làm gì

Đã đọc REPORT.md, evidence.json, snapshot và ảnh R8 trong r8-native-final; đối chiếu 7 file thay đổi so với checkpoint R8. Antigravity có checkpoint trước R9 **4e46d2148e621fdfaa9fec2f5298762677548194**, bản sửa Stop/recovery, log 4 ca tập trung và 2.119 test hồi quy, typecheck và build. Chưa có gói R9/native/performance hoàn tất tại lúc tiếp quản.

R8 native xác minh được exe/stamp/picker Neon Cao, nhưng dừng trước Send do lượt cũ bị giữ sau Stop/Quit giữa stream; không gọi đó là cold replay PASS. R9 kế thừa sửa tuyến Stop đúng provider, câu hỏi băm từ canonical store để nhận lại ID Gemini sau reload, partial history anchor và Stop ACK ràng buộc đúng browser/document/epoch. Không thêm timer/watcher hay ledger thực thi mới.

## Codex đã bổ sung và đối chiếu

- Kiểm tra lease/ACK/replay từ document thay thế bị từ chối; document sở hữu vẫn ACK/replay được.
- Phát hiện metadata phiên cũ ghi gpt-6-2/none dù 6/6 outbox receipt vẫn gemini-flagship/high. Test tái hiện được đường ghi sai: observation ChatGPT được nhận vào phiên Gemini đã tồn tại. Sửa tại /events: so provider với phiên bền vững trước worker binding/recorder; từ chối cả hai chiều với observation_provider_mismatch. Chưa chứng minh được chính client nào đã ghi sai trong lượt native cũ, không suy ra picker thực đã bị hạ model.
- Không sửa hồi tố metadata/shard thật. Đối chiếu 49/49 shard với snapshot R8 vẫn khớp hash, không thêm/xóa/revise. Lượt treo đã tự kết thúc với outcome stalled lúc 16:42:50 ngày 30/11 (UTC+7), thêm 6 events sau báo cáo Antigravity. Đây không phải Stop thành công hoặc kết quả R9.
- Giữ model/High và GPT gpt-6-2/xhigh; 0 native Send/Stop click/worker mới từ Codex. Không thao tác CoS, không ghi AppData/extension đang chạy, không đọc/ghi bí mật.

## Kiểm chứng bản cuối

| Kiểm tra | Kết quả |
|---|---|
| Typecheck / build | Exit 0 |
| Hồi quy 7 file | 3.208/3.208 đạt; 0 fail, 0 skip |
| Package / packaged smoke | Exit 0; MCP, sharp, PTY, tree-sitter đạt |
| Source / bundle / extension trong gói | Khớp manifest; extension e2081ffd9961 |
| Main bundle so R8 | +7942 byte; preload/renderer không đổi |
| Dependency / service mới | 0 / 0 |

Nhóm test: backend-recording, session, input-delivery-integration, bridge, extension, gemini-content, content-script. Không mô tả đây là toàn bộ test repository hay bằng chứng native Chrome.

Các log trước sửa và thất bại vẫn giữ: codex-provider-before.log (HTTP 200 thay vì 409), codex-provider-metadata-before.log (metadata bị ghi GPT), codex-provider-after.log (trùng tên biến khi transform; đã sửa), codex-provider-final.log và codex-final-*.log. codex-provider-fixtures-before.log giữ lần hồi quy 3.206 đạt/2 lỗi: hai fixture Gemini cũ bỏ provider. Đã thêm provider:gemini vào đúng ba request cho khớp producer thực, giữ nguyên các assertion rồi chạy lại cả 7 file; không nới guard để nhận sai provider. Kết quả lần cuối được ghi riêng, không thay log lỗi bằng PASS.

## RAM/p95 của gói cuối

12 fresh launches, 6/biến thể, 5 mẫu toàn cây/lần trước workload; 300 read đo được/biến thể cùng payload hash. Giữ ngưỡng/thứ tự/workload cũ, có kiểm tra CreationDate/PID và whitelist, 0 process ngoại lai.

| Đại lượng | Baseline | R9 final |
|---|---:|---:|
| Median private bytes | 691456000 B | 689483776 B |
| p95 MCP read cục bộ | 43.8622 ms | 39.2932 ms |
| Hash payload | 300/300 | 300/300 |

Median RAM delta -1.881 MiB; cặp tăng lớn nhất 8.418 MiB. RAM gate: true; latency gate: true; full-tree gate: true. Process/userData lạnh, OS/disk cache ấm; không chứng minh RAM giảm hay phần trăm tiết kiệm quota. Provider quota saving/p95 vẫn null.

Kết quả R9 chỉ sửa Stop trước khi thêm provider fence được giữ tại measurement/ và r9-stop-only-manifest.json. Bản cuối dùng measurement-final/, không lấy lại số cũ cho executable mới.

## Candidate cuối và phần còn thiếu

- Executable: C:\Users\Trieu\AppData\Local\Temp\gf-g1-final-A03z4f\candidate-r9-final\win-unpacked\GemForge.exe.
- ASAR SHA-256: **2273340a9d5efe2c78d4d9c18eca940ae452d52284fc45db47b638b53ca0f0cb**; 79099922 byte.
- Checkpoint ready: **d3ee3a023f780500d5fcb5f60630004d34d766a8**.
- Bằng chứng máy đọc: [evidence.json](../outputs/gf-g0-g1-20261130/r9-reconciliation/evidence.json), [manifest](../outputs/gf-g0-g1-20261130/r9-reconciliation/r9-manifest.json), [hợp đồng đo cuối](../outputs/gf-g0-g1-20261130/r9-reconciliation/measurement-final/measurement-contract.json), [audit phiên cũ](../outputs/gf-g0-g1-20261130/r9-reconciliation/r8-handoff-audit.json). Checklist thực hiện trong NATIVE_ACCEPTANCE_R9_FINAL.md cùng thư mục.

Computer Use trả **Computer Use was not approved to use GemForge** khi chọn đúng cửa sổ R8. Vì vậy chưa đổi app, F5, Send hay Stop native bằng Codex. Gói staging/packaged smoke không thay quyền truy cập hoặc bằng chứng Chrome thật.

Cần người dùng Quit riêng GF từ tray và đóng Chrome riêng GF trước khi mở executable R9 final; giữ CoS. Lý do là AGENTS.md §5: “never write into Chrome's live extension/AppData while Chrome is open”. Không tự kill Chrome hay thay executable đang chạy. Sau đó cần quyền Computer Use thực sự có hiệu lực hoặc thao tác native thủ công có snapshot để xác minh:

1. PID/exe/hash/stamp thực và picker Gemini model/High trước Send; không dùng metadata cũ có bất nhất làm bằng chứng picker. GPT worker vẫn gpt-6-2/xhigh, không spawn lại để thử guard metadata.
2. Native Stop/reload recovery khi có đúng lượt được chứng minh; không mở lại/sửa lượt đã stalled để dựng PASS. Nếu không có trạng thái đó, ghi INCONCLUSIVE riêng và chỉ tạo kịch bản mới trong ngân sách đã thống nhất.
3. Một lượt no-tool tối đa 1 Send để kiểm tra canonical input có source extension/native turnId, lưu bytes/hash, Quit/reopen đúng R9 final rồi F5: không sửa shard, không duplicate lịch sử hoặc Send/tool lặp. Dừng nếu Send/model chưa rõ; không retry hay đổi tài khoản.

Mid-turn remount tự nhiên chưa quan sát được vẫn INCONCLUSIVE; không nâng unit test thành native PASS. Chưa ký toàn bộ G0–G1 hoặc mở G2.
