# So sánh gói và chọn cặp vé (OTA-023)

Màn kết quả (`apps/web/src/App.tsx` → `ResultsScreen`) và logic thuần
(`apps/web/src/logic.ts`). Không đổi API/DB/worker/contracts.

## So sánh gói cước

Mỗi chuyến có nút **"So sánh N gói cước"** mở bảng so sánh các gói của
chuyến đó — một cột mỗi gói, các hàng:

| Hàng | Nguồn |
|---|---|
| Giá vé (trước phí) | `totalPriceVnd − serviceFeeVnd` |
| Phí dịch vụ | `serviceFeeVnd` |
| Tổng | `totalPriceVnd` — số tiền khách trả |
| Hành lý ký gửi / xách tay | `baggageKg` / `cabinBaggageKg` |
| Đổi lịch / Hoàn vé | `conditions.changeable` / `conditions.refundable` |

Hàm thuần `comparePackages(offer)` trong `logic.ts` tính các hàng này;
bảng chỉ hiển thị lại dữ liệu API đã trả — FE không tự tính giá. Mỗi cột
có nút "Chọn gói này" với đúng luồng tạo báo giá hiện tại (OTA-019).
Bảng chỉ hiện khi chuyến có từ 2 gói trở lên; dữ liệu giả mỗi chuyến có
Eco Light / Eco Plus nên nút hiện được trên demo.

## Chọn cặp vé — quy tắc ghép cặp

Một "cặp vé" là hai chặng đã chọn: `{ outbound, returnLeg }`
(`PairSelection` trong `logic.ts`). Cặp chỉ hợp lệ khi cả hai điều kiện
đúng:

1. **Tuyến ngược:** chiều về bay từ điểm đến của chuyến đi về lại điểm đi
   (`return.origin === outbound.destination` và ngược lại).
2. **Thời gian:** chiều về khởi hành **sau** khi chuyến đi đã đến nơi
   (`return.departureAt > outbound.arrivalAt`). Khởi hành đúng giờ đến
   cũng chưa đủ — phải sau giờ đến.

`validatePair` trả `null` khi hợp lệ, ngược lại trả lý do tiếng Việt;
`isValidPair` là dạng boolean. `pairAfterOutboundChange` áp dụng quy tắc
khi người dùng đổi chuyến đi: chiều về còn hợp lệ thì giữ nguyên, không
còn hợp lệ thì bị hủy chọn và hàm báo `invalidatedReturn: true` — không
bao giờ giữ lặng lẽ một cặp không hợp lệ. `pairTotalVnd` cộng tổng hai
chặng (chỉ chuyến đi khi chưa có chiều về).

## Khứ hồi chưa bật trong giao diện demo

Bản demo hiện chỉ bán **một chiều** (FakeFlightProvider chỉ sinh chuyến
một chiều; `OTA-DEV-AGENT-PROMPT.md` chốt khứ hồi thuộc mốc sau). Vì vậy
giao diện chưa cho chọn chiều về, và bảng so sánh ghi rõ điều này. Quy
tắc cặp đã được kiểm chứng bằng test để sẵn sàng khi có tìm chiều về —
theo plan, chỉ bật ghép cặp độc lập sau kiểm thử giữ một phần và quy
trình xử lý phí.

## Ca kiểm thử

`TEST-CASES.md` (bộ handoff OTA) chưa được giao nên TC-08 được định nghĩa
tại đây và kiểm bằng test trong `apps/web/test/format-logic.test.ts`:

- **TC-08 — So sánh gói và chọn cặp vé:**
  - `comparePackages`: giá trước phí = tổng − phí (1.450.000đ / 1.630.000đ
    cho Eco Light / Eco Plus), phí dịch vụ, tổng, hành lý 0kg / 20kg,
    đổi lịch được, hoàn vé chỉ Eco Plus.
  - Cặp hợp lệ: HAN→SGN 17/12 06:30→08:40 + SGN→HAN 19/12 10:00.
  - Ghép sai chiều (HAN→SGN + HAN→SGN) bị từ chối vì không phải tuyến ngược.
  - Chiều về 17/12 08:00 (trước khi chuyến đi đến 08:40), 07:00 (đang bay),
    và 08:40 (đúng giờ đến) đều bị từ chối; 08:41 được chấp nhận.
  - Đổi chuyến đi sang chuyến đến 20/12 12:00 → chiều về 19/12 bị hủy
    chọn (`invalidatedReturn: true`); đổi sang chuyến đến sớm 07:00 cùng
    ngày → chiều về giữ nguyên.
  - Tổng cặp: chỉ chuyến đi 1.500.000đ; cả cặp 2.700.000đ.
