# Tomato Live — Order Dispatch & Live Tracking Backend

A production-style TypeScript / Node.js (Express 5, ESM) backend for food delivery order management, race-free async rider dispatch, live SSE tracking with dynamic ETA, signed payment webhooks, and grounded AI support.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the system diagram, data model, concurrency guarantees, and trade-offs.

---

## Feature Status

| Requirement | Description | Status |
| :--- | :--- | :--- |
| **M1** | Auth & roles (`customer`, `restaurant`, `rider`, `admin`), JWT, Zod validation, single error format, `/docs` | Complete |
| **M2** | Order state machine (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + cancel rules), `Idempotency-Key` | Complete |
| **M3** | High-frequency rider pings via Redis GEO pipeline + 60s TTL offline detection | Complete |
| **M4** | Async Redis queue dispatch worker, 30s offer timeout reaper, atomic accept (`rider → offer → order` locks + partial unique index) | Complete |
| **M5** | Realtime SSE tracking (`GET /api/orders/:id/track`) via shared Redis Pub/Sub fan-out hub + Haversine ETA | Complete |
| **M6** | Raw-body HMAC-SHA256 payment webhook, 300s replay guard, idempotent `webhook_events` ledger | Complete |
| **M7** | Grounded AI support (`POST /api/support/ask`) with real DB/Redis tools, delay classifier, optional Gemini + deterministic fallback | Complete |
| **G1** | Unit tests (state machine, webhook HMAC, ETA, delay classifier) + smoke scripts (including concurrent accept race) | Complete |
| **G2** | 100-rider / 200-order simulator (`scripts/simulator.ts`) | Complete |
| **Bonus** | Redis fixed-window rate limiting middleware (`429 RATE_LIMITED` + `Retry-After`) | Complete |

---

## Local Setup

### Prerequisites
- Node.js 20+
- Docker & Docker Compose

### 1. Start PostgreSQL & Redis
```bash
cp .env.example .env
docker compose up -d
```

### 2. Install Dependencies & Apply Schema
```bash
npm install
docker exec -i tomato-postgres psql -U tomato -d tomato_live_db < src/db/schema.sql
```

### 3. Run the Server
```bash
npm run dev
```
- API: `http://localhost:3000`
- Health check: `http://localhost:3000/health`
- OpenAPI / Swagger UI: `http://localhost:3000/docs`

### 4. Production Build & Start
```bash
npm run build
npm start
```

---

## Environment Variables (`.env.example`)

| Variable | Purpose |
| :--- | :--- |
| `PORT` | HTTP port (default `3000`) |
| `NODE_ENV` | `development` / `production` / `test` |
| `DATABASE_URL` | PostgreSQL connection URL |
| `REDIS_URL` | Redis connection URL |
| `JWT_SECRET` | Secret for signing JWTs (min 16 chars) |
| `WEBHOOK_SECRET` | HMAC secret for `/api/payments/webhook` (set to `whsec_aiopen_r2_test` on deployment) |
| `ENABLE_EVAL_HOOKS` | Enables `POST /api/eval/actors` when `true` |
| `GEMINI_API_KEY` | Optional — if unset, `/api/support/ask` uses the deterministic grounded response |
| `RATE_LIMIT_MAX_PER_MIN` | Per-user/IP rate limit for `/api/orders` (default `600`) |

---

## Test Logins / Creating Actors

Create fresh test riders, restaurants, and customers with valid JWTs via the eval hook:

```bash
curl -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":12.97,"lng":77.59},"rider_capacity":2}'
```

Response returns `{ "riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}] }`.

---

## Running Tests & Simulator

```bash
# Unit tests (state machine, webhook HMAC, ETA, delay classifier)
npm test

# Live smoke tests (with server running)
node scripts/smoke-phase2.mjs
node scripts/smoke-phase3.mjs
node scripts/smoke-phase4.mjs   # includes 10-concurrent-accept race test
node scripts/smoke-phase5.mjs   # verifies live SSE events & ETA
node scripts/smoke-phase6.mjs   # verifies grounded support & missing order

# 100-rider / 200-order simulator (override with ORDERS_COUNT=300)
npm run simulate
```

---

## Key Endpoints

- `GET /health` — verifies PostgreSQL and Redis connectivity
- `GET /docs` — OpenAPI / Swagger UI
- `POST /api/eval/actors` — create test actors + JWTs (env-gated)
- `POST /api/orders` — create order (`Idempotency-Key` header)
- `GET /api/orders/:id` — fetch order (ownership enforced)
- `POST /api/orders/:id/status` — transition order status
- `POST /api/payments/webhook` — signed payment webhook (`X-Signature: t=...,v1=...`)
- `POST /api/riders/:id/location` — ingest rider location ping (Redis GEO + 60s TTL)
- `GET /api/riders/:id/offers` — list active offers (`{"offers": [{"offer_id", "order_id"}]}`)
- `POST /api/riders/:id/offers/:offerId/accept` — atomic offer accept
- `GET /api/orders/:id/track` — realtime SSE tracking stream with ETA
- `POST /api/support/ask` — grounded AI support & delay classification

---

## Deployment Checklist (Live Link Until 31 Jan)

1. Provision managed free-tier **PostgreSQL** (e.g. Neon / Supabase) and **Redis** (e.g. Upstash).
2. Run `src/db/schema.sql` against production PostgreSQL.
3. Deploy the Node.js service (e.g. Render / Railway / Fly.io) with:
   - Build command: `npm install && npm run build`
   - Start command: `npm start`
   - Env vars: `NODE_ENV=production`, `DATABASE_URL`, `REDIS_URL`, strong `JWT_SECRET`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`, `ENABLE_EVAL_HOOKS=true`.
4. Verify `/health` and `/docs` in an **incognito window**.

---

## AI Usage Log

- **Tools used:** Antigravity (Gemini) for planning the roadmap, debugging local Docker/Postgres/NodeNext ESM setup, scaffolding modular TypeScript files, writing Vitest unit tests, smoke scripts, simulator, and documentation.
- **Ownership:** All architecture choices (fixed lock order `rider → offer → order`, Postgres partial unique index, raw-body HMAC verification, Redis GEO + 60s TTL pipeline, shared SSE Pub/Sub hub, deterministic support tools + fallback) were reviewed and verified end-to-end against live smoke tests and automated unit tests.
