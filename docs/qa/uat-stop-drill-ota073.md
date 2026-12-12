# OTA-073 — UAT bán vé và diễn tập dừng (#74)

- Baseline: `main` `b86baa0`, tree sạch trước khi chạy. Dependency OTA-065/067/071/072 đã đóng.
- Ngày chạy: 2026-12-12. Môi trường: VM của Muse, Node 24, bin trong `node_modules` (không có pnpm trên PATH, không Docker compose plugin — **không claim Docker đã chạy**).
- Label `needs:external`: chỉ fake/mock/in-memory + Postgres tạm thật (tạo rồi xoá). Không gọi Airdata/BGT/cổng thanh toán thật, không đặt vé/thu tiền/xuất vé thật. Dữ liệu giả toàn bộ, bằng chứng đã loại dữ liệu nhạy cảm.
- Probe độc lập (ngoài repo, không commit): `hidden_files/qa073/probe.mjs` + `probe-pg.mjs` + `results.json` trong goal workspace; chạy trên code `dist` đã build qua HTTP thật. Kết quả worker HELD mô phỏng trên record in-memory như các test thanh toán/xuất vé hiện có (seam FakeFlightProvider `confirmHold`).

## 1. Baseline (số thật)

Trước vá (trên `b86baa0`): lint PASS 0 lỗi; typecheck PASS 4/4; test **641/641** (contracts 1, api 324/33 file, worker 104, web 212); build PASS 4/4.

Sau vá lỗi STOP-04/05 (mục 3): lint PASS; typecheck PASS 4/4; test **643/643** (api 326/34 file, gồm 2 test hồi quy `hold-kill-switch.test.ts`); build PASS 4/4.

## 2. UAT + diễn tập dừng — probe độc lập (22/22 PASS sau vá; 20/22 trước vá)

| Mã | Mô tả | Bằng chứng thật | Kết quả |
|---|---|---|---|
| UAT-SELL-01 | Bán fake: search→quote→order→book 202, provider confirm HELD, 1 hold command | quote=201/ACTIVE order=201/DRAFT book=202 confirm=held total=1500000 | PASS |
| UAT-SELL-02 | Thanh toán fake: mở tx + IPN PAID + payment-status PAID đúng tiền snapshot | tx=201 ipn=200 dup=false status=PAID amount=1500000 | PASS |
| UAT-SELL-03 | Xuất vé fake (TICKETING_MODE=fake): TICKETED, chứng từ masked; replay không xuất lại | issue=201/TICKETED docs=1 masked=***1642 replayDup=true order=TICKETED | PASS |
| UAT-CB-01 | Giữ callback: IPN PAID trùng + FAILED đảo thứ tự không lật PAID, đúng 1 event PAID | dup=true lateFail=409/PAYMENT_IPN_CONFLICT tx=PAID paidEvents=1 | PASS |
| UAT-CB-02 | Giữ callback ngược: FAILED trước, PAID sau không lật FAILED | latePaid=409/PAYMENT_IPN_CONFLICT tx=FAILED | PASS |
| UAT-REF-01 | Hoàn từng phần sau PAID: ghi nhận, recordedOnly, tổng hoàn đúng | r1=201 refundedTotal=100000 txStatus=PAID recordedOnly=true | PASS |
| UAT-REF-02 | Chặn hoàn vượt số đã trả (422, không ghi) | over=422/PAYMENT_REFUND_EXCEEDS_PAID | PASS |
| UAT-REF-03 | Hoàn nốt phần còn lại → REFUNDED; hoàn thêm bị chặn | rest=201 total=1500000/1500000 tx=REFUNDED after=422/PAYMENT_REFUND_NOT_ALLOWED | PASS |
| UAT-REF-04 | Chặn ghi hoàn khi chưa PAID (tx OPEN) | refundUnpaid=422/PAYMENT_REFUND_NOT_ALLOWED tx=OPEN | PASS |
| UAT-SUP-01 | Support console quyền: không token/sai token 401; có token tra theo mã đơn, không lộ email/SĐT khách | noTok=401 wrong=401 search=200 count=1 piiLeak=false | PASS |
| UAT-SUP-02 | Support: tiêu chí PII (email) bị từ chối; agent không phải assignee không ghi hoàn được | piiCriteria=400/VALIDATION_ERROR otherAgent=403/SUPPORT_FORBIDDEN | PASS |
| UAT-SUP-03 | Support lead xem chi tiết đơn đã xuất vé (stage/operations), audit có ghi | detail=200 stage=undefined actions=["claim","note","sync","release"] | PASS |
| UAT-REC-01 | Đối soát settlement khớp: payment+fee+refund khớp, 0 chênh lệch | orders=2 lines=6 matchedPay=2 matchedRefund=2 matchedFee=2 discrepancies=0 [] | PASS |
| UAT-REC-02 | Đối soát chênh lệch: sai tiền + dòng lạ đều có mã REC-*, owner/action rõ | REC-FMS-17B7D40F69:FEE_LINE_MISSING:support_lead REC-AMT-D4774481E9:GATEWAY_AMOUNT_MISMATCH:support_lead REC-UNK-11133C7AD5:GATEWAY_LINE_UNKNOWN_TRANSACTION:support_lead | PASS |
| UAT-STOP-01 | Dừng nhận thanh toán mới: IPN callback cũ vẫn áp PAID, tra cứu đơn/payment-status cũ vẫn chạy | ipn=200 dup=false statusBefore=OPEN statusAfter=PAID orderView=200 | PASS |
| UAT-STOP-02 | Dừng nhận thanh toán mới: mở giao dịch mới 503 PAYMENT_NOT_ACCEPTING, không tạo tx | tx=503/PAYMENT_NOT_ACCEPTING txCount=0 | PASS |
| UAT-STOP-03 | Tắt ticketing (mode disabled): endpoint xuất vé 404 như không tồn tại | ticketing=404/NOT_FOUND | PASS |
| UAT-STOP-04 | Dừng đơn mới (hold=false): system-config quảng bá hold=false, search/quote vẫn chạy, tạo đơn mới bị chặn ở API | holdBefore=true holdOff=false search=202 quote=201 newOrder=503/HOLD_NOT_ACCEPTING | PASS |
| UAT-STOP-05 | Dừng đơn mới (hold=false): book/giữ chỗ mới cho đơn DRAFT bị chặn, không tạo hold command | book=503/HOLD_NOT_ACCEPTING commands 5->5 | PASS |
| UAT-STOP-06 | Trong lúc dừng: replay tạo đơn cũ (idempotency) vẫn trả đúng đơn cũ, tra cứu cũ vẫn chạy | replay=201 sameOrder=true | PASS |
| UAT-STOP-07 | Khôi phục hold=true: book lại được (cùng key từng bị chặn), đúng 1 command mới | hold=true book=202 commands=6 | PASS |
| UAT-STOP-08 | Khôi phục: payment-status đơn chờ vẫn đọc được sau diễn tập (chưa có tx) | status=200 paymentStatus=null | PASS |
| UAT-STOP-09 | PgStore/Postgres thật (DB tạm `qa073_tmp`, đã xoá): `hold=false` trong SystemConfig chặn tạo đơn + book, replay OK, khôi phục book được | o1=201 newOrder=503/HOLD_NOT_ACCEPTING book=503/HOLD_NOT_ACCEPTING replay=201 cmds=0->1 bookAfter=202 | PASS |

