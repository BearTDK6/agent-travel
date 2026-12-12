# OTA-038 — Quy trình xử lý ngoại lệ (bản chốt v1.0, theo ủy quyền PO)

> **Trạng thái:** BẢN CHỐT v1.0 theo ủy quyền PO (xem "Biên bản chốt"
> dưới đây). Hành vi hệ thống trích dẫn dưới đây là hành vi đã chạy trên
> `main` (fake provider; chưa nối Airdata/BGT thật). Dependency:
> OTA-030 (#31) và OTA-026 (#27, bảng phí v1.0 trong
> `docs/pricing-rules.md`) đã đóng. Phần phụ thuộc đối tác thật
> (OTA-002/#3, khứ hồi #98) vẫn ghi rõ "chờ đối tác" ở cuối tài liệu và
> không được coi là đã chốt để bán thật.

## Biên bản chốt (OTA-038, #39)

| Hạng mục | Nội dung |
|---|---|
| Ngày chốt | 2026-12-12 |
| Người chốt | Muse (PM), **theo ủy quyền** của Nguyen/PO |
| Căn cứ ủy quyền | Tối 2026-12-12 Nguyen giao đội "hoàn thiện theo plan" và trao toàn quyền quyết định cho dự án OTA (từ 2026-12-10), không chờ duyệt từng mục PO. Đây là quyết định theo ủy quyền đó, **không phải chữ ký duyệt trực tiếp của PO**; PO có thể thay đổi SLA/vai trò/kịch bản bất cứ lúc nào theo §Ai duyệt thay đổi. |
| Nội dung chốt | 8 tình huống + giới hạn chờ tự động, phân công vai trò trực, SLA và kịch bản liên hệ khách dưới đây — giữ nguyên bản nháp v1.0 (commit `4c1bc1c`) đã đối chiếu hành vi hệ thống, chỉ chuyển SLA/kịch bản "đề xuất" thành mặc định chốt v1.0. |
| Phạm vi hiệu lực | Mặc định vận hành cho demo/pilot với dữ liệu giả lập. Giờ hỗ trợ và roster trực là **mặc định chờ thay số thật**: trước pilot phải điền người trực + giờ trực thật ở nơi vận hành nội bộ (không ghi vào repo) và kênh hỗ trợ thật vào `SystemConfig`. Bản chốt này không tự mở thu tiền/xuất vé thật. |

## Nguyên tắc chung

1. **Không bao giờ đặt lại khi chưa có bằng chứng.** Mọi tình huống chưa
   rõ (`UNKNOWN`, `SUPPORT_REVIEW`, giữ một phần) đều cấm phát lại lệnh
   Book và cấm khách tự đặt đơn mới cho cùng hành trình cho tới khi có
   kết luận (chống giữ trùng — OTA-029/OTA-032).
2. **Không thu tiền khi chưa giữ đủ.** Khối thanh toán chỉ hiện khi đơn
   `HELD` đủ mã giữ + PNR + tổng hãng xác nhận (OTA-035). Một phần/chưa
   rõ/hết hạn/bị từ chối: không thu tiền, không hứa giữ giá.
3. **Kênh hỗ trợ lấy từ `SystemConfig`** (thương hiệu, kênh liên hệ),
   không hard-code trong code hay kịch bản. Giờ hỗ trợ theo §SLA chốt. Kịch bản dưới đây
   dùng chỗ trống `{kênh hỗ trợ}` / `{thương hiệu}` để điền từ cấu hình.
4. **Không lộ dữ liệu nhạy cảm khi liên hệ:** chỉ dùng mã đơn và 4 ký tự
   cuối mã giữ để đối chiếu; không đọc/gửi PNR đầy đủ, giấy tờ hay thông
   tin thanh toán qua kênh không xác thực. Log/event chỉ chứa hash tham
   chiếu (OTA-030/OTA-032).
5. **Mọi can thiệp tay đều ghi lại:** thời điểm, người trực, bằng chứng
   tra cứu (Retrieve/tra theo tham chiếu), kết luận và nội dung đã báo
   khách — đính kèm issue/đơn, đã loại dữ liệu nhạy cảm.

## Bảng tình huống

| # | Tình huống | Hệ thống tự làm (đã chạy) | Giới hạn chờ tự động | Người trực làm gì |
|---|---|---|---|---|
| 1 | Giá đổi lúc báo giá (`PRICE_CHANGED`) | Báo giá mới ghi giá cũ + giá mới (dòng giá ×1,08, phí không đổi); chỉ giữ chỗ khi khách đồng ý giá mới; tick đồng ý gắn phiên bản báo giá (OTA-034) | Báo giá hết hạn sau 15 phút → phải báo giá lại | Không can thiệp nếu khách tự đồng ý/từ chối trên web. Khách liên hệ: giải thích chênh lệch theo từng dòng, không tự giảm giá/hoàn phí ngoài quy tắc OTA-026 đã chốt (`docs/pricing-rules.md`) |
| 2 | Tổng hãng xác nhận khác tổng đã rà soát lúc giữ (OTA-044) | Đơn `HELD` ghi `confirmedTotalVnd` + chênh lệch, gắn `price_mismatch_at`, xóa `pay_by`/khóa thanh toán, escalate hỗ trợ, gửi thông báo `PRICE_MISMATCH` (không gửi `ORDER_HELD`/nhắc hạn); API `priceMismatch=true`, `paymentBlocked=true`, `payBy=null` — không thanh toán được ở cả hai mức giá (cả chênh dương lẫn âm, phát hiện ở dispatch/reconcile/retrieve) | Không tự hết hạn khóa; chờ nhân viên kết luận | Nhận ca, trình bày giá đã đồng ý → giá hãng xác nhận + chênh lệch; chỉ thu khi khách đồng ý rõ ràng mức giá sẽ thu và ghi lại đồng ý. Khách không đồng ý → không thu tiền, hủy/để hết hạn giữ theo quy trình hãng (chờ đối tác). Quy tắc giá/phí theo OTA-026 đã chốt (`docs/pricing-rules.md`); quy trình thu/hoàn chi tiết ở OTA-051 (#52) — xem `docs/price-mismatch.md` |
| 3 | Hết chỗ / hãng từ chối (`REJECTED`, `SOLD_OUT`) | Đơn kết thúc chắc chắn, không PNR/mã giữ, không thanh toán; khách được mời chọn chuyến khác | Không chờ — kết luận ngay | Không đặt lại cùng chuyến nếu hãng đã từ chối chắc chắn. Hỗ trợ khách tìm chuyến thay thế; không giữ giá cũ |
| 4 | Mất phản hồi (`UNKNOWN`) | Worker tra cứu theo `client_ref` sau ~5s, không phát lại Book; tìm thấy → `HELD`, từ chối → `REJECTED` | Tra cứu chưa kết luận: backoff 5s → 10s → 20s → 40s, tối đa 5 lần | Trong lúc hệ thống đang tra: báo khách "đang kiểm tra, vui lòng không đặt lại", không hứa kết quả. Không can thiệp tay vào lệnh đang đối soát |
| 5 | Tra cứu 5 lần chưa kết luận (`SUPPORT_REVIEW`) | Lệnh `ESCALATED`, đơn `SUPPORT_REVIEW`, khóa thanh toán giải phóng, worker ngừng đụng vào đơn; đơn không bị quét hết hạn | Hết giới hạn tự động — chuyển người trực (xem SLA chốt v1.0) | Người trực nhận ca theo §Phân công; tra cứu phía hãng bằng mã tham chiếu (khi có adapter thật), kết luận một trong ba: đã giữ (báo khách mã giữ + hạn), không có giữ chỗ (mời đặt lại), vẫn chưa rõ (hẹn mốc cập nhật tiếp theo). Tuyệt đối không tạo đơn/Book mới trước khi kết luận "không có giữ chỗ" |
| 6 | Giữ một phần (`HELD` thiếu mã giữ/PNR/tổng xác nhận) | Banner liệt kê phần còn thiếu, ẩn thanh toán, màn đơn tự tải lại | Tự tải lại backoff 1,5s → tối đa 15s, tối đa 5 phút | Quá 5 phút vẫn thiếu: xử lý như ca `SUPPORT_REVIEW` (tra Retrieve theo OTA-031, liên hệ khách theo kịch bản). Khứ hồi một chặng giữ được/một chặng không: sản phẩm chưa bán khứ hồi (theo dõi ở #98) — chưa có quy trình chốt, không tự hứa giữ một chiều |
| 7 | Hết hạn giữ/khóa thanh toán (`EXPIRED`) | `HELD`/`UNKNOWN` quá hạn 2 giờ chưa thanh toán → `EXPIRED`; Retrieve không hồi sinh | Không chờ thêm | Báo khách giữ chỗ đã hết, mời tìm/báo giá lại (giá có thể đổi). Không thu tiền cho đơn `EXPIRED`. `SUPPORT_REVIEW` không tự hết hạn — người trực phải kết luận ca |
| 8 | Khách bấm giữ hai lần / tải lại trang | Idempotency-Key + ràng buộc DB: một đơn, một lệnh giữ; màn đơn chỉ GET khi tải lại | Không áp dụng | Giải thích khách chỉ có một đơn; đối chiếu bằng mã đơn. Nếu khách đã tự đặt đơn thứ hai ở nơi khác, ghi nhận và tư vấn hủy theo điều kiện gói, không tự hủy thay khi chưa có quy trình hãng |

## Phân công người trực (chốt v1.0 theo vai trò)

- **Vai trò trực chính (on-call):** nhận ca `SUPPORT_REVIEW` và ca giữ
  một phần quá 5 phút; là người duy nhất liên hệ khách về ca đó để tránh
  hai người báo hai kết luận. Giai đoạn demo/pilot nội bộ, PM (Muse) là
  trực chính mặc định.
- **Vai trò dự phòng:** nhận ca khi trực chính không xác nhận nhận ca
  trong SLA chốt dưới đây.
- **PO (Nguyen):** duyệt mọi ngoại lệ về tiền (giảm giá, hoàn phí, giữ
  giá cũ) ngoài quy tắc đã chốt và mọi thay đổi SLA/kịch bản trong tài
  liệu này (PM được chốt thay đổi theo ủy quyền 2026-12-12, ghi biên bản).
- Ca trực, số điện thoại/kênh nội bộ và roster **không ghi trong repo**
  — lưu ở nơi vận hành nội bộ; tài liệu này chỉ chốt vai trò và SLA.
  Trước pilot phải thay mặc định bằng roster thật; không bịa tên người
  hay số điện thoại trực trong repo/issue.

## SLA chốt v1.0 (mặc định demo/pilot, theo ủy quyền PO)

Giờ hỗ trợ mặc định: **08:00–22:00 hằng ngày** (giờ Việt Nam) — mặc định
vận hành chờ thay giờ thật trước pilot; kênh hỗ trợ hiển thị cho khách
lấy từ `SystemConfig`. SLA dưới đây là cam kết nội bộ của đội trong phạm
vi demo/pilot, chưa phải cam kết bán thật với khách.

| Mốc | SLA chốt v1.0 |
|---|---|
| Xác nhận nhận ca `SUPPORT_REVIEW` (trong giờ hỗ trợ) | ≤ 15 phút |
| Liên hệ khách lần đầu (báo đang kiểm tra + mốc cập nhật) | ≤ 30 phút |
| Cập nhật tiếp theo nếu chưa kết luận | Mỗi ≤ 2 giờ trong giờ hỗ trợ |
| Kết luận ca (đã giữ / không có giữ chỗ) | Trong ngày làm việc; quá hạn phải báo PO |
| Ca ngoài giờ hỗ trợ | Nhận ca đầu giờ hỗ trợ kế tiếp; web vẫn hiển thị kênh hỗ trợ + trạng thái "đang kiểm tra, không đặt lại" |

## Kịch bản liên hệ khách (chốt v1.0)

- **Đang kiểm tra (`UNKNOWN`/`SUPPORT_REVIEW`):** "Đơn {mã đơn} của anh/chị
  đang được {thương hiệu} kiểm tra với hãng. Anh/chị vui lòng chưa đặt lại
  để tránh giữ trùng. Em sẽ cập nhật trước {mốc giờ}; cần gấp anh/chị liên
  hệ {kênh hỗ trợ}."
- **Đã giữ được:** báo mã giữ (đối chiếu 4 ký tự cuối khi qua kênh không
  xác thực), hạn giữ/thanh toán, tổng hãng xác nhận và chênh lệch nếu có;
  chỉ hướng dẫn thanh toán khi đơn đã giữ đủ.
- **Không có giữ chỗ / bị từ chối:** nói rõ chưa phát sinh thanh toán, mời
  chọn chuyến khác, không hứa giá cũ.
- **Chênh giá:** trình bày giá cũ → giá mới theo từng dòng + phí không đổi;
  chỉ tiếp tục khi khách đồng ý rõ ràng; ghi lại thời điểm đồng ý.

## Chờ đối tác / số thật (không nằm trong bản chốt này)

- Roster trực + giờ trực thật và kênh hỗ trợ thật: điền ở vận hành nội
  bộ + `SystemConfig` trước pilot, thay mặc định ở trên. Không ghi thông
  tin trực nội bộ vào repo.
- Đối tác (OTA-002/sandbox Airdata, #3): tra cứu tham chiếu và hủy giữ
  chỗ phía hãng thật; phân biệt "không tìm thấy chắc chắn" với "chưa kết
  luận" (hiện chỉ "chưa kết luận" mới đếm vào giới hạn 5 lần).
- Khứ hồi giữ một phần: chờ mở bán khứ hồi (#98) mới chốt quy trình.
- Thanh toán thật chưa bật: hết hạn khóa hiện chỉ đổi trạng thái, chưa có
  hoàn tiền/hủy phía hãng.

## Ai duyệt thay đổi

1. Người duyệt thay đổi SLA/vai trò/kịch bản: **Nguyen/PO**. Trong phạm
   vi ủy quyền 2026-12-12 ("hoàn thiện theo plan", toàn quyền cho dự án
   OTA), PM được chốt thay đổi theo mặc định của plan và phải ghi biên
   bản rõ "chốt theo ủy quyền" kèm bằng chứng vào issue OTA-038 (#39)
   hoặc issue mới — không giả chữ ký PO. Ngoài phạm vi ủy quyền đó,
   phải có PO duyệt trực tiếp trước khi sửa.
2. Test `apps/worker/test/exception-handling.test.ts` phải cập nhật cùng
   lúc với tài liệu này; test đỏ nghĩa là doc và code đang lệch nhau.

## Kiểm chứng

Ngưỡng kỹ thuật trích dẫn trong tài liệu được khóa bằng
`apps/worker/test/exception-handling.test.ts` (5 lần tra cứu, backoff
5/10/20/40s, đối soát sau 5s, `DISPATCHING` cũ >30s, hạn giữ 2 giờ, hệ số
đổi giá 1,08; biên bản chốt/SLA/giới hạn chờ đối tác cũng được khóa). Bằng chứng hành vi từng tình huống: OTA-032 (#94),
OTA-035 (#97), OTA-036 (#37), OTA-037 (#38) — probe Postgres thật, dữ liệu
giả, đã loại dữ liệu nhạy cảm.
