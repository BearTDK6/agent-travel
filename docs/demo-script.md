# Kịch bản demo Muse Travel — S0 dữ liệu giả lập HAN → SGN

> Dành cho buổi demo với sếp lúc **9h sáng 2026-12-11** (issue #77).
> Thời lượng gợi ý: **7–10 phút** cho luồng chính, thêm 3–5 phút hỏi đáp.
> Đây là bản demo một chiều Hà Nội (HAN) → TP. Hồ Chí Minh (SGN) bằng dữ
> liệu giả lập. **Chưa đặt vé thật, chưa thu tiền, chưa xuất vé.**

## 1. Chuẩn bị trước khi sếp vào (15 phút)

- [ ] Trên company server: `git pull` rồi `docker compose up --build -d`.
- [ ] Mở `http://localhost:3000` (hoặc `http://<server>:3000` nếu trình
      chiếu từ máy khác) và đi thử trọn một lượt luồng chính ở mục 3.
- [ ] Kiểm tra nhanh API còn sống (nếu có terminal cạnh bên):
      `curl http://localhost:3001/health` và
      `curl http://localhost:3001/api/v1/system-config`.
- [ ] Xác nhận trước với đội dev **cách kích hoạt hai kịch bản giả lập**
      (đổi giá, mất phản hồi) trên đúng bản build sẽ demo, rồi ghi vào đây:
      - Kích hoạt đổi giá: `______________________________`
      - Kích hoạt mất phản hồi (UNKNOWN): `______________________________`
- [ ] Nếu định demo đổi thương hiệu qua SystemConfig (bước 10): chuẩn bị sẵn
      cách sửa `brandName` trong DB/SystemConfig và cách trả về
      `Muse Travel` sau demo. Không sửa code tại chỗ.
- [ ] Mở sẵn một tab trình duyệt sạch (không đăng nhập tài khoản cá nhân),
      phóng chữ vừa đủ đọc trên màn hình trình chiếu, tắt thông báo.
- [ ] Để sẵn dữ liệu mẫu ở mục 2 trong một cửa sổ riêng để copy — không gõ
      tay trước mặt sếp, tránh sai chính tả làm kẹt luồng.
- [ ] Phương án dự phòng: nếu mạng/server trục trặc, nói thẳng là sự cố môi
      trường demo và chuyển sang phần "chưa làm / bước tiếp theo" (mục 5–6),
      không hứa hẹn tính năng chưa chạy được.

## 2. Dữ liệu mẫu nhập sẵn (copy nguyên văn)

Toàn bộ là dữ liệu giả, không phải thông tin người thật.

| Trường | Giá trị copy |
|---|---|
| Điểm đi | `HAN` — Hà Nội |
| Điểm đến | `SGN` — TP. Hồ Chí Minh |
| Ngày bay | Chọn một ngày trong tương lai trên lịch (ví dụ ngày mai) |
| Hành khách | 1 người lớn (ADT), hạng phổ thông |
| Họ và tên hành khách | `NGUYEN VAN A` |
| Ngày sinh | `01/01/1990` |
| Giới tính | Nam |
| Email liên hệ | `demo@example.com` |
| Số điện thoại liên hệ | `0900000000` |

Lưu ý khi nhập: họ tên viết **không dấu, đúng như trên giấy tờ** — đây cũng là
hướng dẫn hiển thị ngay trên form, tiện chỉ cho sếp thấy.

## 3. Luồng chính — từng bước kèm lời thoại gợi ý

### Bước 1 — Mở trang, thương hiệu và banner dữ liệu giả lập

- **Thao tác:** Mở `http://localhost:3000`. Dừng 2–3 giây ở màn hình tìm
  chuyến.
- **Chỉ cho sếp thấy:** tên thương hiệu **Muse Travel**, khẩu hiệu
  "Đặt vé máy bay nội địa cùng Muse", và banner cố định
  **"Dữ liệu giả lập — bản demo"**.
- **Lời thoại:** *"Đây là bản demo S0 của Muse Travel. Toàn bộ chuyến bay và
  giá hôm nay là dữ liệu giả lập — banner này luôn hiện để không ai nhầm với
  vé thật. Luồng em trình bày là một chiều Hà Nội đi TP. Hồ Chí Minh, từ tìm
  chuyến đến giữ chỗ."*

### Bước 2 — Tìm chuyến HAN → SGN

- **Thao tác:** Chọn điểm đi `HAN`, điểm đến `SGN`, ngày bay trong tương lai,
  1 người lớn, hạng phổ thông → bấm **Tìm chuyến**.
- **Chỉ cho sếp thấy:** trạng thái đang tải rõ ràng, nút tìm không bấm đúp
  được.
- **Lời thoại:** *"Khách chọn tuyến, ngày và số khách. Hệ thống cũng hỗ trợ
  trẻ em và em bé theo cấu hình, hôm nay em demo 1 người lớn cho gọn."*

### Bước 3 — Kết quả và bộ lọc hãng / giờ

- **Thao tác:** Ở danh sách kết quả, lọc theo một hãng, rồi lọc theo khung
  giờ; bỏ lọc để quay lại danh sách đầy đủ. Nếu có sắp xếp giá/giờ, bấm thử
  một lần.
- **Chỉ cho sếp thấy:** mỗi thẻ chuyến bay có hãng, số hiệu, giờ đi/giờ đến,
  thời lượng, điểm dừng, và **giá tổng cho cả nhóm khách** nổi bật (kèm dòng
  "cho 1 khách"), định dạng VND có dấu chấm phân tách nghìn và hậu tố `₫`.
- **Lời thoại:** *"Giá hiển thị là tổng cho cả nhóm, không phải giá một người
  gây hiểu nhầm. Khách lọc được theo hãng và khung giờ; số kết quả cập nhật
  ngay."*

### Bước 4 — Chuyến trùng số hiệu, khác giờ

- **Thao tác:** Chỉ vào hai chuyến **trùng số hiệu nhưng khác giờ bay** trong
  dữ liệu giả lập (nếu danh sách đang lọc không còn thấy, bỏ lọc trước).
- **Lời thoại:** *"Đây là trường hợp dễ gây nhầm ngoài thực tế: hai chuyến
  trùng số hiệu nhưng khác giờ. Hệ thống phân biệt bằng giờ bay và quyền lợi
  của gói cước, không lấy số hiệu làm khóa nhận diện, nên khách không chọn
  nhầm chuyến."*

### Bước 5 — Chọn gói cước: cùng hạng, khác hành lý

- **Thao tác:** Bấm **Chọn gói giá** (gói cước) ở một chuyến. So sánh các gói
  trong cửa sổ chọn gói, đặc biệt hai gói **cùng hạng đặt chỗ nhưng khác hành
  lý ký gửi**.
- **Chỉ cho sếp thấy:** mỗi gói ghi rõ hành lý xách tay, hành lý ký gửi, điều
  kiện đổi/hoàn tóm tắt, giá tổng và chênh lệch so với gói rẻ nhất. Gói hết
  chỗ (nếu có) bị khóa chọn kèm lý do.
- **Lời thoại:** *"Cùng một hạng đặt chỗ vẫn có thể có nhiều gói khác nhau về
  hành lý và điều kiện đổi, hoàn. Khách so sánh ngay tại đây trước khi chọn,
  thay vì đến cuối mới biết gói rẻ không có hành lý ký gửi."*
- **Thao tác tiếp:** Chọn gói có hành lý ký gửi để đi tiếp luồng chính.

### Bước 6 — Nhập hành khách và liên hệ

- **Thao tác:** Điền theo dữ liệu mẫu mục 2 (copy, không gõ tay). Nếu muốn
  cho sếp thấy kiểm tra dữ liệu, để trống một trường bắt buộc rồi bấm tiếp —
  lỗi hiện tại chỗ và con trỏ nhảy về trường lỗi đầu tiên — sau đó điền lại.
- **Lời thoại:** *"Form hướng dẫn viết họ tên không dấu như trên giấy tờ và
  kiểm tra dữ liệu ngay tại chỗ, khách sửa được luôn thay vì gửi đi rồi mới
  báo lỗi."*

### Bước 7 — Xem lại: tổng VND và phí tách dòng

- **Thao tác:** Dừng ở màn hình xem lại/xác nhận. Chỉ lần lượt: hành trình,
  gói cước đã chọn, hành lý, rồi bảng giá.
- **Chỉ cho sếp thấy:** giá vé theo loại khách, thuế/phí, **phí dịch vụ tách
  thành dòng riêng** (cấu hình `serviceFeeDisplay: separate`), và tổng cuối
  cùng bằng VND. Mọi con số lấy từ hệ thống phía sau (snapshot), giao diện
  không tự tính lại.
- **Lời thoại:** *"Trước khi giữ chỗ, khách thấy rõ từng dòng tiền: giá vé,
  thuế phí, phí dịch vụ tách riêng và tổng phải trả. Không có phí ẩn xuất
  hiện ở bước cuối."*
- **Thao tác tiếp:** Tích chấp thuận điều kiện vé rồi bấm nút giữ chỗ. Chỉ
  vào việc nút bị khóa trong lúc gửi để chống gửi trùng.

### Bước 8 — Giữ chỗ thành công (HELD)

- **Thao tác:** Chờ màn hình đơn chuyển sang trạng thái đã giữ chỗ.
- **Chỉ cho sếp thấy:** trạng thái **Đã giữ chỗ (HELD)**, mã đơn, **mã giữ
  chỗ**, **hạn giữ chỗ** (đếm ngược theo giờ máy chủ), hành trình/gói cước/
  hành lý đã chọn và bước tiếp theo.
- **Lời thoại:** *"Giữ chỗ thành công. Khách nhận mã giữ chỗ và hạn giữ rõ
  ràng. Nhấn mạnh lại: đây là mã giả lập của bản demo, chưa phải đặt chỗ thật
  với hãng."*

### Bước 9 — Tải lại trang, đơn vẫn còn nguyên

- **Thao tác:** Bấm tải lại (F5) ngay tại trang đơn. Nếu trình chiếu hai màn
  hình, có thể mở lại cùng địa chỉ đơn trong tab mới.
- **Chỉ cho sếp thấy:** đúng đơn vừa tạo, đúng trạng thái, mã giữ chỗ và hạn
  giữ — không tạo đơn trùng.
- **Lời thoại:** *"Tải lại trang vẫn ra đúng đơn đã lưu. Đơn là dữ liệu thật
  trong hệ thống của mình, chỉ có chuyến bay và việc giữ chỗ với hãng là giả
  lập ở giai đoạn này."*

### Bước 10 — Đổi thương hiệu qua SystemConfig, không sửa code (tùy chọn)

Chỉ làm trực tiếp nếu đã chuẩn bị và tập thử ở mục 1; nếu không, trình bày
bằng lời và mở `GET /api/v1/system-config` cho sếp xem.

- **Thao tác:** Sửa `brandName` (và khẩu hiệu nếu muốn) trong
  DB/SystemConfig → tải lại trang → thương hiệu trên giao diện đổi theo.
  Sau demo trả về `Muse Travel`.
- **Lời thoại:** *"Thương hiệu, màu, cách hiển thị phí dịch vụ, loại khách mở
  bán và kênh hỗ trợ đều là cấu hình lưu trong cơ sở dữ liệu, giao diện lấy
  qua API `GET /api/v1/system-config`. Đổi tên thương hiệu không cần sửa hay
  triển khai lại code — đây là nền để sau này phục vụ nhiều đơn vị, nhiều
  nhóm người dùng."*

## 4. Hai kịch bản "xấu" cần demo chủ động

Hai kịch bản này là điểm khác biệt về độ tin cậy — đừng chờ sếp hỏi mới nói.

### 4.1. Giá thay đổi trước khi giữ chỗ

- **Thao tác:** Kích hoạt kịch bản đổi giá theo cách đã ghi ở mục 1, rồi đi
  tới bước giữ chỗ.
- **Chỉ cho sếp thấy:** hộp thoại xác nhận hiện **giá cũ → giá mới** (và/hoặc
  quyền lợi hành lý bị thay đổi). Hệ thống **không** âm thầm giữ theo giá mới
  và cũng không giữ theo giá cũ đã hết hiệu lực. Khách phải bấm xác nhận giá
  mới mới đi tiếp; từ chối thì quay lại danh sách kết quả.
- **Lời thoại:** *"Nếu giá đổi trong lúc khách đang đặt, hệ thống dừng lại và
  hỏi xác nhận giá mới một cách minh bạch. Không bao giờ tự ý tính tiền khác
  con số khách đã nhìn thấy."*
- **Thao tác tiếp:** Bấm xác nhận giá mới để hoàn tất giữ chỗ, hoặc từ chối
  để cho thấy đường quay lại — chọn một, nói rõ mình đang chọn gì.

### 4.2. Mất phản hồi khi giữ chỗ (UNKNOWN) rồi chuyển HELD

- **Thao tác:** Kích hoạt kịch bản mất phản hồi theo cách đã ghi ở mục 1, rồi
  gửi giữ chỗ.
- **Chỉ cho sếp thấy:** trạng thái **Đang kiểm tra đặt chỗ (UNKNOWN)** với
  thông điệp kiểu *"Đang kiểm tra đặt chỗ. Anh/chị vui lòng không đặt lại."*,
  mọi nút đặt lại/thanh toán bị khóa, có hướng dẫn chờ và kênh hỗ trợ
  ("Hỗ trợ Muse"). Sau đó trạng thái tự cập nhật thành **Đã giữ chỗ (HELD)**
  kèm mã giữ chỗ và hạn giữ.
- **Lời thoại:** *"Đây là tình huống nguy hiểm nhất khi bán vé: gửi yêu cầu đi
  nhưng không nhận được phản hồi — không biết hãng đã giữ chỗ hay chưa. Hệ
  thống không cho khách đặt lại để tránh giữ trùng hai lần, mà tự kiểm tra
  lại phía sau rồi cập nhật kết quả. Nút tải lại trạng thái chỉ đọc, không
  gửi yêu cầu đặt mới."*

## 5. Nói thẳng: phần chưa làm

Nói chủ động ở cuối luồng chính, trước khi sếp hỏi:

- **Chưa đặt vé thật:** chưa kết nối nhà cung cấp/hãng thật (BGT), chuyến bay,
  giá và mã giữ chỗ đều là giả lập (`FakeFlightProvider`).
- **Chưa thu tiền:** chưa có cổng thanh toán, chưa xuất hóa đơn; thanh toán và
  xuất vé đang tắt bằng cờ tính năng (`featureFlags`).
- **Chưa xuất vé**, chưa đổi/hoàn vé thật, chưa gửi email/SMS xác nhận thật.
- **Phạm vi demo hẹp có chủ đích:** một chiều HAN → SGN; khứ hồi, tra cứu đơn
  bằng OTP, màn hình nhân viên chưa mở trên giao diện demo.
- **Thông tin hỗ trợ thật chưa điền:** kênh hỗ trợ đang là nhãn mặc định
  "Hỗ trợ Muse", số điện thoại/email thật sẽ điền qua SystemConfig khi chốt.
- **Quản trị cấu hình** (màn hình sửa SystemConfig, phân quyền, nhật ký kiểm
  toán) thuộc giai đoạn sau; hiện cấu hình sửa ở tầng dữ liệu.

Câu chốt gợi ý: *"Bản demo này chứng minh luồng khách hàng và các tình huống
khó — đổi giá, mất phản hồi — chạy đúng trên dữ liệu giả. Việc còn lại là nối
nguồn vé thật và thanh toán theo lộ trình, không phải viết lại luồng."*

## 6. Câu hỏi sếp có thể hỏi — trả lời ngắn

**Khi nào nối BGT / nguồn vé thật?**
Sau demo S0, ở giai đoạn tích hợp thật (S1): cần đầu mối nhà cung cấp, môi
trường sandbox/UAT và thông tin kết nối. Luồng hiện tại đã dựng theo hợp đồng
dữ liệu của nhà cung cấp giả lập, nên nối thật là thay nguồn dữ liệu và kiểm
thử lại, không đổi trải nghiệm khách. Chưa hứa ngày cụ thể khi chưa có sandbox.

**Khi nào thu tiền được?**
Ở giai đoạn thanh toán (S3–S4): cần chốt đơn vị thu tiền/xuất hóa đơn và cổng
thanh toán. Hiện thanh toán đang tắt bằng cờ tính năng; giá và phí dịch vụ đã
hiển thị tách dòng sẵn để khi bật thanh toán, số tiền khách trả khớp đúng số
đã xác nhận.

**Nhiều người dùng / nhiều đơn vị (tenant) thì sao?**
Đã tính từ đầu: cấu hình thương hiệu/vận hành lưu trong DB theo phạm vi
(`global` trước, mở rộng `tenant`/đơn vị sau mà không đổi cấu trúc dữ liệu),
mỗi đơn giữ bản chụp giá/điều kiện tại thời điểm tạo nên sửa cấu hình không
ảnh hưởng ngược đơn cũ. Phân quyền quản trị và nhật ký kiểm toán nằm ở giai
đoạn vận hành sau.

**Giá và chỗ còn trống có đúng thực tế không?**
Chưa — đó là dữ liệu giả lập, banner trên giao diện ghi rõ. Khi nối nguồn
thật, giá cuối cùng luôn được xác nhận lại trước khi giữ chỗ; nếu giá đổi,
khách phải xác nhận giá mới như kịch bản vừa demo.

**Giữ chỗ này có giữ được ghế thật không?**
Không. Mã giữ chỗ và hạn giữ trong demo là giả lập để chứng minh luồng và
trạng thái đơn. Giữ ghế thật chỉ có khi nối nhà cung cấp thật.

**Nếu khách bấm giữ chỗ hai lần / mất mạng giữa chừng?**
Nút gửi bị khóa khi đang gửi; nếu mất phản hồi, đơn vào trạng thái UNKNOWN,
khóa đặt lại và hệ thống tự kiểm tra — đúng kịch bản ở mục 4.2. Mục tiêu là
không bao giờ giữ trùng hoặc thu tiền hai lần.

**Đổi tên thương hiệu / phí dịch vụ có phải sửa code không?**
Không. Đó là SystemConfig trong DB, giao diện lấy qua
`GET /api/v1/system-config`; đổi phí hay điều khoản sẽ tăng phiên bản cấu hình
và không áp ngược cho đơn đã tạo.

**Dữ liệu hành khách có đưa lên địa chỉ trang (URL) không?**
Không. URL chỉ chứa tiêu chí tìm an toàn hoặc mã đơn ngẫu nhiên; giấy tờ,
OTP, mã đặt chỗ không nằm trên URL.

**Demo chạy ở đâu, cần cài gì?**
Chỉ cần Docker trên company server: `git pull` rồi
`docker compose up --build -d`, mở cổng 3000. Không cần cài Node/pnpm trên
server demo.

## 7. Checklist rà nội dung tiếng Việt khi polish FE

Áp dụng sau khi coordinator merge FE của dev2; dev5 rà soát trên giao diện
thật ở 360px và màn hình laptop. Đánh dấu từng mục, ghi lại chỗ chưa đạt kèm
màn hình cụ thể.

### 7.1. Thuật ngữ nhất quán (một khái niệm — một cách gọi)

| Dùng thống nhất | Không dùng lẫn |
|---|---|
| giữ chỗ / đã giữ chỗ / hạn giữ chỗ | đặt giữ, book, hold (trừ mã trạng thái `HELD` trong ngoặc) |
| gói cước (hoặc gói giá — chốt một) | gói vé, hạng vé, fare package |
| hành lý xách tay / hành lý ký gửi | hành lý cabin, ký gửi hành lý, baggage |
| hành khách | khách hàng, passenger (khi nói về người bay) |
| người lớn / trẻ em / em bé (kèm ADT/CHD/INF) | người lớn tuổi, trẻ nhỏ, infant |
| điểm đi / điểm đến | nơi đi/nơi đến, departure/arrival |
| chuyến bay thẳng / điểm dừng | bay direct, quá cảnh (nếu không phải quá cảnh) |
| phí dịch vụ | phí phục vụ, service fee |
| tổng tiền / tổng cho N khách | giá cuối, total |
| điều kiện vé / đổi vé / hoàn vé | điều khoản vé, refund, change |
| mã giữ chỗ / mã đơn | mã booking, PNR (trừ khi giải thích kỹ thuật) |
| đang kiểm tra đặt chỗ (UNKNOWN) | lỗi hệ thống, không xác định |
| dữ liệu giả lập — bản demo | dữ liệu fake, dữ liệu test |

- [ ] Toàn bộ giao diện khách hàng là tiếng Việt; tiếng Anh chỉ còn ở tên
      thương hiệu, mã sân bay (HAN/SGN), mã loại khách (ADT/CHD/INF) và mã
      trạng thái trong ngoặc (HELD/UNKNOWN) nếu chủ đích giữ.
- [ ] Banner "Dữ liệu giả lập — bản demo" hiện ở mọi màn hình S0, không che
      nội dung và không che nút hành động chính.
- [ ] Thương hiệu/khẩu hiệu/kênh hỗ trợ lấy từ SystemConfig, không hard-code
      rải rác; khi API cấu hình lỗi vẫn hiện mặc định Muse Travel.

### 7.2. Số tiền, giờ, ngày

- [ ] Mọi số tiền là VND nguyên, dấu chấm phân tách nghìn, hậu tố `₫`
      (ví dụ `1.250.000 ₫`), không thập phân, không bị cắt cụt ở 360px.
- [ ] Giá chính luôn là tổng cho cả nhóm kèm "cho N khách"; chi tiết theo
      loại khách, thuế/phí và phí dịch vụ tách dòng cộng khớp tổng.
- [ ] Giờ bay theo giờ địa phương sân bay, có ghi "+1 ngày" khi đến hôm sau,
      kèm thời lượng và số điểm dừng.
- [ ] Ngày hiển thị kèm thứ bằng tiếng Việt; lịch chọn ngày chặn ngày quá
      khứ; hạn giữ chỗ đếm ngược khớp giờ máy chủ.

### 7.3. Trạng thái, lỗi và thông điệp

- [ ] Mỗi trạng thái đơn có nhãn chữ + biểu tượng, không chỉ phân biệt bằng
      màu: đang xử lý, đã giữ chỗ (HELD), đang kiểm tra đặt chỗ (UNKNOWN),
      bị từ chối, hết hạn giữ.
- [ ] UNKNOWN: thông điệp rõ "vui lòng không đặt lại", khóa nút đặt
      lại/thanh toán, có hướng dẫn chờ và kênh hỗ trợ.
- [ ] Đổi giá: hộp thoại nêu giá cũ → giá mới (hoặc quyền lợi thay đổi),
      hai lựa chọn rõ ràng xác nhận/từ chối, không tự cập nhật âm thầm.
- [ ] Trạng thái rỗng (không có chuyến), lỗi tải và nút thử lại đều có câu
      tiếng Việt dễ hiểu, không hiện mã lỗi kỹ thuật cho khách.
- [ ] Lỗi biểu mẫu hiện tại chỗ, tiếng Việt cụ thể theo trường (họ tên không
      dấu, ngày sinh, email, số điện thoại), con trỏ về lỗi đầu tiên.
- [ ] Nút hành động chính dùng động từ rõ: Tìm chuyến, Chọn gói cước, Tiếp
      tục, Giữ chỗ, Xác nhận giá mới, Tải lại trạng thái.

### 7.4. Điều kiện vé và niềm tin

- [ ] Điều kiện đổi/hoàn, hành lý xách tay/ký gửi ghi rõ ở gói cước và ở màn
      hình xem lại; chi tiết mở được, không giấu sau chữ nhỏ khó đọc.
- [ ] Ô chấp thuận điều kiện vé ghi rõ đang chấp thuận điều gì; phiên bản
      điều kiện lấy từ cấu hình.
- [ ] Không câu chữ nào hứa hẹn vé thật/thanh toán thật trong bản demo; bước
      tiếp theo sau HELD nói đúng phạm vi giả lập.
- [ ] Kênh hỗ trợ hiển thị nhãn từ SystemConfig ("Hỗ trợ Muse"); không bịa
      số điện thoại/email khi cấu hình còn trống.

### 7.5. Đọc lại thành tiếng

- [ ] Đọc to toàn bộ luồng một lượt: câu ngắn, không dịch máy, không lẫn
      thuật ngữ nội bộ (snapshot, provider, tenant) trên giao diện khách.
- [ ] Kiểm tra dấu tiếng Việt đầy đủ ở mọi màn hình, kể cả thông báo ngắn
      (toast), tiêu đề cửa sổ chọn gói cước và trạng thái đang tải.
