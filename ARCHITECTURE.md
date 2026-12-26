# Tomato Live — Architecture & Design Decisions

## 1. System Diagram

```mermaid
flowchart LR
    Client["Customers / Riders / Restaurants / Eval Suite"] --> API["Express 5 API (TypeScript ESM)"]
    API --> PG[("PostgreSQL (Source of Truth & Locks)")]
    API --> Redis[("Redis (GEO, 60s TTL, Queue, Pub/Sub, Rate Limit)")]
    API -->|"LPUSH dispatch:queue (on READY)"| Queue["Redis Dispatch Queue"]
    Queue -->|"BRPOP (dedicated connection)"| Worker["Async Dispatch Worker + 1.5s Timeout Reaper"]
    Worker -->|"GEOSEARCH + MGET rider:alive"| Redis
    Worker -->|"Create Offer / Expire / Sweep"| PG
    API -->|"PUBLISH order:{id}:events"| Redis
    Redis -->|"1 shared subscriber connection"| Hub["OrderEventHub (In-Process Fan-out)"]
    Hub -->|"SSE (text/event-stream)"| Client
```

All HTTP handling, dispatch queue processing, offer expiration reaping, and SSE fan-out live inside **one deployable Node.js service**, cleanly separated by module (`orders`, `payments`, `riders`, `dispatch`, `tracking`, `support`, `eval`). Dispatch never runs inside the HTTP request handler — it is decoupled through `dispatch:queue` in Redis.

---

## 2. Data Model & Critical Invariants

| Table | Purpose | Key Constraints / Indexes |
| :--- | :--- | :--- |
| `users` | Accounts for `customer`, `restaurant`, `rider`, `admin` | `CHECK (role IN (...))` |
| `riders` | Capacity & live active order counter | `CHECK (capacity > 0)`, `CHECK (active_order_count >= 0 AND active_order_count <= capacity)` |
| `restaurants` | Restaurant coordinates | `lat`, `lng` (used for dispatch & ETA) |
| `orders` | Core order state & payment status | `UNIQUE (customer_id, idempotency_key)` for idempotent creation; `CHECK` on `status` and `payment_status` |
| `order_events` | Immutable audit trail per stage transition & payment/dispatch event | Indexed on `(order_id, created_at)` — feeds AI support delay classification |
| `dispatch_offers` | Rider assignment offers with 30s expiration | **Partial unique index** `uq_one_accepted_offer_per_order (order_id) WHERE status = 'ACCEPTED'`; `UNIQUE (order_id, rider_id)`; partial index on `expires_at WHERE status = 'PENDING'` |
| `webhook_events` | Processed payment webhook ledger | `id PRIMARY KEY` — guarantees idempotent webhook handling |

---

## 3. Core Flows & Concurrency Guarantees

### Double-Assignment & Capacity Overflow Prevention
Two independent layers enforce correctness under parallel dispatch and concurrent accepts:
1. **PostgreSQL row locks in fixed order (`rider` → `offer` → `order`):**
   - On `POST /api/riders/:id/offers/:offerId/accept`, a single ACID transaction locks the `riders` row (`FOR UPDATE`) to check `active_order_count < capacity`, then locks `dispatch_offers` (`FOR UPDATE`) to verify ownership, `status = 'PENDING'`, and `expires_at > NOW()`, and finally locks `orders` (`FOR UPDATE`) to verify `assigned_rider_id IS NULL`.
   - Fixed lock order prevents deadlocks under contention.
2. **Database-level constraints (defense in depth):**
   - Partial unique index `uq_one_accepted_offer_per_order` guarantees at most one accepted offer per order even if application code regressed.
   - `CHECK (active_order_count <= capacity)` guarantees no rider can ever exceed carrying capacity.

### Late Accept After 30s Timeout
- Inside the accept transaction, `expires_at <= NOW()` is evaluated on the database clock.
- If expired, the offer is marked `EXPIRED`, committed, and rejected with `410 OFFER_EXPIRED`.
- A background reaper runs every `1.5s`, expires any stale `PENDING` offers, and re-enqueues the `order_id` onto `dispatch:queue` so the worker offers it to the next nearest eligible rider.

### Location Write Scaling & Offline Detection
- Every 5-second `POST /api/riders/:id/location` writes **only to Redis** using a single pipeline:
  - `GEOADD riders:geo <lng> <lat> <riderId>`
  - `SET rider:alive:<riderId> 1 EX 60`
  - `HSET rider:pos:<riderId> lat <lat> lng <lng> ts <ms>`
- PostgreSQL is never hit per location ping.
- During dispatch, `GEOSEARCH` candidates are filtered with a single `MGET` against `rider:alive:*`. Riders silent for >60s are automatically excluded and lazily pruned from `riders:geo`.
- Beyond a single node: Redis Cluster / city-zone sharding by geohash handles horizontal write scaling cleanly.

### Payment Webhook Security
- Mounted with `express.raw({ type: 'application/json' })` **before** `express.json()` so HMAC-SHA256 verifies the exact raw bytes (`"<t>.<raw_body>"`).
- Enforces a 300-second timestamp replay window (`401 WEBHOOK_EXPIRED`).
- Compares hex digests with `crypto.timingSafeEqual` (after byte-length check).
- Deduplicates via `webhook_events(id PRIMARY KEY)` inside the same DB transaction as updating `orders.payment_status`.

---

## 4. Key Trade-Offs

| Decision | Chosen | Alternative | Why |
| :--- | :--- | :--- | :--- |
| Concurrency locks | Postgres `FOR UPDATE` + partial unique index | Redis Redlock | Order state, offer state, and rider capacity all live in Postgres; ACID transactions eliminate split-brain failure modes. |
| Realtime transport | SSE (`text/event-stream`) + 1 shared Redis subscriber | WebSockets | Tracking is server-to-client one-way; SSE works natively over HTTP/HTTPS, reconnects easily, and uses 1 Redis connection for all clients. |
| Worker deployment | In-process async `BRPOP` loop + reaper in `server.ts` | Separate worker dyno | Still decoupled via Redis queue (never inside HTTP handlers), while staying free-tier deployable as a single service. |
| SQL layer | Parameterized `pg` SQL | ORM (Prisma/Drizzle) | Full transparency over lock ordering, partial unique indexes, and conditional updates. |
| AI support | Deterministic tools + rule-based delay classifier + optional Gemini wrapper | LLM-only prompt | Guarantees zero hallucinated statuses and stays reliable even if an external LLM times out or has no API key. |
