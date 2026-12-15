# Từ điển trạng thái — search / quote / order (OTA-003)

Tài liệu này là từ điển trạng thái dùng chung FE/BE cho luồng đặt vé lõi.
Định nghĩa máy đọc được nằm ở [`docs/openapi.json`](openapi.json); kiểu
TypeScript ở `packages/contracts`; câu hướng dẫn `nextStep`/`actions` do
`orderPresentation` trong `apps/api/src/domain.ts` sinh ra. Khi thêm/đổi
trạng thái phải sửa cả bốn nơi — test
`apps/api/test/openapi-contract.test.ts` kiểm tra enum trong spec khớp
`packages/contracts`.

Nguyên tắc chung:

- Máy chủ là nguồn sự thật duy nhất về trạng thái, giá và hạn giữ; client
  chỉ hiển thị `status` + `nextStep`/`actions` máy chủ trả, không tự suy
  trạng thái từ URL trả về hay tham số phía client.
- Mọi đối tượng gắn với phiên khách sở hữu; sai phiên trả `404 NOT_FOUND`
  như không tồn tại.
- Trạng thái chưa chắc chắn (`UNKNOWN`) không bao giờ được "đoán" thành
  thành công/thất bại và không gửi lại lệnh giữ chỗ khi chưa có bằng chứng
  đối soát.

## 1. Lượt tìm chuyến — `FlightSearch.status`

Tìm chuyến là đồng bộ nên chỉ có một trạng thái; vòng đời thật nằm ở hạn
cache.

| Giá trị | Ý nghĩa | Client làm gì |
|---|---|---|
| `COMPLETED` | Kết quả đã sẵn sàng và đang được cache gắn với phiên, hạn 30 phút (`expiresAt`). | Hiển thị `offers`; chọn gói để báo giá trước `expiresAt`. |

Hết hạn cache: đọc lượt tìm hoặc báo giá từ nó trả `410 SEARCH_EXPIRED`
(action `RESEARCH`) — tìm lại để lấy giá mới, không dùng giá cũ.

## 2. Báo giá — `FlightQuote.status`

Báo giá có hạn 15 phút (`expiresAt`).

| Giá trị | Ý nghĩa | Chuyển tiếp | Client làm gì |
|---|---|---|---|
| `ACTIVE` | Giá đã chốt, tạo đơn được. | Tạo đơn thành công (báo giá chỉ dùng một lần); hết hạn → `410 QUOTE_EXPIRED`. | Cho khách nhập hành khách/liên hệ và tạo đơn. |
| `PRICE_CHANGED` | Nhà cung cấp báo giá mới cao hơn giá đã hiển thị; `totalPriceVnd` là giá mới, `previousTotalPriceVnd` là giá cũ. | `POST /flight-quotes/{quoteId}/accept` → `ACTIVE` ở giá mới; hết hạn → `410 QUOTE_EXPIRED`. | Hiển thị rõ giá cũ → giá mới, chỉ accept khi khách đồng ý. Tạo đơn khi chưa accept bị chặn `422 PRICE_NOT_ACCEPTED` (action `ACCEPT_PRICE`). |

## 3. Đơn hàng — `Order.status`

