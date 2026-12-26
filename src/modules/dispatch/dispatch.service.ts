import { pool } from "../../db/pool.js";
import { redis } from "../../db/redis.js";

const SEARCH_RADII_KM = [5, 10, 25];
const OFFER_TTL_SECONDS = 30;

export async function dispatchOrder(
  orderId: string,
): Promise<"offered" | "no_rider" | "skipped"> {
  const orderRes = await pool.query<{
    id: string;
    status: string;
    assigned_rider_id: string | null;
    rest_lat: number;
    rest_lng: number;
  }>(
    `SELECT o.id, o.status, o.assigned_rider_id, r.lat AS rest_lat, r.lng AS rest_lng
     FROM orders o
     JOIN restaurants r ON r.user_id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId],
  );

  if (orderRes.rowCount === 0) return "skipped";
  const order = orderRes.rows[0];

  if (order.status !== "READY" || order.assigned_rider_id !== null) {
    return "skipped";
  }

  // Already has an active non-expired PENDING offer
  const activeOffer = await pool.query(
    `SELECT 1 FROM dispatch_offers
     WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()
     LIMIT 1`,
    [orderId],
  );
  if ((activeOffer.rowCount ?? 0) > 0) {
    return "skipped";
  }

  // Query Redis GEO with progressively wider radii
  for (const radiusKm of SEARCH_RADII_KM) {
    const rawCandidates = (await redis.geosearch(
      "riders:geo",
      "FROMLONLAT",
      order.rest_lng,
      order.rest_lat,
      "BYRADIUS",
      radiusKm,
      "km",
      "ASC",
      "COUNT",
      50,
    )) as string[];

    if (rawCandidates.length === 0) continue;

    // Filter out riders silent > 60 seconds using a single MGET
    const aliveFlags = await redis.mget(
      ...rawCandidates.map((id) => `rider:alive:${id}`),
    );

    const aliveIds: string[] = [];
    const deadIds: string[] = [];
    for (let i = 0; i < rawCandidates.length; i++) {
      if (aliveFlags[i] !== null) {
        aliveIds.push(rawCandidates[i]);
      } else {
        deadIds.push(rawCandidates[i]);
      }
    }

    // Lazily prune offline riders from GEO set
    if (deadIds.length > 0) {
      await redis.zrem("riders:geo", ...deadIds);
    }

    if (aliveIds.length === 0) continue;

    // Check capacity + exclude riders already offered this order
    const eligibleRes = await pool.query<{ user_id: string }>(
      `SELECT r.user_id
       FROM riders r
       WHERE r.user_id = ANY($1::uuid[])
         AND r.active_order_count < r.capacity
         AND NOT EXISTS (
           SELECT 1 FROM dispatch_offers d
           WHERE d.order_id = $2 AND d.rider_id = r.user_id
         )`,
      [aliveIds, orderId],
    );

    if (eligibleRes.rows.length === 0) continue;

    const eligibleSet = new Set(eligibleRes.rows.map((r) => r.user_id));
    // Preserve nearest-first order returned by Redis GEOSEARCH
    const chosenRiderId = aliveIds.find((id) => eligibleSet.has(id));
    if (!chosenRiderId) continue;

    const inserted = await pool.query<{ id: string }>(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, expires_at)
       VALUES ($1, $2, 'PENDING', NOW() + ($3 || ' seconds')::interval)
       ON CONFLICT (order_id, rider_id) DO NOTHING
       RETURNING id`,
      [orderId, chosenRiderId, String(OFFER_TTL_SECONDS)],
    );

    if ((inserted.rowCount ?? 0) > 0) {
      await pool.query(
        `INSERT INTO order_events (order_id, from_status, to_status, metadata)
         VALUES ($1, 'READY', 'READY', $2::jsonb)`,
        [
          orderId,
          JSON.stringify({
            event: "offer.created",
            offer_id: inserted.rows[0].id,
            rider_id: chosenRiderId,
            radius_km: radiusKm,
          }),
        ],
      );
      return "offered";
    }
  }

  return "no_rider";
}

/**
 * Expires stale PENDING offers (>30s) and re-queues their orders
 * so the worker immediately offers them to the next nearest rider.
 */
export async function expireAndRequeueOffers(): Promise<number> {
  const expired = await pool.query<{ order_id: string }>(
    `UPDATE dispatch_offers
     SET status = 'EXPIRED'
     WHERE status = 'PENDING' AND expires_at <= NOW()
     RETURNING order_id`,
  );

  const uniqueOrderIds = [...new Set(expired.rows.map((r) => r.order_id))];
  if (uniqueOrderIds.length > 0) {
    await redis.lpush("dispatch:queue", ...uniqueOrderIds);
  }
  return uniqueOrderIds.length;
}

/**
 * Safety sweep: re-queues READY unassigned orders that have no active PENDING offer
 * (handles the case where no riders were online when the order became READY).
 */
export async function sweepUnassignedReadyOrders(): Promise<number> {
  const res = await pool.query<{ id: string }>(
    `SELECT o.id
     FROM orders o
     WHERE o.status = 'READY'
       AND o.assigned_rider_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM dispatch_offers d
         WHERE d.order_id = o.id
           AND d.status = 'PENDING'
           AND d.expires_at > NOW()
       )
     LIMIT 50`,
  );

  if (res.rows.length > 0) {
    await redis.lpush("dispatch:queue", ...res.rows.map((r) => r.id));
  }
  return res.rows.length;
}
