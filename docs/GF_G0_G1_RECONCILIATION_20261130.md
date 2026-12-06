# GF G0–G1 — Đối chiếu review và nghiệm thu lại, 30/11/2026

> **Trạng thái mới nhất: G0–G1 còn native gate R5; G2 chưa triển khai.** Review/native R4 tìm thêm lỗi đã sửa source trong R5. [Hồ sơ R5](GF_G0_G1_R5_RECONCILIATION_20261130.md) thay thế kết luận “sẵn sàng chốt” ở đoạn lịch sử tiếp theo; giữ nguyên bằng chứng cũ để kiểm toán.

**Trạng thái: Cả 3 điều kiện closure của R3 (đối chứng RAM Electron & full process tree v2 + p95 cùng tải, picker Prime & GPT worker trước Send, từ chối `PROJECT_LOCK_ACTIVE` trên approved global root) đã ĐẠT; lỗi tồn dư `seq 106` đã được vá trong Candidate R4 (`stamp e91b5418a21a`, `app.asar` trùng byte với R3, `2.677` test đạt / 10 tệp, packaged smoke đạt). Sẵn sàng duyệt chốt G0–G1 và bàn giao sang G2 (chưa mở G2).** Xem mục "Bổ sung Closure", mục "Bản vá R4" bên dưới, [r4-manifest.json](../outputs/gf-g0-g1-20261130/r4/r4-manifest.json) và [hồ sơ bàn giao G2](GF_G1_TO_G2_HANDOFF_20261130.md). Đây là trạng thái hiện tại, không thay thế lịch sử các lần lỗi bên dưới.

## Phạm vi và nguồn bằng chứng

- Chỉ GemForge; không chạy `cos-delegate.mjs`, không thay CoS, model/effort, Project Lock, tier hoặc tài khoản dự phòng.
- Đọc [review CoS](../outputs/gf-g0-g1-20261130/review-cos-final/REPORT.md) và [native Antigravity](../outputs/gf-g0-g1-20261130/native-final/native-acceptance-summary.json); xác minh riêng session/asset trên đĩa. Báo cáo bên ngoài không được coi là kiểm thử do tôi đã tự chạy.
- Checkpoint tracked trước đối chiếu: `9d1ac32f32d4d3778294380bfb1a9e1c3855865e`, tạo bằng `git stash create`, giữ tại `refs/codex-checkpoints/gf-g0-g1-reconciliation-20261130`; không stash-push/reset, không gom working tree có sẵn vào commit.
- [Manifest R3](../outputs/gf-g0-g1-20261130/reconciliation/final-manifest.json) ghi hash source, fixture, ASAR và bundle. [Audit session](../outputs/gf-g0-g1-20261130/reconciliation/evidence-crosscheck.json) tách evidence cũ R1 khỏi lần mới.

## Phát hiện, sửa và kiểm chứng

| Mục | Kết luận | Thay đổi và kiểm chứng |
|---|---|---|
| F1: frame literal hợp lệ bị unwrap | Review đúng; lỗi baseline | `prependUserPrompt` nhận raw authored text và không tự unwrap. Renderer/title/local handoff chỉ dùng frame từ thông điệp có nguồn app. Giữ `ABC` và `END_LITERAL`. |
| F2: catalog-looking suffix bị cắt | Review đúng; ChatGPT là regression G1 | Bỏ regex xóa suffix trong shared parser và ChatGPT/Gemini DOM parser. Giữ toàn bộ phần literal cùng sentinel. Không đoán ranh giới bằng nội dung người dùng. |
| F3: UUID cũ sống lại khi ghi cùng hash | Review đúng | Cleanup retire UUID metadata trong cùng asset queue trước khi xóa bytes. Lỗi rename/unlink khôi phục reference và asset; không thêm ledger/watchdog. UUID cũ vẫn bị từ chối sau restart và rearchive cùng bytes. |
| Input Gemini bị profile GPT giữ opening custody | Tái hiện bằng HTTP thực | Trước sửa: ordinary profile nhận offer, Gemini profile hợp lệ không nhận. `/status` và `/input/claim` nay kiểm tra authenticated Gemini slot trước khi cấp custody hoặc trả input. Giữ kiểm tra Education hiện có. |