| Giá trị | Ý nghĩa | `actions` | Client làm gì / không làm gì |
|---|---|---|---|
| `DRAFT` | Đơn đã tạo từ báo giá, chưa gửi lệnh giữ chỗ. Chưa có `pnr`/`holdUntil`. | `BOOK` | Cho khách xác nhận giữ chỗ (`POST /orders/{orderId}/book` kèm `Idempotency-Key`). |
| `PENDING` | Lệnh giữ chỗ đã vào hàng đợi worker, chưa có kết quả nhà cung cấp. | `WAIT` | Poll `GET /orders/{orderId}`; không đặt lại, không tạo đơn thứ hai. |
| `HELD` | Nhà cung cấp đã giữ chỗ: có `pnr`, `holdUntil`, `payBy`. | *(rỗng)* | Thanh toán trước `payBy` theo luồng thanh toán riêng — trừ khi `paymentBlocked=true` (xem mục 5). |
| `UNKNOWN` | Đã gửi lệnh giữ nhưng mất phản hồi, chưa biết nhà cung cấp có giữ hay không. | `WAIT` | Chờ đối soát (worker tra cứu theo tham chiếu); tuyệt đối không đặt lại — có thể đã có chỗ giữ thật. |
| `REJECTED` | Nhà cung cấp từ chối giữ chỗ (hết chỗ/không hợp lệ phía hãng). | `SEARCH_AGAIN` | Mời khách chọn chuyến khác/tìm lại. |
| `PARTIAL` | Chỉ một chiều được giữ, chiều còn lại bị từ chối (multi-PNR). `paymentBlocked=true`, `payBy=null`. | `CONTACT_SUPPORT` | Không thu tiền cho nửa hành trình, không đặt lại; bộ phận hỗ trợ xử lý (đặt lại/hoàn). |
| `SUPPORT_REVIEW` | Đối soát nhiều lần vẫn không kết luận được; đơn đã chuyển cho bộ phận hỗ trợ (`supportEscalatedAt`), khóa thanh toán đã thả. | `CONTACT_SUPPORT` | Không đặt lại; hướng khách tới kênh hỗ trợ trong SystemConfig. |
| `EXPIRED` | Hạn giữ/khóa thanh toán đã qua mà chưa thanh toán. | `SEARCH_AGAIN` | Tìm và đặt lại nếu khách còn muốn đi. |
| `AWAITING_PAYMENT` | Airdata dev đã tạo đơn nháp chờ thanh toán (#162): có `providerBookingCode`, chưa có `pnr`/`holdCode`/`holdUntil`/`payBy`, `paymentBlocked=true`. | `CONTACT_SUPPORT` | Không đặt lại, không thu tiền qua luồng của ta; hỗ trợ liên hệ về bước thanh toán phía hãng. |
| `TICKETED` | Chứng từ vé đã xuất và kiểm chứng đủ cho mọi hành khách mọi chiều. Trạng thái cuối: không hạ cấp, không thu tiền lại (`paymentBlocked=true`). | *(rỗng)* | Hiển thị xác nhận + chứng từ đã che (`confirmation.documents`). |

Chuyển trạng thái chính:

```text
DRAFT --book--> PENDING --worker--> HELD ------thanh toán + xuất vé--> TICKETED
                     |               |
                     |               +-- quá hạn giữ/khóa thanh toán --> EXPIRED
                     +--> REJECTED
                     +--> PARTIAL (một chiều giữ, một chiều từ chối)
                     +--> UNKNOWN --đối soát--> HELD / REJECTED / PARTIAL
                                  +-- không kết luận sau giới hạn --> SUPPORT_REVIEW
                                  +-- quá hạn khóa thanh toán ------> EXPIRED
```

Quy tắc chống trùng: mỗi đơn tối đa một lệnh giữ chỗ. Gọi lại `book` khi
đơn đã rời `DRAFT` chỉ trả trạng thái hiện tại (202), không tạo lệnh thứ
hai; retry cùng `Idempotency-Key` + cùng nội dung trả lại kết quả cũ.

## 4. Từng chiều — `Order.legs[].status`

Đơn một chiều có đúng một leg `outbound`; khứ hồi/multi-PNR có leg cho mỗi
chiều, mỗi leg có `pnr`/giờ bay riêng.

| Giá trị | Ý nghĩa |
|---|---|
| `PENDING` | Chưa gửi/chưa có kết quả từ nhà cung cấp cho chiều này. |
| `HELD` | Chiều này đã giữ chỗ (có `pnr` của leg). |
| `REJECTED` | Nhà cung cấp từ chối chiều này; `reason` là mã lý do máy đọc được. |
| `UNKNOWN` | Mất phản hồi cho chiều này; chờ đối soát, không đặt lại. |
| `AWAITING_PAYMENT` | Chiều này nằm trong đơn nháp Airdata chờ thanh toán; chưa có `pnr` của leg. |

`scheduleChanged=true` ở leg (kèm `previousDepartureAt`) nghĩa là hãng đã
đổi giờ khởi hành: đơn bị khóa thanh toán tới khi khách/hỗ trợ xác nhận
giờ mới.

## 5. Cờ khóa thanh toán trên đơn

Ba cờ boolean máy chủ suy ra; bất kỳ cờ nào bật cũng không được thu tiền:

| Cờ | Khi nào bật | Hệ quả |
|---|---|---|
| `paymentBlocked` | Đơn `PARTIAL`/`TICKETED`/`AWAITING_PAYMENT`, đổi lịch chờ xác nhận, hoặc lệch giá sau giữ chỗ. | `payBy=null`; client không mở thanh toán. |
| `scheduleChanged` | Hãng đổi giờ khởi hành của ít nhất một leg. | `actions=["CONTACT_SUPPORT"]` khi đang `HELD`. |
| `priceMismatch` | `bookedTotalPriceVnd` khác tổng đã chấp thuận (`priceDeltaVnd != 0`). | Không thu ở cả hai mức giá; hỗ trợ xử lý chênh lệch với khách. |

## 6. Xác nhận tiền/vé — `Order.confirmation`

Máy chủ suy ra từ trạng thái đơn + giao dịch thanh toán gần nhất + hoàn
tiền đã ghi + lượt xuất vé gần nhất. Client hiển thị nguyên văn, không tự
suy từ trang trả về của cổng thanh toán.

| `stage` | Ý nghĩa |
|---|---|
| `awaiting-payment` | Chưa ghi nhận thanh toán đã xác minh. |
| `payment-received` | Đã thu tiền (PAID), xuất vé chưa bắt đầu hoặc đã thất bại chờ hỗ trợ xuất lại — không thu tiền lần nữa. |
| `ticketing` | Đang xuất vé hoặc kết quả xuất vé chưa chứng minh được (`ticketingStatus` = `processing`/`unknown`). |
| `ticketed` | Chứng từ đủ mọi hành khách × chiều; `documents` chứa số đã che (`***` + 4 số cuối). |
| `refund-processing` | Đã ghi nhận hoàn một phần (ghi nhận chưa phải bằng chứng tiền về tài khoản). |
| `refunded` | Hoàn đã ghi nhận đủ 100% số đã thu. |
| `late-payment-support` | Tiền về muộn sau khi giao dịch hết hạn (`LATE_PAID`); hỗ trợ đối soát, không xuất vé tự động. |

`ticketingStatus`: `not-started` · `processing` · `unknown` · `ticketed` ·
`failed`. Trạng thái giao dịch thanh toán (`confirmation.payment.status`):
`OPEN` · `EXPIRED` · `PAID` · `FAILED` · `LATE_PAID` · `REFUNDED` — chi
tiết vòng đời thanh toán nằm ở `docs/payment-transaction.md` và
`docs/payment-reconciliation.md`, ngoài phạm vi spec lõi.

## 7. `actions` và `action` của lỗi

`Order.actions` (thao tác gợi ý theo trạng thái đơn): `BOOK` · `WAIT` ·
`SEARCH_AGAIN` · `CONTACT_SUPPORT`. Rỗng nghĩa là không có thao tác đặt vé
nào thêm (vd `HELD` chờ thanh toán, `TICKETED` đã xong).

`ApiError.action` (gợi ý khi request lỗi): `NONE` · `REFRESH_SESSION`
(lấy lại phiên/CSRF) · `RESEARCH` (tìm lại) · `REQUOTE` (báo giá lại) ·
`ACCEPT_PRICE` (chấp thuận giá mới) · `ACCEPT_TERMS` · `CHOOSE_ANOTHER`
(chọn gói khác) · `RETRY_LATER`/`RETRY` (thử lại sau) · `CONTACT_SUPPORT`.
Mã lỗi đầy đủ theo từng endpoint nằm trong `docs/openapi.json`.
