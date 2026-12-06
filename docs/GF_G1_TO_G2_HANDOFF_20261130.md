# Bàn giao G0–G1 (Candidate R4) sang G2 cho GPT / Codex — 30/11/2026

> **Trạng thái hiện hành: G0–G1 đã chốt trên R10 theo [biên bản chốt](GF_G0_G1_CLOSEOUT_20261130.md), G2 chưa triển khai.** Giữ các giới hạn native đã nêu trong biên bản; không tự bắt đầu G2 từ prompt R4 bên dưới. Phần R4–R9 còn lại là lịch sử.

> **Tiếp nối R9 final:** [hồ sơ R9](GF_G0_G1_R9_RECONCILIATION_20261130.md) thay trạng thái hiện hành. Đã qua kiểm tra tự động/package/RAM/p95, còn native Stop/reload/cold replay do Computer Use từ chối quyền GF. Chưa ký toàn bộ G0–G1 hoặc mở G2; phần R4 và prompt triển khai G2 dưới đây chỉ là lịch sử.

> **CẬP NHẬT SAU REVIEW: CHƯA KÝ G0–G1, CHƯA TRIỂN KHAI G2.** Native R4 phát hiện F5 tạo turn ảo và lỗi phục hồi extension; probe CoS phát hiện rebind qua route. R5 đã sửa source và qua kiểm tra tự động/đối chứng, còn native gate. Xem [đối chiếu R5 hiện hành](GF_G0_G1_R5_RECONCILIATION_20261130.md). Phần R4 bên dưới là hồ sơ lịch sử; không dùng đề xuất bỏ qua live smoke hoặc bắt đầu G2 ở cuối tài liệu làm quyết định nghiệm thu.

> Tài liệu này tổng hợp đầy đủ trạng thái đã xác minh của **G0–G1** sau bản vá **Candidate R4** để khi GPT/Codex có lại usage limit (hoặc bất kỳ phiên làm việc kế tiếp nào) có thể kiểm tra nhanh bằng hash/checkpoint và chuyển sang **G2** (`docs/GF_OPTIMIZATION_PLAN_20261130.md` §8) mà không trùng việc, không bỏ sót bằng chứng và không nới hàng rào bảo mật.

**Trạng thái hiện tại:**
- **Toàn bộ 3 điều kiện closure của R3** (đối chứng RAM lạnh Electron + toàn cây tiến trình v2 + độ trễ p95 300 gọi `read`, bằng chứng picker Prime & GPT worker trước Send, từ chối `PROJECT_LOCK_ACTIVE` trên approved global root) đều **ĐẠT (PASS)**.
- **Lỗi tồn dư `seq 106` phát hiện khi kiểm toán shard native R3** (Gemini Angular remount `<user-query>` giữa lượt làm rớt `mcpResult: true` và tạo shard bản sao không phân loại) đã được vá gọn trong **Candidate R4**, kiểm chứng qua **2.677 test đạt / 10 tệp** (gồm 2 ca mới tái hiện chính xác `seq 105 → seq 106` + ca phản chứng anti-spoofing), `tsc --noEmit`, `electron-vite build`, đóng gói R4 và `smoke-packaged-runtime.mjs`.
- **`app.asar` của R4 trùng khớp từng byte với R3 (`delta = 0 byte`)** vì R4 chỉ sửa `extension/content.js`, `extension/build-stamp.txt` và `test/gemini-content.test.ts`.
- **G2 CHƯA triển khai (`g2Started: false`).** Bản cài production `%LOCALAPPDATA%\Programs\GemForge` và bản R3 đang chạy (`PID 9880`) chưa bị cài đè hay kill.

---

## 1. Chuỗi Git Checkpoint (không phá hủy working tree)

Không dùng `git reset`, `git stash push` hay commit gộp các thay đổi sẵn có của người dùng. Mọi mốc đều lưu bằng `git stash create` + ref riêng:

