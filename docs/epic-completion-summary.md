# OTA-000 — Tổng kết epic OTA vé máy bay nội địa (S0–S5)

## Biên bản tổng kết theo ủy quyền PO

PM (Muse) tổng kết epic OTA-000 (#1) theo toàn quyền quyết định Nguyen trao
ngày 2026-12-10 và chỉ đạo tối 2026-12-12 "hoàn thiện theo plan cho a trước".
Đây là bản tổng kết của PM theo ủy quyền, không phải chữ ký duyệt trực tiếp
của PO; Nguyen có thể thay đổi hoặc hủy bất kỳ quyết định nào trong đây.

Phạm vi đã hoàn thiện là toàn bộ phần làm được theo plan với dữ liệu giả
(fake/mock): **không mở quyền đặt vé thật, không thu tiền thật, không xuất
vé thật**. Capability guard OTA-045 vẫn tắt mặc định
(`PAYMENT_TICKETING_CAPABILITY` khác `verified` thì payment/ticketing bị ép
tắt); chỉ khi đối tác thật sẵn sàng và PO duyệt riêng mới được bật.

## Trạng thái backlog

- Backlog gốc OTA-001 → OTA-075 (issue #2 → #76): **74/75 đã đóng** sau QA
  độc lập. Ngoại lệ duy nhất: OTA-002 (#3) — xác minh API BGT và quyền thử
  nghiệm — còn mở vì chờ đối tác (sandbox/quyền), xem mục External bên dưới.
- Issue phát sinh ngoài backlog (QA, UAT, demo) đều đã đóng sau QA, trừ
  #98 — UAT khứ hồi đối chiếu vòng đời PNR qua Retrieve — còn mở chờ mở bán
  khứ hồi thật.
- Các mục PO từng chờ duyệt đã chốt theo ủy quyền kèm biên bản trung thực
  trong từng tài liệu: nội dung OTA-013 (#14), bảng phí OTA-026 (#27), quy
  trình ngoại lệ OTA-038 (#39), nghiệm thu giữ chỗ OTA-050 (#51), quy trình
  bán/hoàn OTA-051 (#52), nghiệm thu thu/hoàn OTA-063 (#64), phạm vi + mô
  hình thu tiền OTA-001 (#2), khuyến nghị pilot OTA-075 (#76).

## Đối chiếu mốc plan

| Mốc | Kết quả | Ghi chú |
|---|---|---|
| S0 — Demo dữ liệu giả HAN→SGN | Đạt | Tìm → gói cước → khách → rà soát → giữ chỗ HELD → tải lại thấy đơn; đổi giá phải xác nhận; mất phản hồi → UNKNOWN → đối soát ra HELD, không trùng lệnh (freeze `4066c40`, tag `demo-20261211`) |
| S1 — Nền tảng + tích hợp giả lập | Đạt (fake/mock) | SystemConfig trong DB (`GET /api/v1/system-config`, brand "Muse Travel"), catalog 23 sân bay (22 active, SQH tắt) + 5 hãng VN/VJ/QH/VU/BL, adapter Airdata nghiên cứu search thật trên dev (chỉ search/metadata, không book/issue) |
| S2 — Luồng lõi | Đạt (fake/mock) | Báo giá/hạn, chống trùng Idempotency-Key + outbox, UNKNOWN/PARTIAL, tra cứu đơn OTP ngoài phiên, console hỗ trợ, phân quyền support/support_lead |
| S3 — Nghiệm thu giữ chỗ | Đạt (fake/mock) | Biên bản OTA-050 (#51); chưa thu tiền thật, guard OTA-045 tắt |
| S4 — Thu/hoàn giả lập | Đạt (fake/mock) | IPN HMAC, LATE_PAID mở ca, hoàn `recordedOnly:true` không vượt số đã trả, đối soát `REC-*` có chủ xử lý, nghiệm thu OTA-063 (#64) |
| S5 — Pilot có giới hạn | Khuyến nghị đã chốt | Chỉ pilot nội bộ giới hạn fake/mock theo OTA-075 (#76): trần P0 10 đơn đối soát từng đơn → P1 20/ngày → P2 50/ngày, kill-switch OTA-074. **Chưa duyệt pilot bán thật** |

## Bằng chứng kiểm chứng

- Tại commit tổng kết này, bộ kiểm tra tự động chạy thật trên VM: lint,
  typecheck (4 package + e2e), test toàn repo và build 4/4 đều PASS; số
  test chính xác ghi trong comment bằng chứng của issue #1 và issue [QA]
  tương ứng (không ghi cứng số vào tài liệu để tránh lệch khi thêm test).
- Mỗi task dev đều có issue [QA] độc lập riêng; QA chạy lại test thật,
  đối chiếu acceptance criteria và probe đối kháng trước khi đóng cả hai
  issue. Dữ liệu test là dữ liệu giả; không secret/PNR/OTP thật trong
  code, issue hay log.
- Chưa chứng minh được trên VM: `docker compose up` thật (VM không pull
  được image / không có compose plugin) — kiểm chứng khi chuẩn bị bản
  100%/pilot trên máy chủ thật, theo quyết định của Nguyen tối 2026-12-12
  (bỏ qua lịch demo sếp, xong 100% mới demo).

## External còn chờ — điều kiện để đạt 100% bán thật

Các mục sau **chưa đạt** và không được tự bịa; cần Nguyen/đối tác cung cấp:

1. **OTA-002 (#3)** — đầu mối BGT, sandbox/UAT và phạm vi quyền của khóa
   Airdata (book/retrieve/issue). Hiện chỉ dùng search/metadata trên dev;
   chưa gọi book/issue/cancel thật.
2. **#98** — UAT khứ hồi thật đối chiếu vòng đời PNR qua Retrieve, chờ mở
   bán khứ hồi.
3. Cổng thanh toán thật + đơn vị thu tiền/xuất hóa đơn (pháp nhân, tài
   khoản) — hiện chỉ là vai trò trong quy trình, chưa điền số thật.
4. Nguồn catalog sân bay/hãng có giấy phép (bản hiện tại tự biên soạn).
5. `docker compose up` thật trên máy chủ công ty + trình duyệt thật/mobile.
6. Roster trực thật (người/số điện thoại) thay mặc định vai trò 08:00–22:00
   của OTA-038/051; kênh hỗ trợ thật điền vào SystemConfig.

Khi các mục trên sẵn sàng: chạy lại nghiệm thu giữ chỗ (OTA-050) và thu/hoàn
(OTA-063) trên sandbox thật, đóng #3/#98, rồi mới xét bật capability guard
OTA-045 và pilot bán thật theo OTA-075.

## Kết luận

Phần việc theo plan mà đội tự làm được đã hoàn thiện và QA đạt; epic
OTA-000 đóng ở trạng thái "hoàn thiện theo plan (fake/mock), chờ external
để bán thật". Hai issue còn mở duy nhất là #3 (OTA-002, BGT) và #98 (UAT
khứ hồi thật).
