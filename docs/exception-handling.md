# OTA-038 — Quy trình xử lý ngoại lệ (bản nháp v1.0, chờ PO duyệt)

> **Trạng thái:** BẢN NHÁP. Hành vi hệ thống trích dẫn dưới đây là hành vi
> đã chạy trên `main` (fake provider; chưa nối Airdata/BGT thật). Người
> trực cụ thể, giờ trực, SLA liên hệ khách và kịch bản liên hệ chỉ thành
> quyết định khi Nguyen/PO duyệt — các con số SLA trong tài liệu này ghi
> rõ là **đề xuất**. Dependency: OTA-030 (#31) đã đóng; OTA-026 (#27,
> quy tắc giá/phí) còn mở chờ PO duyệt nên phần chênh giá vẫn theo bản
> nháp `docs/pricing-rules.md`.

## Nguyên tắc chung

1. **Không bao giờ đặt lại khi chưa có bằng chứng.** Mọi tình huống chưa
   rõ (`UNKNOWN`, `SUPPORT_REVIEW`, giữ một phần) đều cấm phát lại lệnh
   Book và cấm khách tự đặt đơn mới cho cùng hành trình cho tới khi có
   kết luận (chống giữ trùng — OTA-029/OTA-032).
2. **Không thu tiền khi chưa giữ đủ.** Khối thanh toán chỉ hiện khi đơn
   `HELD` đủ mã giữ + PNR + tổng hãng xác nhận (OTA-035). Một phần/chưa
   rõ/hết hạn/bị từ chối: không thu tiền, không hứa giữ giá.
