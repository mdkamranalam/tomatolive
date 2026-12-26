import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:3000";
const SECRET = process.env.WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";

function sign(rawBody) {
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto
    .createHmac("sha256", SECRET)
    .update(`${t}.${rawBody}`)
    .digest("hex");
  return `t=${t},v1=${sig}`;
}

async function req(path, opts = {}) {
  const res = await fetch(BASE + path, {
    ...opts,
    signal: AbortSignal.timeout(5000),
  });
  const body = await res.json();
  return { status: res.status, body };
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function run() {
  console.log("1. Creating 2 riders, 1 restaurant, 1 customer...");
  // Use unique coordinates far from previous eval actors so we hit THIS test's rider!
  const near = { lat: 28.6139, lng: 77.209 };
  const a = await req("/api/eval/actors", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      riders: 2,
      restaurants: 1,
      customers: 1,
      near,
      rider_capacity: 2,
    }),
  });
  const [rider1, rider2] = a.body.riders;
  const rest = a.body.restaurants[0];
  const cust = a.body.customers[0];

  console.log("2. Moving rider1 closer than rider2 via POST /location...");
  await req(`/api/riders/${rider1.id}/location`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider1.token}` },
    body: JSON.stringify({ lat: near.lat + 0.0005, lng: near.lng }),
  });
  await req(`/api/riders/${rider2.id}/location`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider2.token}` },
    body: JSON.stringify({ lat: near.lat + 0.02, lng: near.lng }),
  });

  console.log("3. Creating order -> paying -> ACCEPTED -> READY...");
  const orderRes = await req("/api/orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cust.token}`,
      "Idempotency-Key": "dispatch-smoke-" + Date.now(),
    },
    body: JSON.stringify({ restaurant_id: rest.id, total: 320 }),
  });
  const orderId = orderRes.body.id;

  const payBody = JSON.stringify({
    id: "evt_disp_" + Date.now(),
    type: "payment.succeeded",
    data: { order_id: orderId, amount: 320 },
  });
  await req("/api/payments/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Signature": sign(payBody) },
    body: payBody,
  });

  await req(`/api/orders/${orderId}/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${rest.token}` },
    body: JSON.stringify({ status: "ACCEPTED" }),
  });
  await req(`/api/orders/${orderId}/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${rest.token}` },
    body: JSON.stringify({ status: "READY" }),
  });

  console.log("4. Polling GET /api/riders/:id/offers for nearest rider (rider1)...");
  let offer = null;
  for (let i = 0; i < 15; i++) {
    await sleep(300);
    const oRes = await req(`/api/riders/${rider1.id}/offers`, {
      headers: { Authorization: `Bearer ${rider1.token}` },
    });
    const match = (oRes.body.offers ?? []).find((x) => x.order_id === orderId);
    if (match) {
      offer = match;
      break;
    }
  }
  if (!offer) throw new Error("Rider 1 never received an offer within 4.5s");
  console.log("   OFFER RECEIVED BY RIDER1:", offer);

  console.log("5. Firing 10 CONCURRENT accepts on the same offer...");
  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      req(`/api/riders/${rider1.id}/offers/${offer.offer_id}/accept`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rider1.token}` },
      }),
    ),
  );
  const okCount = results.filter((r) => r.status === 200).length;
  const conflictCount = results.filter((r) => r.status === 409).length;
  console.log(`   RACE RESULT: ${okCount} succeeded (200), ${conflictCount} rejected (409)`);
  if (okCount !== 1) throw new Error(`Expected exactly 1 accept, got ${okCount}`);

  console.log("6. Rider marks PICKED_UP -> DELIVERED...");
  const picked = await req(`/api/orders/${orderId}/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider1.token}` },
    body: JSON.stringify({ status: "PICKED_UP" }),
  });
  const delivered = await req(`/api/orders/${orderId}/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider1.token}` },
    body: JSON.stringify({ status: "DELIVERED" }),
  });
  console.log("   FINAL:", picked.status, picked.body.status, "->", delivered.status, delivered.body.status);

  console.log("DONE — All Phase 4 dispatch & concurrency checks passed!");
}

run().catch((err) => {
  console.error("FAILED:", err.message);
  process.exit(1);
});
