# Báo cáo đánh giá – Phase 1 / Task 2: CAS cho quyết định review

| | |
|---|---|
| Nhánh | `phase1/review-cas` (tạo từ `phase1/lock-v2`) |
| Trạng thái | Đã cài đặt và kiểm thử; F1 và F7 đã sửa (mục 8); đã commit lên `phase1/review-cas` |
| Quyết định đã duyệt | Q1 = A (CAS bằng hash trên file review hiện có), Q2 = có (`approvedOutputs`), Q3 = có (`resume` từ chối phát lại approve không hợp lệ) |
| Kết luận | **Đạt, kèm một điều kiện:** sửa phát hiện F1 (lỗi không có kiểu khi thiếu file output) trước khi commit |

## 1. Tóm tắt

Task 2 đóng cả ba lỗ hổng đã nêu trong kế hoạch:

| # | Lỗ hổng | Trước | Sau |
|---|---|---|---|
| G1 | `decide` đọc, kiểm tra rồi ghi đè; không có CAS | Sửa file review giữa lúc kiểm tra và lúc ghi vẫn bị ghi đè | `decide` đọc lại file và so sha256 với token; khác thì không ghi gì |
| G2 | Thứ tự `lock → decide → save` | Approve ghi thất bại vẫn để version ở `locked: true` | Ghi quyết định trước; chỉ lock sau khi đã ghi thành công |
| G3 | `resume` phát lại approve mà không validate và không lock | Stage sau bị kẹt ("not an approved (locked) version"); approve viết tay cho output lỗi vẫn được chấp nhận | Phát lại dùng chung đường xử lý với approve: validate, so với `approvedOutputs`, lock idempotent, rồi lưu state |

Rà soát lại cho thấy **một lỗi do chính task này gây ra (F1)** và vài giới hạn đã biết (mục 5). Không có phát hiện nào ảnh hưởng tới tính toàn vẹn dữ liệu.

## 2. Thay đổi

### Hành vi
1. **CAS trên file review** ([review-manager.ts](../../orchestrator/src/review-manager.ts)).
   - `assertDecidable` trả về `{ review, token }`, trong đó `token` là sha256 của đúng các byte đã parse.
   - `decide(..., expectedToken, approvedOutputs)` đọc lại file. Nếu hash khác, hàm báo `ReviewError` ("changed since it was checked", hoặc "already reviewed" nếu đã có quyết định).
   - Hàm bắt buộc có `approvedOutputs` khi approve, và cấm trường này khi reject hoặc revise.
2. **Thứ tự approve mới** ([workflow-engine.ts](../../orchestrator/src/workflow-engine.ts)): `validatedOutputs` (băm, validate, băm lại để phát hiện file bị đổi trong lúc validate) → `decide` (điểm commit) → `finishDecision` (lock nếu approve, lưu state, ghi checkpoint).
3. **Lock có kiểm chứng và idempotent** ([version-manager.ts](../../orchestrator/src/version-manager.ts)).
   - `lock(stage, version, approved)` chỉ khóa khi file trên đĩa đúng bằng `approved`.
   - Version đã khóa thì chỉ được kiểm tra lại.
   - Hàm từ chối version không ở trạng thái `completed`.
4. **Phát lại trong `resume`.** Approve đã ghi được validate lại, và chỉ chấp nhận đúng các byte trong `approvedOutputs`. Nếu khác, `resume` báo `ValidationError` liệt kê từng file và không thay đổi gì.

### Hợp đồng dữ liệu
- `ReviewSchema.approvedOutputs` là trường **tùy chọn**, nullable, và không được rỗng. Schema chỉ cho phép nó khi `decision = "approve"`.
- File review cũ vẫn hợp lệ. Khi phát lại, approve cũ không có trường này được chấp nhận nếu output validate được ở thời điểm phát lại.
- File review mới tạo ghi `approvedOutputs: null`.

### File
| File | Thay đổi |
|---|---|
| `orchestrator/src/review-manager.ts` | Token CAS, `decide` mới, `checkDecidable` |
| `orchestrator/src/workflow-engine.ts` | `applyReview`, `validatedOutputs`, `finishDecision`, đường phát lại trong `recover` |
| `orchestrator/src/version-manager.ts` | `lock` có kiểm chứng; `diffRecords` |
| `schemas/review.schema.ts` | `approvedOutputs` và ràng buộc của nó |
| `shared/utils/fs-json.ts` | `readJsonWithHash` (dùng chung logic đọc với `readJson`) |
| `README.md` | Mục "How a decision is recorded" |
| `tests/review-cas.test.ts` (mới), `tests/workflow.test.ts`, `tests/schemas.test.ts` | Xem mục 3 |