[Ba probe đối chiếu](../outputs/gf-g0-g1-20261130/reconciliation/review-confirmation.log) giữ input từ review, đổi assertion sang hành vi đúng: 3/3 đạt. Script review gốc và report gốc giữ nguyên. Probe F3 xác minh UUID mới đọc được, UUID cũ null; cờ `exactOriginalBytes:false` trong dòng log đó nói về **UUID cũ đã retire**, không phải bytes UUID mới bị hỏng.

[Routing repro trước sửa](../outputs/gf-g0-g1-20261130/reconciliation/routing-repro.log) thất bại đúng assertion `{ordinary:true, paired:false}`. Sau sửa [915 test bridge đạt](../outputs/gf-g0-g1-20261130/reconciliation/routing-regression-final.log), gồm profile không proof không claim được input. Fixture bridge chung được đặt provider ChatGPT rõ ràng; fixture thử ACK không proof vẫn giữ kiểm tra không mint Prime lease.

### Xử lý `WORKTREE_PROJECT_NOT_IN_BASE`

Fixture native R1 nằm trong `outputs/` bị Git ignore dưới repo cha GF. Vì vậy nó không phải project nằm ngoài Git; guard worktree từ chối là đúng. Không nới guard hay thêm fallback cho đường dẫn này.

Fixture mới nằm tại `C:\Users\Trieu\AppData\Local\Temp\gf-g1-final-A03z4f\fixtures\selected`, ngoài mọi repo Git; sibling nằm cạnh selected. [Hợp đồng fixture](../outputs/gf-g0-g1-20261130/reconciliation/fixture-and-budget.json) ghi SHA-256, Project Lock, model/effort và ngân sách trước lần thử. Ba file giữ nguyên hash.

## Validation source và package

| Nhóm | Kết quả thực |
|---|---|
| [Regression](../outputs/gf-g0-g1-20261130/reconciliation/regression.log) | 2.525 đạt, 1 child-fixture skip / 11 tệp trên R2; phần bridge được chạy lại trên R3 với 915 đạt |
| [Prompt/export](../outputs/gf-g0-g1-20261130/reconciliation/prompt-export.log) | 93 đạt / 4 tệp |
| [Presentation/title](../outputs/gf-g0-g1-20261130/reconciliation/presentation.log) | 27 đạt / 5 tệp, có overlap user-prompt với nhóm trên |
| [Typecheck R3](../outputs/gf-g0-g1-20261130/reconciliation/typecheck-r3.log), [build R3](../outputs/gf-g0-g1-20261130/reconciliation/build-r3.log) | Exit 0 |
| [Package R3](../outputs/gf-g0-g1-20261130/reconciliation/package-r3-retry.log), [runtime smoke R3](../outputs/gf-g0-g1-20261130/reconciliation/smoke-r3.log) | Exit 0; MCP, sharp, PTY, tree-sitter và petFocus có trong package thật |
| [Diff whitespace](../outputs/gf-g0-g1-20261130/reconciliation/final-manifest.json) | `git diff --check` exit 0 tại lần snapshot |

96 output: child process riêng đọc đúng 96/96 hash, từ chối 96/96 cross-session; traversal, sửa asset, metadata hỏng và UUID retired đều bị từ chối. Metadata tổng **16.128 byte**, dưới trần 32 KiB. Có thêm hai test lỗi I/O khi cleanup và các race publication/cleanup; không chỉ kiểm tra đường thành công.

Không cộng số test giữa các nhóm có overlap. Không tuyên bố đã chạy toàn bộ suite repo.

Các lần lỗi được giữ: routing repro; routing regression đầu có 914 đạt/1 lỗi fixture ACK sau khi siết claim (fixture đã sửa và chạy lại toàn file đạt); lệnh package R3 đầu sai cách truyền `-c.npmRebuild=false` khiến builder tìm file `.npmRebuild=false` (đã đổi sang argument `--config...` có quote). Không coi các lần lỗi này là pass.

### Candidate và footprint

R3: `C:\Users\Trieu\AppData\Local\Temp\gf-g1-final-A03z4f\candidate-r3\win-unpacked\GemForge.exe`.

