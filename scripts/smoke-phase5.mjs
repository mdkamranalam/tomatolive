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
  return { status: res.status, body: await res.json() };
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function run() {
  console.log("1. Creating actors + order + paying + READY...");
  const near = { lat: 19.076, lng: 72.8777 };
  const a = await req("/api/eval/actors", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near,
      rider_capacity: 2,
    }),
  });
  const rider = a.body.riders[0];
  const rest = a.body.restaurants[0];
  const cust = a.body.customers[0];

  await req(`/api/riders/${rider.id}/location`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider.token}` },
    body: JSON.stringify({ lat: near.lat + 0.005, lng: near.lng }),
  });

  const orderRes = await req("/api/orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cust.token}`,
      "Idempotency-Key": "sse-smoke-" + Date.now(),
    },
    body: JSON.stringify({
      restaurant_id: rest.id,
      total: 400,
      dropoff: { lat: near.lat + 0.02, lng: near.lng + 0.02 },
    }),
  });
  const orderId = orderRes.body.id;

  const payBody = JSON.stringify({
    id: "evt_sse_" + Date.now(),
    type: "payment.succeeded",
    data: { order_id: orderId, amount: 400 },
  });
  await req("/api/payments/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Signature": sign(payBody) },
    body: payBody,
  });

  console.log("2. Opening SSE stream GET /api/orders/:id/track...");
  const controller = new AbortController();
  const sseRes = await fetch(`${BASE}/api/orders/${orderId}/track`, {
    headers: { Authorization: `Bearer ${cust.token}` },
    signal: controller.signal,
  });
  if (sseRes.status !== 200) throw new Error(`Expected SSE 200, got ${sseRes.status}`);

  const received = [];
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split("\n\n");
        buffer = parts.pop() ?? "";
        for (const frame of parts) {
          const eventLine = frame.split("\n").find((l) => l.startsWith("event:"));
          const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
          if (eventLine && dataLine) {
            const event = eventLine.slice(6).trim();
            const data = JSON.parse(dataLine.slice(5).trim());
            received.push({ event, data });
            console.log(`   SSE <- ${event}:`, JSON.stringify({ status: data.status, eta_seconds: data.eta_seconds, rider: data.rider }));
          }
        }
      }
    } catch {
      // aborted cleanly at end of test
    }
  })();

  await sleep(300);

  console.log("3. Driving order through ACCEPTED -> READY -> offer accept -> location ping -> PICKED_UP...");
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

  let offer = null;
  for (let i = 0; i < 15; i++) {
    await sleep(300);
    const oRes = await req(`/api/riders/${rider.id}/offers`, {
      headers: { Authorization: `Bearer ${rider.token}` },
    });
    const match = (oRes.body.offers ?? []).find((x) => x.order_id === orderId);
    if (match) {
      offer = match;
      break;
    }
  }
  if (!offer) throw new Error("No offer received for rider");

  await req(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
    method: "POST",
    headers: { Authorization: `Bearer ${rider.token}` },
  });

  await req(`/api/riders/${rider.id}/location`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider.token}` },
    body: JSON.stringify({ lat: near.lat + 0.01, lng: near.lng + 0.01 }),
  });

  await req(`/api/orders/${orderId}/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${rider.token}` },
    body: JSON.stringify({ status: "PICKED_UP" }),
  });

  await sleep(500);
  controller.abort();
  await pump;

  const eventTypes = new Set(received.map((e) => e.event));
  console.log("   Event types received:", [...eventTypes]);
  for (const required of ["order.snapshot", "status.updated", "order.assigned", "location.updated"]) {
    if (!eventTypes.has(required)) throw new Error(`Missing SSE event: ${required}`);
  }
  console.log("DONE — All Phase 5 SSE tracking checks passed!");
}

run().catch((err) => {
  console.error("FAILED:", err.message);
  process.exit(1);
});
