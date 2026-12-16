# Thông báo giao dịch và nhắc hạn (OTA-041, TC-30)

Gửi thông báo qua **outbox** (`notification_outbox`), khóa trùng theo sự
kiện, mẫu email ẩn dữ liệu. Chưa có nhà cung cấp email/SMS thật
(needs:external): `NOTIFY_MODE=fake` (mặc định) chỉ log `kind` + địa chỉ
đã che. Nhà cung cấp thật sau này chỉ cần implement `NotificationSender`
(`apps/worker/src/notify.ts`) — outbox/guard/retry không đổi. Đặt
`NOTIFY_MODE` khác `fake` hiện tại sẽ báo lỗi rõ ràng thay vì gửi lặng lẽ.

## Sự kiện được thông báo

| kind | Khi nào xếp hàng | Điều kiện lúc gửi |
|---|---|---|
| `ORDER_HELD` | Worker ghi HELD (giữ trực tiếp, đối soát hoặc retrieve chuyển trạng thái), provider chưa thu tiền | Đơn còn `HELD` và provider chưa PAID-like |
| `PROVIDER_PAID_HELD` (#171) | Đơn vào/xác nhận HELD khi provider đã thu tiền qua QR (`provider_payment_status` PAID/SUCCESS/COMPLETED) — thay `ORDER_HELD` + nhắc hạn, nội dung dặn không thanh toán lại, hủy/hoàn thủ công qua agency; sweep backfill xếp bổ sung cho đơn HELD có PNR + PAID-like chưa có hàng này (dedupe chống trùng); HELD chưa PNR thuộc `PROVIDER_PAID_NOT_HELD` | Đơn còn `HELD` có PNR và còn PAID-like |
| `PROVIDER_PAID_NOT_HELD` (#171) | Provider đã thu tiền QR (PAID-like) nhưng giữ chỗ chưa xác nhận: đơn còn `AWAITING_PAYMENT` (book/đối soát/retrieve — thay `AWAITING_PAYMENT_QR` vốn bị chặn đúng để không mời trả lần hai) hoặc `HELD` chưa có PNR; thanh toán bị chặn (price mismatch/schedule changed) thì biến thể provider-paid của các kind đó sở hữu, không xếp trùng. Nội dung xác nhận đã ghi nhận thanh toán, dặn không thanh toán/đặt lại, nói rõ hãng chưa xác nhận giữ chỗ/mã đặt chỗ, hủy/hoàn thủ công qua agency không cam kết số tiền/thời gian. Sweep backfill xếp bổ sung cho đơn PAID-like `AWAITING_PAYMENT`/`HELD` chưa PNR, không bị chặn, chưa có hàng này (dedupe chống trùng) | Còn PAID-like, không mismatch/schedule-changed, và còn `AWAITING_PAYMENT` hoặc `HELD` chưa PNR (đã HELD+PNR thì `PROVIDER_PAID_HELD` sở hữu) |
| `AWAITING_PAYMENT_QR` (#171) | Đơn vào `AWAITING_PAYMENT` (book trực tiếp, đối soát hoặc retrieve; dedupe chống trùng) khi provider chưa PAID-like, thanh toán không bị chặn (price mismatch/schedule changed), đơn tạo trong 48h (đơn cũ hơn QR có thể đã chết — thuộc support queue, không xếp để không tiêu dedupe), hạn thanh toán provider (`pay_by` ưu tiên, thiếu thì `hold_until` — cùng quy tắc trang tra cứu ẩn QR) chưa qua (đã qua thì không xếp để không tiêu dedupe, provider gia hạn thì sync sau xếp được) và đã lưu QR hợp lệ của provider (https, số tiền dương — chưa có QR thì chưa xếp để không tiêu dedupe, retrieve/sweep sau có QR mới xếp) — nội dung chỉ chỉ về trang tra cứu đơn + OTP nơi hiển thị QR, dặn chưa giữ chỗ/chưa có mã đặt chỗ, số tiền trên QR có thể khác tổng tiền đơn, đã quét rồi không thanh toán lại; QR/số tài khoản/nội dung CK không vào email. Sweep backfill xếp bổ sung cho đơn `AWAITING_PAYMENT` tạo trong 48h chưa có hàng này (loại provider-paid/bị chặn/chưa có QR hợp lệ/quá hạn provider ngay trong SQL) | Đơn còn `AWAITING_PAYMENT`, provider chưa PAID-like, không mismatch/schedule-changed, QR hợp lệ vẫn còn lưu, đơn vẫn trong cửa sổ 48h kể từ lúc tạo, hạn provider (`pay_by ?? hold_until`, nếu có) chưa qua |
| `HOLD_EXPIRY_REMINDER` | Cùng lúc HELD (provider chưa thu tiền), hẹn `hold_until − 30 phút`; sweep bổ sung cho đơn HELD lọt vào cửa sổ nhắc mà chưa có lịch, loại provider-paid ngay trong SQL | Đơn còn `HELD`, chưa qua `hold_until` **và** provider chưa PAID-like |
| `ORDER_REJECTED` | Hãng từ chối (trực tiếp hoặc qua đối soát) | Đơn còn `REJECTED` |
| `ORDER_EXPIRED` | Sweep hết hạn khóa thanh toán/hạn giữ | Đơn còn `EXPIRED` |
| `TICKET_ISSUED` (OTA-057) | API xếp hàng cùng transaction chuyển `TICKETED`, dedupe theo attempt (phiên bản vé); đơn đã thu tiền QR hãng/agency (`providerPaid`, hợp nhất OR lúc gửi) thêm notice tiền do hãng/agency giữ, hủy/hoàn thủ công qua agency không cam kết số tiền/thời gian (#345) — tiền cổng của OTA thuần không hiện notice này | Đơn còn `TICKETED` đúng phiên bản; link hành trình ký HMAC sinh lúc gửi, không lưu trữ (docs/itinerary-delivery.md) |
| OTP tra cứu (OTA-040) | `order_lookup_otp_outbox` khi khách yêu cầu OTP | Chưa hết hạn 5 phút |

**Biến thể provider-paid (#171):** các mẫu vốn ghi "chưa thanh toán /
chưa bị thu tiền / đặt lại" (`ORDER_REJECTED`, `ORDER_PARTIAL`,
`SCHEDULE_CHANGED`, `PRICE_MISMATCH`, `ORDER_EXPIRED`) đổi wording khi
provider đã thu tiền qua QR: xác nhận đã ghi nhận thanh toán, dặn
KHÔNG thanh toán lại/không đặt lại, hỗ trợ liên hệ, hủy/hoàn/chênh
lệch xử lý thủ công qua agency, không cam kết số tiền/thời gian hoàn.
Cờ `providerPaid` chụp vào payload lúc xếp hàng và hợp nhất OR với
`provider_payment_status` hiện tại lúc gửi (khách có thể quét QR sau
khi thông báo đã xếp hàng) — một khi đã biết đã trả tiền, wording
không bao giờ quay lại "chưa thu tiền". Đơn chưa trả giữ nguyên mẫu cũ.
Hoàn agency đã ghi nhận (#349) thắng wording đã-trả-tiền (#361):
`agencyRefundedTotalVnd`/`agencyRefundFullyRecorded` chụp lúc xếp
hàng và hợp nhất max/OR lúc gửi (SQL mirror parser note
`[agency-refund]`, chỉ kênh agency) — hoàn một phần nêu số tiền đã
ghi nhận + phần còn lại hỗ trợ xử lý, hoàn đủ nêu đã ghi nhận hoàn
toàn bộ, bỏ mời hủy/hoàn và cho đặt lại; không cam kết tiền đã về
tài khoản/thời gian.

Xếp hàng **cùng transaction** với thay đổi trạng thái đơn (như
`order_events` OTA-029): đơn đã commit không bao giờ thiếu thông báo,
transaction rollback không để lại thông báo mồ côi.
`dedupe_key` UNIQUE (`order:{id}:{kind}`, nhắc hạn kèm mốc `hold_until`)
là khóa chống gửi trùng khi đối soát chạy lại hoặc worker restart.

## Điều kiện nghiệm thu TC-30

- **Lỗi gửi không đổi đơn:** đường gửi chỉ `UPDATE notification_outbox`
  (attempts/backoff 30s→60s→120s→240s, tối đa 5 lần rồi `FAILED`),
  không bao giờ ghi vào `orders`. Test mock khẳng định không có
  `UPDATE orders`; probe Postgres thật kiểm chứng trạng thái đơn giữ
  nguyên khi sender lỗi.
- **Không nhắc sau hết hạn hoặc đã có vé:** lúc gửi kiểm tra lại trạng
  thái — nhắc chỉ đi khi đơn còn `HELD` và `hold_until` còn ở tương lai.
  Đơn `EXPIRED`, đã xuất vé (mọi trạng thái tương lai khác `HELD`) hay
  đã chuyển trạng thái khác đều bị `SKIPPED` kèm lý do, không gửi.
  Thông báo khác cũng vậy: chỉ gửi khi còn đúng mô tả đơn.
- **Mẫu ẩn dữ liệu:** payload chỉ chứa mã đơn đã che (`OTA•••56`),
  tuyến bay, giờ khởi hành, tổng tiền, hạn giữ. Không PNR, không mã giữ
  chỗ, không email/SĐT, không tên/ngày sinh khách — mẫu không nhận các
  trường đó nên không thể rò. Địa chỉ nhận lưu dạng mã hoá `enc:v1:`
  (copy từ contact đã mã hoá OTA-028), xoá sau khi gửi/skip/fail hẳn.
  Thương hiệu + kênh hỗ trợ đọc từ `SystemConfig` lúc gửi, không
  hard-code.
- **OTP tra cứu:** worker rút hàng đợi OTA-040 qua cùng seam gửi. OTP
  hết hạn bị đánh `EXPIRED`, không bao giờ gửi; gửi xong/hết hạn/lỗi
  đều xoá bản mã hoá địa chỉ + OTP. OTP không vào log.

## Vận hành

- Worker mỗi poll xử lý thêm 1 OTP + 1 thông báo đến hạn và sweep nhắc
  hạn; log chỉ có id/kind/status/attempts.
- Worker cần `PII_ENCRYPTION_KEY` **giống API** để giải mã địa chỉ/OTP
  (compose đã truyền; chưa đặt thì cả hai cùng dùng khóa fallback demo).
- OTA-057: worker còn cần secret ký link hành trình **giống API**
  (`ITINERARY_LINK_SECRET`, chưa đặt thì `SESSION_SECRET`; compose
  đã truyền cả hai cho cả hai service). Production thiếu cả hai →
  worker/API fail-fast lúc khởi động.
- Hàng `FAILED`/`SKIPPED` giữ lại làm dấu vết kiểm toán kèm `last_error`;
  muốn gửi lại thủ công thì đặt lại `status='PENDING'`, `attempts=0`,
  `next_attempt_at=NULL` (địa chỉ đã bị xoá ở `FAILED`/`SKIPPED` nên
  cần xếp hàng lại từ đơn thay vì sửa tay — việc của ops khi có kênh
  gửi thật).
- Chưa làm (chờ nhà cung cấp thật/PO): kênh SMS cho thông báo giao dịch
  (hiện email theo contact; OTP theo kênh khách chọn), mẫu HTML,
  unsubscribe, theo dõi bounce/open.