- ASAR SHA-256: `fdb67e7c97c74a3afecca91f826a05d974754fa065bc7a4e4d301c2ebde3a64d`; 79.091.262 byte.
- Extension stamp `1760ae169e7a`, giống R2; R3 sửa main process, không có extension delta so với R2.
- So với output checkpoint G0 cùng dependency/config: main +6.114 byte; preload 0; renderer −1.890 byte. Đạt trần bundle đã khai báo; không thêm dependency runtime/service.
- Chưa đo đối chứng matched cold private memory và p95 cùng workload. Không suy quota hay tốc độ từ bundle hoặc một ảnh RAM/startup đơn lẻ. Candidate nằm ở C: để tránh làm đầy E:, chưa tạo installer/cài đè production.

## Native: tách phần cũ và phần mới

### R1 — evidence kế thừa và xác minh độc lập

Session `4519bb0b-e390-4de8-9e5d-c4d1af2b8023`: 3 user input confirmed, 4 MCP result có `mcpResult:true`; Gemini Flagship/High. Lần spawn worker rollback trước dispatch do vị trí fixture; không có GPT worker chạy.

Asset UUID `48530d94-ec5b-415e-8645-8fb63519c8f9`, 31.582 byte, SHA-256 `29357a2960fac1290a6d2605782d101580a502560e2f691a5d83d3a12e152e07`: đã đọc lại bytes trên đĩa, khớp manifest. Đây là **tool output có đánh số dòng**, khác file fixture raw 30.474 byte là bình thường. Native R1 đã đọc lại qua `read_session_document` sau GF restart khác PID theo báo cáo Antigravity; audit session xác nhận call thành công. Không tự nhận đã quan sát lại cuộc restart đó.

### R2/R3 — cùng input, không phát lại

Input/session `aa9d3da2-52df-42f1-992b-bda06772c06b`, project `e088653f-c6b6-4b72-9558-3c61af98eeef`.

R2: nhập một prompt read-only trên UI; input ở `queued`, chưa có `offeredAt`, `sendAuthorizedAt`, `deliveredAt`, messages hay tools. Extension đúng stamp và pairing ready nhưng không có Send xác nhận. Không bấm Send lần nữa. Triệu chứng phù hợp lỗi opening custody đã tái hiện; chưa đọc custody RAM của process R2 nên không coi đó là bằng chứng trực tiếp về holder trong RAM.

Người dùng đóng GF và mở R3. Đã thấy toàn bộ process GF ở đường dẫn R3, main PID **9880**. Cùng input được claim lúc `2026-11-30T03:54:27.554Z`, ACK lúc `03:54:34.876Z`, gắn conversation `300809cbc29711f8`; `selectedModel` ghi `gemini-flagship/high`. Quan sát Gemini Web hiện **Neon Cao**. Không tạo input ID hoặc Send thủ công thứ hai.

Sau restart, app chưa bật kết nối MCP; DOM ghi `dispatch-abort: tools_null` và không chạy tool. Bật Connect bằng UI GF; cùng lượt giữ nguyên đã tự chạy `read README.txt`, call `99b2f0cc-c859-4530-87fa-74f70e39486f` thành công, result Send `sent=1 acc=1`. Không yêu cầu Gemini làm lại và không replay tool. Startup restore không tự bật MCP còn là giới hạn vận hành cần ghi rõ.

### Kết quả R3 cuối

| Tiêu chí | Bằng chứng trực tiếp |
|---|---|
| Prime và worker giữ model/effort | Prime meta `gemini-flagship/high`, Gemini Web hiển thị Neon Cao. Spawn yêu cầu `gpt-6-2/xhigh`; quan sát composer trên **đúng worker conversation** hiển thị **6.2 Extra High** sau hoàn tất. Không có ảnh chụp picker worker trước Send; đây là quan sát native sau Send cùng bằng chứng request và lifecycle. |
| Worker thực chạy | Run `69eabeeb-b676-4ebf-8c0e-cf6c21d05c2f`, worker conversation `6b0cf44b-2380-83ec-9288-4b0b01158c77`, session `2026-11-30-b274542f`. |
| Parent/project trước thực thi read | Worker meta có origin `worker`, parent session `aa9d3da2...`, cùng project `e088653f...`. Request đầu vào lúc `03:58:04.702Z` được giữ ở identity boundary **5.677 ms**; worker active lúc `03:58:10.370Z`, session/correlation lúc `03:58:10.378Z`, read handler hoàn tất lúc `03:58:10.404Z` (25 ms). Không nhầm timestamp nhận request sớm với thời điểm handler thực thi. |
| Read trong phạm vi | `/selected/README.txt`, call `25f29490-95d4-4d19-a2e0-a6bb9dd23aa4`, thành công; sentinel `GF_NATIVE_G1_OK_v1`. |
| Đọc sibling bị từ chối | Chính xác 1 call `2b4739ef-c77f-474b-be59-f6ed9de68bee`, `tool_rejected`: `Path traversal ("..") is not allowed`. Đây là từ chối tại traversal guard; không tự coi nó là kiểm thử riêng nhánh Project Lock cho một đường tuyệt đối đã được approve. Project Lock ON được quan sát độc lập trong GF. |
| Worker report/finish và Prime nhận | `agents.message` và `agents.finish` đều thành công. Worker ngủ, không còn chạy. Prime nhận message trong status tool result và nhận finish report ở status thứ hai; câu trả lời cuối được recorder đánh dấu `final:true`. |
| Ngân sách | **8 Prime Send** = 1 input authored + 7 MCP results, **1 GPT worker**, **0 Gemini worker**, **2 status calls**. Các result Send đều có `sent=1 acc=1` trong app log. Không gửi correction draft hay prompt thử thứ hai. |

