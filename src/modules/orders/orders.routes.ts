import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole, type AuthUser } from "../../core/auth.js";
import { AppError } from "../../core/errors.js";
import { rateLimit } from "../../core/rate-limit.js";
import { env } from "../../config/env.js";
import { pool, withTx } from "../../db/pool.js";
import { redis } from "../../db/redis.js";
import {
  assertRoleCanTransition,
  assertTransitionAllowed,
  type OrderStatus,
  type PaymentStatus,
} from "./state-machine.js";

export const ordersRouter = Router();

// Key rate limits per authenticated user (runs AFTER requireAuth)
const ordersRateLimit = rateLimit({
  keyPrefix: "orders",
  maxRequests: env.RATE_LIMIT_MAX_PER_MIN,
});

interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: string; // pg returns NUMERIC as string
  items: unknown[];
  dropoff_lat: number;
  dropoff_lng: number;
  idempotency_key: string | null;
  created_at: Date;
  updated_at: Date;
}

const uuidSchema = z.string().uuid();

const createOrderSchema = z.object({
  restaurant_id: z.string().uuid(),
  total: z.number().nonnegative(),
  items: z.array(z.unknown()).optional().default([]),
  dropoff: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .optional(),
  dropoff_lat: z.number().min(-90).max(90).optional(),
  dropoff_lng: z.number().min(-180).max(180).optional(),
});

const updateStatusSchema = z.object({
  status: z.enum([
    "PLACED",
    "ACCEPTED",
    "READY",
    "PICKED_UP",
    "DELIVERED",
    "CANCELLED",
  ]),
});

export function serializeOrder(row: OrderRow) {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    assigned_rider_id: row.assigned_rider_id,
    status: row.status,
    payment_status: row.payment_status,
    total: Number(row.total),
    items: row.items,
    dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng },
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function assertOrderOwnership(user: AuthUser, order: OrderRow): void {
  if (user.role === "admin") return;
  if (user.role === "customer" && order.customer_id === user.id) return;
  if (user.role === "restaurant" && order.restaurant_id === user.id) return;
  if (user.role === "rider" && order.assigned_rider_id === user.id) return;
  throw new AppError(403, "FORBIDDEN", "You do not have access to this order");
}

function parseOrderId(rawId: string | string[] | undefined): string {
  const value = Array.isArray(rawId) ? rawId[0] : rawId;
  const parsed = uuidSchema.safeParse(value);
  if (!parsed.success) {
    throw new AppError(400, "INVALID_ORDER_ID", "Order id must be a valid UUID");
  }
  return parsed.data;
}

// POST /api/orders (idempotent via Idempotency-Key header)
ordersRouter.post(
  "/",
  requireAuth,
  ordersRateLimit,
  requireRole("customer", "admin"),
  async (req, res, next) => {
    try {
      const input = createOrderSchema.parse(req.body);
      const user = req.user!;
      const rawKey = req.header("Idempotency-Key");
      const idempotencyKey = rawKey && rawKey.trim().length > 0 ? rawKey.trim() : null;

      const { order, created } = await withTx(async (client) => {
        const rest = await client.query<{ lat: number; lng: number }>(
          `SELECT lat, lng FROM restaurants WHERE user_id = $1`,
          [input.restaurant_id],
        );
        if (rest.rowCount === 0) {
          throw new AppError(404, "RESTAURANT_NOT_FOUND", "Restaurant not found");
        }

        // Default dropoff ~500m from restaurant if caller didn't supply coordinates
        const dropoffLat =
          input.dropoff?.lat ?? input.dropoff_lat ?? rest.rows[0].lat + 0.004;
        const dropoffLng =
          input.dropoff?.lng ?? input.dropoff_lng ?? rest.rows[0].lng + 0.004;

        const inserted = await client.query<OrderRow>(
          `INSERT INTO orders (
             customer_id, restaurant_id, status, payment_status,
             total, items, dropoff_lat, dropoff_lng, idempotency_key
           )
           VALUES ($1, $2, 'PLACED', 'PENDING', $3, $4::jsonb, $5, $6, $7)
           ON CONFLICT (customer_id, idempotency_key) DO NOTHING
           RETURNING *`,
          [
            user.id,
            input.restaurant_id,
            input.total,
            JSON.stringify(input.items),
            dropoffLat,
            dropoffLng,
            idempotencyKey,
          ],
        );

        if (inserted.rowCount === 0) {
          // Idempotent replay: return the existing order without mutating state
          const existing = await client.query<OrderRow>(
            `SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2`,
            [user.id, idempotencyKey],
          );
          return { order: existing.rows[0], created: false };
        }

        const newOrder = inserted.rows[0];
        await client.query(
          `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role)
           VALUES ($1, NULL, 'PLACED', $2, $3)`,
          [newOrder.id, user.id, user.role],
        );

        return { order: newOrder, created: true };
      });

      res.status(created ? 201 : 200).json(serializeOrder(order));
    } catch (err) {
      next(err);
    }
  },
);

