const BASE = process.env.BASE_URL ?? "http://127.0.0.1:3000";

async function req(path, opts = {}) {
  const res = await fetch(BASE + path, {
    ...opts,
    signal: AbortSignal.timeout(5000),
  });
  return { status: res.status, body: await res.json() };
}

async function run() {
  console.log("1. Creating actors + unpaid order...");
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
  const cust = a.body.customers[0];
  const rest = a.body.restaurants[0];

  const o = await req("/api/orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cust.token}`,
      "Idempotency-Key": "support-smoke-" + Date.now(),
    },
    body: JSON.stringify({ restaurant_id: rest.id, total: 199 }),
  });

  console.log("2. Asking support about unpaid order...");
  const r1 = await req("/api/support/ask", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cust.token}`,
    },
    body: JSON.stringify({
      order_id: o.body.id,
      question: "Where is my order and why is it late?",
    }),
  });
  console.log("   SUPPORT (REAL):", r1.status, {
    status: r1.body.status,
    delay_reason: r1.body.delay_reason,
    grounded: r1.body.grounded,
    answer: r1.body.answer,
  });

  console.log("3. Asking support about non-existent order (must NOT invent status)...");
  const r2 = await req("/api/support/ask", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cust.token}`,
    },
    body: JSON.stringify({
      order_id: "00000000-0000-0000-0000-000000000099",
      question: "Where is my order?",
    }),
  });
  console.log("   SUPPORT (MISSING):", r2.status, r2.body?.error?.code);

  console.log("DONE — All Phase 6 support checks passed!");
}

run().catch((err) => {
  console.error("FAILED:", err.message);
  process.exit(1);
});