| Mốc | Git Ref / Commit | SHA | Ý nghĩa |
|---|---|---|---|
| Base HEAD | `HEAD` | `2e99b69adade5065f0aba28ffd3598010f887c08` | Commit gốc trên repo trước đợt G0–G1 |
| Mốc G0 | `refs/codex-checkpoints/gf-g0-g1-20261130` | `e53aec7b07013205a3f1e6bd22d12011a290e1df` | Snapshot trước bản sửa G1 |
| Mốc trước R3 | `refs/codex-checkpoints/gf-g0-g1-reconciliation-20261130` | `9d1ac32f32d4d3778294380bfb1a9e1c3855865e` | Snapshot trước 3 bản sửa review F1–F3 + opening custody |
| Mốc R3 trước R4 | `refs/antigravity-checkpoints/gf-g0-g1-r3-before-r4-20261130` | `29a51cf4824b92586ea4da2d5c19fc7a949101eb` | Snapshot nguyên trạng R3 đã chạy Closure & benchmark |
| Mốc R4 sẵn sàng bàn giao | `refs/antigravity-checkpoints/gf-g0-g1-r4-ready-20261130` | `e6ac33f740085bbd577ab7eafc9daacb7f304615` | Snapshot R4 đã pass test, build, package & smoke |

Lệnh xem chính xác toàn bộ diff R3 → R4 (chỉ 2 tệp code/test + 1 tệp stamp):
```powershell
git diff --stat refs/antigravity-checkpoints/gf-g0-g1-r3-before-r4-20261130 -- extension/ test/
git diff refs/antigravity-checkpoints/gf-g0-g1-r3-before-r4-20261130 -- extension/content.js
```

---

## 2. Nhận diện nhị phân & Footprint (Baseline vs R3 vs R4)

| Thành phần | Baseline cài sẵn | Candidate R3 | Candidate R4 | Ngưỡng hợp đồng |
|---|---|---|---|---|
| Executable | `%LOCALAPPDATA%\Programs\GemForge\GemForge.exe` | `...\Temp\gf-g1-final-A03z4f\candidate-r3\win-unpacked\GemForge.exe` | `...\Temp\gf-g1-final-A03z4f\candidate-r4\win-unpacked\GemForge.exe` | — |
| `app.asar` SHA-256 | `9ceb7bde...38be46b` | `fdb67e7c...bde3a64d` | `fdb67e7c...bde3a64d` (**0 B delta vs R3**) | — |
| `app.asar` bytes | `79.087.038` | `79.091.262` | `79.091.262` | — |
| Extension stamp | `aeb64bd6ed3e` | `1760ae169e7a` | **`e91b5418a21a`** (khớp cả workspace & packaged `resources/extension`) | — |
| Main bundle | `4.083.494 B` | `4.089.608 B` (`+6.114 B`) | `4.089.608 B` (`+6.114 B` vs G0; `0 B` vs R3) | `≤ +65.536 B` (**PASS**) |
| Preload bundle | `40.712 B` | `40.712 B` (`0 B`) | `40.712 B` (`0 B`) | **PASS** |
| Renderer bundle | `19.753.038 B` | `19.751.148 B` (`−1.890 B`) | `19.751.148 B` (`−1.890 B` vs G0; `0 B` vs R3) | `≤ +32.768 B` (**PASS**) |
| Dependency / service mới | `0 / 0` | `0 / 0` | `0 / 0` | `0 / 0` (**PASS**) |
| Metadata 96 tool docs | — | `16.128 B` | `16.128 B` (không đổi) | `≤ 32.768 B` (**PASS**) |

Nguồn manifest R4: [r4-manifest.json](../outputs/gf-g0-g1-20261130/r4/r4-manifest.json).

---

## 3. Tóm tắt bằng chứng G0–G1 đã hoàn tất (tách rõ R3/Closure vs R4)