Tổng: 8 file sửa, 1 file mới; +226 / −42 dòng (không tính file test mới).

## 3. Kiểm chứng

### TDD: tái hiện trước khi sửa
Regression test chạy trên code cũ: **7/11 fail**, đúng các lỗ hổng đã dự đoán.

| Test | Lỗi quan sát được trên code cũ |
|---|---|
| CAS: file review đổi sau khi kiểm tra | Promise resolve thay vì reject (ghi đè) |
| Ghi lại byte đã approve | `approvedOutputs` không tồn tại |
| Quyết định không ghi được | `locked` là `true` (G2) |
| Crash sau khi ghi quyết định | Version không được lock sau `resume` (G3) |
| Approve viết tay cho output lỗi | `resume` vẫn chấp nhận (G3) |
| Byte bị sửa sau khi approve | `resume` vẫn chấp nhận |
| Hai tiến trình CLI đồng thời | Thiếu `approvedOutputs` (phần còn lại đã pass nhờ Lock v2) |

4 test pass ngay trên code cũ: reject không lock version, crash sau khi lock, quyết định đã ghi không ghi lại được, và đồng thời trong cùng tiến trình. Chúng được giữ làm test hồi quy.

### Sau khi sửa
| Kiểm tra | Kết quả |
|---|---|
| `tests/review-cas.test.ts` | 11/11 pass |
| `pnpm test` | **102/102 pass** (11 file) |
| `pnpm typecheck` | Sạch |
| `pnpm test:stress` (16 tiến trình × 50 lượt) | 800 lần acquire, tối đa 1 holder cùng lúc |
| Chạy tay qua CLI ở chế độ stub | Approve đủ 4 stage, project `completed`; file review agent-01 có `approvedOutputs` với 4 file |

### Test cũ đã điều chỉnh (không nới lỏng)
- *"refuses a decision on an already-decided review"*: chuyển sang API mới. Test vẫn khẳng định quyết định thứ hai bị từ chối, và kiểm tra thêm trường hợp dùng lại token cũ.
- *"replays a decision recorded in the review file"*: kiểm tra thêm là version đã lock và stage sau chạy được. Trước đây test này không phát hiện ra G3.
- Thêm test schema cho `approvedOutputs` (quy tắc 7 trong CLAUDE.md).

## 4. Đối chiếu với kế hoạch đã duyệt

| Hạng mục trong kế hoạch | Trạng thái |
|---|---|
| CAS bằng token hash trong `assertDecidable` / `decide` | ✅ |
| Thứ tự: validate → decide → lock → save | ✅ |
| `lock` nhận hash kỳ vọng và idempotent | ✅ |
| `resume` dùng chung đường xử lý approve; từ chối khi output không hợp lệ | ✅ |
| `approvedOutputs` tùy chọn, tương thích ngược | ✅ |
| Test: CAS, đồng thời (cùng tiến trình và 2 tiến trình CLI), crash ở từng điểm, approve viết tay, reject không lock | ✅ |
| Chạy lại toàn bộ suite, tsc, stress | ✅ |
| Cập nhật README | ✅ |
| Không có hạng mục ngoài phạm vi (Task 3 trở đi) | ✅ |

## 5. Phát hiện khi rà soát lại

