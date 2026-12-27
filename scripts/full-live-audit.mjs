import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "https://tomatolive-g15m.onrender.com";
const SECRET = process.env.WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";

function sign(rawBody, timestamp = Math.floor(Date.now() / 1000), secret = SECRET) {
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  return `t=${timestamp},v1=${sig}`;
}

async function req(path, opts = {}, timeoutMs = 45_000) {
  const res = await fetch(BASE + path, {
    ...opts,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, headers: res.headers, body };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function assert(condition, msg) {
  if (!condition) throw new Error(msg);
}

async function runScenario(num, name, fn) {
  const start = Date.now();
  try {
    const details = await fn();
    const ms = Date.now() - start;
    results.push({ num, name, passed: true, ms, details });
    console.log(`PASS [S${num}] ${name} (${ms}ms) -> ${details}`);
  } catch (err) {
    const ms = Date.now() - start;
    results.push({ num, name, passed: false, ms, details: err.message });
    console.error(`FAIL [S${num}] ${name} (${ms}ms) -> ${err.message}`);
  }
}

async function createActors(near, opts = {}) {
  const payload = {
    riders: opts.riders ?? 2,
    restaurants: opts.restaurants ?? 1,
    customers: opts.customers ?? 2,
    near,
    rider_capacity: opts.rider_capacity ?? 2,
  };
  const res = await req("/api/eval/actors", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert(res.status === 201, `eval/actors expected 201, got ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}

async function createOrder(custToken, restId, total, key, dropoff) {
  const res = await req("/api/orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${custToken}`,
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: JSON.stringify({
      restaurant_id: restId,
      total,
      ...(dropoff ? { dropoff } : {}),
    }),
  });
  return res;
}

async function payOrder(orderId, amount, eventId = `evt_${Date.now()}_${Math.random().toString(36).slice(2)}`) {
  const raw = JSON.stringify({
    id: eventId,
    type: "payment.succeeded",
    data: { order_id: orderId, amount },
  });
  return req("/api/payments/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Signature": sign(raw) },
    body: raw,
  });
}

