# QA2 — Checklist test tay luồng nghiệp vụ UI end-to-end (demo S0)

> **Vai:** qa2 (UI / demo flow). **Repo:** `BearTDK6/agent-travel`.
> **Mốc:** demo sếp 09:00 ngày 2026-12-11 (issue #77), web cổng **3000**
> (`docker compose up --build`, mở `http://<server>:3000`).
> **Nền khi viết:** scaffold `main` ở `54ed782`
> (`OTA-014: scaffold pnpm workspace + Docker demo stack (#15)`).
> **Phạm vi đợt này:** chỉ file tài liệu này. Không sửa `apps/web`
> (dev2/dev5 phụ trách), không trùng qa5 (mobile/a11y) — qa2 lo
> **luồng nghiệp vụ UI end-to-end**: tìm → lọc/sắp xếp → chọn gói →
> quote → nhập khách → review → giữ chỗ → xem lại đơn.
>
> ⚠️ **Chưa kiểm chứng trên UI thật.** Khi viết tài liệu này, FE của dev2
> (branch `dev2-fe`) **chưa merge vào `main`**; `apps/web` trên scaffold
> mới chỉ hiển thị thương hiệu từ `system-config` + dòng giới thiệu demo,
> chưa có màn hình tìm/chọn/nhập khách/giữ chỗ. Mọi "kết quả kỳ vọng"
> dưới đây là tiêu chí nghiệm thu viết trước theo kịch bản demo S0
> (một chiều HAN→SGN, `FakeFlightProvider`, guest checkout, VND).
> **Coordinator sẽ giao lượt kiểm chứng thật sau khi dev2 merge**; khi đó
> chạy checklist này trên bản build thật, điền cột Pass/Fail + bằng chứng,
> và sửa tài liệu nếu UI/spec thực tế khác (ghi rõ khác ở đâu, không tự
> nới tiêu chí cho khớp lỗi).

## 1. Nguyên tắc kiểm chứng

1. **Giá/hạn giữ do BE quyết.** FE không tự tính giá tổng, không tự suy
   hạn giữ. Mọi con số tiền trên UI phải khớp response quote/order của
   API (VND, số nguyên, định dạng có dấu phân cách nghìn, vd `1.250.000 ₫`
   hoặc `1.250.000 VND` — nhất quán một kiểu trong toàn luồng).
2. **Không đặt trùng.** Một lần giữ chỗ = một đơn. Double-click, bấm
   Enter lặp, reload giữa lúc gửi, hay mạng chập đều không được tạo hai
   đơn / hai mã giữ chỗ cho cùng một ý định đặt.
3. **`UNKNOWN` là dừng, không đặt lại.** Mất phản hồi khi Book thì UI
   phải nói rõ "chưa xác nhận được, đừng đặt lại", không hiện nút thử
   đặt lại ngay, không đoán mã giữ chỗ.
4. **Dữ liệu giả phải lộ rõ.** Banner dữ liệu giả lập hiện ở mọi bước,
   không có nút thanh toán/xuất vé gây hiểu nhầm là bán vé thật
   (feature flag mặc định: `hold=true`, `payment=false`, `ticketing=false`).
5. **Thương hiệu từ `system-config`.** Tên/tagline/màu/nhãn hỗ trợ lấy từ
   `GET /api/v1/system-config` (seed mặc định "Muse Travel"), không
   hard-code lệch config; API config lỗi thì fallback mặc định, trang
   không vỡ.
6. **Lỗi thân thiện.** Lỗi API/mạng hiển thị tiếng Việt dễ hiểu + hành
   động tiếp theo; không lộ stack trace, mã lỗi kỹ thuật thô, URL nội bộ,
   hay dữ liệu nhạy cảm.
7. **Bằng chứng sạch.** Chỉ dùng dữ liệu khách giả ở mục 3. Ảnh chụp/log
   đính kèm issue phải che email/SĐT/mã giữ chỗ nếu có yếu tố thật;
   không commit ảnh chứa dữ liệu khách thật vào repo.

## 2. Điều kiện trước khi test (preconditions)

| # | Điều kiện | Cách kiểm tra nhanh | Kỳ vọng |
|---|---|---|---|
| P-01 | Stack demo chạy từ clone sạch | `docker compose up --build -d`, chờ healthcheck | `web`, `api`, `worker`, postgres/redis/mongo đều healthy; mở `http://localhost:3000` (hoặc `http://<server>:3000`) ra trang chủ, không trang trắng |
| P-02 | Provider là fake | Xem env/log khởi động API (không chụp secret) | `PROVIDER_MODE=fake`; không gọi hãng/BGT thật |
| P-03 | API sống qua cùng origin | `curl http://localhost:3000/api/v1/system-config` (qua web proxy) và/hoặc `curl http://127.0.0.1:3001/health` trên server | 200, JSON có `brandName`, `passengerTypesEnabled`, `featureFlags` |
| P-04 | Trình duyệt sạch | Cửa sổ ẩn danh / profile mới, xoá localStorage của origin demo | Không dính đơn/phiên tìm kiếm của lượt test trước (trừ case reload có chủ đích) |
| P-05 | Ghi lại bản build | Ghi commit hash đang chạy + giờ bắt đầu (Asia/Ho_Chi_Minh) vào biên bản | Mọi ảnh/báo lỗi truy được về đúng commit |
| P-06 | DevTools sẵn sàng | Mở tab Network (giữ log khi reload nếu cần), Console | Quan sát được request search/quote/book/order và lỗi console |

> Nếu P-01/P-03 fail: dừng checklist UI, báo blocker hạ tầng (qa3/docker
> + dev phụ trách), không kết luận UI pass/fail.

## 3. Dữ liệu test chuẩn (dữ liệu giả, dùng thống nhất mọi lượt)

| Hạng mục | Giá trị |
|---|---|
| Tuyến demo chính | Một chiều **HAN → SGN** |
| Ngày bay | Ngày tương lai gần, cố định cho cả lượt test. Cho demo 2026-12-11: dùng **2026-12-18**. Nếu test vào ngày khác: dùng *hôm nay + 7 ngày* và ghi ngày thực tế vào biên bản. Không dùng ngày quá khứ/hôm nay cho happy path (trừ case validate riêng) |
| Khách happy path | **2 ADT + 1 CHD + 1 INF** (kiểm chứng đủ 3 loại khách trong một đơn). Nếu fake data giới hạn ghế/gói không chứa đủ tổ hợp này, hạ xuống 1 ADT + 1 CHD + 1 INF và ghi rõ lý do; vẫn phải có ít nhất một lượt riêng chỉ 1 ADT |
| ADT 1 (liên hệ) | Họ tên `NGUYEN VAN A`, ngày sinh `1990-05-20`, email `qa2.demo@example.com`, SĐT `0900000001` |
| ADT 2 | Họ tên `TRAN THI B`, ngày sinh `1992-09-15` |
| CHD | Họ tên `NGUYEN VAN C`, ngày sinh `2018-03-10` (8 tuổi vào 2026-12-18 — nằm trong dải trẻ em thông thường 2–dưới 12 tuổi; nếu BE định nghĩa dải khác, ghi lại định nghĩa thực tế) |
| INF | Họ tên `NGUYEN VAN D`, ngày sinh `2025-06-15` (khoảng 18 tháng vào 2026-12-18 — dưới 2 tuổi; đi kèm ADT 1) |
| Gói giá mục tiêu | Ưu tiên chuyến có **hai gói trùng số hiệu chuyến + cùng hạng nhưng khác hành lý** (vd cùng `VNxxx`/hạng phổ thông, một gói 0 kg ký gửi, một gói có ký gửi) để chạy UI-09. Nếu fake data không có cặp như vậy: ghi **BLOCKED-DATA**, không tự bịa kết quả |
| Kịch bản đổi giá | Theo cơ chế fake scenario của dev1/dev2 (tham số/seed/dữ liệu kích hoạt đổi giá giữa quote và book). Nếu chưa có cơ chế kích hoạt: ghi **BLOCKED-SCENARIO** cho UI-11, không bỏ qua lặng lẽ |
| Kịch bản UNKNOWN | Theo cơ chế fake scenario mô phỏng mất phản hồi/timeout khi Book. Nếu chưa có: ghi **BLOCKED-SCENARIO** cho UI-17 |

Quy ước đặt tên bằng chứng: `qa2-UI-<số>-<mô-tả-ngắn>.png`
(vd `qa2-UI-01-trang-chu-banner.png`), video quay màn hình cho case
double-click/đổi giá/UNKNOWN nếu có thể. Mỗi ảnh phải thấy được URL
(hoặc ghi URL kèm theo), trạng thái màn hình và dữ liệu đã nhập.

## 4. Checklist từng bước

Cột **Bằng chứng** là thứ tối thiểu phải chụp/ghi khi chạy thật.
Đánh dấu mỗi bước: `PASS` / `FAIL` / `BLOCKED-DATA` /
`BLOCKED-SCENARIO` / `N/A (lý do)`. Không để trống khi kết luận demo.

### 4.1. Trang chủ, thương hiệu, banner dữ liệu giả

| ID | Bước + dữ liệu nhập | Kết quả kỳ vọng | Bằng chứng cần chụp/ghi |
|---|---|---|---|
| UI-01 | Mở `http://<server>:3000` lần đầu (profile sạch) | Trang tải hoàn chỉnh, không trang trắng/lỗi console nghiêm trọng; thấy form tìm chuyến (điểm đi/đến, ngày, khách, nút tìm) hoặc lối vào tìm chuyến rõ ràng; **banner dữ liệu giả lập** hiện ngay từ đầu, chữ đọc rõ kiểu "Dữ liệu giả lập/demo — chưa bán vé thật" | Ảnh toàn trang + URL; ghi thời gian tải cảm nhận (nhanh/chậm) |
| UI-02 | Đối chiếu thương hiệu với `GET /api/v1/system-config` | Tên hiển thị = `brandName` (mặc định seed `Muse Travel`), tagline/màu chủ đạo/nhãn hỗ trợ (`Hỗ trợ Muse`) khớp config; tuyến nổi bật (nếu hiện) gồm HAN→SGN; không còn tên thương hiệu lạ/hard-code lệch | Ảnh header/footer + JSON system-config đã lọc (chỉ các trường thương hiệu) |
| UI-03 | Kiểm tra feature flag trên UI: tìm nút thanh toán/xuất vé | Với `payment=false`, `ticketing=false`: **không** có nút "Thanh toán"/"Xuất vé" hoạt động như bán thật; CTA cuối luồng là giữ chỗ; nếu có chỗ nhắc thanh toán thì ghi rõ chưa mở ở demo | Ảnh CTA cuối luồng (chụp lại ở bước review) + ghi nhận ở bước này |
| UI-04 | (Nếu làm được an toàn trên máy test) Chặn/làm lỗi request `system-config` rồi reload | Trang vẫn hiện với thương hiệu mặc định Muse (fallback), không vỡ layout, vẫn tìm chuyến được hoặc báo lỗi thân thiện; không hiện JSON/stack trace | Ảnh sau reload + ghi cách mô phỏng lỗi |

### 4.2. Tìm chuyến HAN→SGN, khách ADT/CHD/INF

| ID | Bước + dữ liệu nhập | Kết quả kỳ vọng | Bằng chứng |
|---|---|---|---|
| UI-05 | Nhập: đi `HAN`, đến `SGN`, ngày `2026-12-18` (hoặc hôm nay+7), khách 2 ADT + 1 CHD + 1 INF → bấm Tìm | Có trạng thái đang tải (spinner/nút disabled, không bấm lặp được); kết quả trả về danh sách chuyến HAN→SGN đúng ngày; mỗi chuyến hiện tối thiểu: hãng, số hiệu, giờ đi/đến, thời lượng, hạng, hành lý, giá; tóm tắt tìm kiếm (tuyến/ngày/số khách) hiện đúng 2-1-1 | Ảnh form trước khi tìm + ảnh kết quả; ghi số chuyến trả về |
| UI-06 | Validate tìm kiếm: (a) để trống điểm đi hoặc đến; (b) đi = đến (HAN→HAN); (c) chọn ngày quá khứ; (d) giảm ADT xuống 0; (e) tăng INF nhiều hơn ADT | Mỗi trường hợp bị chặn **trước khi gọi API** hoặc API trả lỗi được hiển thị thân thiện ngay tại form; thông báo tiếng Việt chỉ rõ trường sai; không crash, không ra kết quả sai tuyến/ngày; quy tắc INF ≤ ADT và tối thiểu 1 ADT được thực thi (nếu spec chốt khác, ghi spec thực tế) | Ảnh từng thông báo lỗi (gộp 1 ảnh có chú thích cũng được); ghi case nào chỉ chặn ở BE |
| UI-07 | Đổi số khách rồi tìm lại: 1 ADT, 0 CHD, 0 INF, cùng tuyến/ngày | Kết quả/giá cập nhật theo 1 khách; không còn giá/tổng của tổ hợp 2-1-1 cũ; URL hoặc tóm tắt phản ánh đúng tham số mới | Ảnh kết quả lượt 1 ADT, ghi giá chuyến rẻ nhất để đối chiếu UI-08 |
| UI-08 | Tìm lại tổ hợp chính 2 ADT + 1 CHD + 1 INF | Giá hiển thị cho cùng một chuyến/gói phải nhất quán với cách tính theo loại khách của BE (không nhân máy móc giá 1 ADT × 4 nếu BE có giá CHD/INF riêng — đối chiếu ở quote UI-10); không NaN/`undefined`/giá âm/0 ₫ bất thường | Ghi bảng giá 1 ADT vs 2-1-1 cho cùng chuyến; ảnh kết quả |

### 4.3. Lọc hãng/giờ, sắp xếp

| ID | Bước + dữ liệu nhập | Kết quả kỳ vọng | Bằng chứng |
|---|---|---|---|
| UI-09a | Lọc theo hãng: chọn 1 hãng có trong kết quả | Chỉ còn chuyến của hãng đó; số lượng kết quả cập nhật; bỏ lọc thì danh sách đầy đủ trở lại; lọc không làm mất tóm tắt tuyến/ngày/khách | Ảnh trước/sau lọc, ghi tên hãng + số chuyến còn lại |
| UI-09b | Lọc theo khung giờ đi (vd sáng/chiều/tối hoặc khoảng giờ UI hỗ trợ) | Chỉ còn chuyến có giờ đi trong khung đã chọn; chuyến biên (đúng giờ đầu/cuối khung) xử lý nhất quán và ghi lại cách xử lý; kết hợp lọc hãng + giờ cho giao của hai điều kiện | Ảnh bộ lọc đang bật + kết quả; ghi khung giờ đã chọn |
| UI-09c | Lọc tới rỗng: chọn tổ hợp hãng+khung giờ không có chuyến | Hiện trạng thái rỗng thân thiện ("không có chuyến phù hợp…") + nút xoá lọc/tìm lại; **không** hiện danh sách cũ như thể vẫn còn chuyến; không lỗi console | Ảnh trạng thái rỗng |
| UI-09d | Sắp xếp lần lượt: giá tăng dần → giá giảm dần (nếu có) → giờ đi sớm nhất → thời lượng ngắn nhất (theo các tuỳ chọn UI thực có) | Thứ tự danh sách đổi đúng tiêu chí; giá/giờ của chuyến đầu/cuối khớp tiêu chí; sắp xếp không làm thay đổi giá từng chuyến, không mất bộ lọc đang bật; tuỳ chọn đang chọn được đánh dấu rõ | Ảnh mỗi kiểu sắp xếp (ít nhất giá tăng + giờ đi); ghi giá chuyến đầu tiên mỗi kiểu |
| UI-09e | Xoá toàn bộ lọc, về sắp xếp mặc định | Danh sách trở về đầy đủ như UI-05; không cần reload trang | Ảnh sau khi xoá lọc |

> Ghi chú phạm vi: nếu UI demo chưa có lọc giờ hoặc chỉ có một kiểu sắp
> xếp, ghi `FAIL`/`chưa có` theo đúng thực tế và đối chiếu tiêu chí chặn
> demo ở mục 7 — không tự ghi PASS vì "demo chưa cần".

### 4.4. Chọn gói trùng số hiệu / cùng hạng khác hành lý, quote

| ID | Bước + dữ liệu nhập | Kết quả kỳ vọng | Bằng chứng |
|---|---|---|---|
| UI-10a | Tìm cặp gói **trùng số hiệu chuyến + cùng hạng, khác hành lý ký gửi** (theo dữ liệu mục 3); đọc kỹ hai gói | Hai gói phân biệt rõ bằng hành lý (xách tay/ký gửi kg), điều kiện đổi/hoàn nếu có, và giá; không bị gộp thành một; chọn gói này không highlight nhầm gói kia | Ảnh cận cảnh hai gói; ghi số hiệu, hạng, hành lý, giá từng gói |
| UI-10b | Chọn gói **có ký gửi** → đi tiếp tới quote/nhập khách | Màn hình tiếp theo giữ đúng: số hiệu, hạng, hành lý ký gửi của gói đã chọn, tuyến/ngày/giờ, số khách 2-1-1; không tự nhảy sang gói rẻ hơn/khác hành lý | Ảnh màn hình sau chọn; đối chiếu từng trường với UI-10a |
| UI-10c | Quay lại kết quả, chọn gói **không ký gửi** cùng số hiệu/hạng → quote lại | Hành lý và giá đổi theo gói mới; chênh lệch giá (nếu có) khớp chênh lệch đã thấy ở danh sách; không còn hành lý/giá của gói trước | Ảnh quote gói không ký gửi; ghi chênh lệch |
| UI-10d | Kiểm tra quote chi tiết cho tổ hợp 2 ADT + 1 CHD + 1 INF, gói có ký gửi (chọn lại gói này để đi tiếp happy path) | Quote tách dòng rõ: giá theo từng loại khách (ADT/CHD/INF) hoặc theo khách, thuế/phí, **phí dịch vụ tách dòng** (theo `serviceFeeDisplay=separate` mặc định), tổng VND; cộng tay các dòng = tổng; tổng khớp response API quote trong Network; đơn vị VND nhất quán, không thập phân lẻ | Ảnh quote đầy đủ + ghi phép cộng tay; chụp/ghi response quote đã lọc dữ liệu nhạy cảm |
| UI-10e | Để quote hết hạn hoặc sửa tham số tìm kiếm sau khi đã quote (nếu UI cho sửa) rồi đi tiếp | UI quote lại giá mới hoặc báo giá đã hết hạn cần tìm/quote lại; **không** giữ chỗ bằng giá cũ đã hết hạn mà không báo | Ảnh thông báo/quote mới; ghi cách kích hoạt hết hạn (nếu không kích hoạt được: BLOCKED-SCENARIO) |

### 4.5. Modal đổi giá

| ID | Bước + dữ liệu nhập | Kết quả kỳ vọng | Bằng chứng |
|---|---|---|---|
| UI-11a | Kích hoạt kịch bản đổi giá (fake scenario mục 3): quote ở giá cũ → bấm đi tiếp/giữ chỗ để BE trả giá mới | Hiện **modal đổi giá** chặn luồng: nêu rõ giá cũ → giá mới, chênh lệch, chuyến/gói không đổi (hoặc nêu rõ nếu điều kiện cũng đổi); chưa tạo đơn/giữ chỗ ở giá cũ; không tự động chấp nhận giá mới | Ảnh modal; ghi giá cũ/mới/chênh lệch; video nếu có |
| UI-11b | Trong modal: chọn **không đồng ý / quay lại** | Quay về danh sách/quote cũ an toàn; không có đơn nào được tạo; chọn lại chuyến khác được; không kẹt modal | Ảnh sau khi từ chối; kiểm tra không có mã giữ chỗ nào xuất hiện |
| UI-11c | Lặp lại kịch bản, lần này **đồng ý giá mới** | Luồng đi tiếp với **giá mới** xuyên suốt review + đơn cuối; tổng ở review = giá mới + phí tách dòng; không nơi nào còn tổng cũ | Ảnh review sau đồng ý; đối chiếu số với modal |
| UI-11d | Thử đóng modal bằng Esc/click ngoài/X (nếu có) | Hành vi nhất quán và an toàn: hoặc không đóng được (bắt buộc chọn), hoặc đóng = từ chối; tuyệt đối không đóng = đồng ý ngầm | Ghi hành vi thực tế + ảnh nếu khác kỳ vọng |

### 4.6. Nhập hành khách + validate

Đi tiếp với gói có ký gửi, tổ hợp 2 ADT + 1 CHD + 1 INF, dữ liệu mục 3.

| ID | Bước + dữ liệu nhập | Kết quả kỳ vọng | Bằng chứng |
|---|---|---|---|
| UI-12a | Mở form nhập khách, chưa nhập gì → bấm tiếp tục | Bị chặn; lỗi chỉ rõ từng trường bắt buộc (họ tên, ngày sinh, liên hệ…); focus/scroll tới lỗi đầu tiên nếu UI hỗ trợ; không gọi Book | Ảnh lỗi validate toàn form |
| UI-12b | Nhập sai có chủ đích: email thiếu `@`, SĐT chứa chữ/quá ngắn, ngày sinh tương lai, ngày sinh CHD thành người lớn (vd `1990-01-01` cho slot CHD), ngày sinh INF quá 2 tuổi (vd `2020-01-01` cho slot INF), họ tên chỉ khoảng trắng/ký tự lạ | Mỗi lỗi báo đúng trường, tiếng Việt dễ hiểu; lỗi loại khách theo tuổi tại **ngày bay** (không phải ngày hôm nay — ghi lại nếu UI/BE tính khác); sửa đúng thì lỗi biến mất; không mất dữ liệu đã nhập đúng ở trường khác | Ảnh từng nhóm lỗi; ghi quy tắc tuổi thực tế quan sát được |
| UI-12c | Nhập đúng toàn bộ dữ liệu mục 3 (ADT1 kèm email/SĐT liên hệ) → tiếp tục | Qua được tới review; họ tên/ngày sinh/loại khách giữ nguyên, không tự đổi thứ tự khách; INF gắn với ADT đi kèm nếu UI thể hiện | Ảnh form đã điền (dữ liệu giả nên chụp được) + ảnh review |
| UI-12d | Quay lại sửa một trường (vd đổi SĐT liên hệ) rồi đi tiếp lại | Giá trị mới được giữ ở review; không phải nhập lại toàn bộ; quote/tổng không đổi ngoài ý muốn (trừ khi đổi loại khách) | Ảnh review sau sửa |

### 4.7. Review tổng VND / phí

| ID | Bước + dữ liệu nhập | Kết quả kỳ vọng | Bằng chứng |
|---|---|---|---|
| UI-13a | Đọc toàn bộ màn hình review trước khi giữ chỗ | Đủ: tuyến HAN→SGN, ngày/giờ, hãng + số hiệu, hạng, hành lý gói đã chọn, danh sách 4 khách đúng loại, liên hệ, chi tiết tiền tách dòng (giá khách + thuế/phí + phí dịch vụ), **tổng VND**; banner dữ liệu giả vẫn hiện; CTA là giữ chỗ, không phải thanh toán | Ảnh review đầy đủ (cuộn chụp đủ nếu dài) |
| UI-13b | Cộng tay chi tiết tiền; đối chiếu tổng với quote UI-10d (hoặc giá mới UI-11c nếu đã đổi giá) | Cộng tay = tổng hiển thị; tổng review = tổng quote mới nhất; không phí ẩn xuất hiện lần đầu ở review mà quote không có | Ghi phép tính + hai con số đối chiếu vào biên bản |
| UI-13c | Kiểm tra điều khoản/hạn giữ dự kiến trên review (nếu hiển thị) | Có nêu giữ chỗ có thời hạn + điều kiện gói (đổi/hoàn/hành lý) hoặc link điều khoản; không hứa xuất vé/thanh toán ngay | Ảnh phần điều khoản |

### 4.8. Giữ chỗ: chống double-click, PENDING → HELD

| ID | Bước + dữ liệu nhập | Kết quả kỳ vọng | Bằng chứng |
|---|---|---|---|
| UI-14a | Bấm giữ chỗ **một lần**, quan sát trạng thái chờ | Nút chuyển trạng thái đang xử lý + disabled; có chỉ báo tiến trình; không bấm lại được trong lúc chờ; không chuyển trang trắng | Ảnh trạng thái chờ (hoặc video) |
| UI-14b | **Double-click / bấm Enter lặp / click nhiều lần thật nhanh** vào nút giữ chỗ (lượt đơn riêng hoặc ngay lượt này nếu chưa gửi) | Chỉ **một** request Book (kiểm tra Network) và chỉ **một** đơn/mã giữ chỗ được tạo; các click thừa bị vô hiệu; không lỗi "đơn trùng" hiện cho khách như lỗi khó hiểu | Video quay màn hình + ảnh Network đếm request Book; ghi mã đơn duy nhất |
| UI-14c | Theo dõi trạng thái đơn sau khi gửi: `PENDING` → `HELD` | UI thể hiện trạng thái trung gian `PENDING`/đang giữ chỗ rồi chuyển `HELD`/đã giữ chỗ thành công (polling hoặc cập nhật tương đương), không cần reload tay mới thấy HELD; thời gian chờ hợp lý, có thông điệp khi chờ lâu | Ảnh/video chuỗi trạng thái; ghi thời gian PENDING→HELD |
| UI-14d | Đọc màn hình thành công HELD | Hiện rõ: **mã giữ chỗ**, trạng thái HELD, **hạn giữ** (ngày + giờ, múi giờ rõ ràng Asia/Ho_Chi_Minh hoặc ghi rõ múi giờ hiển thị), chuyến/gói/hành lý, khách, tổng VND đã giữ, banner dữ liệu giả; hướng dẫn bước tiếp theo đúng thực tế demo (chưa thanh toán/xuất vé) | Ảnh màn hình HELD đầy đủ; ghi mã giữ chỗ + hạn giữ vào biên bản (dữ liệu giả) |
| UI-14e | Đối chiếu hạn giữ: so thời điểm hiện tại + thời lượng giữ mà BE trả (Network/order) với hạn hiển thị | Hạn hiển thị khớp BE, không tự cộng/trừ lệch múi giờ; đếm ngược (nếu có) chạy đúng và không âm/nhảy số | Ghi giờ hiện tại, hạn BE, hạn UI |
| UI-14f | Bấm Back của trình duyệt từ màn hình HELD, rồi Forward | Không tạo đơn mới, không gửi lại Book; quay lại vẫn thấy đúng đơn HELD cũ | Ảnh sau Back/Forward; đếm request Book trong Network |

### 4.9. UNKNOWN — mất phản hồi, không đặt lại

| ID | Bước + dữ liệu nhập | Kết quả kỳ vọng | Bằng chứng |
|---|---|---|---|
| UI-15a | Kích hoạt kịch bản UNKNOWN (mục 3) ở một lượt giữ chỗ mới: Book bị timeout/mất phản hồi | UI chuyển trạng thái `UNKNOWN`/chưa xác nhận được; thông điệp rõ: hệ thống chưa xác nhận được kết quả, **không đặt lại**, chờ kiểm tra trạng thái đơn/liên hệ hỗ trợ (`Hỗ trợ Muse` theo config); không hiện mã giữ chỗ đoán, không báo thành công, không báo thất bại chắc chắn | Ảnh màn hình UNKNOWN; ghi nguyên văn thông điệp chính |
| UI-15b | Tìm nút thử lại/đặt lại trên màn hình UNKNOWN | **Không có** nút gửi lại Book ngay; nếu có nút thì chỉ là "kiểm tra trạng thái đơn"/"xem đơn" (đọc trạng thái), không tạo Book mới; reload trang cũng không tự gửi lại Book | Ảnh toàn màn hình UNKNOWN; ảnh Network chứng minh không có Book thứ hai |
| UI-15c | Chờ/poll trạng thái đơn UNKNOWN tới khi có kết quả cuối (HELD hoặc FAILED theo fake scenario) | UI cập nhật sang trạng thái cuối đúng với BE; nếu HELD thì hiện mã + hạn giữ như UI-14d; nếu FAILED thì nói rõ chưa giữ được chỗ và lúc đó mới cho đặt lại | Ảnh trạng thái cuối; ghi thời gian chờ |

### 4.10. Reload URL thấy đơn, đặt chuyến khác

| ID | Bước + dữ liệu nhập | Kết quả kỳ vọng | Bằng chứng |
|---|---|---|---|
| UI-16a | Ở màn hình HELD, copy URL đơn → reload (F5) | Vẫn thấy **đúng đơn**: cùng mã giữ chỗ, hạn giữ, khách, tổng; không về trang chủ trắng, không mất đơn | Ảnh trước/sau reload kèm URL |
| UI-16b | Mở URL đơn ở tab mới (cùng trình duyệt) và, nếu chính sách guest cho phép, cửa sổ ẩn danh | Tab mới thấy đúng đơn; ẩn danh: hoặc thấy đơn theo mã/link, hoặc yêu cầu thông tin tra cứu rõ ràng — ghi hành vi thực tế, không lộ dữ liệu khách cho người không có link/mã | Ảnh tab mới; ghi kết quả ẩn danh |
| UI-16c | Sửa URL đơn thành mã không tồn tại | Báo không tìm thấy đơn thân thiện + lối về trang chủ/tìm chuyến; không lộ lỗi kỹ thuật, không hiện đơn của người khác | Ảnh trang không tìm thấy |
| UI-17a | Từ màn hình đơn, chọn **đặt chuyến khác / tìm chuyến mới** | Về form tìm kiếm sạch hoặc giữ tuyến tiện lợi nhưng **không** dính khách/giá/gói của đơn cũ; banner + thương hiệu vẫn đúng | Ảnh form tìm mới |
| UI-17b | Đặt trọn một lượt thứ hai khác lượt đầu (vd 1 ADT, gói không ký gửi) tới HELD | Đơn thứ hai có mã giữ chỗ khác đơn đầu; đơn đầu mở lại bằng URL cũ vẫn nguyên trạng thái/tổng; hai đơn không ghi đè nhau | Ảnh hai mã giữ chỗ; ghi mã + tổng từng đơn |

### 4.11. Lỗi API hiển thị thân thiện

Mô phỏng lỗi chỉ trên môi trường test/demo của đội, không phá dữ liệu
chung trước giờ demo. Ưu tiên: tắt/ngắt API local, chặn request bằng
DevTools, hoặc fake scenario lỗi của BE — ghi rõ cách mô phỏng.

| ID | Bước + dữ liệu nhập | Kết quả kỳ vọng | Bằng chứng |
|---|---|---|---|
| UI-18a | Lỗi khi **tìm chuyến** (API 500/mất mạng) | Thông báo tiếng Việt thân thiện + nút thử lại tìm kiếm; giữ nguyên dữ liệu form đã nhập; không stack trace/mã lỗi thô; thử lại khi API hồi phục thì ra kết quả | Ảnh lỗi + ảnh sau thử lại |
| UI-18b | Lỗi khi **quote** (vd gói vừa hết chỗ — 409/conflict nếu BE hỗ trợ) | Báo gói/chuyến không còn khả dụng hoặc giá đã thay đổi, hướng quay lại chọn gói khác; không đi tiếp tới nhập khách với quote hỏng | Ảnh thông báo; ghi mã trạng thái API quan sát được |
| UI-18c | Lỗi khi **giữ chỗ** nhưng BE xác nhận **chưa tạo đơn** (lỗi validate/conflict rõ ràng, khác UNKNOWN) | Báo rõ chưa giữ được chỗ + lý do dễ hiểu + hành động tiếp theo; cho sửa/đặt lại **chỉ khi** chắc chắn chưa có đơn; phân biệt được với thông điệp UNKNOWN ở UI-15a | Ảnh thông báo; ghi cách phân biệt hai trường hợp |
| UI-18d | Mất mạng giữa chừng rồi có mạng lại ở bước an toàn (tìm/quote/xem đơn) | UI không treo vô hạn; có timeout/thông báo; thao tác đọc thử lại được; không tự gửi lại Book khi mạng trở lại | Ảnh thông báo; ghi thời gian timeout cảm nhận |
| UI-18e | Kiểm tra Console trong suốt lượt test | Không lỗi đỏ nghiêm trọng lặp lại ở happy path; cảnh báo (warning) ghi nhận nhưng không chặn demo nếu luồng đúng | Ảnh/ghi Console cuối lượt |

### 4.12. Kiểm tra chéo cuối lượt

| ID | Bước | Kết quả kỳ vọng | Bằng chứng |
|---|---|---|---|
| UI-19a | Rà soát mọi màn hình đã qua: banner dữ liệu giả | Banner hiện ở trang chủ, kết quả, quote/nhập khách, review, HELD/UNKNOWN; không bước nào trông như bán vé thật | Bộ ảnh các bước (đối chiếu checklist ảnh) |
| UI-19b | Rà soát tiền tệ toàn luồng | Mọi số tiền VND nguyên, cùng định dạng, không `NaN`, `undefined`, số thập phân lẻ, hay tổng nhảy số giữa các bước ngoài đổi giá đã xác nhận | Bảng ghi tổng ở quote/review/HELD |
| UI-19c | Rà soát ngôn ngữ | UI tiếng Việt nhất quán; thuật ngữ ADT/CHD/INF (nếu hiện) có nhãn tiếng Việt đi kèm (Người lớn/Trẻ em/Em bé); trạng thái PENDING/HELD/UNKNOWN có nhãn tiếng Việt dễ hiểu | Ảnh các nhãn trạng thái |

## 5. Bảng tổng kết lượt chạy thật (điền sau khi dev2 merge)

| Hạng mục | Giá trị |
|---|---|
| Ngày/giờ test (Asia/Ho_Chi_Minh) | |
| Commit/build đã test | |
| Môi trường (URL, cổng 3000, docker/local) | |
| Trình duyệt + phiên bản | |
| Ngày bay + tổ hợp khách đã dùng | |
| Mã giữ chỗ happy path / hạn giữ | |
| Kết quả từng ID (PASS/FAIL/BLOCKED) | Liệt kê ID fail/blocked tại đây, còn lại PASS |
| Link bằng chứng (ảnh/video, đã lọc) | |
| Kết luận demo | Sẵn sàng / Sẵn sàng có điều kiện (ghi điều kiện) / Chưa sẵn sàng (ghi blocker mục 7) |

## 6. Đề xuất test tự động khả thi sau merge

Ưu tiên theo giá trị chặn regression cho demo, chạy được trong CI hiện
tại (`pnpm lint/typecheck/test/build`, provider luôn `fake`). Không đề
xuất test phụ thuộc hãng thật, thời gian thực dài, hay dữ liệu ngẫu
nhiên không seed.

### 6.1. Component/unit (Vitest + Testing Library, trong `apps/web`)

| # | Test | Bao phủ checklist | Ghi chú khả thi |
|---|---|---|---|
| A-01 | Form tìm kiếm validate: trống điểm đi/đến, đi = đến, ngày quá khứ, 0 ADT, INF > ADT | UI-06 | Thuần logic + render lỗi; mock API không được gọi khi validate fail |
| A-02 | Chọn khách ADT/CHD/INF cập nhật tóm tắt và tham số search | UI-05, UI-07 | Kiểm tra payload gửi đi, không chỉ text |
| A-03 | Danh sách kết quả: lọc hãng, lọc khung giờ, lọc rỗng, xoá lọc | UI-09a→e | Fixture chuyến cố định gồm nhiều hãng/khung giờ + chuyến biên |
| A-04 | Sắp xếp giá/giờ/thời lượng không đổi giá từng chuyến | UI-09d | Assert thứ tự theo `data-testid`/số hiệu, không assert pixel |
| A-05 | Hai gói trùng số hiệu/cùng hạng khác hành lý: chọn đúng gói, quote giữ đúng hành lý/giá | UI-10a→c | Fixture bắt buộc có cặp gói này; đây là case dễ regression nhất |
| A-06 | Quote/review tách dòng: cộng các dòng = tổng, phí dịch vụ tách dòng, định dạng VND | UI-10d, UI-13b | Fixture quote từ contracts; test formatter VND riêng |
| A-07 | Modal đổi giá: hiện giá cũ/mới; từ chối không gọi Book; đồng ý dùng giá mới; Esc không đồng ý ngầm | UI-11a→d | Mock response đổi giá; assert số lần gọi Book = 0 khi từ chối |
| A-08 | Form khách validate: email/SĐT/ngày sinh/tuổi CHD-INF theo ngày bay; sửa đúng xoá lỗi, không mất dữ liệu khác | UI-12a→d | Ngày bay cố định trong fixture để tuổi xác định |
| A-09 | Nút giữ chỗ: double-click chỉ gọi Book một lần, nút disabled khi đang gửi | UI-14a→b | Mock Book promise chưa resolve, click nhiều lần, assert 1 lần gọi + cùng Idempotency-Key |
| A-10 | Trạng thái đơn: PENDING → HELD hiện mã + hạn giữ; UNKNOWN hiện cảnh báo không đặt lại và không có nút Book lại | UI-14c→d, UI-15a→b | Mock polling bằng fake timers; assert không render CTA đặt lại ở UNKNOWN |
| A-11 | Banner dữ liệu giả + thương hiệu từ system-config; config lỗi → fallback Muse Travel | UI-01→04, UI-19a | Mock `fetch` config thành công/thất bại; đã có nền `systemConfig.test.ts` để mở rộng |
| A-12 | Lỗi API search/quote/book hiển thị thông điệp thân thiện, không lộ stack/mã thô | UI-18a→d | Mock 500/409/network error cho từng bước |

### 6.2. E2E (Playwright, sau khi luồng ổn định trên fake provider)

| # | Kịch bản | Bao phủ | Điều kiện để không flaky |
|---|---|---|---|
| E-01 | Happy path trọn vẹn: HAN→SGN ngày cố định tương lai, 2 ADT + 1 CHD + 1 INF, lọc hãng, sắp xếp giá, chọn gói có ký gửi trong cặp trùng số hiệu, nhập khách, review khớp tổng, giữ chỗ tới HELD, reload URL thấy đúng đơn | UI-05→17 | Fake provider seed xác định; ngày bay sinh tương đối (hôm nay+7) trong test; chờ theo trạng thái/text, không `sleep` cứng |
| E-02 | Đổi giá: kích hoạt fake scenario đổi giá, từ chối một lần, đồng ý một lần, tổng cuối = giá mới | UI-11 | Cần BE/fake hỗ trợ kích hoạt scenario qua tham số test-only; nếu chưa có, đây là việc cần dev1 bổ sung trước khi viết E2E |
| E-03 | UNKNOWN: kích hoạt mất phản hồi Book, assert cảnh báo không đặt lại, không Book thứ hai, trạng thái cuối cập nhật | UI-15 | Như E-02; đếm request Book qua route interception |
| E-04 | Double-click giữ chỗ: click dồn dập, assert một đơn/một mã | UI-14b | Đếm request + mã đơn; chạy trên DB test tách biệt, dọn dữ liệu sau test |
| E-05 | Lỗi API tìm chuyến rồi thử lại thành công | UI-18a | Route interception trả 500 lần đầu, 200 lần sau |
| E-06 | Đặt chuyến khác sau HELD, đơn cũ vẫn mở được | UI-17 | Dùng URL đơn từ E-01 hoặc tạo đơn qua API fixture |

### 6.3. Hạ tầng test cần chốt khi merge

- **`data-testid` ổn định** cho: form tìm, nút tìm, bộ lọc hãng/giờ,
  sắp xếp, thẻ chuyến, thẻ gói (kèm số hiệu + hành lý), quote tổng,
  modal đổi giá (nút đồng ý/từ chối), form khách, nút giữ chỗ, mã giữ
  chỗ, hạn giữ, banner dữ liệu giả, thông điệp UNKNOWN. Tránh selector
  theo text dài dễ vỡ khi sửa copy — nhưng vẫn assert text nghiệp vụ
  quan trọng (banner, UNKNOWN, tổng tiền).
- **Fixture dùng chung FE/BE** cho: cặp gói trùng số hiệu khác hành lý,
  quote 2-1-1 tách phí, đổi giá, UNKNOWN, hết chỗ. Một nguồn sự thật
  tránh FE test pass trên dữ liệu BE không bao giờ trả.
- **CI:** component test chạy trong `pnpm test` hiện tại; E2E Playwright
  chạy job riêng với `docker compose` stack fake hoặc API stub, lưu
  trace/ảnh khi fail (đã lọc dữ liệu). E2E không chặn merge cho tới khi
  ổn định vài lượt liên tiếp; component test A-01→A-12 nên chặn merge.
- **Ngoài phạm vi qa2:** viewport mobile, keyboard/screen-reader, tương
  phản màu chi tiết thuộc qa5; qa2 chỉ ghi nhận nếu lỗi hiển thị làm
  sai lệch nghiệp vụ (vd tổng tiền bị cắt mất).

## 7. Tiêu chí chặn demo (phải sửa trước 09:00 ngày 2026-12-11)

### 7.1. P0 — có một lỗi là chưa demo được luồng chính

| # | Lỗi chặn demo | ID liên quan |
|---|---|---|
| B-01 | Không mở được web :3000 từ clone sạch / trang trắng / không vào được form tìm chuyến | P-01, UI-01 |
| B-02 | Tìm HAN→SGN ngày tương lai không ra kết quả, ra sai tuyến/ngày, hoặc sai số khách ADT/CHD/INF | UI-05→08 |
| B-03 | Chọn gói nhưng quote/review/đơn nhảy sang gói khác (đặc biệt cặp trùng số hiệu/cùng hạng khác hành lý) | UI-10a→c |
| B-04 | Tổng tiền sai: cộng dòng ≠ tổng, review ≠ quote, phí ẩn, NaN/thập phân lẻ, hoặc FE tự tính lệch BE | UI-10d, UI-13 |
| B-05 | Đổi giá mà không có modal xác nhận, tự chấp nhận giá mới, hoặc từ chối vẫn tạo đơn | UI-11 |
| B-06 | Validate khách lỏng tới mức gửi được khách sai loại tuổi/email/SĐT rõ ràng, hoặc chặt sai khiến dữ liệu đúng mục 3 không qua được | UI-12 |
| B-07 | Double-click/reload/Back-Forward tạo hai đơn hoặc hai mã giữ chỗ | UI-14b, UI-14f |
| B-08 | Giữ chỗ không tới được HELD, hoặc HELD thiếu mã giữ chỗ/hạn giữ, hoặc hạn giữ lệch múi giờ | UI-14c→e |
| B-09 | UNKNOWN cho đặt lại ngay, đoán mã, hoặc báo thành công/thất bại chắc chắn khi chưa biết kết quả | UI-15 |
| B-10 | Reload/mở lại URL đơn không thấy đúng đơn (mất đơn sau giữ chỗ) | UI-16a |
| B-11 | Thiếu banner dữ liệu giả lập ở bất kỳ bước chính nào, hoặc có CTA thanh toán/xuất vé gây hiểu nhầm bán thật | UI-01, UI-03, UI-19a |
| B-12 | Thương hiệu sai lệch system-config tới mức demo nhầm sản phẩm, hoặc config lỗi làm vỡ trang | UI-02, UI-04 |
| B-13 | Lỗi API hiện stack trace/mã thô/treo vô hạn ở luồng chính, khách không biết làm gì tiếp | UI-18 |

### 7.2. P1 — demo được nếu có kịch bản né + ghi rõ giới hạn

- Thiếu một kiểu lọc/sắp xếp phụ (vd chưa lọc giờ) **nếu** kịch bản demo
  đã chốt không trình diễn tính năng đó và không ai hứa với sếp là đã có;
  vẫn ghi FAIL trong checklist, không ghi PASS.
- Copy tiếng Việt chưa trau chuốt, nhãn ADT/CHD/INF thiếu chú thích,
  trạng thái rỗng chưa đẹp — miễn không gây hiểu sai nghiệp vụ/tiền.
- Chờ PENDING→HELD hơi lâu nhưng có chỉ báo tiến trình và tới HELD ổn định.
- Ẩn danh không mở được URL đơn nhưng tab mới/reload vẫn đúng và hành vi
  nhất quán, có thông điệp rõ.
- Lỗi console warning không ảnh hưởng luồng.

### 7.3. Quy tắc kết luận sáng demo

1. Chạy tối thiểu **happy path rút gọn** trên đúng máy/server sẽ demo:
   UI-01, UI-02, UI-05, UI-09a, UI-09d (giá tăng), UI-10a→d, UI-12c,
   UI-13, UI-14b→d, UI-16a, UI-17a. Một P0 trong số này = chưa sẵn sàng.
2. Đổi giá (UI-11) và UNKNOWN (UI-15) chỉ trình diễn live nếu đã chạy
   pass ít nhất một lượt trên cùng bản build; chưa pass thì nói rõ là
   kịch bản đang hoàn thiện, không diễn ứng biến.
3. Mọi giới hạn P1 còn tồn tại phải nằm trong lời giới thiệu demo
   ("bản S0 dữ liệu giả, chưa thanh toán/xuất vé…"), không để sếp tự
   phát hiện như lỗi bất ngờ.

## 8. Rủi ro UI cần theo dõi khi dev2 merge

| Rủi ro | Vì sao đáng lo | Cách qa2 kiểm chứng |
|---|---|---|
| Gộp nhầm hai gói trùng số hiệu/cùng hạng | Key/render theo số hiệu chuyến có thể làm hai gói hành lý khác nhau trông như một, chọn sai gói | UI-10a→c + test A-05/E-01 |
| Tổng tiền tính ở FE lệch BE | Làm tròn, phí dịch vụ, giá CHD/INF dễ lệch giữa danh sách/quote/review | UI-08, UI-10d, UI-13b đối chiếu Network |
| Double-submit khi mạng chậm | Nút không disabled đủ nhanh, Enter trong form gửi lặp | UI-14b quay video + đếm request |
| Polling PENDING/UNKNOWN kẹt hoặc spam API | Không timeout/backoff làm UI treo hoặc tải API | UI-14c, UI-15c ghi thời gian + số request |
| Hạn giữ lệch múi giờ | BE trả UTC, UI hiển thị giờ địa phương sai lệch | UI-14e đối chiếu ba mốc giờ |
| Reload mất đơn | Đơn chỉ lưu trong state/localStorage thay vì đọc lại theo URL/mã | UI-16a→b |
| Banner/thương hiệu biến mất ở bước sâu | Layout từng màn hình tự render, quên banner/config | UI-19a rà soát bộ ảnh |
| Thông điệp lỗi lộ kỹ thuật | Hiện thẳng `error.message` từ API/fetch | UI-18a→d |
| Tuổi CHD/INF tính theo hôm nay thay vì ngày bay | Khách sát biên tuổi bị xếp sai loại/giá | UI-12b + ghi quy tắc thực tế |
| Fake scenario đổi giá/UNKNOWN chưa kích hoạt được | Hai kịch bản sếp dễ hỏi nhất lại không diễn/chứng minh được | Ghi BLOCKED-SCENARIO sớm, báo coordinator/dev1 trước giờ demo, không để tới sáng mới biết |

## 9. Việc tiếp theo

1. Coordinator giao lượt kiểm chứng thật sau khi dev2 merge FE vào
   `main` (và dev1 có fake scenario đổi giá/UNKNOWN nếu muốn chạy
   UI-11/UI-15).
2. qa2 chạy checklist này trên web :3000, điền mục 5, đính bằng chứng đã
   lọc vào issue #77, phân loại lỗi theo mục 7.
3. Sau demo: chuyển các test A-01→A-12 thành component test chặn merge,
   rồi E-01→E-06 khi fake scenario ổn định.