// GET /api/orders/:id
ordersRouter.get("/:id", requireAuth, ordersRateLimit, async (req, res, next) => {
  try {
    const orderId = parseOrderId(req.params.id);
    const result = await pool.query<OrderRow>(
      `SELECT * FROM orders WHERE id = $1`,
      [orderId],
    );
    if (result.rowCount === 0) {
      throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
    }

    const order = result.rows[0];
    assertOrderOwnership(req.user!, order);
    res.json(serializeOrder(order));
  } catch (err) {
    next(err);
  }
});

// POST /api/orders/:id/status
ordersRouter.post("/:id/status", requireAuth, ordersRateLimit, async (req, res, next) => {
  try {
    const orderId = parseOrderId(req.params.id);
    const { status: nextStatus } = updateStatusSchema.parse(req.body);
    const user = req.user!;

    const { order, previousStatus } = await withTx(async (client) => {
      const currentRes = await client.query<OrderRow>(
        `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
        [orderId],
      );
      if (currentRes.rowCount === 0) {
        throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
      }

      const current = currentRes.rows[0];
      assertOrderOwnership(user, current);
      assertRoleCanTransition(user.role, current.status, nextStatus);
      assertTransitionAllowed(current.status, nextStatus);

      // Business rule: order may only be ACCEPTED after payment succeeds (M6)
      if (current.status === "PLACED" && nextStatus === "ACCEPTED") {
        if (current.payment_status !== "SUCCEEDED") {
          throw new AppError(
            409,
            "PAYMENT_REQUIRED",
            "Order cannot be accepted until payment succeeds",
            { payment_status: current.payment_status },
          );
        }
      }

      // Business rule: order may only be PICKED_UP once a rider is assigned
      if (nextStatus === "PICKED_UP" && !current.assigned_rider_id) {
        throw new AppError(
          409,
          "RIDER_NOT_ASSIGNED",
          "Cannot mark order as PICKED_UP before a rider is assigned",
        );
      }

      // Conditional update ensures status didn't change concurrently
      const updated = await client.query<OrderRow>(
        `UPDATE orders
         SET status = $1, updated_at = NOW()
         WHERE id = $2 AND status = $3
         RETURNING *`,
        [nextStatus, orderId, current.status],
      );
      if (updated.rowCount === 0) {
        throw new AppError(
          409,
          "CONCURRENT_UPDATE",
          "Order status changed concurrently; please retry",
        );
      }

      // Release rider capacity when order reaches a terminal state
      if (
        (nextStatus === "DELIVERED" || nextStatus === "CANCELLED") &&
        current.assigned_rider_id
      ) {
        await client.query(
          `UPDATE riders
           SET active_order_count = GREATEST(active_order_count - 1, 0),
               updated_at = NOW()
           WHERE user_id = $1`,
          [current.assigned_rider_id],
        );
      }

      // Cancel any open pending offers if order was cancelled
      if (nextStatus === "CANCELLED") {
        await client.query(
          `UPDATE dispatch_offers
           SET status = 'CANCELLED'
           WHERE order_id = $1 AND status = 'PENDING'`,
          [orderId],
        );
      }

      await client.query(
        `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role)
         VALUES ($1, $2, $3, $4, $5)`,
        [orderId, current.status, nextStatus, user.id, user.role],
      );

      return { order: updated.rows[0], previousStatus: current.status };
    });

    // Side effects happen ONLY after Postgres transaction commits
    await redis.publish(
      `order:${order.id}:events`,
      JSON.stringify({
        type: "status.updated",
        order_id: order.id,
        from_status: previousStatus,
        status: order.status,
        assigned_rider_id: order.assigned_rider_id,
        timestamp: new Date().toISOString(),
      }),
    );

    if (order.status === "READY") {
      // Async dispatch queue (consumed by Phase 4 background worker)
      await redis.lpush("dispatch:queue", order.id);
    }

    res.json(serializeOrder(order));
  } catch (err) {
    next(err);
  }
});
