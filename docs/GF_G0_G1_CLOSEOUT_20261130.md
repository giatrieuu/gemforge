# Chốt G0–G1 — GemForge R10, 30/11/2026

**Quyết định: nghiệm thu G0–G1 trong phạm vi tối ưu và các gate dưới đây. G2 CHƯA triển khai.** Đây không phải nghiệm thu toàn bộ roadmap sản phẩm hoặc cam kết mọi tình huống trình duyệt đã được quan sát.

## Bản được nghiệm thu

- Exe: C:\Users\Trieu\AppData\Local\Temp\gf-g1-final-A03z4f\candidate-r10\win-unpacked\GemForge.exe; main PID 7984, startup 19:13:37 (UTC+7).
- ASAR: **2273340a9d5efe2c78d4d9c18eca940ae452d52284fc45db47b638b53ca0f0cb**, 79099922 byte; giống từng byte ASAR đã đo R9 final.
- Extension **156f3e6a5a78**, recorder **v23**, checkpoint **0f8463cf0ccd53cf4233f8b938bfa4d970f81a75**.
- Log 19:13:40 xác nhận companion cũ e2081ffd9961 được cập nhật, reload rồi kết nối bằng 156f3e6a5a78. Người dùng kiểm tra trực tiếp popup v23; ảnh đính kèm xác nhận GF Stopped/rảnh, Send dùng được, Gemini Flagship (4 Neon) · High / Chrome Neon Cao. Không mô tả ảnh là bằng chứng trực tiếp popup v23.
- Hash toàn bộ 36 file trong manifest khớp source; resources/materialized extension cũng khớp. Không có source drift so với checkpoint ready. Giữ nguyên working tree sẵn có, chưa commit gộp hay cài đè production.

## Gate và nguồn bằng chứng

| Gate | Kết luận và phạm vi |
|---|---|
| G0: nhận diện, baseline và ngân sách | Đạt. Manifest/hash/process/stamp đã xác minh; hợp đồng workload/ngưỡng giữ nguyên từ G0. Không cộng shard thành Send hay suy provider quota từ token ước lượng. |
| G1: provenance và literal | Đạt bằng kiểm tra đã lưu và hồi quy. Bộ 49/49 là nhận dạng hình dạng tool; không hồi tố gán receipt-proven cho 49 dòng cũ. Native collapse/remount đã được đối chiếu ở R4–R7; các lỗi được sửa/giữ log, không xóa dữ liệu cũ. |
| Worker binding/Project Lock | Đạt bằng native Closure: GPT gpt-6-2-thinking/xhigh được xác nhận trước Send; parent/project có trước tool đầu; đọc đúng README và từ chối approved sibling bằng PROJECT_LOCK_ACTIVE. Không spawn lại worker trên R10. |
| 96 output bền vững | Chạy lại source hiện tại: child PID 9128, 96/96 hash, 96/96 cross-session refusal; traversal/tamper/corrupt/retired reference đều bị từ chối. Metadata 16.128 B dưới trần 32 KiB. |
| Sai session/role/stale grant/retry | Đạt trong các suite security/bridge/session đã chọn; không nới quyền để qua test. |
| Cold input/reload/Stop | User input giữ byte-for-byte qua restart. Native R9 sau explicit extension Reload có turn_end stopped đúng lượt; các timeout trước đó vẫn được giữ. R10 startup + idle F5 giữ nguyên 51 shard/43 events, 0 add/revise, activeTurnId null. |
| Revision triển khai | Test FAIL trước sửa chứng minh v22 cũ được giữ lại; R10 producer/consumer cùng v23, thay v22 và giữ đúng một v23 khỏe. Native v23 người dùng xác nhận, auto-update worker có log. |
| Footprint/p95/package | Đạt ngưỡng. Không thêm dependency/service. ASAR cùng hash nên dùng đo browserless R9 final: 12 launches/300 read mỗi biến thể, delta median RAM -1,881 MiB, max pair +8,418 MiB; p95 43,8622 → 39,2932 ms. Không gọi đây là phép đo RAM Chrome mới. |

Typecheck/build/packaged smoke exit 0. Bộ hồi quy mới nhất: 3.275 ca/8 file; full run đầu có 1 fixture lỗi rồi cả 1.089 test content-script được chạy lại đạt, 7 file còn lại đã đạt. Không gọi đó là một invocation 8 file cùng xanh. Đợt chốt này thêm 15 pass/1 child-fixture skip theo thiết kế trong 3 file; child process thực đã chạy 96 output. Không tuyên bố đã chạy toàn bộ repository suite.

## Giới hạn được ghi nhận, không đổi thành PASS giả

Assistant cũ bị ngắt vẫn là bản local 2.420 ký tự, trong khi provider đã có 3.478 ký tự. Gate cold replay xác nhận user input và dữ liệu đã thu được không bị ghi đè; **không xác nhận khôi phục toàn bộ assistant sau khi app offline**. Không sửa hồi tố lịch sử để làm đẹp kết quả.

Native Stop được xác minh cho local held turn khi provider đã idle; chưa trực tiếp quan sát native cancellation khi provider còn chạy. Ca Angular remount tự nhiên chính xác chưa quan sát vẫn INCONCLUSIVE; replay deterministic và các ca native F5/Send khác được báo riêng. Các giới hạn này được giữ nguyên trong evidence, không suy thành bảo đảm ngoài scope G0–G1.

Không phát sinh Send Gemini/GPT, worker task hoặc thao tác CoS trong native R10/đợt chốt. Model/High và GPT 6.2 xhigh không đổi. Chưa đo phần trăm quota provider tiết kiệm; providerQuotaSaving/providerP95 vẫn null. Chưa xây NSIS installer mới/cài production; chưa mở G2.

## Hồ sơ tra cứu

- [evidence.json](../outputs/gf-g0-g1-20261130/r10-native-final/evidence.json), [runtime](../outputs/gf-g0-g1-20261130/r10-native-final/runtime.json), [snapshot trước](../outputs/gf-g0-g1-20261130/r10-native-final/before-switch.json), [snapshot sau idle F5](../outputs/gf-g0-g1-20261130/r10-native-final/after-idle-f5.json), [test chốt G1](../outputs/gf-g0-g1-20261130/r10-native-final/g1-closeout-targeted.log).
- [R10 source/package/regression](../outputs/gf-g0-g1-20261130/r10-reconciliation/REPORT.md), [native Stop followup](../outputs/gf-g0-g1-20261130/r10-reconciliation/native-r9-reload-followup.json).
- [Closure worker/picker/project](../outputs/gf-g0-g1-20261130/closure/closure-summary.json), [native R7](../outputs/gf-g0-g1-20261130/r7-native-final/evidence.json), [đo đúng ASAR](../outputs/gf-g0-g1-20261130/r9-reconciliation/measurement-final/measurement-result.json).
- Ảnh người dùng: screenshots/gf-stopped-high-send-ready.png và screenshots/gemini-neon-high-idle.png.

Nếu phát sinh lỗi mới về quyền, duplicate execution hoặc toàn vẹn dữ liệu trong scope đã nghiệm thu, mở lại gate G1 với evidence mới. Việc chốt hôm nay không cấp quyền triển khai G2.