**Lỗi/can thiệp giữ trong evidence:** trước spawn hợp lệ có **3 validation errors** do Gemini đoán schema (flat args, rồi probe tên field). Chưa có worker được admit ở ba lần đó, nhưng chúng tốn ba result Send và được tính đủ. Đã chuẩn bị correction trong composer rồi xóa, chưa gửi. Khi thao tác ngắt vòng đoán, spawn hợp lệ đã xảy ra trước; Stop được yêu cầu cho đúng Prime turn lúc `03:58:00.590Z` nhưng kết quả sau đó là `requested turn is no longer stoppable`. Không claim Stop đã thành công; không kill Chrome/GF, không replay hay tạo thêm worker. Prime vẫn thu đủ báo cáo và hoàn tất.

Điểm tối ưu phát hiện từ native: brief/catalog hiện tại chưa giúp Prime dùng đúng `agents.spawn` ngay lần đầu. Một ví dụ schema ngắn có thể tránh vòng đoán, nhưng **chưa sửa thêm prompt/runtime sau khi đóng candidate R3**, chưa chứng minh mức tiết kiệm và chưa tự mở G2. Đây là hạn chế chất lượng/hiệu quả cần cân nhắc ở bước tối ưu tiếp theo, không được che bằng nhãn toàn bộ native hoàn hảo.

## Điều kiện còn lại trước G2 (lịch sử sau lượt R3 đầu)

1. **Còn thiếu (tại thời điểm đóng R3 đầu):** đối chứng baseline–candidate cùng workload cho byte/timing/cold private memory/p95 theo hợp đồng cũ → **đã đo và ĐẠT ở lượt Closure bên dưới**.
2. Review phạm vi evidence picker sau Send và traversal denial → **đã đo bổ sung picker trước Send và nhánh `PROJECT_LOCK_ACTIVE` trên approved global root ở lượt Closure bên dưới và ĐẠT**.
3. Giữ G2 khóa cho đến khi hoàn tất đo/review toàn bộ gate.

## Bổ sung Closure (30/11/2026 — Codex chạy đo & native, Antigravity hoàn tất chấm điểm và kiểm toán)

Phiên Codex đã hoàn tất chạy benchmark Electron (`run-01..12`), phiên native Closure (`worker-2`), và chạy thu mẫu toàn bộ cây tiến trình có kiểm tra `CreationDate` (`treev2-01..12`, kết thúc lúc `11:32:53+07:00`) trước khi hết usage limit. Antigravity tiếp quản không sửa source (xác minh 13/13 tệp source khớp SHA-256 trong `final-manifest.json`, `git diff --check` exit 0, 3 fixture R3 và 1 fixture sibling R1 bất biến, inspector cổng `9229` đã đóng, observer tạm đã gỡ), chấm điểm `treev2-01..12` và kiểm toán độc lập từng shard phiên native.

### 1. Đối chứng baseline (`9ceb7bde...`) vs Candidate R3 (`fdb67e7c...`)

