# OTA-072 — Hồi quy toàn bộ và kiểm thử sự cố (#73)

- Baseline: `main` `e01cd82`, tree sạch trước khi chạy. Dependency OTA-061/062/066/068 đã đóng.
- Ngày chạy: 2026-12-12. Môi trường: VM của Muse, Node 24, bin trong `node_modules` (không có pnpm trên PATH, không Docker compose plugin — **không claim Docker đã chạy**).
- Dữ liệu giả toàn bộ; không gọi Airdata/BGT/cổng thanh toán thật, không đặt vé/thu tiền thật.
- Probe độc lập (ngoài repo, không commit): `hidden_files/qa072/probe.mjs` + `results.json` trong goal workspace; chạy trên code `dist` đã build + in-memory store + Postgres tạm thật (tạo rồi xoá, INC-DB-05/06).

## 1. Baseline hồi quy (số thật)

| Hạng mục | Kết quả |
|---|---|
| Lint (`eslint .`) | PASS, 0 lỗi |
| Typecheck | PASS 4/4 (contracts, api, worker, web) |
| Test contracts | 1/1 PASS |
| Test api | 306/306 PASS (31 file) |
| Test worker | 104/104 PASS (7 file) |
| Test web | 212/212 PASS (11 file) |
| **Tổng test** | **623/623 PASS** |
| Build | PASS 4/4 (tsc contracts/api/worker; vite build web) |

## 2. Kiểm thử sự cố — probe độc lập (30/30 PASS)