3. **Kênh hỗ trợ lấy từ `SystemConfig`** (thương hiệu, kênh liên hệ, giờ
   hỗ trợ), không hard-code trong code hay kịch bản. Kịch bản dưới đây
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
| 1 | Giá đổi lúc báo giá (`PRICE_CHANGED`) | Báo giá mới ghi giá cũ + giá mới (dòng giá ×1,08, phí không đổi); chỉ giữ chỗ khi khách đồng ý giá mới; tick đồng ý gắn phiên bản báo giá (OTA-034) | Báo giá hết hạn sau 15 phút → phải báo giá lại | Không can thiệp nếu khách tự đồng ý/từ chối trên web. Khách liên hệ: giải thích chênh lệch theo từng dòng, không tự giảm giá/hoàn phí ngoài quy tắc OTA-026 |
| 2 | Tổng hãng xác nhận khác tổng đã rà soát lúc giữ (OTA-044) | Đơn `HELD` ghi `confirmedTotalVnd` + chênh lệch, gắn `price_mismatch_at`, xóa `pay_by`/khóa thanh toán, escalate hỗ trợ, gửi thông báo `PRICE_MISMATCH` (không gửi `ORDER_HELD`/nhắc hạn); API `priceMismatch=true`, `paymentBlocked=true`, `payBy=null` — không thanh toán được ở cả hai mức giá (cả chênh dương lẫn âm, phát hiện ở dispatch/reconcile/retrieve) | Không tự hết hạn khóa; chờ nhân viên kết luận | Nhận ca, trình bày giá đã đồng ý → giá hãng xác nhận + chênh lệch; chỉ thu khi khách đồng ý rõ ràng mức giá sẽ thu và ghi lại đồng ý. Khách không đồng ý → không thu tiền, hủy/để hết hạn giữ theo quy trình hãng (chờ đối tác). Quy tắc thu/hoàn cuối cùng chờ PO OTA-026 (#27) — xem `docs/price-mismatch.md` |
| 3 | Hết chỗ / hãng từ chối (`REJECTED`, `SOLD_OUT`) | Đơn kết thúc chắc chắn, không PNR/mã giữ, không thanh toán; khách được mời chọn chuyến khác | Không chờ — kết luận ngay | Không đặt lại cùng chuyến nếu hãng đã từ chối chắc chắn. Hỗ trợ khách tìm chuyến thay thế; không giữ giá cũ |
| 4 | Mất phản hồi (`UNKNOWN`) | Worker tra cứu theo `client_ref` sau ~5s, không phát lại Book; tìm thấy → `HELD`, từ chối → `REJECTED` | Tra cứu chưa kết luận: backoff 5s → 10s → 20s → 40s, tối đa 5 lần | Trong lúc hệ thống đang tra: báo khách "đang kiểm tra, vui lòng không đặt lại", không hứa kết quả. Không can thiệp tay vào lệnh đang đối soát |
| 5 | Tra cứu 5 lần chưa kết luận (`SUPPORT_REVIEW`) | Lệnh `ESCALATED`, đơn `SUPPORT_REVIEW`, khóa thanh toán giải phóng, worker ngừng đụng vào đơn; đơn không bị quét hết hạn | Hết giới hạn tự động — chuyển người trực (xem SLA đề xuất) | Người trực nhận ca theo §Phân công; tra cứu phía hãng bằng mã tham chiếu (khi có adapter thật), kết luận một trong ba: đã giữ (báo khách mã giữ + hạn), không có giữ chỗ (mời đặt lại), vẫn chưa rõ (hẹn mốc cập nhật tiếp theo). Tuyệt đối không tạo đơn/Book mới trước khi kết luận "không có giữ chỗ" |
| 6 | Giữ một phần (`HELD` thiếu mã giữ/PNR/tổng xác nhận) | Banner liệt kê phần còn thiếu, ẩn thanh toán, màn đơn tự tải lại | Tự tải lại backoff 1,5s → tối đa 15s, tối đa 5 phút | Quá 5 phút vẫn thiếu: xử lý như ca `SUPPORT_REVIEW` (tra Retrieve theo OTA-031, liên hệ khách theo kịch bản). Khứ hồi một chặng giữ được/một chặng không: sản phẩm chưa bán khứ hồi (theo dõi ở #98) — chưa có quy trình chốt, không tự hứa giữ một chiều |
| 7 | Hết hạn giữ/khóa thanh toán (`EXPIRED`) | `HELD`/`UNKNOWN` quá hạn 2 giờ chưa thanh toán → `EXPIRED`; Retrieve không hồi sinh | Không chờ thêm | Báo khách giữ chỗ đã hết, mời tìm/báo giá lại (giá có thể đổi). Không thu tiền cho đơn `EXPIRED`. `SUPPORT_REVIEW` không tự hết hạn — người trực phải kết luận ca |
| 8 | Khách bấm giữ hai lần / tải lại trang | Idempotency-Key + ràng buộc DB: một đơn, một lệnh giữ; màn đơn chỉ GET khi tải lại | Không áp dụng | Giải thích khách chỉ có một đơn; đối chiếu bằng mã đơn. Nếu khách đã tự đặt đơn thứ hai ở nơi khác, ghi nhận và tư vấn hủy theo điều kiện gói, không tự hủy thay khi chưa có quy trình hãng |

## Phân công người trực (đề xuất — chờ PO gán người và giờ trực)

- **Vai trò trực chính (on-call):** nhận ca `SUPPORT_REVIEW` và ca giữ
  một phần quá 5 phút; là người duy nhất liên hệ khách về ca đó để tránh
  hai người báo hai kết luận.
- **Vai trò dự phòng:** nhận ca khi trực chính không xác nhận nhận ca
  trong SLA đề xuất dưới đây.
- **PO/PM:** duyệt mọi ngoại lệ về tiền (giảm giá, hoàn phí, giữ giá cũ)
  và mọi thay đổi SLA/kịch bản trong tài liệu này.
- Ca trực, số điện thoại/kênh nội bộ và giờ trực **không ghi trong repo**
  — lưu ở nơi vận hành nội bộ; tài liệu này chỉ chốt vai trò và SLA.

## SLA đề xuất (chờ PO duyệt — chưa phải cam kết với khách)

| Mốc | Đề xuất |
|---|---|
| Xác nhận nhận ca `SUPPORT_REVIEW` (giờ hỗ trợ trong `SystemConfig`) | ≤ 15 phút |
| Liên hệ khách lần đầu (báo đang kiểm tra + mốc cập nhật) | ≤ 30 phút |
| Cập nhật tiếp theo nếu chưa kết luận | Mỗi ≤ 2 giờ trong giờ hỗ trợ |
| Kết luận ca (đã giữ / không có giữ chỗ) | Trong ngày làm việc; quá hạn phải báo PO |
| Ca ngoài giờ hỗ trợ | Nhận ca đầu giờ hỗ trợ kế tiếp; web vẫn hiển thị kênh hỗ trợ + trạng thái "đang kiểm tra, không đặt lại" |

## Kịch bản liên hệ khách (đề xuất — chờ PO duyệt nội dung)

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

## Chờ PO / đối tác (chưa chốt trong bản nháp này)

- Nguyen/PO: gán người trực + dự phòng, giờ trực, duyệt SLA và kịch bản
  liên hệ ở trên; duyệt quy tắc chênh giá/hoàn phí cùng OTA-026 (#27).
- Đối tác (OTA-002/sandbox Airdata): tra cứu tham chiếu và hủy giữ chỗ
  phía hãng thật; phân biệt "không tìm thấy chắc chắn" với "chưa kết
  luận" (hiện chỉ "chưa kết luận" mới đếm vào giới hạn 5 lần).
- Khứ hồi giữ một phần: chờ mở bán khứ hồi (#98) mới chốt quy trình.
- Thanh toán thật chưa bật: hết hạn khóa hiện chỉ đổi trạng thái, chưa có
  hoàn tiền/hủy phía hãng.

## Kiểm chứng

Ngưỡng kỹ thuật trích dẫn trong tài liệu được khóa bằng
`apps/worker/test/exception-handling.test.ts` (5 lần tra cứu, backoff
5/10/20/40s, đối soát sau 5s, `DISPATCHING` cũ >30s, hạn giữ 2 giờ, hệ số
đổi giá 1,08). Bằng chứng hành vi từng tình huống: OTA-032 (#94),
OTA-035 (#97), OTA-036 (#37), OTA-037 (#38) — probe Postgres thật, dữ liệu
giả, đã loại dữ liệu nhạy cảm.
