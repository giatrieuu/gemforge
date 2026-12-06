# Prompt bàn giao GF — gửi thủ công

Người dùng tự gửi các prompt này. Không tự dispatch qua Antigravity/CoS, không chạy `cos-delegate.mjs`. G2 chưa được mở.

## 1. Antigravity — chốt native gate G0–G1

Gửi cho Gemini Neon hoặc Claude Opus đang có công cụ phù hợp. Chỉ dùng Carbon nếu nhiệm vụ thật sự cần; không tự đổi model GF.

```text
Bạn tiếp quản nghiệm thu native G0–G1 của GemForge, KHÔNG triển khai G2 và KHÔNG tự giao việc cho agent khác. Workspace E:\Project\gemforge, PowerShell 5.1, không dùng && hoặc ||.

Đọc AGENTS.md, docs/GF_G0_G1_EVIDENCE_20261130.md và outputs/gf-g0-g1-20261130/native-acceptance-contract.json. Người dùng yêu cầu gửi việc thủ công; không chạy cos-delegate.mjs. Không sửa nguồn/cài đặt/dữ liệu CoS; không đọc secrets.bin, cookies, browser proof hay control-api/token.

Source đã đạt 2.685 test trong 17 tệp, 2 skip có giải thích; typecheck/build/packaged smoke đạt. Không chạy lại toàn bộ bộ test nếu source chưa đổi. Candidate:
E:\Project\gemforge\outputs\gf-g0-g1-20261130\candidate\win-unpacked\GemForge.exe
ASAR SHA256 f223b057fa2a4930692acf9bf51a5fa48a244ad5e83956c6ef3a1b931b1acb75; extension stamp f685fdc5480e.

Candidate đã được người dùng mở đúng: CIM process path và URL renderer trỏ candidate, stamp materialized đúng f685fdc5480e. Công cụ GUI của phiên trước chặn input “user input was detected in this window”; chưa gửi prompt native thử. Không tính startup hoặc packaged smoke là native gate PASS.

Việc còn lại: dùng công cụ được phép hoặc hướng dẫn người dùng thao tác để kiểm tra candidate thật. Giữ Gemini Flagship/4 Neon High đang chọn, Project Lock bật; GPT worker gpt-6-2/xhigh (tên native có thể là GPT 6.2 Sol), không thay model nếu unavailable. Pro 1/Profile 8 là lựa chọn đã quan sát, không đổi account để né lỗi.

Dùng fixture outputs/gf-g0-g1-20261130/native-fixtures/selected (không Git) và sibling. Tạo project thử qua luồng app, không nới quyền hoặc tắt Project Lock. Một task Prime chỉ đọc README.txt, rồi đúng một GPT worker đọc cùng README và kiểm tra từ chối ngoài project; không sửa file, không exec tùy ý, không bật Goal/Loop. Thu exact request/run/session/project binding và native model/picker/receipt proof. Sau đó thử một output dài bằng large-output.txt và pointer đọc lại sau restart GF nếu còn ngân sách. 96 output/hash/cross-session và 4 race cleanup đã có regression riêng; không tạo 96 native lượt để lặp lại.

Trần: 8 Prime native Send kể cả tool results, 1 GPT worker task, 0 Gemini worker, 20 phút. Send chưa rõ: dừng, không phát lại. Khi nhà cung cấp báo quota: lưu trạng thái và dừng, không tự đổi model/account. Không kill Chrome/CoS, không ghi extension đang được Chrome dùng. Không tự vượt sign-in, security prompt hoặc công cụ chặn thao tác.

Chỉ ghi evidence vào outputs/gf-g0-g1-20261130/native-final/ và cập nhật báo cáo nghiệm thu. Source giữ nguyên; nếu gặp lỗi thật, báo reproduction và patch đề xuất trước. PASS/FAIL/PENDING từng tiêu chí; chưa đo thì ghi chưa đo. Không suy quota đã tiết kiệm từ byte/prompt nhỏ hơn. Không đánh dấu G1 hoàn tất nếu thiếu native proof; không sang G2. Trả báo cáo ngắn, đường dẫn evidence, số lượt thật và việc còn thiếu.
```

## 2. CoS — GPT 6.2 Sol xhigh review độc lập, không sửa code

Đây là prompt người dùng tự gửi vào CoS. Việc dùng worker không cho phép sửa hay đọc dữ liệu riêng của CoS.

```text
Review độc lập G0–G1 GemForge bằng GPT 6.2 Sol xhigh, chỉ đọc. Không sửa code/config, không tự spawn thêm worker, không chạy cos-delegate.mjs. Không mở G2, không đụng nguồn/cài đặt/profile/dữ liệu riêng CoS, không đọc secrets/cookie/control token.

Trong CoS Core, repo là /project/gemforge; terminal thật chạy tại E:\Project\gemforge bằng PowerShell 5.1. Đọc /project/gemforge/AGENTS.md, GEMFORGE_ROADMAP.md, docs/GF_G0_G1_EVIDENCE_20261130.md và source-final.json trong outputs/gf-g0-g1-20261130. So sánh với ref refs/codex-checkpoints/gf-g0-g1-20261130; không quy các thay đổi cũ của người dùng là patch G1.

Review có mục tiêu: receipt-origin qua content/bridge/recorder/store; câu hỏi recovery phải là người dùng, native turn anchor vẫn đúng; project binding worker trước tool đầu với exact request/session/run/Prime duy nhất; archive/cleanup không đảo thứ tự khóa, admission cuối sau mọi await; UUID/hash/session membership và restart; parser không cắt marker literal, collapse không được suy thành nguồn tin cậy. UI dùng authoredText; knownSource chưa có native caller proof, phải giữ giới hạn này.

Bộ cuối đã đạt 2.685 test/17 tệp, typecheck/build/packaged smoke. Chỉ chạy test mới nếu có giả thuyết lỗi cụ thể. Test quan trọng: gf-g1-archive-concurrency, gf-g1-tool-documents, gemini-local-handoff, user-prompt và bốn ca “G1 worker project binding” trong agents.test.ts. Không đọc/dump toàn repo hay cả log dài; lấy đúng đoạn cần thiết.

Trả tối đa 5 phát hiện thực, kèm path/line, trigger, ảnh hưởng và reproduction. Phân biệt lỗi source, lỗi fixture, baseline đã có và native chưa kiểm chứng. Nếu không thấy blocker mới, nói rõ phạm vi đã rà; không tuyên bố native PASS chỉ vì unit xanh. Không sửa, không commit, không tự bắt đầu G2. Khi quota được báo hết, lưu báo cáo đang có và dừng.
```

## Điều kiện cho tác vụ tiếp theo

Chỉ giao triển khai G2 sau khi người dùng đã xem bằng chứng native G1 và cho phép. Khi đó chia theo file có một người ghi, dùng asset store hiện có, chưa thêm QuickJS/CodeGraph/database/service trước khi đo lợi ích. Prompt G2 phải chỉ rõ ngân sách output, test chất lượng và rollback; không dùng quota cạn làm lý do hạ model/High hoặc bỏ kiểm chứng.