| Mã | Mô tả | Bằng chứng thật | Kết quả |
|---|---|---|---|
| INC-DB-01 | /health khi store lỗi (liveness không chạm DB) | health={"status":"ok","providerMode":"fake","samples":{"backend":"memory","recorded":0,"droppedQuota":0,"writeErrors":0}} — LƯU Ý: /health không kiểm tra DB, không phải readiness | PASS |
| INC-DB-02 | DB lỗi giữa chừng: 500 generic, không lộ chi tiết nội bộ | status=500 body={"code":"INTERNAL_ERROR","message":"Hệ thống gặp sự cố, vui lòng thử lại.","traceId":"955c1680-a47a-4b4c-8de1-2d68e9bb37a1","action":"RETRY","retryable":true} | PASS |
| INC-DB-03 | observability khi DB lỗi: 500 generic không lộ nội bộ | status=500 code=INTERNAL_ERROR | PASS |
| INC-DB-04 | Postgres không tới được (cổng đóng): lỗi generic, có giới hạn thời gian | status=500 ms=8 code=INTERNAL_ERROR | PASS |
| INC-DB-05 | Postgres thật: mất DB giữa chừng không ghi nửa vời, retry cùng key không nhân đôi | o1=201 during=500/INTERNAL_ERROR ordersAfterOutage=1 retry=201 sameId=true ordersFinal=2 | PASS |
| INC-DB-06 | DB tạm đã xoá sau probe | dropped qa072_tmp | PASS |
| INC-REDIS-01 | Redis: code không dùng REDIS_URL (chỉ compose env), API chạy không cần Redis | grepSrc=0 composeEnvCount=2 search=202 — KHÔNG test Redis thật vì không có code path | PASS |
| INC-MONGO-01 | MONGO_URL unset -> in-memory sink | {"backend":"memory","recorded":0,"droppedQuota":0,"writeErrors":0} | PASS |
| INC-MONGO-02 | Mongo không tới được: record() không ném lỗi, search vẫn 202, lỗi được đếm | recordMs=2027 metrics={"backend":"mongo","recorded":0,"droppedQuota":0,"writeErrors":1} search=202 | PASS |
| INC-MAIL-01 | Backoff gửi mail: 30/60/120/240s, chặn trần 240s | 30000,60000,120000,240000,240000,240000 | PASS |
| INC-MAIL-02 | Sender lỗi: quay về PENDING, attempts+1, hẹn retry theo backoff, lỗi được scrub | outcome={"action":"retry","notificationId":"n-72","orderId":"o-72","kind":"ORDER_HELD","attempts":2} statusParam=PENDING retryInMs=60000 | PASS |
| INC-MAIL-03 | Hết lượt gửi: FAILED, không hẹn retry, xoá destination (CASE trong SQL) | outcome={"action":"failed","notificationId":"n-72","orderId":"o-72","kind":"ORDER_HELD","attempts":5} statusParam=FAILED next=null | PASS |
| INC-MAIL-04 | Dedupe idempotency key phía sender: 3 lần gửi cùng key = 1 delivery | sent=1 | PASS |
| INC-WORKER-01 | Worker crash sau claim-commit (SENDING cũ): reclaim cùng key, không gửi trùng | outcome={"action":"sent","notificationId":"n-72","orderId":"o-72","kind":"ORDER_HELD","attempts":2} deliveries=1 | PASS |
| INC-WORKER-02 | SENDING cũ + hết attempts: FAILED, không gửi lại (tránh trùng khi outcome không rõ) | outcome={"action":"failed","notificationId":"n-72","orderId":"o-72","kind":"ORDER_HELD","attempts":5} sent=0 | PASS |
| INC-PAY-01 | Cổng không phản hồi (chưa IPN): tx giữ OPEN, tạo lại tái dùng tx cũ không nhân đôi | tx=5ba2ce56 againStatus=200 same=true count=1 | PASS |
| INC-PAY-02 | IPN sai chữ ký: 400 generic, tx không đổi | status=400 code=PAYMENT_IPN_REJECTED txStatus=OPEN | PASS |
| INC-PAY-03 | IPN đúng chữ ký nhưng sai số tiền: 400, tx không đổi | status=400 code=PAYMENT_IPN_REJECTED | PASS |
| INC-PAY-04 | IPN PAID trùng: lần 2 duplicate=true, đúng 1 event PAID | r1dup=false r2dup=true paidEvents=1 | PASS |
| INC-PAY-05 | IPN đảo thứ tự FAILED sau PAID: không lật trạng thái cuối | lateFailStatus=409 body={"code":"PAYMENT_IPN_CONFLICT","message":"Kết quả thanh toán đã được ghi nhận trước đó.","traceId":"931440bc-fc32-431a-aa9b-24b73abd7305","a txStatus=PAID | PASS |
| INC-PAY-06 | 6 IPN giống hệt đồng thời: đúng 1 lần áp dụng | applied=1 dup=5 | PASS |
| INC-PROV-01 | Mất phản hồi Book -> UNKNOWN (không đoán), đối soát theo clientRef -> HELD | confirm=unknown lookup=held pnrSet=true | PASS |
| INC-PROV-02 | Đối soát không kết luận được: inconclusive (retry lookup, không Book lại) | outcome=inconclusive reason=REFERENCE_INCONCLUSIVE | PASS |
| INC-PROV-03 | Đổi giá phía provider: HELD kèm delta dương ghi nhận, không âm thầm nuốt chênh lệch | confirmed=4622000 delta=339000 | PASS |
| INC-PROV-04 | Quote đổi giá: PRICE_CHANGED, chưa accept thì không tạo đơn được; accept xong mới qua | quote=PRICE_CHANGED prev=1500000 new=1616000 blocked=422/PRICE_NOT_ACCEPTED accept=200 | PASS |
| INC-PROV-05 | Book trùng (cùng key + khác key, đồng thời): đúng 1 hold command, 1 BOOK_INITIATED | statuses=202,202,202 commands=1 events=1 | PASS |
| INC-NET-01 | Retry tạo đơn cùng idempotency key x5 đồng thời: đúng 1 đơn | statuses=201,201,201,201,201 distinctOrders=1 | PASS |
| INC-NET-02 | Cùng idempotency key nhưng payload khác: 409 conflict, không tạo đơn mới | status=409 code=IDEMPOTENCY_CONFLICT | PASS |
| INC-NET-03 | Rate-limit search: vượt ngưỡng -> 429 kèm Retry-After | status=429 code=RATE_LIMITED retryAfter=60 | PASS |
| INC-NET-04 | JSON hỏng: 400 generic JSON (không HTML/stack) | status=400 code=VALIDATION_ERROR | PASS |

Ghi chú phương pháp:
- INC-DB-05 dùng Postgres thật trên VM: DB tạm `qa072_tmp` (role tạm riêng), migrate bằng `dist/migrate.js`, tạo đơn 201, chặn kết nối + terminate backend của riêng DB tạm giữa chừng (request tạo đơn trả 500 `INTERNAL_ERROR`), mở lại thì số đơn vẫn 1 (không ghi nửa vời), retry cùng idempotency key tạo đúng 1 đơn nữa, retry tiếp trả cùng `orderId`. DB + role tạm đã xoá (INC-DB-06). Không đụng DB demo khác trên cùng Postgres.
- INC-MAIL/WORKER dùng mock Db ghi lại SQL thật mà `processNotificationOnce` phát ra (claim hai pha #125) + `FakeNotificationSender` dedupe theo idempotency key; không gửi mail thật.
- INC-PAY dùng fake gateway + IPN ký HMAC bằng secret giả; INC-PROV dùng `confirmHold`/`lookupByReference` của worker (FakeFlightProvider seam) + luồng HTTP thật cho price-change/double-book.
- Ba ca FAIL ở lần chạy probe đầu (INC-DB-05 dùng trùng quote một-lần-dùng; INC-MAIL-02/03 probe bắt nhầm câu SELECT chứa `next_attempt_at`) là lỗi của probe, đã sửa probe và chạy lại toàn bộ: 30/30 PASS. Không sửa code sản phẩm trong lượt này.

## 3. Lỗi / quan sát phát hiện

Không có lỗi P0/P1. Ba quan sát vận hành đã tạo follow-up issue **#133** (chủ lỗi + hạn đề xuất trong issue):

| # | Mức | Nội dung | Chủ | Hạn đề xuất |
|---|---|---|---|---|
| 1 | P2 | `/health` là liveness, không kiểm tra DB (INC-DB-01); compose healthcheck dùng `/health` nên container vẫn healthy khi Postgres chết. Thêm readiness (`/ready` + `SELECT 1`, 503 khi DB chết) hoặc ghi rõ trong runbook. | BE/OPS | Trước bán thật / sprint vận hành tiếp theo |
| 2 | P2 | Redis không được code dùng (`grep REDIS_URL` trong `src` = 0) nhưng api/worker `depends_on redis service_healthy` trong compose (INC-REDIS-01): Redis chết chặn khởi động dù không cần. Gỡ khỏi compose hoặc ghi rõ mục đích + bỏ điều kiện healthy. | OPS/BE | Trước bán thật / sprint vận hành tiếp theo |
| 3 | P3 | `MongoSampleSink.record()` chờ ~2.027ms khi Mongo không tới được (INC-MONGO-02); API gọi fire-and-forget nên search vẫn 202, nhưng caller tương lai không được await. | BE | Khi chạm vào samples |

## 4. Giới hạn chưa chứng minh trên VM

- Docker/compose end-to-end (gồm healthcheck, depends_on, restart policy) chưa chạy được trên VM — chỉ đọc cấu hình + kiểm chứng hành vi tương đương ở tầng code/HTTP/Postgres thật.
- Redis thật: không có code path để test (xem quan sát #2); Mongo thật: chỉ test vắng mặt/không tới được, không test Mongo sống.
- Safari/thiết bị thật, mạng di động thật, cổng thanh toán/provider thật: không chứng minh; thanh toán/provider là fake theo thiết kế demo.
- Sự cố dài hạn (DB chết nhiều giờ, đầy đĩa, clock skew, split-brain nhiều instance API/worker cùng lúc) ngoài phạm vi probe lượt này; worker crash mới mô phỏng ở mức claim SENDING cũ, chưa kill process worker thật giữa send.
- Tải cao/stress: chỉ kiểm chứng đồng thời ở mức nhỏ (5–6 request trùng), không phải load test.
