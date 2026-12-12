# Quy tắc giá và điều kiện bán — OTA-026 (bản chốt v1.0, theo ủy quyền PO)

> **Trạng thái:** BẢN CHỐT v1.0 theo ủy quyền PO (xem "Biên bản chốt" dưới
> đây). Số liệu dưới đây đã đối soát đến 1 đồng với code trên `main`
> (test `apps/api/test/pricing-rules.test.ts`). OTA-013 (#14, nội dung khách
> hàng) đã đóng; phần phụ thuộc BGT thật (OTA-002, #3) vẫn ghi rõ
> "chờ đối tác" ở §7 và không được coi là đã chốt để bán thật.

## Biên bản chốt (OTA-026, #27)

| Hạng mục | Nội dung |
|---|---|
| Ngày chốt | 2026-12-12 |
| Người chốt | Muse (PM), **theo ủy quyền** của Nguyen/PO |
| Căn cứ ủy quyền | Tối 2026-12-12 Nguyen giao đội "hoàn thiện theo plan" và trao toàn quyền quyết định cho dự án OTA, không chờ duyệt từng mục PO. Đây là quyết định theo ủy quyền đó, **không phải chữ ký duyệt trực tiếp của PO**; PO có thể thay đổi bất kỳ mức nào ở §2 bất cứ lúc nào theo §8. |
| Nội dung chốt | Mức phí dịch vụ, tỉ lệ giá CHD/INF, làm tròn, hiển thị tách dòng, hạn tìm/báo giá/giữ chỗ và quy tắc giá đổi ở §1–§6 — giữ nguyên đúng bản nháp v1.0 (commit `4495552`) đã đối soát số đến 1 đồng. |
| Phạm vi hiệu lực | Mặc định của sản phẩm cho demo/pilot với dữ liệu giả lập. Trước khi bán thật phải có xác nhận của đối tác về fare-rules + tách thuế nguồn (§7) và quyết định thu tiền/xuất vé/hóa đơn (OTA-051/OTA-063); bản chốt này không tự mở các cổng đó. |

Nguồn: Plan §05 (Mục 05 / Trải nghiệm), `apps/api/src/domain.ts`
(`pricePackage`), `apps/api/src/app.ts` (hạn tìm/báo giá),
`apps/worker/src/hold.ts` (hạn giữ chỗ), `docs/airdata-adapter.md` §8,
`packages/contracts/src/index.ts` (`DEFAULT_SYSTEM_CONFIG`).

## 1. Nguyên tắc chung

| Quy tắc | Nội dung |
|---|---|
| Đồng tiền | VND, **số nguyên**. Không dùng số thập phân cho tiền. |
| Ai tính tổng | Chỉ BE tính và lưu tổng. FE chỉ gửi lại tổng khách đã thấy để BE đối chiếu (`expectedTotalPriceVnd`, OTA-019). |
| Công thức tổng | `tổng = Σ dòng giá theo nhóm khách + phí dịch vụ`. Bất đẳng thức này được kiểm tra lại ở mọi bước tạo báo giá/đơn (OTA-019: lệch → `422 TOTAL_MISMATCH`, không tạo đơn). |
| Giá đã gồm thuế | Giá nguồn giả lập là **giá đã gồm thuế và phí nguồn** — tuyệt đối không cộng thuế lần nữa (Plan §05). Không có dòng thuế riêng trong tổng hiện tại. |
| Làm tròn | Mọi đơn giá làm tròn đến **1.000đ gần nhất** (nửa lên, `Math.round`). Tổng chỉ cộng các dòng đã làm tròn. |
| Hiển thị phí | Tách dòng riêng (`serviceFeeDisplay: "separate"` trong SystemConfig): khách thấy giá vé từng nhóm + phí dịch vụ riêng, rồi mới thấy tổng. |

## 2. Bảng phí dịch vụ (mức đã chốt v1.0)

| Khoản | Mức | Ghi chú |
|---|---|---|
| Phí dịch vụ | **50.000đ / người lớn (ADT) và 50.000đ / trẻ em (CHD)** | Trẻ sơ sinh (INF) **miễn phí dịch vụ**. Phí không đổi khi giá vé đổi (kịch bản đổi giá chỉ tăng dòng giá, xem §5). |
| Giá trẻ em (CHD) | **75%** giá người lớn (làm tròn 1.000đ) | |
| Giá trẻ sơ sinh (INF) | **10%** giá người lớn (làm tròn 1.000đ) | |
| Giảm giá / ưu đãi | **0đ** (chưa có chương trình giảm giá) | Khi có ưu đãi, trừ vào dòng "Dịch vụ và ưu đãi" trước khi cộng tổng, theo mẫu Plan §05. |

Phí dịch vụ và tỉ lệ nhóm khách **không hard-code ở FE**: BE tính từ
`SERVICE_FEE_PER_PASSENGER_VND` và `pricePackage`; phiên bản phí tại thời
điểm tìm được lưu vào `feeVersion` của lượt tìm (OTA-018) để đối soát sau này.

## 3. Ví dụ minh họa (đối soát đến 1 đồng)

### 3.1 VJ120 HAN→SGN, 1 người lớn

| Gói | Giá vé | Phí dịch vụ | Tổng khách trả |
|---|---|---|---|
| Eco Light | 990.000đ | 50.000đ | **1.040.000đ** |
| Eco Plus | 1.170.000đ (990.000 + 180.000) | 50.000đ | **1.220.000đ** |

### 3.2 VJ120 Eco Light, 2 người lớn + 1 trẻ em + 1 trẻ sơ sinh

| Nhóm | Đơn giá | Số lượng | Thành tiền |
|---|---|---|---|
| ADT | 990.000đ | 2 | 1.980.000đ |
| CHD (75%) | 743.000đ (742.500 làm tròn lên) | 1 | 743.000đ |
| INF (10%) | 99.000đ | 1 | 99.000đ |
| **Cộng dòng giá** | | | **2.822.000đ** |
| Phí dịch vụ (50.000 × 3, INF miễn) | | | 150.000đ |
| **Tổng** | | | **2.972.000đ** |

### 3.3 VN210 06:00 HAN→SGN, 1 người lớn

| Gói | Giá vé | Phí dịch vụ | Tổng |
|---|---|---|---|
| Eco Tiết kiệm | 1.450.000đ | 50.000đ | **1.500.000đ** |
| Eco Linh hoạt | 1.800.000đ (1.450.000 + 350.000) | 50.000đ | **1.850.000đ** |

### 3.4 Làm tròn (cạnh biên)

| Trường hợp | Cách tính | Kết quả |
|---|---|---|
| CHD của giá gốc 999.000đ | 749.250 → làm tròn 1.000đ | 749.000đ |
| INF của giá gốc 999.000đ | 99.900 → làm tròn 1.000đ | 100.000đ |
| ADT giá gốc 999.500đ | 999.500 → làm tròn 1.000đ | 1.000.000đ |

## 4. Điều kiện vé theo gói (dữ liệu giả lập)

| Gói | Hành lý ký gửi | Xách tay | Đổi ngày | Hoàn vé |
|---|---|---|---|---|
| Eco Tiết kiệm (ECO_SAVER) | 0 kg | 7 kg | Được, có phí | **Không hoàn** |
| Eco Linh hoạt (ECO_FLEX) | 23 kg (1 kiện) | 10 kg | Được, miễn phí chênh lệch | **Được, có phí** |
| Eco Light (VJ) | 0 kg | 7 kg | Được, có phí | **Không hoàn** |
| Eco Plus (VJ) | 20 kg (1 kiện) | 7 kg | Được, có phí | **Không hoàn** |

Điều kiện trên là **mô tả của gói giả lập** để demo; điều kiện thật theo
hãng phải lấy từ BGT (xem §7, "chờ đối tác").

## 5. Hạn và quy tắc khi giá thay đổi

| Mốc | Hạn | Hết hạn thì sao |
|---|---|---|
| Kết quả tìm kiếm | **30 phút** | Tìm lại; báo giá từ lượt tìm cũ → `410 SEARCH_EXPIRED`. |
| Báo giá (quote) | **15 phút** | Tạo báo giá mới; đơn dùng báo giá cũ → `410 QUOTE_EXPIRED`. |
| Giữ chỗ (HELD) | **2 giờ** (`hold_until`) | Sau hạn phải thanh toán/xuất vé theo quy trình S3–S4; hiện tại cờ `payment`/`ticketing` đang **tắt** (xem §6). |

**Giá tăng khi tạo báo giá** (kịch bản demo `price-change`): dòng giá ×1,08
(làm tròn 1.000đ), **phí dịch vụ không đổi**. Báo giá mới có trạng thái
`PRICE_CHANGED`, ghi cả giá cũ và giá mới; chỉ gửi lệnh giữ chỗ khi khách
đồng ý giá mới. Ví dụ: VJ120 Eco Light 1 ADT 1.040.000đ → 1.119.000đ
(giá vé 990.000 → 1.069.000, chênh +79.000đ); VN210 ECO 1 ADT 1.500.000đ →
1.616.000đ (giá vé 1.450.000 → 1.566.000, chênh +116.000đ).

**Giá giảm hoặc mất quyền lợi** (Plan §05): hiển thị điều thay đổi, yêu cầu
khách rà soát lại; lưu phiên bản điều kiện + thời điểm chấp thuận. (Fake
provider hiện chưa có kịch bản giảm giá.)

**Hết chỗ hoặc không kiểm chứng được tổng:** khóa thao tác đặt cho lựa chọn
đó (`409 SOLD_OUT`, hoặc `422 TOTAL_MISMATCH` khi tổng lệch), giữ nguyên bộ
lọc, cho khách chọn chuyến khác. Không bao giờ đặt vé trên tổng chưa kiểm chứng.

## 6. Phân biệt "đã giữ chỗ" với "đã thu tiền" và "có vé"

| Trạng thái | Ý nghĩa | Tiền đã thu? | Vé đã xuất? |
|---|---|---|---|
| DRAFT | Đơn đã lưu, chưa giữ chỗ | Chưa | Chưa |
| PENDING | Đang gửi lệnh giữ chỗ | Chưa | Chưa |
| HELD | **Đã giữ chỗ** (có mã giữ, hạn 2 giờ) | **Chưa** | **Chưa** |
| UNKNOWN | Mất phản hồi, đang đối soát (không gửi lại Book) | Chưa | Chưa |
| REJECTED | Hãng từ chối giữ chỗ | Chưa | Chưa |

Mặc định hệ thống **chỉ dừng ở giữ chỗ**: cờ `payment: false`,
`ticketing: false` trong SystemConfig mặc định, và capability gate phía BE
(`apps/api/src/payment-capability.ts`) ép hai cờ này tắt khi chưa đủ điều
kiện vận hành thật — cấu hình trong DB không tự mở được thu tiền/xuất vé.
Luồng thu/hoàn/xuất vé giả lập (fake) đã có để kiểm chứng quy trình S3–S4;
thu tiền thật, xuất vé thật, hoàn tiền thật vẫn cần đối tác + quyết định
vận hành riêng (OTA-051/OTA-063), không suy ra từ bảng phí này.

## 7. Chưa chốt — chờ đối tác (không nằm trong bản chốt này)

| Hạng mục | Trạng thái | Cần gì để chốt |
|---|---|---|
| Điều kiện vé thật theo hãng (đổi/hoàn, phí đổi) | **Chờ đối tác** | Airdata `POST /flights/fare-rules` hiện trả 400 (VN1A/VU) / 500 `Method not implemented` (VJ/9G) — chưa dùng được; tạm lấy điều kiện từ `penalties` trong search (`docs/airdata-adapter.md` §8). Cần BGT xác nhận thao tác lấy điều kiện vé. |
| Tách thuế nguồn (netFare/tax/surcharge) | **Chờ đối tác** | Airdata search trả `netFare/tax/discount/surcharge/total` theo nhóm khách; cần xác nhận: giá nguồn đã gồm thuế chưa, có cộng thuế lần nữa không. Quy tắc hiện tại (giá đã gồm thuế, không cộng thêm) giữ nguyên cho đến khi BGT xác nhận khác. |
| Bên thu tiền, cổng thanh toán, bên xuất vé, bên xuất hóa đơn | **Chờ đối tác** | Quy trình giả lập đã chốt ở S3–S4 (OTA-051, OTA-063); đầu mối thật (đơn vị thu tiền/xuất hóa đơn, cổng thanh toán, quyền xuất vé) chưa có, cần đối tác trước khi bán thật. |
| Mức phí dịch vụ + tỉ lệ nhóm khách (§2) | **Đã chốt theo ủy quyền** | 50.000đ/ADT+CHD, INF miễn, CHD 75%, INF 10% — xem Biên bản chốt. Thay đổi sau này theo §8. |

## 8. Ai duyệt thay đổi phí

1. Người duyệt thay đổi phí: **Nguyen/PO**. Trong phạm vi ủy quyền
   2026-12-12 ("hoàn thiện theo plan", toàn quyền cho dự án OTA), PM được
   chốt thay đổi theo mặc định của plan và phải ghi biên bản rõ
   "chốt theo ủy quyền" kèm bằng chứng vào issue OTA-026 (#27) hoặc issue
   mới — không giả chữ ký PO. Ngoài phạm vi ủy quyền đó, phải có PO duyệt
   trực tiếp trước khi sửa code.
2. Thay đổi phí làm tăng `SystemConfig.version`; lượt tìm mới ghi
   `feeVersion` mới, lượt tìm cũ vẫn đối soát theo phiên bản lúc tìm.
3. Test `apps/api/test/pricing-rules.test.ts` phải cập nhật cùng lúc với
   tài liệu này; test đỏ nghĩa là doc và code đang lệch nhau.