### A. Đã xác minh trực tiếp trên Candidate R3 & lượt Closure (`app.asar` trùng byte với R4)
- **Benchmark Electron PIDs + 300 gọi MCP `read`/biến thể** ([measurement-result.json](../outputs/gf-g0-g1-20261130/closure/measurement-result.json)):
  - RAM lạnh trung vị: `−10,12 MiB`; max cặp `+9,36 MiB ≤ 20 MiB` (`6/6` cặp **PASS**).
  - Độ trễ p95: baseline `37,42 ms` vs R3 `38,50 ms` (ngưỡng `141,16 ms`) (**PASS**).
  - Chất lượng payload: `300/300` mỗi biến thể khớp 1 SHA-256 `66c68fd6...` (**PASS**).
- **Benchmark toàn cây tiến trình v2** (`4 GemForge.exe + powershell.exe + conhost.exe`, kiểm tra `CreationDate ≥ root`, `0` tiến trình lạ — [measurement-full-tree-v2-result.json](../outputs/gf-g0-g1-20261130/closure/measurement-full-tree-v2-result.json)):
  - RAM lạnh trung vị: baseline `674,38 MiB` vs R3 `664,56 MiB` (**`−9,818 MiB`**); `6/6` cặp **PASS** (max `+13,289 MiB ≤ 20 MiB`).
  - Bộ mẫu lỗi `tree-01..12` (dính `OneDrive.Sync.Service.exe` PID `1880` do thiếu `CreationDate`) được giữ nguyên làm lịch sử, không chấm điểm.
- **Native Prime & GPT Worker trước Send + `PROJECT_LOCK_ACTIVE`** ([closure-summary.json](../outputs/gf-g0-g1-20261130/closure/closure-summary.json)):
  - Prime picker trước enqueue: `Neon Cao` ([prime-picker-before-send.json](../outputs/gf-g0-g1-20261130/closure/prime-picker-before-send.json)); lần thử 1 (`e4b7617e`) fail-closed trước Send (`thinking_menu_reopen_failed`, `authorized: false`, `delivered: false`), không tự hạ model.
  - Worker picker trước chèn (`+204 ms`) & trước gửi (`+425 ms`): `gpt-6-2/xhigh → gpt-6-2-thinking/xhigh` (`confirmed`, `87 ms`, command `5625232eaf1b1452` — [native-before-send-trace.json](../outputs/gf-g0-g1-20261130/closure/native-before-send-trace.json)).
  - Binding `projectId: e088653f...` trước tool đầu, đọc `/selected/README.txt` (`GF_NATIVE_G1_OK_v1`, `21 ms`), từ chối `/project/gemforge/outputs/gf-g0-g1-20261130/native-fixtures/sibling/blocked.txt` (approved global root, không dùng `..`) với đúng `PROJECT_LOCK_ACTIVE` (`14 ms`), `worker-2` `agents.message` + `agents.finish` `ok`, `4/4` Prime Send thực tế ([native-result.json](../outputs/gf-g0-g1-20261130/closure/native-result.json)).
- **Overflow pointer bền vững sau restart khác PID (`24388 → 2460`)** (kế thừa R1, xác minh đĩa ở R3): UUID `48530d94-ec5b-415e-8645-8fb63519c8f9`, `sha256: 29357a29...`, `read_session_document(offset=22730)` trả `END_GF_G1`, `nextOffset: null`.

