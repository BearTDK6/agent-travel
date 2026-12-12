# OTA-001 — Phạm vi vé nội địa và mô hình thu tiền

## Biên bản chốt

**BẢN CHỐT v1.0 theo ủy quyền PO** — PM (Muse) chốt ngày 2026-12-12
theo toàn quyền quyết định Nguyen trao ngày 2026-12-10 và chỉ đạo
"hoàn thiện theo plan" ngày 2026-12-12. Đây **không phải chữ ký duyệt
trực tiếp của PO**; Nguyen có thể hủy hoặc thay đổi bất kỳ mục nào,
thay đổi ghi vào tài liệu này kèm ngày và người duyệt. Hiệu lực:
demo/pilot nội bộ. Chốt tài liệu này **không mở quyền đặt vé thật,
thu tiền thật hay xuất vé thật** — các cờ đó vẫn tắt theo capability
guard OTA-045 (`PAYMENT_TICKETING_CAPABILITY` mặc định `disabled`,
ép `payment=false`, `ticketing=false`).

Quyết định SystemConfig của PO ngày 2026-12-10 vẫn nguyên: thương
hiệu, phí hiển thị, loại khách, tuyến nổi bật và kênh hỗ trợ lưu ở
DB bảng `SystemConfig`, FE lấy qua `GET /api/v1/system-config`, mặc
định seed brand "Muse Travel", phí tách dòng, ADT/CHD/INF đều bật.
Không hard-code thương hiệu/phí/kênh hỗ trợ trong code.

## 1. Phạm vi hãng, tuyến, loại khách

| Hạng mục | Hỗ trợ (demo/pilot) | Tắt / chưa hỗ trợ |
|---|---|---|
| Hãng | 5 hãng nội địa VN, VJ, QH, VU, BL (catalog OTA-015) | Hãng quốc tế, hãng chưa có trong catalog |
| Sân bay | 22 sân bay VN đang khai thác trong catalog, `timezone=Asia/Ho_Chi_Minh` | SQH (`active=false`), sân bay quốc tế, mã ngoài catalog bị reject 400 |
| Tuyến mẫu | HAN→SGN một chiều; HAN↔DAD khứ hồi (tuyến nổi bật trong SystemConfig) | Tuyến quốc tế; khứ hồi thật chờ UAT #98 |
| Loại khách | ADT, CHD, INF (bật/tắt qua `passengerTypesEnabled`) | Khách đoàn/đặc biệt ngoài 3 loại trên |
| Nguồn dữ liệu | FakeFlightProvider cho demo; Airdata dev chỉ search/metadata | Đặt vé/xuất vé thật qua BGT/Airdata (OTA-002, #3 còn mở) |

Mỗi tuyến mẫu đều có quyết định hỗ trợ hoặc tắt ở bảng trên; tuyến
ngoài catalog tự động tắt (không tìm được, không đặt được).

## 2. Mô hình thu tiền

- **Đơn vị thu tiền:** pháp nhân vận hành sản phẩm (chủ thương hiệu
  trong SystemConfig) thu tiền khách qua cổng thanh toán; tên pháp
  nhân, mã số thuế và tài khoản nhận tiền **chưa điền** vì chưa có
  hợp đồng cổng — không bịa tên công ty hay số tài khoản. Trước
  pilot thu tiền thật, PO điền pháp nhân thật vào SystemConfig và
  điều khoản, QA đối chiếu lại.
- **Đơn vị xuất vé:** đại lý/BGT có quyền xuất vé qua API nhà cung
  cấp (quyền chờ OTA-002/#3 xác minh); hệ thống chỉ xuất sau khi
  thanh toán khớp và kiểm tra lại giá/trạng thái PNR. Chưa có quyền
  thì không xuất vé, giữ chỗ hết hạn theo quy trình OTA-038/051.
- **Đơn vị xuất hóa đơn:** cùng pháp nhân thu tiền; hóa đơn gồm giá
  vé + phí dịch vụ tách dòng theo bảng phí OTA-026 đã chốt. Chưa
  kết nối hệ thống hóa đơn điện tử — thuộc phần external trước pilot.
- **Cách thu:** tổng tiền do BE tính (VND nguyên), snapshot giá +
  phiên bản phí lưu theo đơn; khách trả một lần đúng tổng đã chốt,
  chênh giá sau giữ khóa thanh toán (`payBy=null`) chờ khách/hỗ trợ
  xác nhận theo OTA-044. Tiền về muộn (LATE_PAID) mở ca hỗ trợ, không
  tự xuất vé, không tự giữ tiền (OTA-051/055). Hoàn tiền không vượt
  số đã trả, ghi nhận `recordedOnly:true` kèm bằng chứng (OTA-063).
- **Phí dịch vụ:** theo bảng phí OTA-026 v1.0 đã chốt (50.000đ ×
  (ADT+CHD), INF miễn), hiển thị tách dòng qua SystemConfig; thay
  đổi phí do Nguyen duyệt, không áp ngược cho báo giá/đơn đã tạo.

## 3. Trách nhiệm từng bước

| Bước | Chịu trách nhiệm | Ghi chú |
|---|---|---|
| Tìm chuyến, báo giá | Hệ thống (API + provider) | Hạn tìm 30', báo giá 15' theo OTA-026 |
| Giữ chỗ | Hệ thống (worker/outbox, chống trùng Book) | Giữ 2h; UNKNOWN đối soát, không gửi lại mù |
| Thu tiền | Pháp nhân vận hành qua cổng thanh toán | Chỉ khi capability guard verified + sandbox QA đạt |
| Xuất vé | Đại lý/BGT có quyền | Kiểm tra lại PNR trước xuất (OTA-031/037/056) |
| Hỗ trợ, ngoại lệ | Vai trò support/support_lead, SLA OTA-038 | Kênh từ SystemConfig, không bịa số trực |
| Hoàn tiền, đối soát | support_lead duyệt tiền, support chứng từ | Mẫu REC-* OTA-065, chênh lệch chưa kết luận không đóng kỳ |
| Thay đổi phạm vi/phí | Nguyen (PO) duyệt | Cập nhật tài liệu này + SystemConfig có version/audit |

## 4. Giới hạn external còn lại (chưa đạt, không tự bịa)

- OTA-002 (#3): quyền book/issue và sandbox/UAT của BGT/Airdata chưa
  được xác nhận — chưa gọi book/issue thật.
- #98: UAT khứ hồi đối chiếu vòng đời PNR qua Retrieve chờ mở bán
  khứ hồi thật.
- Cổng thanh toán, pháp nhân thu tiền/xuất hóa đơn, hệ thống hóa đơn
  điện tử: chưa có hợp đồng/sandbox; capability guard giữ tắt.
- Danh mục sân bay/hãng tự biên soạn, chưa có giấy phép nguồn dữ
  liệu (docs/catalog.md) — đối chiếu khi tích hợp thật.

Khi các mục trên có đối tác thật: chạy lại nghiệm thu OTA-050/063
trên sandbox, điền pháp nhân/kênh thật vào SystemConfig, rồi mới
xét bật `PAYMENT_TICKETING_CAPABILITY=verified`.
