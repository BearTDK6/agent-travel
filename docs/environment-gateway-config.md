# OTA-064 — Cấu hình môi trường + cổng thanh toán: tách nhận-mới khỏi callback, xoay khóa

Trạng thái: **chỉ cổng giả (fake), chưa thu tiền thật.** Chưa có hợp
đồng/sandbox cổng thanh toán thật và PO chưa chốt phương án thu tiền
(OTA-045, OTA-051), nên mọi cấu hình dưới đây chỉ điều khiển cổng giả
OTA-053/054/055. Không đặt vé thật, không thu tiền thật, không gọi
cổng thật. Tài liệu liên quan: `docs/payment-transaction.md`,
`docs/payment-ipn.md`, `docs/payment-reconciliation.md`,
`docs/payment-ticketing-capability.md`. Mọi ví dụ là giá trị giả.

Lượt này tách hai việc trước đây dính nhau vào một công tắc
`PAYMENT_GATEWAY_MODE`:

1. **Nhận thanh toán mới** — mở (hoặc dùng lại) giao dịch thanh toán.
2. **Kết toán giao dịch đã mở** — IPN callback, truy vấn đối soát của
   nhân viên, ghi nhận hoàn, đọc trạng thái.

Tạm dừng (1) không được làm kẹt (2): giao dịch đã mở luôn phải kết
toán được. Đồng thời secret ký IPN xoay được mà không làm callback
của giao dịch cũ bị từ chối.

## Biến môi trường

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `PAYMENT_GATEWAY_MODE` | không đặt → tắt | Chỉ đúng chuỗi `fake` mới bật cổng giả (OTA-053). Giá trị khác/không đặt → endpoint giao dịch + IPN trả `404 NOT_FOUND` như đường dẫn không tồn tại. `fake` + `NODE_ENV=production` → API từ chối khởi động (fail-fast). |
| `PAYMENT_GATEWAY_MERCHANT_ID` | — | Bắt buộc khi `mode=fake` (OTA-054), thiếu → fail-fast. |
| `PAYMENT_GATEWAY_SECRET` | — | Secret hiện tại ký/xác thực IPN + đối soát, tối thiểu 16 ký tự, bắt buộc khi `mode=fake`, không có giá trị placeholder mặc định. |
| `PAYMENT_GATEWAY_ACCEPT_NEW_PAYMENTS` | không đặt → nhận | **Chỉ đúng chuỗi `false` mới tạm dừng nhận giao dịch mới** (OTA-064). Không đặt hoặc mọi giá trị khác (`true`, `FALSE`, `0`, rỗng…) = nhận như cũ khi `mode=fake`, để lỗi gõ không âm thầm đóng thanh toán — đóng là hành động chủ đích. |
| `PAYMENT_GATEWAY_SECRET_PREVIOUS` | không đặt | Secret cũ trong cửa sổ xoay khóa (OTA-064), tùy chọn. Nếu đặt: tối thiểu 16 ký tự và **phải khác** secret hiện tại, ngắn/trùng → fail-fast lúc khởi động. Chỉ dùng để **xác thực**, không bao giờ ký mới. |

Cấu hình được đọc một lần lúc API khởi động (`createApp`), nên mọi
thay đổi đều cần restart/redeploy API. Secret chỉ nằm ở biến môi
trường/kho bí mật: không log, không lưu DB, không commit
(`.env.example` chỉ ghi tên biến + giá trị giả), không trả trong
response, và response không bao giờ cho biết khóa nào đã khớp.

## Tạm dừng nhận thanh toán mới (`..._ACCEPT_NEW_PAYMENTS=false`)

Chỉ áp dụng bên trong `mode=fake`; mode tắt vẫn `404` trước (không
lộ `503`). Khi tạm dừng:

| Đường | Hành vi |
|---|---|
| `POST /api/v1/orders/:orderId/payment-transactions` | `503 PAYMENT_NOT_ACCEPTING` (`retryable: true`, message tiếng Việt rõ ràng — FE hiển thị nguyên message của server). **Không tạo giao dịch mới và không dùng lại** giao dịch `OPEN` sẵn có (không trả `paymentTransactionId`/`redirectUrl`); dữ liệu cũ không bị đụng. |
| `POST /api/v1/payment-gateway/ipn` | **Chạy bình thường**: callback `PAID`/`FAILED` cho giao dịch mở trước đó vẫn áp dụng đúng một lần, gửi lặp vẫn ack `duplicate: true`. |
| `POST /api/v1/support/orders/:orderId/payment-reconciliation` | **Chạy bình thường**: truy vấn đối soát (mất IPN) vẫn ghi kết quả cho giao dịch cũ. |
| `POST /api/v1/support/orders/:orderId/payment-refunds` | **Chạy bình thường**: ghi hoàn cho giao dịch đã thu không phải "thanh toán mới" nên không bị chặn; action `record-refund` suy ra trong bàn vận hành (OTA-060) cũng không đổi. |
| `GET /api/v1/orders/:orderId/payment-status` | **Chạy bình thường** (đường đọc này vốn không cần gateway mode, OTA-058). |

