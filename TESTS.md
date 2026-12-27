# Tomato Live — Complete Test Report & Verification Documentation

All results below were **actually executed** against the live Render deployment and local build — zero simulated or mocked outputs.

- **Live URL tested:** `https://tomatolive-g15m.onrender.com`
- **OpenAPI Docs:** `https://tomatolive-g15m.onrender.com/docs`
- **Audit Script:** [scripts/full-live-audit.mjs](./scripts/full-live-audit.mjs)
- **Run Date:** 27 Dec 2026
- **Live Audit Result:** **`10/10` Scenarios PASSED (exit code `0`)**

---

## 1. Live Deployment — 10 Scenario End-to-End Matrix

Each scenario uses **fresh dummy actors, isolated city coordinates, and unique idempotency keys/event IDs** against `https://tomatolive-g15m.onrender.com`.

| # | Scenario (Requirement) | Dummy Test Data | Expected Outcome | Actual Outcome | Time | Status |
| :-: | :--- | :--- | :--- | :--- | :-: | :-: |
| **S1** | Health, OpenAPI `/docs`, Auth & Error Format (`M1`) | Missing Bearer token; invalid `{ riders: -1 }` payload; customer calling rider offers route | `/health` `200` (PG+Redis up), `/docs/` `200` Swagger UI, unauth `401`, validation `400`, wrong role `403` in consistent `{ error: { code, message, details } }` | `health=200(pg/redis up)`, `docs=200`, `unauth=401`, `validation=400`, `role=403` | `14.7s`* | **PASS** |
| **S2** | Eval Actors Hook Exact Contract | `{ riders: 2, restaurants: 2, customers: 3, near: { lat: 12.971, lng: 77.594 }, rider_capacity: 2 }` | `201` with `{ riders: [{id, token, capacity}], restaurants: [{id, token}], customers: [{id, token}] }` | Exact shape & counts returned, all signed JWTs present, `capacity=2` | `1.1s` | **PASS** |
| **S3** | Idempotent Order Creation (`M2`) | Order total `349.5` created twice with same `Idempotency-Key`, once with new key | 1st `201`, replay `200` with identical `id`/`status`/`total`, new key `201` with new `id` | `1st=201`, `replay=200(SAME_ID)`, `newKey=201(NEW_ID)`, `total=349.5` | `2.8s` | **PASS** |
| **S4** | State Machine, Ownership & Cancellation (`M2`) | 2 customers, 1 restaurant; order total `180` | Other customer GET `403`, `PLACED → READY` `409`, unpaid `PLACED → ACCEPTED` `409 PAYMENT_REQUIRED`, customer cancel `200`, post-cancel `READY` `409` | `otherCust=403`, `jump=409`, `unpaidAccept=409`, `cancel=200`, `terminal=409` | `6.8s` | **PASS** |
| **S5** | Payment Webhook Security & Idempotency (`M6`) | Order total `250`; forged secret, tampered amount (`250 → 1`), timestamp `-600s`, mismatch `99`, valid `250`, replay same `event.id` | Forged `401`, tampered `401`, expired `401 WEBHOOK_EXPIRED`, mismatch `400 AMOUNT_MISMATCH`, valid `200 duplicate:false`, replay `200 duplicate:true`, then `ACCEPTED` `200` | `forged=401`, `tampered=401`, `expired=401`, `mismatch=400`, `valid=200`, `replay=200(dup)`, `accept=200` | `4.8s` | **PASS** |
| **S6** | Rider GEO Ping & Nearest-Rider Dispatch (`M3`, `M4`) | Jaipur coords (`26.9124, 75.7873`); Rider 1 at `+0.0003` lat, Rider 2 at `+0.03` lat; order total `420` | Nearest rider (`Rider 1`) receives `{ offer_id, order_id }`; far rider (`Rider 2`) does not | `nearestRider got offer (c3e0dabd...)`, `farRider=none` | `7.2s` | **PASS** |
| **S7** | Parallel Accept Race — Zero Double Assignment (`M4`) | Pune coords (`18.5204, 73.8567`); **12 simultaneous** `accept` requests on same offer | Exactly **1 × `200 OK`**, **11 × `409 CONFLICT`**, zero double-assignment | `12 concurrent accepts -> 1x200 OK, 11x409 CONFLICT (0 double-assign)` | `8.5s` | **PASS** |
| **S8** | Rider Capacity Limit (`cap=2`) & Release (`M4`) | Kochi coords (`9.9312, 76.2673`); 1 rider (`capacity=2`), 3 orders (`100`, `120`, `140`) | Accept orders 1 & 2 (`2/2`); rider must **not** receive offer 3 while full; deliver order 1 frees capacity | `accepted 2/2`, `blocked 3rd while full`, `delivered o1 to free capacity` | `21.9s` | **PASS** |
| **S9** | Realtime SSE Tracking & Dynamic ETA (`M5`) | Hyderabad coords (`17.385, 78.4867`); order total `510` tracked over SSE while transitioning & moving rider | Immediate `order.snapshot`, then live `status.updated`, `order.assigned`, `location.updated` with numeric ETA | `events=[order.snapshot, status.updated, order.assigned, location.updated]`, `snapshotEta=743s`, `liveEta=784s` | `11.2s` | **PASS** |
| **S10** | Grounded AI Support & Rate Limits (`M7` + `Bonus`) | Kolkata coords (`22.5726, 88.3639`); unpaid order (`199`) + synthetic missing UUID (`0000...0099`) | Real order `200` (`PLACED`, `PAYMENT_PENDING`, `grounded:true`, `tools_called` present); missing order `404 ORDER_NOT_FOUND` (no hallucination); rate-limit header present | `real=200(PLACED, PAYMENT_PENDING, grounded=true)`, `missing=404`, `rateLimit=60/min` | `2.9s` | **PASS** |

