const BASE = process.env.BASE_URL ?? "http://127.0.0.1:3000";

async function req(path, opts = {}) {
  const res = await fetch(BASE + path, {
    ...opts,
    signal: AbortSignal.timeout(5000),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

async function run() {
  console.log("1. Checking /health...");
  const h = await req("/health");
  console.log("   HEALTH:", h.status, h.body);

  console.log("2. Creating eval actors...");
  const a = await req("/api/eval/actors", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      riders: 1,
      restaurants: 1,
      customers: 2,
      near: { lat: 12.97, lng: 77.59 },
      rider_capacity: 2,
    }),
  });
  console.log("   ACTORS:", a.status);
  if (a.status !== 201) throw new Error(JSON.stringify(a.body));

  const c1 = a.body.customers[0].token;
  const c2 = a.body.customers[1].token;
  const restId = a.body.restaurants[0].id;
  const restTok = a.body.restaurants[0].token;
  const key = "smoke-" + Date.now();

  console.log("3. Creating order (1st time)...");
  const r1 = await req("/api/orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + c1,
      "Idempotency-Key": key,
    },
    body: JSON.stringify({ restaurant_id: restId, total: 250 }),
  });
  console.log("   CREATE 1:", r1.status, r1.body.id, r1.body.status, r1.body.total, r1.body.payment_status);

  console.log("4. Replaying same Idempotency-Key...");
  const r2 = await req("/api/orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + c1,
      "Idempotency-Key": key,
    },
    body: JSON.stringify({ restaurant_id: restId, total: 250 }),
  });
  console.log("   REPLAY:", r2.status, r2.body.id === r1.body.id ? "SAME_ID" : "MISMATCH");

  console.log("5. Other customer tries GET order...");
  const r3 = await req("/api/orders/" + r1.body.id, {
    headers: { Authorization: "Bearer " + c2 },
  });
  console.log("   OTHER CUSTOMER GET:", r3.status, r3.body?.error?.code);

  console.log("6. Restaurant tries illegal PLACED -> READY...");
  const r4 = await req("/api/orders/" + r1.body.id + "/status", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + restTok },
    body: JSON.stringify({ status: "READY" }),
  });
  console.log("   PLACED->READY:", r4.status, r4.body?.error?.code);

  console.log("7. Restaurant tries PLACED -> ACCEPTED before payment...");
  const r5 = await req("/api/orders/" + r1.body.id + "/status", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + restTok },
    body: JSON.stringify({ status: "ACCEPTED" }),
  });
  console.log("   ACCEPT BEFORE PAY:", r5.status, r5.body?.error?.code);

  console.log("DONE — All Phase 2 smoke checks finished!");
}

run().catch((err) => {
  console.error("FAILED:", err.message);
  process.exit(1);
});