### B. Đã xác minh trực tiếp trên Candidate R4 (vá `seq 106`)
- **Nguyên nhân gốc đã sửa** trong [extension/content.js](../extension/content.js):
  1. Tách helper dùng chung `rebindGeminiRemountedUser()` gọi ở cả `reportMessages()` lẫn `refreshFiber()` (trước `askFiber()`), kết hợp re-bind `openedGeminiUserSnapshot` và `reproveGeminiResultUserRemount()`.
  2. `reproveGeminiResultUserRemount()` và `armGeminiMcpAfterAcceptedResultSend()` giữ nguyên `data-clf-gemini-message-id` gốc của dòng `result-send` đã nhận receipt thay vì trôi sang ID tổng hợp mới (`-32`).
  3. `reportMessages()` bỏ qua bản DOM echo bị gộp xuống dòng (`1001 → 999` ký tự) của đúng `resultReceipt` đã phát `mcpResult: true`, trong khi vẫn chạy `authoredNow()` để mở `turn_start` bình thường.
  4. `refreshFiber()` bỏ qua phát `user_message` từ DOM shim trên Gemini (vốn không có metadata Fiber như `createTime`/`attachments`/`parentId`), giữ `reportMessages()` + `dispatchGeminiMcp` là chủ sở hữu duy nhất của `user_message` Gemini. Không chạm hành vi ChatGPT, không nới `isInternalMcpResultMessage()` hay `bridge.ts:3144`.
- **Kiểm chứng R4:**
  - `tsc --noEmit`: exit `0` ([typecheck-r4-final.log](../outputs/gf-g0-g1-20261130/r4/typecheck-r4-final.log))
  - `electron-vite build`: exit `0` ([build-r4.log](../outputs/gf-g0-g1-20261130/r4/build-r4.log))
  - `test/gemini-content.test.ts`: **124/124 đạt** ([r4-gemini-content-final.log](../outputs/gf-g0-g1-20261130/r4/r4-gemini-content-final.log)), gồm 2 ca mới tái hiện `seq 105 → seq 106` và ca phản chứng literal user `cos-mcp-result`.
  - 9 tệp hồi quy liên quan (`extension`, `content-script`, `bridge`, `user-prompt`, `session-prompt`, `markdown-export`, `gemini-local-handoff`, `gf-g1-tool-documents`, `gf-g1-archive-concurrency`): **2.553 đạt, 1 skip child-fixture hợp lệ, 0 lỗi** ([r4-regression.log](../outputs/gf-g0-g1-20261130/r4/r4-regression.log); lần chạy đầu có 1 lỗi mock thiếu `status: 200` trong ca test mới, đã sửa và chạy lại đạt `124/124` ở log trên).
  - Đóng gói & runtime smoke R4: exit `0` ([package-r4.log](../outputs/gf-g0-g1-20261130/r4/package-r4.log), [smoke-r4.log](../outputs/gf-g0-g1-20261130/r4/smoke-r4.log)).

### C. Minh bạch phạm vi chưa chạy / chưa đo
- **Live browser smoke trên R4 (`stamp e91b5418a21a`):** chưa chạy lượt native trên Chrome thật vì giữ nguyên R3 đang chạy (`PID 9880`, stamp `1760ae169e7a`) và không đóng Chrome/cài đè production. Nếu muốn xác minh trực tiếp trên R4 trước khi mở G2, chỉ cần 1 lượt đọc ngắn (tối đa 2–3 Send) sau khi người dùng tự thoát R3/Chrome GF và mở `candidate-r4\win-unpacked\GemForge.exe` (xác nhận extension kết nối đúng stamp `e91b5418a21a`).
- **`providerQuotaSaving: null`, `providerP95: null`:** chưa đo phía nhà cung cấp, không suy từ benchmark cục bộ.

---

## 4. Phạm vi & điều kiện vào G2 (từ `docs/GF_OPTIMIZATION_PLAN_20261130.md` §8)