Khi bật lại (gỡ biến hoặc đặt khác `false` + restart), tạo/dùng lại
giao dịch hoạt động như cũ, không cần migration hay sửa dữ liệu.

## Xoay khóa IPN (`PAYMENT_GATEWAY_SECRET_PREVIOUS`)

Trong cửa sổ xoay, xác thực chữ ký (IPN **và** truy vấn đối soát,
cùng scheme canonical-v1 OTA-054/055) chấp nhận chữ ký bằng secret
hiện tại **hoặc** secret cũ. Mỗi khóa được so timing-safe, mọi khóa
đều được kiểm tra (không dừng sớm khi khớp) để thời gian xử lý không
lộ khóa nào đã ký; chữ ký bằng khóa lạ vẫn nhận đúng một lỗi chung
chung `400` (`PAYMENT_IPN_REJECTED` /
`PAYMENT_RECONCILIATION_REJECTED`) và không ghi gì. Mode tắt thì IPN
vẫn `404` bất kể biến previous đặt gì.

Quy trình xoay (phối hợp với phía cổng chuyển sang ký khóa mới
trong cùng cửa sổ):

1. Sinh secret mới trong kho bí mật (≥16 ký tự, ngẫu nhiên).
2. Đổi cấu hình **nguyên tử trong một lần** rồi restart API:
   `PAYMENT_GATEWAY_SECRET` = khóa mới,
   `PAYMENT_GATEWAY_SECRET_PREVIOUS` = khóa cũ. Không restart ở
   trạng thái trung gian `PREVIOUS` trùng `SECRET` — cấu hình đó bị
   fail-fast có chủ đích vì nó không xoay được gì.
3. Phía cổng chuyển sang ký bằng khóa mới. Callback/truy vấn ký bằng
   khóa cũ (giao dịch mở trước lúc xoay, IPN retry, đối soát muộn)
   vẫn được chấp nhận trong cửa sổ này.
4. Chờ mọi giao dịch mở dưới khóa cũ kết thúc: tối thiểu qua hạn
   phiên giao dịch (15 phút, OTA-053) **cộng** cửa sổ retry IPN/đối
   soát của cổng — kể cả `PAID` về muộn sau hết hạn (`LATE_PAID`,
   OTA-055) vẫn cần khóa cũ để xác thực. Chưa có cổng thật nên chưa
   có con số retry chính thức; khi có sandbox phải chốt con số này
   vào quy trình vận hành. Dữ liệu không ghi khóa nào đã ký nên tiêu
   chí gỡ là theo thời gian + không còn giao dịch chưa kết toán.
5. Gỡ `PAYMENT_GATEWAY_SECRET_PREVIOUS` + restart. Từ đây chữ ký
   bằng khóa cũ bị từ chối như khóa lạ. Hủy khóa cũ trong kho bí mật.

Nếu nghi khóa cũ bị lộ: rút ngắn cửa sổ ở bước 4 theo đánh giá rủi
ro (giao dịch cũ chưa kết toán sẽ phải đối soát thủ công), không kéo
dài cửa sổ chỉ để tiện.

## Ma trận tách môi trường

| Môi trường | `NODE_ENV` | Gateway | Nhận mới / previous | Cờ quảng bá cho FE |
|---|---|---|---|---|
| Dev cục bộ | `development` (mặc định) | Tắt mặc định; đặt `mode=fake` + merchant/secret giả khi cần thử luồng thanh toán | Đặt `ACCEPT_NEW_PAYMENTS=false` để thử trạng thái tạm dừng; previous giả để thử xoay khóa | `featureFlags.payment/ticketing` bị guard ép `false` (chưa `verified`) — thử API trực tiếp, FE không quảng bá |
| Test tự động | test | Inject qua option `createApp` (`paymentGatewayMode`, `paymentGatewayIpn` gồm `previousSecret`, `paymentGatewayAcceptNewPayments`), secret giả trong test; env thật không được rò vào test | Test cả hai trạng thái + hai app instance dùng chung store để mô phỏng đổi cấu hình giữa chừng | Guard test riêng (`payment-capability.test.ts`) |
| Demo (docker compose) | `production` | **Tắt**: compose chạy production và không truyền biến gateway; lỡ truyền `mode=fake` thì API fail-fast thay vì chạy cổng giả | Không áp dụng (mode tắt → `404`); đặt các biến này vào demo không mở được gì | Ép `false` bởi guard; demo không thu tiền |
| Production thật (tương lai) | `production` | **Hiện chưa có cổng thật nên vẫn tắt**; `mode=fake` bị từ chối khởi động. Cổng thật chỉ vào sau hợp đồng + sandbox QA + quyết định PO (OTA-051), với scheme chữ ký của cổng đó | Nguyên tắc tách nhận-mới/callback + cửa sổ previous ở tài liệu này là yêu cầu bắt buộc cho tích hợp thật, nhưng **chưa được chứng minh trên cổng thật** | Chỉ mở khi `PAYMENT_TICKETING_CAPABILITY=verified` sau OTA-051 + QA sandbox (OTA-045) |