*\*S1 includes Render free-tier cold start wake-up latency (~14s). Subsequent scenarios ran in 1–8s.*

---

## 2. High-Concurrency Simulator Report (`G2` — Local Production Build)

Executed against compiled production build (`node dist/server.js`) with **100 riders (`capacity=2`), 10 restaurants, 50 customers, and 300 orders**:

```text
=== SIMULATOR REPORT ===
Orders created:       300
Orders assigned:      300
Orders delivered:     300
Double assignments:   0
Capacity violations:  0
PASS — Zero double assignments, zero capacity violations!
```

---

## 3. Automated Unit Test Suite (`G1` — Vitest)

Command: `npm test` — **`4/4` test files, `15/15` tests PASSED**:

| Test File | Tests | What It Verifies |
| :--- | :-: | :--- |
| `tests/state-machine.test.ts` | 3 | All legal forward transitions, rejection of illegal jumps & terminal states, role transition permissions |
| `tests/webhook.test.ts` | 5 | Valid HMAC-SHA256 signature, tampered raw body rejected, wrong secret rejected, expired timestamp (`>300s`) rejected, malformed header rejected |
| `tests/eta.test.ts` | 3 | Identical coords ≈ `0 km`, terminal orders return `0` ETA, post-pickup ETA < pre-pickup ETA |
| `tests/support-delay.test.ts` | 4 | `PAYMENT_PENDING`, `RESTAURANT_PREP_DELAY`, `DISPATCH_TIMEOUT`, and `ON_TRACK` classifications |

---

## 4. Rate Limiting Bonus Verification

Sending **65 sequential requests** from one authenticated customer to `POST /api/support/ask` (limit `60/min` per user):
- Requests 1–60: `404` (`ORDER_NOT_FOUND` — allowed)
- Requests 61–65: **`429`** (`RATE_LIMITED` — blocked with `Retry-After` header)

---

## 5. How to Re-Run Everything Yourself

```bash
# 1. Unit tests & strict TypeScript build
npm test
npm run build

# 2. Full 10-scenario live audit against Render deployment
BASE_URL=https://tomatolive-g15m.onrender.com node scripts/full-live-audit.mjs

# 3. Individual phase smoke scripts (live or local)
BASE_URL=https://tomatolive-g15m.onrender.com node scripts/smoke-phase2.mjs
BASE_URL=https://tomatolive-g15m.onrender.com node scripts/smoke-phase3.mjs
BASE_URL=https://tomatolive-g15m.onrender.com node scripts/smoke-phase4.mjs
BASE_URL=https://tomatolive-g15m.onrender.com node scripts/smoke-phase5.mjs
BASE_URL=https://tomatolive-g15m.onrender.com node scripts/smoke-phase6.mjs

# 4. 100-rider / 300-order concurrency simulator (run against local server)
ORDERS_COUNT=300 npm run simulate
```