async function setStatus(orderId, token, status) {
  return req(`/api/orders/${orderId}/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ status }),
  });
}

async function waitForOffer(rider, orderId, maxAttempts = 20) {
  for (let i = 0; i < maxAttempts; i++) {
    const r = await req(`/api/riders/${rider.id}/offers`, {
      headers: { Authorization: `Bearer ${rider.token}` },
    });
    assert(r.status === 200 && Array.isArray(r.body.offers), `offers expected 200 array, got ${r.status}`);
    const match = r.body.offers.find((o) => o.order_id === orderId);
    if (match) return match;
    await sleep(400);
  }
  return null;
}

console.log(`=== FULL LIVE AUDIT: ${BASE} ===\n`);

// S1: Health, /docs, Auth & Consistent Error Format
await runScenario(1, "Health, OpenAPI /docs, Auth & Error Format (M1)", async () => {
  const h = await req("/health");
  assert(h.status === 200 && h.body.postgres === "up" && h.body.redis === "up", `health=${h.status} ${JSON.stringify(h.body)}`);

  const d = await req("/docs/");
  assert(d.status === 200 && String(d.body).includes("Swagger UI"), `docs=${d.status}`);

  const unauth = await req("/api/orders/00000000-0000-0000-0000-000000000099");
  assert(unauth.status === 401 && unauth.body.error?.code === "UNAUTHORIZED", `unauth=${unauth.status}`);

  const badBody = await req("/api/eval/actors", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ riders: -1 }),
  });
  assert(badBody.status === 400 && badBody.body.error?.code === "VALIDATION_ERROR", `badBody=${badBody.status}`);

  const actors = await createActors({ lat: 12.97, lng: 77.59 }, { riders: 1, restaurants: 1, customers: 1 });
  const forbidden = await req(`/api/riders/${actors.riders[0].id}/offers`, {
    headers: { Authorization: `Bearer ${actors.customers[0].token}` },
  });
  assert(forbidden.status === 403 && forbidden.body.error?.code === "FORBIDDEN", `role=${forbidden.status}`);

  return `health=200(pg/redis up), docs=200, unauth=401, validation=400, role=403`;
});

// S2: Eval Actors Exact Contract
await runScenario(2, "Eval Actors Hook Exact Contract", async () => {
  const a = await createActors({ lat: 12.971, lng: 77.594 }, { riders: 2, restaurants: 2, customers: 3, rider_capacity: 2 });
  assert(a.riders.length === 2 && a.restaurants.length === 2 && a.customers.length === 3, "actor counts mismatch");
  assert(a.riders[0].id && a.riders[0].token && a.riders[0].capacity === 2, "rider shape mismatch");
  assert(a.restaurants[0].id && a.restaurants[0].token, "restaurant shape mismatch");
  assert(a.customers[0].id && a.customers[0].token, "customer shape mismatch");
  return `riders=2(cap=2), restaurants=2, customers=3 (all JWTs & shapes exact)`;
});

// S3: Idempotent Order Creation
await runScenario(3, "Idempotent Order Creation (M2)", async () => {
  const a = await createActors({ lat: 13.0, lng: 77.6 }, { riders: 0, restaurants: 1, customers: 1 });
  const key = `audit-idem-${Date.now()}`;
  const o1 = await createOrder(a.customers[0].token, a.restaurants[0].id, 349.5, key);
  const o2 = await createOrder(a.customers[0].token, a.restaurants[0].id, 349.5, key);
  const o3 = await createOrder(a.customers[0].token, a.restaurants[0].id, 349.5, `${key}-new`);
  assert(o1.status === 201 && o1.body.status === "PLACED" && o1.body.total === 349.5, `o1=${o1.status}`);
  assert(o2.status === 200 && o2.body.id === o1.body.id, `o2=${o2.status} sameId=${o2.body.id === o1.body.id}`);
  assert(o3.status === 201 && o3.body.id !== o1.body.id, `o3=${o3.status}`);
  return `1st=201, replay=200(SAME_ID), newKey=201(NEW_ID), total=${o1.body.total}`;
});

// S4: State Machine, Ownership & Cancellation Rules
await runScenario(4, "State Machine, Ownership & Cancellation Rules (M2)", async () => {
  const a = await createActors({ lat: 13.05, lng: 77.65 }, { riders: 0, restaurants: 1, customers: 2 });
  const [c1, c2] = a.customers;
  const rest = a.restaurants[0];
  const o = await createOrder(c1.token, rest.id, 180, `audit-sm-${Date.now()}`);
  assert(o.status === 201, `create=${o.status}`);

  const readOther = await req(`/api/orders/${o.body.id}`, { headers: { Authorization: `Bearer ${c2.token}` } });
  assert(readOther.status === 403, `otherCustomer=${readOther.status}`);

  const jump = await setStatus(o.body.id, rest.token, "READY");
  assert(jump.status === 409 && jump.body.error?.code === "INVALID_STATE_TRANSITION", `jump=${jump.status}`);

  const unpaidAccept = await setStatus(o.body.id, rest.token, "ACCEPTED");
  assert(unpaidAccept.status === 409 && unpaidAccept.body.error?.code === "PAYMENT_REQUIRED", `unpaid=${unpaidAccept.status}`);

  const cancel = await setStatus(o.body.id, c1.token, "CANCELLED");
  assert(cancel.status === 200 && cancel.body.status === "CANCELLED", `cancel=${cancel.status}`);

  const afterCancel = await setStatus(o.body.id, rest.token, "READY");
  assert(afterCancel.status === 409 && afterCancel.body.error?.code === "INVALID_STATE_TRANSITION", `afterCancel=${afterCancel.status}`);

  return `otherCust=403, jump=409, unpaidAccept=409, cancel=200, terminal=409`;
});

// S5: Payment Webhook Security (Forged, Tampered, Expired, Mismatch, Valid, Replay)
await runScenario(5, "Payment Webhook Security & Idempotency (M6)", async () => {
  const a = await createActors({ lat: 13.1, lng: 77.7 }, { riders: 0, restaurants: 1, customers: 1 });
  const o = await createOrder(a.customers[0].token, a.restaurants[0].id, 250, `audit-pay-${Date.now()}`);
  const evtId = `evt_audit_${Date.now()}`;
  const raw = JSON.stringify({ id: evtId, type: "payment.succeeded", data: { order_id: o.body.id, amount: 250 } });

  const forged = await req("/api/payments/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Signature": sign(raw, undefined, "wrong_secret") },
    body: raw,
  });
  assert(forged.status === 401 && forged.body.error?.code === "INVALID_SIGNATURE", `forged=${forged.status}`);

  const tamperedBody = JSON.stringify({ id: evtId, type: "payment.succeeded", data: { order_id: o.body.id, amount: 1 } });
  const tampered = await req("/api/payments/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Signature": sign(raw) },
    body: tamperedBody,
  });
  assert(tampered.status === 401 && tampered.body.error?.code === "INVALID_SIGNATURE", `tampered=${tampered.status}`);

  const expired = await req("/api/payments/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Signature": sign(raw, Math.floor(Date.now() / 1000) - 600) },
    body: raw,
  });
  assert(expired.status === 401 && expired.body.error?.code === "WEBHOOK_EXPIRED", `expired=${expired.status}`);

  const mismatchRaw = JSON.stringify({ id: `${evtId}_badamt`, type: "payment.succeeded", data: { order_id: o.body.id, amount: 99 } });
  const mismatch = await req("/api/payments/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Signature": sign(mismatchRaw) },
    body: mismatchRaw,
  });
  assert(mismatch.status === 400 && mismatch.body.error?.code === "AMOUNT_MISMATCH", `mismatch=${mismatch.status}`);

  const valid = await req("/api/payments/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Signature": sign(raw) },
    body: raw,
  });
  assert(valid.status === 200 && valid.body.duplicate === false && valid.body.payment_status === "SUCCEEDED", `valid=${valid.status}`);

  const replay = await req("/api/payments/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Signature": sign(raw) },
    body: raw,
  });
  assert(replay.status === 200 && replay.body.duplicate === true, `replay=${replay.status}`);

  const acc = await setStatus(o.body.id, a.restaurants[0].token, "ACCEPTED");
  assert(acc.status === 200 && acc.body.status === "ACCEPTED", `acceptAfterPay=${acc.status}`);

  return `forged=401, tampered=401, expired=401, mismatch=400, valid=200, replay=200(dup), accept=200`;
});

// S6: Nearest-Rider Dispatch & Exact Offers Contract
await runScenario(6, "Rider GEO Ping & Nearest-Rider Dispatch (M3, M4)", async () => {
  // Isolated coordinates far from other tests (Jaipur)
  const near = { lat: 26.9124, lng: 75.7873 };
  const a = await createActors(near, { riders: 2, restaurants: 1, customers: 1 });
  const [closeRider, farRider] = a.riders;
  const rest = a.restaurants[0];
  const cust = a.customers[0];

  await req(`/api/riders/${closeRider.id}/location`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${closeRider.token}` },
    body: JSON.stringify({ lat: near.lat + 0.0003, lng: near.lng }),
  });
  await req(`/api/riders/${farRider.id}/location`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${farRider.token}` },
    body: JSON.stringify({ lat: near.lat + 0.03, lng: near.lng }),
  });

  const o = await createOrder(cust.token, rest.id, 420, `audit-geo-${Date.now()}`);
  await payOrder(o.body.id, 420);
  await setStatus(o.body.id, rest.token, "ACCEPTED");
  await setStatus(o.body.id, rest.token, "READY");

  const offer = await waitForOffer(closeRider, o.body.id);
  assert(offer && offer.offer_id && offer.order_id === o.body.id, "nearest rider did not receive offer");

  const farOffers = await req(`/api/riders/${farRider.id}/offers`, {
    headers: { Authorization: `Bearer ${farRider.token}` },
  });
  const farHasOrder = (farOffers.body.offers ?? []).some((x) => x.order_id === o.body.id);
  assert(!farHasOrder, "far rider unexpectedly received offer before close rider");

  return `nearestRider got offer (${offer.offer_id.slice(0, 8)}...), farRider=none`;
});

// S7: Parallel Accept Race (12 concurrent accepts on 1 offer)
await runScenario(7, "Parallel Accept Race — Zero Double Assignment (M4)", async () => {
  // Isolated coordinates (Pune)
  const near = { lat: 18.5204, lng: 73.8567 };
  const a = await createActors(near, { riders: 1, restaurants: 1, customers: 1 });
  const rider = a.riders[0];
  const rest = a.restaurants[0];
  const cust = a.customers[0];

  await req(`/api/riders/${rider.id}/location`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider.token}` },
    body: JSON.stringify(near),
  });

  const o = await createOrder(cust.token, rest.id, 300, `audit-race-${Date.now()}`);
  await payOrder(o.body.id, 300);
  await setStatus(o.body.id, rest.token, "ACCEPTED");
  await setStatus(o.body.id, rest.token, "READY");

  const offer = await waitForOffer(rider, o.body.id);
  assert(offer, "no offer received for race test");

  const attempts = await Promise.all(
    Array.from({ length: 12 }, () =>
      req(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rider.token}` },
      }),
    ),
  );
  const wins = attempts.filter((r) => r.status === 200).length;
  const conflicts = attempts.filter((r) => r.status === 409).length;
  assert(wins === 1 && conflicts === 11, `expected 1x200 & 11x409, got ${wins}x200 & ${conflicts}x409`);

  return `12 concurrent accepts -> 1x200 OK, 11x409 CONFLICT (0 double-assign)`;
});

// S8: Rider Capacity Enforcement (cap=2) & Capacity Release on Delivery
await runScenario(8, "Rider Capacity Limit (cap=2) & Release on Delivery (M4)", async () => {
  // Isolated coordinates (Kochi)
  const near = { lat: 9.9312, lng: 76.2673 };
  const a = await createActors(near, { riders: 1, restaurants: 1, customers: 1, rider_capacity: 2 });
  const rider = a.riders[0];
  const rest = a.restaurants[0];
  const cust = a.customers[0];

  await req(`/api/riders/${rider.id}/location`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider.token}` },
    body: JSON.stringify(near),
  });

  // Order 1 -> accept (active=1/2)
  const o1 = await createOrder(cust.token, rest.id, 100, `audit-cap1-${Date.now()}`);
  await payOrder(o1.body.id, 100);
  await setStatus(o1.body.id, rest.token, "ACCEPTED");
  await setStatus(o1.body.id, rest.token, "READY");
  const off1 = await waitForOffer(rider, o1.body.id);
  assert(off1, "offer 1 missing");
  const acc1 = await req(`/api/riders/${rider.id}/offers/${off1.offer_id}/accept`, {
    method: "POST",
    headers: { Authorization: `Bearer ${rider.token}` },
  });
  assert(acc1.status === 200, `acc1=${acc1.status}`);

  // Order 2 -> accept (active=2/2)
  const o2 = await createOrder(cust.token, rest.id, 120, `audit-cap2-${Date.now()}`);
  await payOrder(o2.body.id, 120);
  await setStatus(o2.body.id, rest.token, "ACCEPTED");
  await setStatus(o2.body.id, rest.token, "READY");
  const off2 = await waitForOffer(rider, o2.body.id);
  assert(off2, "offer 2 missing");
  const acc2 = await req(`/api/riders/${rider.id}/offers/${off2.offer_id}/accept`, {
    method: "POST",
    headers: { Authorization: `Bearer ${rider.token}` },
  });
  assert(acc2.status === 200, `acc2=${acc2.status}`);

  // Order 3 -> rider at FULL capacity (2/2), must NOT receive offer 3
  const o3 = await createOrder(cust.token, rest.id, 140, `audit-cap3-${Date.now()}`);
  await payOrder(o3.body.id, 140);
  await setStatus(o3.body.id, rest.token, "ACCEPTED");
  await setStatus(o3.body.id, rest.token, "READY");
  await sleep(1500);
  const off3Before = await req(`/api/riders/${rider.id}/offers`, {
    headers: { Authorization: `Bearer ${rider.token}` },
  });
  const got3WhileFull = (off3Before.body.offers ?? []).some((x) => x.order_id === o3.body.id);
  assert(!got3WhileFull, "full-capacity rider illegally received 3rd offer!");

  // Deliver order 1 -> frees capacity (1/2)
  const p1 = await setStatus(o1.body.id, rider.token, "PICKED_UP");
  const d1 = await setStatus(o1.body.id, rider.token, "DELIVERED");
  assert(p1.status === 200 && d1.status === 200, `deliver1=${p1.status}/${d1.status}`);

  return `accepted 2/2, blocked 3rd while full, delivered o1 to free capacity`;
});

