# OTA-067 — Đo hiệu năng và quota (phần mock)

Đo ngày 2026-12-12 trên VM dev của đội agent (4 vCPU dùng chung, Node
v24.22.1, client đo tải và API chạy **cùng máy**). Đây là số liệu mock
để chốt ngưỡng/quota và phát hiện hồi quy, **không phải** năng lực
staging/production.

## Giới hạn phạm vi (đọc trước khi dùng số liệu)

- Chỉ đo trên **FakeFlightProvider + in-memory store**: không gọi
  BGT/Airdata thật, không đặt vé/thu tiền/xuất vé thật. Dependency
  OTA-050 (#51, biên bản nghiệm thu giữ chỗ BGT) chưa xong nên chưa
  có số liệu nguồn thật; khi có sandbox/nguồn thật phải đo lại.
- Không có PostgreSQL trong lượt đo (Docker không chạy được trên VM
  này): thời gian truy vấn/pool DB thật chưa được đo, chỉ chốt cấu
  hình pool tường minh (mục dưới). Đo lại trên compose/staging khi
  có máy chạy Docker.
- **Redis:** không có trong hệ thống — đã gỡ khỏi compose ở #133 vì
  không code nào dùng; rate-limit bucket nằm trong process API
  (`apps/api/src/rate-limit.ts`). "Sự cố Redis" vì vậy không áp dụng;
  rủi ro tương ứng là chạy nhiều instance API thì quota theo IP bị
  nhân theo số instance — cần shared store trước khi scale ngang.
- Client và server tranh CPU trên cùng VM nên p95 ở mức đồng thời
  cao dao động giữa các lượt (đã chạy 2 lượt, báo cáo khoảng).

## Cách tái lập

```bash
node scripts/load-mock.mjs
# tuỳ chọn: LOAD_LEVELS=1,10,25,50 LOAD_FLOWS=100 LOAD_SOURCE_LATENCY_MS=200
```

Script tự spawn API (fake + in-memory, cổng ngẫu nhiên), chạy 3 pha:
quota, tải luồng khách đầy đủ, tách thời gian nguồn; in JSON và thoát
khác 0 nếu có lỗi request hoặc quota sai. Env tải sai
(`LOAD_LEVELS`/`LOAD_FLOWS` không phải số nguyên dương,
`LOAD_SOURCE_LATENCY_MS` ngoài 0–10000) thoát mã 2 ngay, không đo
rỗng rồi báo OK (QA #135). Dữ liệu hành khách là giả
(`load@example.com`).

## Kết quả đo (2 lượt, mỗi mức 100 luồng search→get→quote→order)

| Đồng thời | Luồng/giây | search p95 | getSearch p95 | quote p95 | order p95 | Lỗi |
|---|---|---|---|---|---|---|
| 1 | 122–126 | 3,1–3,8 ms | 2,0 ms | 2,4–2,8 ms | 3,1 ms | 0 |
| 10 | 198–202 | 38–51 ms | 37–56 ms | 40–50 ms | 39–41 ms | 0 |
| 25 | 260–303 | 26–57 ms | 53–67 ms | 51–54 ms | 54–57 ms | 0 |
| 50 | 275–291 | 72–81 ms | 77–86 ms | 81–84 ms | 58–61 ms | 0 |

- p50 một luồng: search 2,2 ms, quote 1,6–1,7 ms, order 2,1 ms —
  chi phí ứng dụng thuần rất thấp; độ trễ ở đồng thời cao chủ yếu là
  tranh CPU client+server cùng máy, thông lượng bão hoà quanh
  ~260–300 luồng/giây trên VM này.
- GET rẻ (đồng thời 25, 200 cặp): `/health` p95 3,5–8,4 ms,
  `/api/v1/system-config` p95 38–41 ms (p50 3,1 ms; đuôi dài do tranh
  CPU, đáng đo lại khi client tách máy).
- Không lỗi request ở mọi mức tới 50 đồng thời.

## Tách thời gian nguồn

`FAKE_PROVIDER_LATENCY_MS` (mặc định 0 = tắt, chỉ tác động đường
search fake) chèn độ trễ nguồn giả lập. Cùng tải search (đồng thời
10, 50 request):

| Độ trễ nguồn giả lập | search p50 | search p95 |
|---|---|---|
| 0 ms | 6,8–7,7 ms | 14,8–16,7 ms |
| 200 ms | 204–208 ms | 251–254 ms |

Chênh p95 ≈ 236–237 ms ≈ 200 ms nguồn + hàng đợi; phần ứng dụng
(~15 ms p95 ở mức này) tách rõ khỏi phần nguồn. Khi nối nguồn thật,
dùng cùng phương pháp: tổng p95 trừ p95 ứng dụng đo trên mock cho
ước lượng đóng góp của nguồn, và quota search phải tính theo giới
hạn của nguồn chứ không theo năng lực app.

## Quota / giới hạn đồng thời

- Kiểm chứng thật: `SEARCH_RATE_LIMIT_PER_MIN=5`, gửi 8 search cùng
  IP → đúng 5×202 rồi 3×429 `RATE_LIMITED` kèm `Retry-After: 60`.
  Mặc định production/demo vẫn 60/phút/IP (OTA-049); đặt 0 chỉ để
  load test nội bộ.
- Chưa có giới hạn đồng thời toàn cục (semaphore) trong API: ở 50
  đồng thời mock vẫn 0 lỗi nhưng độ trễ tăng tuyến tính theo tranh
  CPU. Đề xuất ngưỡng vận hành ban đầu: giữ quota search 60/phút/IP,
  theo dõi p95 search tách nguồn; chỉ thêm giới hạn đồng thời khi
  đo trên staging có DB + nguồn thật cho thấy hàng đợi pool/nguồn là
  nút thắt (tránh chặn oan khi app còn dư năng lực).

## Pool DB

Trước OTA-067 API dùng mặc định ngầm của `pg` (max 10, idle 30 s,
**không timeout chờ client** — DB treo thì request xếp hàng vô hạn).
Nay tường minh qua `apps/api/src/perf.ts` (`poolConfigFromEnv`),
giá trị sai rơi về mặc định an toàn:

| Env | Mặc định | Khoảng clamp |
|---|---|---|
| `DB_POOL_MAX` | 10 | 1–50 |
| `DB_POOL_IDLE_TIMEOUT_MS` | 30000 | 0–300000 |
| `DB_POOL_CONNECTION_TIMEOUT_MS` | 5000 | 100–60000 |

Worker giữ `max: 2` riêng. Khi chạy nhiều instance: tổng kết nối =
số instance × `DB_POOL_MAX` (+ worker) phải dưới `max_connections`
của PostgreSQL; tăng pool chỉ có ích nếu đo staging cho thấy chờ
pool là phần chính của p95.

## Ngưỡng đề xuất (mock, để phát hiện hồi quy)

- Một luồng: search/quote/order p95 < 10 ms trên máy dev tương đương.
- 25 đồng thời: p95 mỗi endpoint < 100 ms, 0 lỗi.
- Quota: 429 đúng ngưỡng cấu hình + `Retry-After` (script tự kiểm).
- Vượt ngưỡng trên mock = điều tra hồi quy app; ngưỡng production
  chỉ chốt sau khi đo staging có PostgreSQL + nguồn thật (OTA-050).
