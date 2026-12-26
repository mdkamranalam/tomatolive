import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:3000";
const SECRET = process.env.WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
const RIDER_COUNT = Number(process.env.RIDERS_COUNT ?? 100);
const RESTAURANT_COUNT = Number(process.env.RESTAURANTS_COUNT ?? 10);
const CUSTOMER_COUNT = Number(process.env.CUSTOMERS_COUNT ?? 50);
const ORDER_COUNT = Number(process.env.ORDERS_COUNT ?? 200);
const RIDER_CAPACITY = Number(process.env.RIDER_CAPACITY ?? 2);

function sign(rawBody: string): string {
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto
    .createHmac("sha256", SECRET)
    .update(`${t}.${rawBody}`)
    .digest("hex");
  return `t=${t},v1=${sig}`;
}

async function req<T = any>(
  path: string,
  opts: RequestInit = {},
): Promise<{ status: number; body: T }> {
  const res = await fetch(BASE + path, {
    ...opts,
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json()) as T;
  return { status: res.status, body };
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
) {
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const current = items[idx++];
      await fn(current);
    }
  });
  await Promise.all(workers);
}

async function run() {
  console.log(
    `Simulator starting: ${RIDER_COUNT} riders (cap=${RIDER_CAPACITY}), ${ORDER_COUNT} orders -> ${BASE}`,
  );

  // Offset coordinates so this run's riders sit close to this run's restaurants
  const center = { lat: 12.9716 + Math.random() * 0.01, lng: 77.5946 + Math.random() * 0.01 };

  const actorsRes = await req("/api/eval/actors", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      riders: RIDER_COUNT,
      restaurants: RESTAURANT_COUNT,
      customers: CUSTOMER_COUNT,
      near: center,
      rider_capacity: RIDER_CAPACITY,
    }),
  });
  if (actorsRes.status !== 201) {
    throw new Error(`Failed to create actors: ${JSON.stringify(actorsRes.body)}`);
  }

  const riders: Array<{ id: string; token: string; capacity: number; lat: number; lng: number }> =
    actorsRes.body.riders.map((r: any) => ({
      ...r,
      lat: center.lat + (Math.random() - 0.5) * 0.02,
      lng: center.lng + (Math.random() - 0.5) * 0.02,
    }));
  const restaurants: Array<{ id: string; token: string }> = actorsRes.body.restaurants;
  const customers: Array<{ id: string; token: string }> = actorsRes.body.customers;

  const simOrderIds = new Set<string>();
  const orderToRider = new Map<string, string>();
  const riderActive = new Map<string, number>();
  let doubleAssignments = 0;
  let capacityViolations = 0;
  let ordersCreated = 0;
  let ordersAssigned = 0;
  let ordersDelivered = 0;
  let doneSpawning = false;
  let stopRiders = false;

  // Rider loop: ping location, poll offers, accept, and simulate quick delivery
  const riderLoop = (async () => {
    while (!stopRiders) {
      await runWithConcurrency(riders, 20, async (r) => {
        if (stopRiders) return;
        r.lat += (Math.random() - 0.5) * 0.001;
        r.lng += (Math.random() - 0.5) * 0.001;

        await req(`/api/riders/${r.id}/location`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${r.token}`,
          },
          body: JSON.stringify({ lat: r.lat, lng: r.lng }),
        }).catch(() => {});

        const offersRes = await req(`/api/riders/${r.id}/offers`, {
          headers: { Authorization: `Bearer ${r.token}` },
        }).catch(() => null);
        if (!offersRes || offersRes.status !== 200) return;

        for (const offer of offersRes.body.offers ?? []) {
          const acceptRes = await req(
            `/api/riders/${r.id}/offers/${offer.offer_id}/accept`,
            {
              method: "POST",
              headers: { Authorization: `Bearer ${r.token}` },
            },
          ).catch(() => null);
          if (!acceptRes || acceptRes.status !== 200) continue;

          if (!simOrderIds.has(offer.order_id)) continue;

          const prev = orderToRider.get(offer.order_id);
          if (prev && prev !== r.id) {
            doubleAssignments++;
            continue;
          }
          if (!prev) {
            orderToRider.set(offer.order_id, r.id);
            const active = (riderActive.get(r.id) ?? 0) + 1;
            riderActive.set(r.id, active);
            if (active > r.capacity) {
              capacityViolations++;
            }
            ordersAssigned++;

            // Simulate quick pickup & delivery so capacity frees up for 300+ orders
            await req(`/api/orders/${offer.order_id}/status`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${r.token}`,
              },
              body: JSON.stringify({ status: "PICKED_UP" }),
            }).catch(() => {});

            const del = await req(`/api/orders/${offer.order_id}/status`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${r.token}`,
              },
              body: JSON.stringify({ status: "DELIVERED" }),
            }).catch(() => null);

            if (del && del.status === 200) {
              riderActive.set(r.id, Math.max(0, (riderActive.get(r.id) ?? 1) - 1));
              ordersDelivered++;
            }
          }
        }
      });

      if (doneSpawning && ordersAssigned >= ordersCreated) break;
      await sleep(1000);
    }
  })();

  // Spawn orders in clean batches of 20
  const batchSize = 20;
  for (let i = 0; i < ORDER_COUNT; i += batchSize) {
    const indices = Array.from(
      { length: Math.min(batchSize, ORDER_COUNT - i) },
      (_, j) => i + j,
    );
    await runWithConcurrency(indices, 10, async (idx) => {
      const cust = customers[idx % customers.length];
      const rest = restaurants[idx % restaurants.length];
      const total = 150 + (idx % 10) * 25;

      const created = await req("/api/orders", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cust.token}`,
          "Idempotency-Key": `sim-${Date.now()}-${idx}`,
        },
        body: JSON.stringify({ restaurant_id: rest.id, total }),
      });
      if (created.status !== 201) {
        console.error(`Order create failed (${created.status}):`, created.body);
        return;
      }
      const orderId = created.body.id;
      simOrderIds.add(orderId);

      const payBody = JSON.stringify({
        id: `evt_sim_${Date.now()}_${idx}`,
        type: "payment.succeeded",
        data: { order_id: orderId, amount: total },
      });
      await req("/api/payments/webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Signature": sign(payBody) },
        body: payBody,
      });

      await req(`/api/orders/${orderId}/status`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rest.token}`,
        },
        body: JSON.stringify({ status: "ACCEPTED" }),
      });
      await req(`/api/orders/${orderId}/status`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rest.token}`,
        },
        body: JSON.stringify({ status: "READY" }),
      });

      ordersCreated++;
    });
    console.log(
      `   Spawned ${Math.min(i + batchSize, ORDER_COUNT)}/${ORDER_COUNT} orders (assigned: ${ordersAssigned}, delivered: ${ordersDelivered})`,
    );
    await sleep(250);
  }

  doneSpawning = true;
  await Promise.race([riderLoop, sleep(20_000)]);
  stopRiders = true;

  console.log("\n=== SIMULATOR REPORT ===");
  console.log(`Orders created:       ${ordersCreated}`);
  console.log(`Orders assigned:      ${ordersAssigned}`);
  console.log(`Orders delivered:     ${ordersDelivered}`);
  console.log(`Double assignments:   ${doubleAssignments}`);
  console.log(`Capacity violations:  ${capacityViolations}`);

  if (doubleAssignments > 0 || capacityViolations > 0) {
    throw new Error("Concurrency invariant violated!");
  }
  if (ordersCreated === 0 || ordersAssigned === 0) {
    throw new Error(
      `Simulator did not exercise dispatch (created=${ordersCreated}, assigned=${ordersAssigned})`,
    );
  }
  console.log("PASS — Zero double assignments, zero capacity violations!");
  process.exit(0);
}

run().catch((err) => {
  console.error("SIMULATOR FAILED:", err.message);
  process.exit(1);
});
