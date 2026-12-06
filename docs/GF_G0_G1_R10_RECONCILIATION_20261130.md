# GF G0–G1 — R10 nâng revision recorder và đối chiếu native R9, 30/11/2026

> **Cập nhật sau native R10: đã nghiệm thu G0–G1 theo scope/gate trong [biên bản chốt](GF_G0_G1_CLOSEOUT_20261130.md).** Process/hash/stamp đúng; người dùng xác nhận recorder v23, GF rảnh và Send dùng được; idle F5 không đổi 51 shard/43 events. Đã kiểm tra lại 96 output trên source hiện tại. Giới hạn assistant cũ/native cancellation chưa quan sát vẫn được giữ. G2 chưa triển khai. Phần dưới là snapshot trước native.

**Native R9 held-turn Stop đã hoạt động sau khi người dùng Reload riêng extension GF. R10 qua kiểm tra tự động/package; chờ xác minh recorder v23 và idle F5 trên Chrome thật. Chưa ký toàn bộ G0–G1, chưa mở G2.**

## Bằng chứng native và giới hạn kết luận

Các Stop R9 trước Reload đã timeout; giữ nguyên REPORT/evidence thất bại tại r9-native-final. Sau explicit Reload lúc 18:56:38 (UTC+7), Stop lúc 18:57:57.679 tạo turn_end outcome stopped seq 146 lúc 18:57:58.176, đúng turn g-1xyoqow1bl2cdg-0-1; activeTurnId null. Người dùng xác nhận GF rảnh, Send dùng được. Không quan sát ACK receipt riêng: command được retire sau khi target đã kết thúc.

Canonical user giữ nguyên byte-for-byte SHA-256 2711cb35f477c0112f01fd10a26eabe9626faba8edea5c947c19c497aefbc275, source extension, native turnId và seq/origin/contentSeq 134/133/134; 49 shard lịch sử không revise. Không thêm Send/worker trong followup. Model gemini-flagship/high. GPT 6.2/xhigh và CoS không thay đổi.

Reload thay cả trạng thái worker lẫn content world: chưa chứng minh riêng cache mã cũ là nguyên nhân duy nhất. DOM người dùng gửi được replay: bộ đọc hiện hành loại đúng h5 trợ năng, trả 311 ký tự và digest khớp. Copy corpus vào temp store cũng restore đúng local turn/question/digest. Không thêm bộ strip label hoặc nới kiểm tra question để che lỗi.

Assistant local của lượt bị ngắt vẫn 2.420 ký tự, final:false; Chrome có 3.478 ký tự và GF_R9_OK. Không hồi tố gán full final từ nội dung chưa thu được, không mô tả Stop recovery là full assistant recovery. Native click hủy một provider response còn chạy chưa được quan sát; followup chứng minh Stop giải phóng đúng local held turn khi provider đã idle.

## Bản sửa R10

Tìm được lỗ hổng deployment có test FAIL trước sửa: producer RECORDER_VERSION và consumer PAGE_RECORDER_VERSION đều còn 22 qua các bản sửa Gemini. Worker coi recorder v22 là hiện hành; content reinjection giữ incumbent v22 có cùng legacy patch marker. Bản sửa đồng bộ hai đầu lên **23**. Cơ chế maintenance/cleanup/handshake hiện có thay recorder cũ, giữ v23 khỏe, không khởi động lại công việc. Bridge protocol 15 và MAIN Fiber protocol 22 giữ nguyên.

Không thêm watcher/timer/service/dependency, không đổi digest/lease/permission hay model. Chỉ sửa runtime extension/background.js và extension/content.js; cập nhật fixture current revision và thêm ca legacy-v22/current-v23, a11y/late Stop. Không ghi extension/AppData đang chạy bằng tool.

## Kiểm chứng và gói

- Before-fix FAIL: recorder-version-before.log và worker-recorder-before.log.
- After-fix: focused-after.log; kết quả mới nhất theo từng file **3275/3275, 8 file, 0 lỗi còn mở/skip**. Full run đầu regression.log có 7 file đạt và 1 lỗi fixture trong content-script: phép replace literal revision 22 không còn giả lập recorder cũ sau bump 23. Đã sửa fixture dùng regex tạo v13 và assert nguồn thật sự đổi, giữ nguyên các assertion; toàn bộ 1.089 test content-script chạy lại đạt ở content-script-final.log. Không gọi đây là một invocation 8 file cùng xanh và không xóa log lỗi.
- Typecheck, build, package, packaged-smoke đều exit 0; MCP/sharp/PTY/tree-sitter đạt. Không gọi đây là toàn bộ test repository.
- Candidate: C:\Users\Trieu\AppData\Local\Temp\gf-g1-final-A03z4f\candidate-r10\win-unpacked\GemForge.exe.
- ASAR: **2273340a9d5efe2c78d4d9c18eca940ae452d52284fc45db47b638b53ca0f0cb**, 79099922 byte; byte-identical R9 final: **true**.
- Extension: **156f3e6a5a78**, recorder **23**; source/resources/bundles đã đối chiếu.
- Checkpoint ready: **0f8463cf0ccd53cf4233f8b938bfa4d970f81a75**. Giữ working tree/checkpoint sẵn có, không reset/stash-push/commit gộp.

ASAR và workload benchmark browserless giống từng byte nên dùng đối chứng R9 final (12 launches, 300 read/biến thể; delta median -1,881 MiB, max pair +8,418 MiB, p95 43,8622 → 39,2932 ms). Không chạy lại phép đo đó hoặc gọi nó là phép đo RAM Chrome mới. Không có số phần trăm tiết kiệm quota provider.

## Gate còn chờ trước quyết định G0–G1

Người dùng Quit GF và Chrome riêng GF trước khi đổi candidate; giữ CoS. AGENTS.md §5: “never write into Chrome's live extension/AppData while Chrome is open”. Không tự kill Chrome. Trên R10 xác minh process/ASAR, extension build và popup recorder v23 ở đúng Gemini profile; F5 khi idle với **0 Send**: không mới/revise shard, không turn ảo. Nếu content vẫn v22 dù worker mới, Reload riêng extension GF rồi kiểm tra lại; ghi rõ cần thao tác đó, không gọi tự nâng cấp thành công nếu chưa quan sát.

Các tiêu chí G1 còn lại tham chiếu hồ sơ G0–G1 trước; không chạy lại GPT worker chỉ để thử revision. Giữ các giới hạn native đã nêu khi quyết định nghiệm thu, không tự nâng INCONCLUSIVE thành PASS.

[evidence.json](../outputs/gf-g0-g1-20261130/r10-reconciliation/evidence.json) · [manifest](../outputs/gf-g0-g1-20261130/r10-reconciliation/r10-manifest.json) · [followup native R9](../outputs/gf-g0-g1-20261130/r10-reconciliation/native-r9-reload-followup.json)