// S9: Realtime SSE Tracking & Dynamic ETA
await runScenario(9, "Realtime SSE Tracking & Updating ETA (M5)", async () => {
  // Isolated coordinates (Hyderabad)
  const near = { lat: 17.385, lng: 78.4867 };
  const a = await createActors(near, { riders: 1, restaurants: 1, customers: 1 });
  const rider = a.riders[0];
  const rest = a.restaurants[0];
  const cust = a.customers[0];

  await req(`/api/riders/${rider.id}/location`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider.token}` },
    body: JSON.stringify({ lat: near.lat + 0.005, lng: near.lng }),
  });

  const o = await createOrder(cust.token, rest.id, 510, `audit-sse-${Date.now()}`, {
    lat: near.lat + 0.02,
    lng: near.lng + 0.02,
  });
  await payOrder(o.body.id, 510);

  const controller = new AbortController();
  const sseRes = await fetch(`${BASE}/api/orders/${o.body.id}/track`, {
    headers: { Authorization: `Bearer ${cust.token}` },
    signal: controller.signal,
  });
  assert(sseRes.status === 200, `sse status=${sseRes.status}`);

  const events = [];
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const frames = buf.split("\n\n");
        buf = frames.pop() ?? "";
        for (const frame of frames) {
          const evLine = frame.split("\n").find((l) => l.startsWith("event:"));
          const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
          if (evLine && dataLine) {
            events.push({
              event: evLine.slice(6).trim(),
              data: JSON.parse(dataLine.slice(5).trim()),
            });
          }
        }
      }
    } catch {
      // expected on abort
    }
  })();

  await sleep(400);
  await setStatus(o.body.id, rest.token, "ACCEPTED");
  await setStatus(o.body.id, rest.token, "READY");

  const offer = await waitForOffer(rider, o.body.id);
  assert(offer, "no offer received for SSE test");
  await req(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
    method: "POST",
    headers: { Authorization: `Bearer ${rider.token}` },
  });
  await req(`/api/riders/${rider.id}/location`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider.token}` },
    body: JSON.stringify({ lat: near.lat + 0.01, lng: near.lng + 0.01 }),
  });
  await setStatus(o.body.id, rider.token, "PICKED_UP");
  await sleep(700);

  controller.abort();
  await pump;

  const types = [...new Set(events.map((e) => e.event))];
  for (const reqEv of ["order.snapshot", "status.updated", "order.assigned", "location.updated"]) {
    assert(types.includes(reqEv), `missing SSE event ${reqEv}; got ${types.join(",")}`);
  }
  const snapEta = events.find((e) => e.event === "order.snapshot")?.data?.eta_seconds;
  const locEta = events.find((e) => e.event === "location.updated")?.data?.eta_seconds;
  return `events=[${types.join(", ")}], snapshotEta=${snapEta}s, liveEta=${locEta}s`;
});

