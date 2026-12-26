import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:3000";
const SECRET = process.env.WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";

function sign(rawBody, timestamp = Math.floor(Date.now() / 1000), secret = SECRET) {
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  return `t=${timestamp},v1=${sig}`;
}

async function req(path, opts = {}) {
  const res = await fetch(BASE + path, {
    ...opts,
    signal: AbortSignal.timeout(5000),
  });
  const body = await res.json();
  return { status: res.status, body };
}

async function run() {
  console.log("1. Creating actors + order...");
  const a = await req("/api/eval/actors", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.97, lng: 77.59 },
      rider_capacity: 2,
    }),
  });
  const custTok = a.body.customers[0].token;
  const restId = a.body.restaurants[0].id;
  const restTok = a.body.restaurants[0].token;

  const orderRes = await req("/api/orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + custTok,
      "Idempotency-Key": "pay-smoke-" + Date.now(),
    },
    body: JSON.stringify({ restaurant_id: restId, total: 250 }),
  });
  const orderId = orderRes.body.id;
  console.log("   ORDER:", orderRes.status, orderId, orderRes.body.status, orderRes.body.payment_status);

  const eventId = "evt_smoke_" + Date.now();
  const payload = JSON.stringify({
    id: eventId,
    type: "payment.succeeded",
    data: { order_id: orderId, amount: 250 },
  });

  console.log("2. Forged signature (expect 401 INVALID_SIGNATURE)...");
  const rForged = await req("/api/payments/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Signature": sign(payload, Math.floor(Date.now() / 1000), "wrong_secret"),
    },
    body: payload,
  });
  console.log("   FORGED:", rForged.status, rForged.body?.error?.code);

  console.log("3. Expired timestamp >5m old (expect 401 WEBHOOK_EXPIRED)...");
  const rOld = await req("/api/payments/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Signature": sign(payload, Math.floor(Date.now() / 1000) - 600),
    },
    body: payload,
  });
  console.log("   EXPIRED:", rOld.status, rOld.body?.error?.code);

  console.log("4. Valid webhook (expect 200 duplicate:false, payment_status:SUCCEEDED)...");
  const rValid = await req("/api/payments/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Signature": sign(payload) },
    body: payload,
  });
  console.log("   VALID:", rValid.status, rValid.body);

  console.log("5. Replay same event.id (expect 200 duplicate:true)...");
  const rReplay = await req("/api/payments/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Signature": sign(payload) },
    body: payload,
  });
  console.log("   REPLAY:", rReplay.status, rReplay.body);

  console.log("6. Restaurant accepts paid order PLACED -> ACCEPTED (expect 200 ACCEPTED)...");
  const rAccept = await req(`/api/orders/${orderId}/status`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + restTok,
    },
    body: JSON.stringify({ status: "ACCEPTED" }),
  });
  console.log("   ACCEPT:", rAccept.status, rAccept.body.status, rAccept.body.payment_status);

  console.log("DONE — All Phase 3 smoke checks finished!");
}

run().catch((err) => {
  console.error("FAILED:", err.message);
  process.exit(1);
});
