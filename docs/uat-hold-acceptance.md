# Biên bản nghiệm thu giữ chỗ BGT (OTA-050, issue #51)

Ngày nghiệm thu: 2026-12-12. Người thực hiện QA: QA agent (đội OTA).
Phạm vi: đối chiếu dữ liệu UAT, chạy một phần (partial), đổi giá, hết
hạn, lỗi mail — theo issue #51. Điều kiện nghiệm thu của issue: PO và
QA ký biên bản, P0 đạt toàn bộ, không bật thu tiền, đính kèm bằng chứng
đã loại dữ liệu nhạy cảm.

## Phương pháp và giới hạn phạm vi

Chưa có hợp đồng/sandbox BGT-Airdata thật (issue gắn `needs:external`),
nên toàn bộ kịch bản P0 dưới đây nghiệm thu bằng **FakeFlightProvider /
fake / mock** trên Postgres tạm + API/worker bản build thật, dữ liệu
khách giả. Không đặt vé thật, không thu tiền thật, không xuất vé thật,
không gọi BGT/Airdata book/issue/cancel trong lượt nghiệm thu này.
Phần chỉ kiểm chứng được với BGT thật liệt kê ở mục "Chưa kiểm chứng"
— các mục đó **chưa đạt/chưa kiểm chứng**, không suy diễn từ fake.

Baseline trên `main` tại thời điểm nghiệm thu (chạy thật, binary trong
`node_modules/.bin` vì pnpm không trên PATH):

- Lint (`eslint .`): PASS
- Typecheck 4/4 (contracts, api, worker, web): PASS
- Test toàn suite: **323/323** (contracts 1, api 154, worker 81, web 87)
- Build 4/4 (tsc contracts/api/worker, vite web): PASS
- Docker/compose: không chạy trên VM nghiệm thu (đã biết từ các lượt
  trước); không claim đạt ở biên bản này.

Probe UAT độc lập (ngoài repo, `hidden_files/qa050/probe.mjs` của đội
QA): **33/33 PASS**, 0 fail. Probe tạo đơn qua HTTP API thật
(search → quote → order → book), worker xử lý hold/đối soát/hết hạn,
outbox thông báo với sender giả (thất bại/thành công có kiểm soát),
đối chiếu trực tiếp Postgres. DB/role tạm đã xoá sau khi chạy.

## Bảng P0 từng kịch bản

| # | Kịch bản P0 | Kết quả (fake) | Bằng chứng |
|---|---|---|---|
| a | Giữ chỗ thành công → `HELD`; đối chiếu tổng tiền/khách/chặng giữa quote–order–notification | ĐẠT | Probe: đơn 2 khách HAN→SGN, `HELD` có PNR + `pay_by`/`hold_until`; tổng tiền quote = order = booked = payload `ORDER_HELD`; số khách 2 và tuyến HAN–SGN khớp order view + notification; đúng 1 hold command, `ORDER_HELD` ×1 + nhắc hạn đã hẹn |
| b | Đổi giá trước khi gửi → `PRICE_CHANGED`, phải xác nhận mới giữ được, không đơn ma | ĐẠT | Probe: quote `PRICE_CHANGED` giá mới > giá cũ; tạo đơn trước khi accept bị chặn 422 và số đơn trong DB không tăng; accept → `ACTIVE`, tạo đơn đúng tổng tiền đã xác nhận |
| c | Mất phản hồi → `UNKNOWN` → đối soát ra `HELD`, không trùng lệnh Book | ĐẠT | Probe: sau dispatch đầu đơn `UNKNOWN`; worker đối soát → `HELD` có PNR; đúng 1 hold command; có bản ghi reconciliation log |
| d | Một phần nhiều PNR: chiều đi `HELD`, chiều về `REJECTED` → `PARTIAL`, khóa thanh toán, chuyển hỗ trợ | ĐẠT | Probe: 2 leg đúng trạng thái, mỗi leg 2 khách; `pay_by`/khóa thanh toán NULL, `paymentBlocked=true`, `payBy=null`, đã escalate hỗ trợ; chỉ thông báo `ORDER_PARTIAL` |
| e | Hết hạn: quote hết hạn và đơn quá `pay_by` → trạng thái/hướng dẫn đúng, không thu tiền | ĐẠT | Probe: quote hết hạn → 410 `QUOTE_EXPIRED` kèm hướng dẫn báo giá lại, không tạo đơn; đơn `HELD` quá `pay_by` → worker chuyển `EXPIRED`, có thông báo `ORDER_EXPIRED`, order view có `nextStep` hướng dẫn và không có action thanh toán |
| f | Lỗi mail/thông báo: gửi thất bại → retry/dead-letter, đơn không mất, không gửi trùng khi retry thành công | ĐẠT | Probe sender giả: lần gửi lỗi ghi `attempts=1`, còn `PENDING`, có backoff, đơn vẫn `HELD`; retry thành công đúng 1 lần gửi → `SENT`, poll sau không gửi trùng; thư gửi ra không chứa PNR đầy đủ/DOB; thông báo chạm giới hạn attempts → `FAILED` (dead-letter), đơn vẫn nguyên `PARTIAL` |
| g | Không bật thu tiền: system-config payment/ticketing tắt, route pay/IPN/xuất vé không tồn tại | ĐẠT | Probe: `GET /api/v1/system-config` trả `featureFlags.payment=false`, `ticketing=false`, `hold=true`; POST `/orders/x/pay`, `/payments`, `/payments/ipn`, `/orders/x/ticket`, `/orders/x/issue-ticket`, `/checkout` đều 404 (đã kèm CSRF hợp lệ) |
| — | Vệ sinh dữ liệu bằng chứng: không PII/PNR thật trong event/reconciliation/notification | ĐẠT | Probe quét toàn bộ payload: không email/SĐT/DOB/tên khách giả xuất hiện; dữ liệu nghiệm thu 100% là dữ liệu giả |