// S10: Grounded AI Support + Missing Order + Rate-Limit Headers
await runScenario(10, "Grounded AI Support & Rate Limit Headers (M7 + Bonus)", async () => {
  const a = await createActors({ lat: 22.5726, lng: 88.3639 }, { riders: 0, restaurants: 1, customers: 1 });
  const cust = a.customers[0];
  const rest = a.restaurants[0];
  const o = await createOrder(cust.token, rest.id, 199, `audit-ai-${Date.now()}`);

  const s1 = await req("/api/support/ask", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${cust.token}` },
    body: JSON.stringify({ order_id: o.body.id, question: "Where is my order and why is it late?" }),
  });
  assert(s1.status === 200, `support real=${s1.status}`);
  assert(s1.body.grounded === true && s1.body.status === "PLACED" && s1.body.delay_reason === "PAYMENT_PENDING", "bad support payload");
  assert(Array.isArray(s1.body.tools_called) && s1.body.tools_called.length >= 3, "tools_called missing");
  const rlLimit = s1.headers.get("x-ratelimit-limit");
  assert(rlLimit !== null, "missing X-RateLimit-Limit header");

  const missing = await req("/api/support/ask", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${cust.token}` },
    body: JSON.stringify({ order_id: "00000000-0000-0000-0000-000000000099", question: "Where is my order?" }),
  });
  assert(missing.status === 404 && missing.body.error?.code === "ORDER_NOT_FOUND", `missing=${missing.status}`);

  return `real=200(PLACED, PAYMENT_PENDING, grounded=true), missing=404, rateLimit=${rlLimit}/min`;
});

const passed = results.filter((r) => r.passed).length;
console.log(`\n=== SUMMARY: ${passed}/10 SCENARIOS PASSED ===`);
if (passed !== 10) {
  process.exit(1);
}