Khi chốt ký duyệt R4 và mở **G2 — Truy xuất output theo cơ chế Context Mode trong GF**:
1. **Nguồn dữ liệu duy nhất:** tận dụng `asset store` + `sessions/<id>/tool-documents/<uuid>.json` của G1 làm kho gốc đã qua redaction. Chỉ mục tìm kiếm (index) là **dữ liệu dẫn xuất, có thể xây lại**, tuyệt đối không tạo kho phiên hay ledger thực thi thứ hai.
2. **Không thêm lượt model để tóm tắt:** dùng chọn lọc theo loại dữ liệu (JSON theo trường/phần tử, log giữ lỗi/exit code/vùng lỗi, code theo khối/symbol, test output giữ assertion & vị trí fail; khi chưa rõ câu hỏi thì trả outline + đường đọc tiếp).
3. **Ngân sách mềm đề xuất:** ~`6 KiB` UTF-8 cho output thường (không thay hard limit truyền hiện có, không cắt yêu cầu người dùng, patch hoặc lỗi quan trọng).
4. **Hàng rào bảo mật bất biến:** mọi truy vấn index/retrieval phải gắn `sessionId` + `projectId` + quyền hiện tại (thu hồi quyền phải chặn ngay kể cả khi index vẫn còn); không lọt dữ liệu chéo session/project; giữ nguyên Unicode tiếng Việt, emoji, CRLF, chuỗi giống marker và toàn vẹn SHA-256.
5. **Benchmark trước khi thêm SQLite FTS:** tận dụng cơ chế tìm kiếm sẵn có trong GF trước; chỉ cân nhắc SQLite FTS nếu benchmark đối chứng chứng minh có lợi rõ ràng và xác nhận hoạt động trong `smoke-packaged-runtime.mjs`.
6. **Quay lui an toàn:** có công tắc tắt output gọn về đường đọc hiện tại; lỗi index báo rõ và fallback về đọc trực tiếp khi còn quyền.

---

## 5. Prompt bàn giao sẵn cho GPT / Codex khi có lại usage

Bạn có thể dán nguyên khối dưới đây vào GPT/Codex:

```text
Bạn tiếp quản dự án GemForge (E:\Project\gemforge) từ mốc bàn giao R4 sau khi G0–G1 Closure đã hoàn tất.
Shell: PowerShell 5.1, KHÔNG dùng && hoặc ||. Không chạm CoS, không đọc/in secrets.bin, cookies, browser proof hay control-api/token. Không git reset / stash push / commit gộp working tree sẵn có.

ĐỌC TRƯỚC (theo thứ tự):
1. AGENTS.md
2. docs/GF_G1_TO_G2_HANDOFF_20261130.md
3. outputs/gf-g0-g1-20261130/r4/r4-manifest.json
4. outputs/gf-g0-g1-20261130/closure/closure-summary.json
5. docs/GF_OPTIMIZATION_PLAN_20261130.md (mục 8: G2 Truy xuất output theo cơ chế Context Mode)

XÁC MINH NHANH TRƯỚC KHI LÀM G2:
1. Kiểm tra diff R3 -> R4:
   git diff --stat refs/antigravity-checkpoints/gf-g0-g1-r3-before-r4-20261130 -- extension/ test/
   (kỳ vọng chỉ gồm extension/content.js, extension/build-stamp.txt [stamp e91b5418a21a], test/gemini-content.test.ts; app.asar R4 trùng SHA-256 fdb67e7c... với R3).
2. Xác nhận review độc lập bản vá R4 trong extension/content.js (bảo toàn mcpResult:true qua Angular <user-query> remount, không nới heuristic text hay ảnh hưởng ChatGPT).
3. Hỏi/xác nhận với người dùng xem có cần chạy 1 lượt live smoke ngắn trên candidate-r4 (stamp e91b5418a21a) trước hay chốt ký duyệt G0–G1 ngay để bắt đầu thiết kế & triển khai G2.

KHI ĐƯỢC PHÉP BẮT ĐẦU G2:
- Tạo checkpoint ref mới trước khi sửa code G2 (git stash create + git update-ref).
- Chỉ triển khai G2 (Context Mode retrieval trên asset store + tool-documents hiện có, không thêm model tóm tắt, không thêm DB/service khi chưa đối chứng, giữ nguyên mọi rào chắn Project Lock/session/receipt/UTF-8/CRLF/SHA-256 và công tắc quay lui).
- Trình bày kế hoạch kỹ thuật ngắn gọn (file tác động, hợp đồng retrieval, benchmark đối chứng byte/độ trễ/RAM, kiểm tra hồi quy & negative security tests) trước khi sửa code lớn.
```