Mỗi môi trường dùng merchant/secret riêng, lấy từ kho bí mật của môi
trường đó; không dùng chung secret dev/demo cho bất kỳ môi trường
nào khác, và không sao chép secret giữa các môi trường khi xoay khóa.

## Ba lớp cờ độc lập — đừng nhầm lẫn

1. **Cờ tính năng `SystemConfig.featureFlags`** (DB, theo thương
   hiệu/tenant, FE đọc qua `GET /api/v1/system-config`): quyết định
   FE *quảng bá* thanh toán/xuất vé hay không. Sửa trong DB không mở
   được endpoint nào.
2. **Capability guard** `PAYMENT_TICKETING_CAPABILITY=verified`
   (OTA-045, biến môi trường): khi chưa `verified`, API ép
   `featureFlags.payment/ticketing=false` trong response
   system-config kể cả DB bật nhầm. Đặt `verified` một mình cũng
   không tạo endpoint thu tiền; nó chỉ gỡ guard quảng bá, và chỉ được
   đặt sau quyết định PO + QA sandbox thật.
3. **Gateway mode + nhận-mới + secret** (OTA-053/054/064, biến môi
   trường): quyết định endpoint giao dịch/IPN *có tồn tại và hành xử
   ra sao*. Bật `mode=fake` không mở cờ ở lớp 1/2; tắt nhận-mới
   không đổi cờ quảng bá hay guard; xoay khóa không đổi cả ba lớp
   còn lại.

Xuất vé (`TICKETING_MODE=fake`, OTA-056) là công tắc riêng nữa,
cùng nguyên tắc fail-closed/fail-fast trong production.

## Chính sách truy cập

| Đường | Xác thực | Ghi chú |
|---|---|---|
| Tạo giao dịch `POST .../payment-transactions` | Session khách (cookie ký) + CSRF token, giao dịch thuộc session của đơn | Số tiền lấy từ snapshot phía server, body bị bỏ qua (OTA-053) |
| Đọc trạng thái `GET .../payment-status` | Session khách, phạm vi đúng session (sai session → `404`) | Chỉ trả trạng thái/số tiền/hạn, không trả redirect/mã giao dịch (OTA-058) |
| IPN `POST /api/v1/payment-gateway/ipn` | Không session/CSRF (server-to-server); chữ ký HMAC-SHA256 + merchant id là xác thực | Mọi lỗi xác thực = một `400` chung chung, không ghi gì, không lộ giao dịch có tồn tại hay khóa nào khớp (OTA-054/064) |
| Đối soát + ghi hoàn (support) | Bearer token nhân viên (`SUPPORT_STAFF`) + phạm vi người phụ trách/trưởng ca, có audit | Kết quả truy vấn vẫn phải ký HMAC như IPN; URL quay lại của trình duyệt không bao giờ đổi trạng thái (OTA-055) |
| Bàn vận hành (support view/actions) | Bearer token nhân viên như trên | Action suy ra theo mode + trạng thái giao dịch; tắt nhận-mới không gỡ action kết toán giao dịch cũ (OTA-060/064) |

## Giới hạn hiện tại

- **Fake-only**: redirect `.invalid`, không cổng thật/sandbox, không
  thu tiền thật, không hoàn tiền thật (ghi hoàn chỉ là ghi nhận bằng
  chứng, OTA-055). Chưa có IP whitelist, thuật toán chữ ký, chính
  sách retry/ack hay cửa sổ đối soát của cổng thật — tất cả chờ hợp
  đồng + sandbox (OTA-002/051) và phải QA lại khi tích hợp.
- Cờ nhận-mới và previous secret hiện chỉ có tác dụng trong
  `mode=fake` ngoài production; chúng là cơ chế vận hành đã kiểm
  chứng trên cổng giả, chưa phải bằng chứng sẵn sàng thu tiền thật.
- Đổi cấu hình cần restart API (đọc một lần lúc khởi động); chưa có
  đổi nóng qua DB/admin UI, và cố ý không đưa secret vào
  `SystemConfig`.
- Test: `apps/api/test/payment-gateway-config.test.ts` (tắt nhận-mới
  → `503` không ghi nhưng IPN/đối soát/hoàn/status của giao dịch cũ
  vẫn chạy; previous ký được, khóa lạ `400` chung chung không ghi;
  previous ngắn/trùng fail-fast; parsing env `false`/không đặt;
  mode tắt vẫn `404`).
