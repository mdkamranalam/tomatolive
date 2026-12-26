import { pool } from "../../db/pool.js";
import { redis } from "../../db/redis.js";
import { computeEtaSeconds, haversineKm, type LatLng } from "../tracking/eta.js";

export interface OrderStatusToolResult {
  order_id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: string;
  payment_status: string;
  total: number;
  eta_seconds: number;
  rider_location: LatLng | null;
  restaurant_location: LatLng;
  dropoff_location: LatLng;
  created_at: string;
  updated_at: string;
}

export interface TimelineEvent {
  from_status: string | null;
  to_status: string;
  event: string | null;
  created_at: string;
}

export interface DelayClassification {
  code:
    | "PAYMENT_PENDING"
    | "RESTAURANT_PREP_DELAY"
    | "DISPATCH_TIMEOUT"
    | "NO_RIDER_AVAILABLE"
    | "TRANSIT_DELAY"
    | "DELIVERED"
    | "CANCELLED"
    | "ON_TRACK";
  summary: string;
  evidence: Record<string, unknown>;
}

export async function getOrderStatus(
  orderId: string,
): Promise<OrderStatusToolResult | null> {
  const res = await pool.query<{
    id: string;
    customer_id: string;
    restaurant_id: string;
    assigned_rider_id: string | null;
    status: string;
    payment_status: string;
    total: string;
    dropoff_lat: number;
    dropoff_lng: number;
    rest_lat: number;
    rest_lng: number;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT o.id, o.customer_id, o.restaurant_id, o.assigned_rider_id,
            o.status, o.payment_status, o.total, o.dropoff_lat, o.dropoff_lng,
            r.lat AS rest_lat, r.lng AS rest_lng,
            o.created_at, o.updated_at
     FROM orders o
     JOIN restaurants r ON r.user_id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId],
  );

  if (res.rowCount === 0) return null;
  const row = res.rows[0];

  let riderPos: LatLng | null = null;
  if (row.assigned_rider_id) {
    const pos = await redis.hgetall(`rider:pos:${row.assigned_rider_id}`);
    if (pos.lat && pos.lng) {
      riderPos = { lat: Number(pos.lat), lng: Number(pos.lng) };
    }
  }

  const restaurantLocation = { lat: row.rest_lat, lng: row.rest_lng };
  const dropoffLocation = { lat: row.dropoff_lat, lng: row.dropoff_lng };

  return {
    order_id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    assigned_rider_id: row.assigned_rider_id,
    status: row.status,
    payment_status: row.payment_status,
    total: Number(row.total),
    eta_seconds: computeEtaSeconds({
      status: row.status,
      rider: riderPos,
      restaurant: restaurantLocation,
      dropoff: dropoffLocation,
    }),
    rider_location: riderPos,
    restaurant_location: restaurantLocation,
    dropoff_location: dropoffLocation,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

export async function getOrderTimeline(orderId: string): Promise<TimelineEvent[]> {
  const res = await pool.query<{
    from_status: string | null;
    to_status: string;
    metadata: Record<string, unknown> | null;
    created_at: Date;
  }>(
    `SELECT from_status, to_status, metadata, created_at
     FROM order_events
     WHERE order_id = $1
     ORDER BY created_at ASC`,
    [orderId],
  );

  return res.rows.map((r) => ({
    from_status: r.from_status,
    to_status: r.to_status,
    event: typeof r.metadata?.event === "string" ? r.metadata.event : null,
    created_at: r.created_at.toISOString(),
  }));
}

export async function getExpiredOfferCount(orderId: string): Promise<number> {
  const res = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM dispatch_offers
     WHERE order_id = $1 AND status = 'EXPIRED'`,
    [orderId],
  );
  return Number(res.rows[0]?.cnt ?? 0);
}

export function getRiderDistance(status: OrderStatusToolResult): {
  distance_to_restaurant_km: number | null;
  distance_to_dropoff_km: number | null;
} {
  if (!status.rider_location) {
    return { distance_to_restaurant_km: null, distance_to_dropoff_km: null };
  }
  return {
    distance_to_restaurant_km: Number(
      haversineKm(status.rider_location, status.restaurant_location).toFixed(2),
    ),
    distance_to_dropoff_km: Number(
      haversineKm(status.rider_location, status.dropoff_location).toFixed(2),
    ),
  };
}

/**
 * Deterministic rule-based delay classifier grounded strictly in DB timestamps.
 */
export function classifyDelay(params: {
  order: Pick<
    OrderStatusToolResult,
    "status" | "payment_status" | "assigned_rider_id" | "eta_seconds" | "created_at" | "updated_at"
  >;
  timeline: TimelineEvent[];
  expiredOfferCount: number;
  nowMs?: number;
}): DelayClassification {
  const { order, timeline, expiredOfferCount, nowMs = Date.now() } = params;

  if (order.status === "DELIVERED") {
    return {
      code: "DELIVERED",
      summary: "Order has already been delivered.",
      evidence: { status: order.status },
    };
  }

  if (order.status === "CANCELLED") {
    return {
      code: "CANCELLED",
      summary: "Order was cancelled.",
      evidence: { status: order.status },
    };
  }

  if (order.status === "PLACED" && order.payment_status !== "SUCCEEDED") {
    return {
      code: "PAYMENT_PENDING",
      summary: `Order is waiting for payment confirmation (payment_status: ${order.payment_status}).`,
      evidence: { status: order.status, payment_status: order.payment_status },
    };
  }

  const stageEnteredAt = new Date(order.updated_at).getTime();
  const minutesInStage = Math.max(0, Math.round((nowMs - stageEnteredAt) / 60_000));

  if (order.status === "ACCEPTED" && minutesInStage >= 15) {
    return {
      code: "RESTAURANT_PREP_DELAY",
      summary: `Restaurant has been preparing this order for ${minutesInStage} minutes.`,
      evidence: { status: order.status, minutes_in_stage: minutesInStage },
    };
  }

  if (order.status === "READY" && !order.assigned_rider_id) {
    if (expiredOfferCount > 0) {
      return {
        code: "DISPATCH_TIMEOUT",
        summary: `${expiredOfferCount} dispatch offer(s) expired before a rider accepted.`,
        evidence: { expired_offers: expiredOfferCount, minutes_in_stage: minutesInStage },
      };
    }
    if (minutesInStage >= 2) {
      return {
        code: "NO_RIDER_AVAILABLE",
        summary: `Order is READY but no rider has been assigned yet (${minutesInStage} min waiting).`,
        evidence: { minutes_in_stage: minutesInStage },
      };
    }
  }

  if (order.status === "PICKED_UP" && minutesInStage >= 25) {
    return {
      code: "TRANSIT_DELAY",
      summary: `Order has been in transit for ${minutesInStage} minutes.`,
      evidence: { minutes_in_stage: minutesInStage, eta_seconds: order.eta_seconds },
    };
  }

  return {
    code: "ON_TRACK",
    summary: `Order is currently ${order.status} and progressing normally.`,
    evidence: {
      status: order.status,
      minutes_in_stage: minutesInStage,
      events_count: timeline.length,
    },
  };
}