Kết luận P0 trên fake/mock: **đạt toàn bộ 7/7 kịch bản (a–g)**,
không bật thu tiền. Biên bản này được chốt ở phạm vi fake/mock theo
ủy quyền PO (mục "Biên bản chốt" bên dưới); phần kiểm chứng với BGT
thật vẫn chưa đạt và không được suy diễn từ kết quả fake.

## Chưa kiểm chứng (thiếu BGT-Airdata thật)

Các mục sau **chưa đạt/chưa kiểm chứng** và chỉ làm được khi có hợp
đồng + sandbox/UAT của BGT-Airdata cùng phạm vi quyền book/issue được
PO xác nhận:

- Đối chiếu dữ liệu UAT thật của BGT (giá, điều kiện vé, hạn giữ thật,
  PNR thật) với dữ liệu hệ thống hiển thị/lưu.
- Giữ chỗ thật trên sandbox: thời gian giữ, gia hạn/hủy giữ, hành vi
  khi hãng đổi giá/đổi lịch sau giữ trên dữ liệu thật.
- Mất phản hồi/đối soát với BGT thật (tra cứu theo mã tham chiếu,
  idempotency phía BGT), gồm trường hợp một phần nhiều PNR thật.
- Mail/thông báo thật: nhà cung cấp email/SMS thật, bounce, spam,
  mẫu thư thật (hiện `NOTIFY_MODE=fake`, chỉ log bản đã che).
- Thu tiền/xuất vé: cố ý **không bật**; chỉ xét sau OTA-051 và các
  task cổng thanh toán/đại lý xuất vé (OTA-053→056) nghiệm thu sandbox.

Khi có sandbox BGT, chạy lại đúng bảng P0 này trên UAT thật và bổ sung
biên bản (không sửa kết luận fake thành kết luận thật). Việc chạy lại
trên BGT thật theo dõi ở issue #3 (sandbox/quyền BGT-Airdata) và #98
(UAT khứ hồi thật); đóng #51 ở phạm vi fake/mock không đóng các việc
external đó và không mở quyền đặt vé/thu tiền/xuất vé thật.

## Biên bản chốt (2026-12-12 tối, theo ủy quyền PO)

- Người chốt: Muse (PM đội OTA), theo toàn quyền quyết định Nguyen
  trao ngày 2026-12-10 và chỉ đạo tối 2026-12-12 "hoàn thiện theo
  plan cho a trước". Đây là chốt theo ủy quyền, **không phải chữ ký
  duyệt trực tiếp của PO**; không giả mạo chữ ký PO.
- Phạm vi chốt: nghiệm thu giữ chỗ trên **fake/mock** cho demo/pilot
  nội bộ — P0 đạt toàn bộ 7/7 kịch bản (a–g), probe UAT độc lập
  33/33, bằng chứng đã loại dữ liệu nhạy cảm (dữ liệu giả 100%).
  Dependency OTA-037/043/044/047/048 đã đóng nghiệm thu trước khi
  chốt.
- Không bật thu tiền: capability guard OTA-045 mặc định `disabled`;
  payment/ticketing bị ép tắt trong cấu hình công bố khi chưa có
  `PAYMENT_TICKETING_CAPABILITY=verified` (chỉ đặt sau quyết định
  OTA-051 + nghiệm thu sandbox cổng thanh toán/xuất vé). Chốt biên
  bản này không tự mở thu tiền/xuất vé thật.
- Phần BGT thật ở mục "Chưa kiểm chứng" giữ nguyên là **chưa đạt**:
  chỉ nghiệm thu lại khi có hợp đồng + sandbox/UAT BGT-Airdata và
  phạm vi quyền book/issue được xác nhận (#3, #98). Nếu kết quả
  trên BGT thật khác fake, mở issue sửa chữa riêng, không sửa ngược
  kết luận fake thành kết luận thật.
- Nguyen có thể thay đổi/hủy chốt này bất cứ lúc nào; thay đổi ghi
  bổ sung vào biên bản, không xóa lịch sử.

## Ký nghiệm thu

- QA: đã ký — QA agent đội OTA, ngày 2026-12-12. (P0 fake/mock đạt
  7/7, probe 33/33, baseline 323/323; phần BGT thật chưa kiểm chứng
  như trên; không bật thu tiền.)
- PM chốt theo ủy quyền PO: Muse (PM), ngày 2026-12-12 — theo toàn
  quyền 2026-12-10 + chỉ đạo hoàn thiện theo plan 2026-12-12, không
  phải chữ ký duyệt trực tiếp của PO (Nguyen). Phạm vi fake/mock
  demo/pilot; BGT thật chờ #3/#98.