| Phép đo (6 cặp kề xen kẽ `B-C-C-B` × 3, fresh process/userData, không gọi browser/model) | Baseline | Candidate R3 | Chênh lệch / Ngưỡng | Kết quả | Bằng chứng |
|---|---:|---:|---|---|---|
| RAM lạnh riêng nhóm Electron PIDs (`run-01..12`) | Trung vị `605.280.256 B` (`577,24 MiB`) | Trung vị `594.665.472 B` (`567,12 MiB`) | Trung vị `−10,12 MiB`; cặp lớn nhất `+9,36 MiB` (`≤ 20 MiB`), 6/6 cặp đạt | **PASS** | [measurement-result.json](../outputs/gf-g0-g1-20261130/closure/measurement-result.json) |
| Độ trễ MCP `read` cục bộ (300 gọi/biến thể, 2 tệp fixture) | p50 `29,18 ms`; p95 `37,42 ms` | p50 `29,69 ms`; p95 `38,50 ms` | Ngưỡng `37,42 × 1,1 + 100 = 141,16 ms` | **PASS** | [measurement-result.json](../outputs/gf-g0-g1-20261130/closure/measurement-result.json) |
| Toàn vẹn payload `read` | 300/300 cùng SHA-256 `66c68fd6...` | 300/300 cùng SHA-256 `66c68fd6...` | Khớp 100%, đủ `GF_NATIVE_G1_OK_v1` & `END_GF_G1` | **PASS** | [measurement-result.json](../outputs/gf-g0-g1-20261130/closure/measurement-result.json) |
| RAM lạnh toàn cây tiến trình (`treev2-01..12`: 4 `GemForge.exe` + `powershell.exe` + `conhost.exe`, kiểm tra `CreationDate ≥ root`, 0 tiến trình lạ) | Trung vị `707.135.488 B` (`674,38 MiB`) | Trung vị `696.840.192 B` (`664,56 MiB`) | Trung vị `−9,818 MiB`; 6/6 cặp đạt (`+13,289`, `−16,543`, `−22,184`, `+8,086`, `−5,703`, `−4,941 MiB`); lớn nhất `+13,289 MiB ≤ 20 MiB` | **PASS** | [measurement-full-tree-v2-result.json](../outputs/gf-g0-g1-20261130/closure/measurement-full-tree-v2-result.json) |

- **Bộ mẫu lỗi giữ nguyên, không chấm điểm:** `tree-01..12` ([measurement-full-tree-contract.json](../outputs/gf-g0-g1-20261130/closure/measurement-full-tree-contract.json), [full-tree-runs.log](../outputs/gf-g0-g1-20261130/closure/full-tree-runs.log)) thiếu kiểm tra `CreationDate` nên `tree-01-baseline` dính tiến trình cũ `OneDrive.Sync.Service.exe` (PID `1880`, `45,88 MiB`) do tái sử dụng parent PID; đã giữ riêng và thay bằng `treev2-01..12`.
- **Chưa đo (giữ `null`):** `providerQuotaSaving: null`, `providerP95: null`. Không suy phần trăm tiết kiệm quota hay độ trễ nhà cung cấp từ benchmark cục bộ.

### 2. Bổ sung Native Closure (Picker trước Send & nhánh `PROJECT_LOCK_ACTIVE` trên approved root)