| # | Mức | Phát hiện | Bằng chứng | Đề xuất |
|---|---|---|---|---|
| **F1** | **Trung bình, do task này gây ra** | Nếu một file output bị xóa trong lúc review, `approve` báo lỗi `ENOENT` thô thay vì `ValidationError`. Nguyên nhân: `validatedOutputs` gọi `fileRecords` (dùng `stat`) **trước** validator. Không ghi gì sai (version vẫn `locked: false`), nhưng vi phạm quy tắc 10 (lỗi có kiểu) và thông báo kém hơn trước. | Chạy thử: code cũ báo `ValidationError … required output missing or empty: script.md`; code mới báo `Error ENOENT … stat …/script.md` | Validate trước rồi mới băm (vẫn giữ lần băm lại để phát hiện thay đổi), hoặc để `fileRecords` báo `ValidationError` khi thiếu file. Thêm regression test. Khoảng 10 dòng. |
| F2 | Thấp (trải nghiệm) | Nếu thao tác hỏng **sau** điểm commit (lock hoặc lưu state lỗi), file review đã ghi approve nhưng state vẫn `waiting_for_review`. Chạy `review` lại sẽ báo "already reviewed", mà không gợi ý chạy `resume`. | Đọc code; trạng thái này được tái tạo trong test "crash after the decision was recorded" | Thông báo lỗi và lệnh `status` nên gợi ý `pnpm phamca resume <id>` khi review đã có quyết định mà state chưa cập nhật. Có thể làm cùng Task 5 (recovery). |
| F3 | Thấp (theo thiết kế) | Khi approve đã ghi bị `resume` từ chối (file đã đổi), không có lệnh nào để đổi sang reject. Người dùng phải khôi phục file. | Q3 đã duyệt | Phase 2 (`reopen` / `edit`) đã có trong lộ trình của bản audit. |
| F4 | Thấp (đã nêu) | CAS không phải phép nguyên tử tuyệt đối: còn khoảng hở rất nhỏ giữa lần đọc lại và lúc `rename`. | Thiết kế Q1 = A | Chấp nhận được: mọi thao tác ghi của engine đều chạy dưới Lock v2; CAS chỉ để bắt thay đổi từ ngoài. |
| F5 | Thấp (tương thích) | Approve cũ không có `approvedOutputs`, khi phát lại, chấp nhận bất kỳ byte nào validate được tại thời điểm đó. | Q2 đã duyệt | Đã ghi trong README. |
| F6 | Ghi chú về test | Test 2 tiến trình CLI chủ yếu kiểm chứng Lock v2 (bên thua nhận `PROJECT_LOCKED`) cùng sự nhất quán giữa file và state; nhánh CAS được kiểm chứng riêng ở tầng `ReviewManager`. Test "decision cannot be recorded" dựa vào `chmod` nên bị bỏ qua khi chạy bằng root. | `tests/review-cas.test.ts` | Chấp nhận được. |
| F7 | Rất nhỏ (tài liệu) | Comment trong `applyReview` nhắc tới mục README "Review", nhưng tên mục thật là "How a decision is recorded". | `workflow-engine.ts` | Sửa cùng F1. |

## 6. Rủi ro và tương thích
- **Dữ liệu cũ:** không cần migrate. File review, meta và state cũ vẫn đọc được.
- **Hành vi thay đổi:** `resume` có thể **từ chối** phát lại approve. Trước đây nó luôn phát lại. Đây là thay đổi đã duyệt ở Q3.
- **API nội bộ:** chữ ký `ReviewManager.assertDecidable`, `ReviewManager.decide` và `VersionManager.lock` đã đổi. Chỉ engine và test dùng chúng.
- **Lock:** không thay đổi; stress test vẫn đạt.

## 7. Đề xuất
1. Sửa **F1** (và F7) cùng regression test, chạy lại `pnpm test`, `pnpm typecheck` và `pnpm test:stress`.
2. Sau đó commit Task 2 lên `phase1/review-cas` và push.
3. Ghi F2 vào phạm vi Task 5 (recovery). F3 thuộc Phase 2.

## 8. Cập nhật sau khi được duyệt có điều kiện

Phạm vi sửa: chỉ F1 và F7, theo yêu cầu duyệt.

- **F1 – đã sửa.** `VersionManager.fileRecords` giờ báo mọi file thiếu cùng lúc bằng một `ValidationError` (`<path>: missing`), không còn để lộ `ENOENT` thô. `validatedOutputs` giữ nguyên thứ tự băm → validate → băm lại, nên vẫn phát hiện file bị đổi trong lúc validate. Lỗi thiếu file được gói lại thành `"<what>: outputs no longer validate"`.
  - Regression test, chạy trên code trước khi sửa: 2/2 fail với `ENOENT`.
  - Approve khi thiếu `script.md` → `ValidationError` nêu `script.md: missing`. Không có gì thay đổi: version không lock, review chưa có quyết định, state vẫn `waiting_for_review`.
  - Phát lại một approve đã ghi khi thiếu file → `ValidationError` tương tự; version không lock.
- **F7 – đã sửa.** Comment trong `applyReview` giờ trỏ đúng tới mục README "How a decision is recorded".

Kết quả sau khi sửa:

| Kiểm tra | Kết quả |
|---|---|
| `pnpm test` | 104/104 pass (11 file) |
| `pnpm typecheck` | Sạch |
| `pnpm test:stress` | 800 lần acquire, tối đa 1 holder cùng lúc |

F2 (gợi ý chạy `resume`) để lại cho Task 5; F3 thuộc Phase 2.