Quy trình đã chạy: bán (search→quote→order→book→HELD→IPN PAID→xuất vé fake TICKETED), hoàn (từng phần/toàn phần/chặn vượt/chặn chưa PAID), hỗ trợ (quyền token, chống tra PII, assignee scope, audit), đối soát settlement (khớp + chênh lệch mã `REC-*`), giữ callback (trùng + đảo thứ tự hai chiều), dừng đơn mới (payment accept-new off, ticketing disabled, `hold=false`) và khôi phục (bật lại cờ, key từng bị chặn dùng lại được, đơn/giao dịch cũ không bị ảnh hưởng).

## 3. Lỗi nghiêm trọng phát hiện và đã vá trong lượt

**STOP-04/05 FAIL trước vá (20/22):** kill-switch `featureFlags.hold=false` chỉ khóa nút ở FE (OTA-071); gọi API trực tiếp vẫn tạo đơn `201 DRAFT` và book `202 PENDING` (hold command 5→6). Diễn tập dừng theo `docs/release-rollback.md` vì vậy không dừng được đơn mới ở máy chủ.

Vá nhỏ trong scope (`apps/api/src/store.ts`, cả InMemoryStore + PgStore): sau kiểm tra idempotency-replay, tạo đơn mới và book giữ chỗ mới bị từ chối `503 HOLD_NOT_ACCEPTING` (retryable) khi `hold !== true` (fail-closed); replay đơn cũ, tra cứu, IPN/đối soát/hoàn đơn cũ không bị chặn; key bị chặn không bị tiêu thụ nên bật lại cờ dùng lại được. Kèm test hồi quy `apps/api/test/hold-kill-switch.test.ts` (2 test, fail-trước/pass-sau qua probe) và cập nhật `docs/release-rollback.md`. Sau vá probe 22/22 + PgStore 1/1, test toàn bộ 643/643.

Vì có vá code sản phẩm, #74 không tự đóng trong lượt này — tạo issue [QA] riêng để QA độc lập kiểm chứng vá + biên bản, PM chốt đóng sau QA.

## 4. Giới hạn chưa chứng minh (needs:external)

- BGT/Airdata thật, cổng thanh toán thật, xuất vé thật: chưa có hợp đồng/sandbox/quyền — toàn bộ bán/thanh toán/xuất vé ở đây là fake; phải chạy lại UAT trên sandbox trước pilot.
- Hoàn tiền thật qua cổng (tiền về tài khoản khách, thời gian, phí hoàn): mới chứng minh ghi nhận hoàn (`recordedOnly`) + chặn vượt; chưa chứng minh chuyển tiền thật.
- Docker/compose end-to-end trên company server, thiết bị/Safari thật, tải cao: chưa chạy trên VM này.
- Worker HELD trong probe mô phỏng trên record in-memory (seam fake provider); đường worker + Postgres đầy đủ đã có ở các lượt QA trước, lượt này chỉ kiểm chứng thêm PgStore cho kill-switch.