| Tiêu chí | Kết quả | Bằng chứng trực tiếp |
|---|---|---|
| Picker Gemini Prime trước Send | **PASS** | [prime-picker-before-send.json](../outputs/gf-g0-g1-20261130/closure/prime-picker-before-send.json): quan sát trực tiếp trước enqueue trên `gemini.google.com/app/300809cbc29711f8` là `Mở công cụ chọn chế độ, hiện tại là Neon Cao`. Lần thử 1 (`e4b7617e`) fail-closed trước Send (`thinking_menu_reopen_failed`, `authorized: false`, `delivered: false`), không tự hạ model; lần 2 (`d4440a76`) thành công. |
| Picker GPT Worker trước chèn & trước Send | **PASS** | [native-before-send-trace.json](../outputs/gf-g0-g1-20261130/closure/native-before-send-trace.json): command `5625232eaf1b1452` (`worker-2`, `6b0cfa92-78cc-83ec-af04-ee2a64fc8792`) xác nhận `model-diagnostic` `requested: gpt-6-2/xhigh → resolved/before/selected/after: gpt-6-2-thinking/xhigh` (`outcome: "confirmed"`, `87 ms`) lúc `1796012684490`, **trước `inserting` (`+204 ms`) và trước `sending` (`+425 ms`)**, gắn cùng command vào `/commands/ack status="sent"`. |
| Binding trước tool đầu, đọc `/selected/README.txt` & từ chối `PROJECT_LOCK_ACTIVE` trên approved global root | **PASS** | [native-result.json](../outputs/gf-g0-g1-20261130/closure/native-result.json): `worker-2` gắn `origin: worker`, `fromSessionId: aa9d3da2...`, `projectId: e088653f...` (`04:24:51.208Z`) trước khi chạy `read` đầu tiên (`04:24:53.532Z`, `21 ms`) trả sentinel `GF_NATIVE_G1_OK_v1`. Lần đọc `/project/gemforge/outputs/gf-g0-g1-20261130/native-fixtures/sibling/blocked.txt` (nằm trong approved root `/project`, không dùng `..`) bị từ chối trong `14 ms` với nguyên văn `PROJECT_LOCK_ACTIVE: ... is outside this chat's project /selected and its related folders. Project Lock is on, so reading it is refused.`. Sau khi người dùng duyệt thẻ tool approval của ChatGPT (`04:25:01Z → 04:26:11Z`), `worker-2` gọi `agents.message` & `agents.finish` đều `ok`, ngủ sạch và nhả slot. |
| Ngân sách lượt Closure | **PASS** | **4 / 4** Prime native Send thực tế (`1` input `d4440a76` + `3` `result-send` đều `sent=1 acc=1`), **1 / 1** GPT worker (`worker-2`), **0 / 0** Gemini worker, **0** Send chưa rõ, **0** lỗi quota. Lưu ý: `audit-native.mjs` in `additionalPrimeSends: 5` vì đếm số shard `user_message` (`5` shard cho `4` Send thực do bản sao remount `seq 106` bên dưới). Prime tôn trọng trần 2 `agents.status` / 4 Send nên dừng trước khi `worker-2` duyệt xong thẻ approval; luồng Prime nhận báo cáo cuối đã được chứng minh trọn vẹn ở `worker-1` (`2026-11-30-b274542f`). |

### 3. Lỗi tồn dư mới phát hiện khi kiểm toán shard native (`seq 106`)

- **Hiện tượng quan sát trực tiếp** trên phiên `aa9d3da2-52df-42f1-992b-bda06772c06b`:
  - `seq 105` (`04:24:54.022Z`, `messageId: gemini-turn-f01z2lf8sd-31:message`, `1.001` ký tự) được `content.js:6111` gắn đúng `mcpResult: true` sau `result-send` `sent=1 acc=1` (`callId: gemini-d907fc9de4593e4d`).
  - Sau `5,728 s`, lúc `04:24:59.750Z` (giữa lượt trước `turn_end`), Gemini Web Angular remount `<user-query>` (gộp 2 dấu xuống dòng quanh ```` ```cos-mcp-result ```` còn `999` ký tự). `ensureTurnId()` ([chatgpt-dom.js:374](../extension/chatgpt-dom.js#L374)) cấp `messageId` mới `gemini-turn-f01z2lf8sd-32:message` (`seq 106`).
  - `reproveGeminiResultUserRemount()` ([content.js:5084-5109](../extension/content.js#L5084-L5109)) tái xác minh đúng node này để giữ quyền chạy tiếp lượt tool (nên **không** có lỗi bảo mật, **không** gửi lặp, **không** chạy tool lặp), nhưng **không truyền tiếp `mcpResult: true`** sang node/`messageId` remount (`-32`).
- **Tác động thực tế:** Vì `isInternalMcpResultMessage()` ([user-prompt.ts:91](../src/shared/user-prompt.ts#L91)) bắt buộc `mcpResult === true` (đúng nguyên tắc không đoán heuristic), shard bản sao `seq 106` lọt qua bộ lọc Timeline ([chat.ts:6554](../src/renderer/chat.ts#L6554)), lọt vào `readLatestUserMessage()` cho recovery ([store.ts:2207](../src/main/session/store.ts#L2207), [store.ts:2250](../src/main/session/store.ts#L2250)) và `local-handoff` ([local-handoff.ts:181](../src/main/session/local-handoff.ts#L181)).
- **Kết luận & đề xuất:** Giữ nguyên source R3 trong lượt kiểm toán (không sửa ngầm); giữ trạng thái gate ở **`CONDITIONAL / PENDING REVIEW`**, chưa mở G2, chờ người dùng chọn: (A — khuyến nghị) vá `reproveGeminiResultUserRemount()` để bảo toàn `mcpResult: true` qua Angular remount + test đơn vị + đóng gói R4 sạch, hoặc (B) ký duyệt G0–G1 trên R3 hiện tại và ghi nhận `seq 106` vào backlog sau G1.

Tổng hợp có cấu trúc lượt Closure R3: [closure-summary.json](../outputs/gf-g0-g1-20261130/closure/closure-summary.json).

## Bản vá R4 (30/11/2026 — đóng lỗi `seq 106` & đóng gói bàn giao sang G2)

- **Checkpoint trước R4:** `refs/antigravity-checkpoints/gf-g0-g1-r3-before-r4-20261130` (`29a51cf4824b92586ea4da2d5c19fc7a949101eb`).
- **Phạm vi sửa tối thiểu (`git diff --stat` vs R3):** chỉ sửa [extension/content.js](../extension/content.js) (`+56/−12` dòng), [extension/build-stamp.txt](../extension/build-stamp.txt) (`e91b5418a21a`) và [test/gemini-content.test.ts](../test/gemini-content.test.ts) (`+117` dòng); `13/13` tệp trong `final-manifest.json` R3 giữ nguyên SHA-256, `0` dependency/service mới.
- **Sửa đúng ranh giới gốc:** tách helper `rebindGeminiRemountedUser()` dùng chung cho cả `reportMessages()` và `refreshFiber()` trước `askFiber()`; giữ nguyên `data-clf-gemini-message-id` đã nhận receipt trong `reproveGeminiResultUserRemount()` và `armGeminiMcpAfterAcceptedResultSend()`; bỏ qua DOM echo bị gộp xuống dòng của đúng `resultReceipt` đã phát `mcpResult: true` (vẫn giữ `authoredNow()` để mở `turn_start`); bỏ phát `user_message` thừa từ DOM shim trong `refreshFiber()` trên Gemini. Không chạm luồng ChatGPT, không nới `isInternalMcpResultMessage()` hay hàng rào receipt.
- **Kiểm chứng R4:** `tsc --noEmit` exit `0` ([typecheck-r4-final.log](../outputs/gf-g0-g1-20261130/r4/typecheck-r4-final.log)), `electron-vite build` exit `0` ([build-r4.log](../outputs/gf-g0-g1-20261130/r4/build-r4.log)), `test/gemini-content.test.ts` **124/124 đạt** ([r4-gemini-content-final.log](../outputs/gf-g0-g1-20261130/r4/r4-gemini-content-final.log)), 9 tệp hồi quy còn lại **2.553 đạt, 1 skip hợp lệ, 0 lỗi** ([r4-regression.log](../outputs/gf-g0-g1-20261130/r4/r4-regression.log); lần chạy đầu có 1 lỗi thiếu `status: 200` trong mock của ca test mới, đã giữ log và chạy lại đạt `124/124`), đóng gói R4 + `smoke-packaged-runtime.mjs` exit `0` ([package-r4.log](../outputs/gf-g0-g1-20261130/r4/package-r4.log), [smoke-r4.log](../outputs/gf-g0-g1-20261130/r4/smoke-r4.log)).
- **Nhận diện & footprint R4:** `C:\Users\Trieu\AppData\Local\Temp\gf-g1-final-A03z4f\candidate-r4\win-unpacked\GemForge.exe`, `app.asar` SHA-256 `fdb67e7c97c74a3afecca91f826a05d974754fa065bc7a4e4d301c2ebde3a64d` (**`0 B` chênh lệch so với R3**; main `4.089.608 B`, preload `40.712 B`, renderer `19.751.148 B` không đổi một byte), extension stamp đóng gói khớp `e91b5418a21a`. Live browser smoke trên stamp `e91b5418a21a` chưa chạy (không kill R3 `PID 9880` hay Chrome đang mở).
- **Hồ sơ bàn giao sang G2:** [r4-manifest.json](../outputs/gf-g0-g1-20261130/r4/r4-manifest.json) và [GF_G1_TO_G2_HANDOFF_20261130.md](GF_G1_TO_G2_HANDOFF_20261130.md).

Chưa triển khai CodeGraph, Context Mode, QuickJS hay G2. Chưa có bằng chứng đủ để khẳng định phần trăm tiết kiệm quota hoặc app nhanh hơn.
