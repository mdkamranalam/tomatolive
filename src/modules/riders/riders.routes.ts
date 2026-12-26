import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../../core/auth.js";
import { AppError } from "../../core/errors.js";
import { pool, withTx } from "../../db/pool.js";
import { redis } from "../../db/redis.js";
import { computeEtaSeconds } from "../tracking/eta.js";

export const ridersRouter = Router();

const uuidSchema = z.string().uuid();

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

function parseUuid(raw: string | string[] | undefined, code: string, label: string): string {
  const val = Array.isArray(raw) ? raw[0] : raw;
  const parsed = uuidSchema.safeParse(val);
  if (!parsed.success) {
    throw new AppError(400, code, `${label} must be a valid UUID`);
  }
  return parsed.data;
}

function assertRiderAccess(userId: string, role: string, targetRiderId: string) {
  if (role === "admin") return;
  if (userId === targetRiderId) return;
  throw new AppError(403, "FORBIDDEN", "You can only access your own rider resource");
}

// POST /api/riders/:id/location (high-frequency 5s ping -> Redis GEO + 60s TTL)
ridersRouter.post(
  "/:id/location",
  requireAuth,
  requireRole("rider", "admin"),
  async (req, res, next) => {
    try {
      const riderId = parseUuid(req.params.id, "INVALID_RIDER_ID", "Rider id");
      assertRiderAccess(req.user!.id, req.user!.role, riderId);

      const { lat, lng } = locationSchema.parse(req.body);
      const nowMs = Date.now();

      // Single Redis pipeline: hot write path NEVER touches Postgres per ping
      const pipeline = redis.pipeline();
      pipeline.geoadd("riders:geo", lng, lat, riderId); // lng FIRST, lat SECOND!
      pipeline.set(`rider:alive:${riderId}`, "1", "EX", 60);
      pipeline.hset(`rider:pos:${riderId}`, "lat", lat, "lng", lng, "ts", nowMs);
      await pipeline.exec();

      // Fan out live location + updated ETA to any active assigned orders
      const activeOrders = await pool.query<{
        id: string;
        status: string;
        dropoff_lat: number;
        dropoff_lng: number;
        rest_lat: number;
        rest_lng: number;
      }>(
        `SELECT o.id, o.status, o.dropoff_lat, o.dropoff_lng,
                r.lat AS rest_lat, r.lng AS rest_lng
         FROM orders o
         JOIN restaurants r ON r.user_id = o.restaurant_id
         WHERE o.assigned_rider_id = $1 AND o.status IN ('READY', 'PICKED_UP')`,
        [riderId],
      );

      if (activeOrders.rows.length > 0) {
        const pubPipeline = redis.pipeline();
        for (const o of activeOrders.rows) {
          const etaSeconds = computeEtaSeconds({
            status: o.status,
            rider: { lat, lng },
            restaurant: { lat: o.rest_lat, lng: o.rest_lng },
            dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
          });
          pubPipeline.publish(
            `order:${o.id}:events`,
            JSON.stringify({
              type: "location.updated",
              order_id: o.id,
              status: o.status,
              rider_id: riderId,
              rider: { lat, lng },
              eta_seconds: etaSeconds,
              timestamp: new Date(nowMs).toISOString(),
            }),
          );
        }
        await pubPipeline.exec();
      }

      res.json({
        ok: true,
        rider_id: riderId,
        lat,
        lng,
        active_order_ids: activeOrders.rows.map((o) => o.id),
      });
    } catch (err) {
      next(err);
    }
  },
);

// GET /api/riders/:id/offers -> EXACT contract: {"offers": [{"offer_id", "order_id"}]}
ridersRouter.get(
  "/:id/offers",
  requireAuth,
  requireRole("rider", "admin"),
  async (req, res, next) => {
    try {
      const riderId = parseUuid(req.params.id, "INVALID_RIDER_ID", "Rider id");
      assertRiderAccess(req.user!.id, req.user!.role, riderId);

      const result = await pool.query<{ offer_id: string; order_id: string }>(
        `SELECT id AS offer_id, order_id
         FROM dispatch_offers
         WHERE rider_id = $1
           AND status = 'PENDING'
           AND expires_at > NOW()
         ORDER BY created_at ASC`,
        [riderId],
      );

      res.json({ offers: result.rows });
    } catch (err) {
      next(err);
    }
  },
);

// POST /api/riders/:id/offers/:offerId/accept
// Race-free atomic accept using FIXED lock order: rider -> offer -> order
ridersRouter.post(
  "/:id/offers/:offerId/accept",
  requireAuth,
  requireRole("rider", "admin"),
  async (req, res, next) => {
    try {
      const riderId = parseUuid(req.params.id, "INVALID_RIDER_ID", "Rider id");
      const offerId = parseUuid(req.params.offerId, "INVALID_OFFER_ID", "Offer id");
      assertRiderAccess(req.user!.id, req.user!.role, riderId);

      type TxOutcome =
        | { kind: "expired" }
        | {
            kind: "accepted";
            orderId: string;
            status: string;
            dropoffLat: number;
            dropoffLng: number;
            restLat: number;
            restLng: number;
          };

      const outcome = await withTx<TxOutcome>(async (client) => {
        // 1. Lock rider row first (prevents deadlocks & enforces capacity)
        const riderRes = await client.query<{
          capacity: number;
          active_order_count: number;
        }>(
          `SELECT capacity, active_order_count
           FROM riders
           WHERE user_id = $1
           FOR UPDATE`,
          [riderId],
        );
        if (riderRes.rowCount === 0) {
          throw new AppError(404, "RIDER_NOT_FOUND", "Rider not found");
        }
        const rider = riderRes.rows[0];
        if (rider.active_order_count >= rider.capacity) {
          throw new AppError(
            409,
            "CAPACITY_EXCEEDED",
            "Rider has reached maximum concurrent order capacity",
            { capacity: rider.capacity, active_order_count: rider.active_order_count },
          );
        }

        // 2. Lock offer row
        const offerRes = await client.query<{
          id: string;
          order_id: string;
          rider_id: string;
          status: string;
          is_expired: boolean;
        }>(
          `SELECT id, order_id, rider_id, status, (expires_at <= NOW()) AS is_expired
           FROM dispatch_offers
           WHERE id = $1
           FOR UPDATE`,
          [offerId],
        );
        if (offerRes.rowCount === 0) {
          throw new AppError(404, "OFFER_NOT_FOUND", "Offer not found");
        }
        const offer = offerRes.rows[0];
        if (offer.rider_id !== riderId) {
          throw new AppError(403, "FORBIDDEN", "This offer does not belong to you");
        }
        if (offer.status !== "PENDING") {
          throw new AppError(
            409,
            "OFFER_NOT_PENDING",
            `Offer is already ${offer.status}`,
            { status: offer.status },
          );
        }
        if (offer.is_expired) {
          await client.query(
            `UPDATE dispatch_offers SET status = 'EXPIRED' WHERE id = $1`,
            [offerId],
          );
          // Commit the EXPIRED status cleanly, then return 410 outside tx
          return { kind: "expired" };
        }

        // 3. Lock order row
        const orderRes = await client.query<{
          id: string;
          status: string;
          assigned_rider_id: string | null;
          dropoff_lat: number;
          dropoff_lng: number;
          rest_lat: number;
          rest_lng: number;
        }>(
          `SELECT o.id, o.status, o.assigned_rider_id, o.dropoff_lat, o.dropoff_lng,
                  r.lat AS rest_lat, r.lng AS rest_lng
           FROM orders o
           JOIN restaurants r ON r.user_id = o.restaurant_id
           WHERE o.id = $1
           FOR UPDATE OF o`,
          [offer.order_id],
        );
        if (orderRes.rowCount === 0) {
          throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
        }
        const order = orderRes.rows[0];
        if (order.assigned_rider_id !== null) {
          throw new AppError(
            409,
            "ORDER_ALREADY_ASSIGNED",
            "Order has already been assigned to another rider",
          );
        }
        if (order.status !== "READY") {
          throw new AppError(
            409,
            "INVALID_ORDER_STATUS",
            `Cannot accept order while status is ${order.status}`,
          );
        }

        // 4. Commit assignment atomically
        await client.query(
          `UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1`,
          [offerId],
        );
        await client.query(
          `UPDATE dispatch_offers
           SET status = 'CANCELLED'
           WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'`,
          [order.id, offerId],
        );
        await client.query(
          `UPDATE orders
           SET assigned_rider_id = $1, updated_at = NOW()
           WHERE id = $2`,
          [riderId, order.id],
        );
        await client.query(
          `UPDATE riders
           SET active_order_count = active_order_count + 1, updated_at = NOW()
           WHERE user_id = $1`,
          [riderId],
        );
        await client.query(
          `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata)
           VALUES ($1, $2, $2, $3, 'rider', $4::jsonb)`,
          [
            order.id,
            order.status,
            riderId,
            JSON.stringify({ event: "rider.assigned", offer_id: offerId, rider_id: riderId }),
          ],
        );

        return {
          kind: "accepted",
          orderId: order.id,
          status: order.status,
          dropoffLat: order.dropoff_lat,
          dropoffLng: order.dropoff_lng,
          restLat: order.rest_lat,
          restLng: order.rest_lng,
        };
      });

      if (outcome.kind === "expired") {
        // Re-enqueue so another rider gets offered promptly
        throw new AppError(410, "OFFER_EXPIRED", "Offer expired before acceptance");
      }

      // After commit: compute initial ETA and publish realtime event
      const pos = await redis.hgetall(`rider:pos:${riderId}`);
      const riderPos =
        pos.lat && pos.lng ? { lat: Number(pos.lat), lng: Number(pos.lng) } : null;
      const etaSeconds = computeEtaSeconds({
        status: outcome.status,
        rider: riderPos,
        restaurant: { lat: outcome.restLat, lng: outcome.restLng },
        dropoff: { lat: outcome.dropoffLat, lng: outcome.dropoffLng },
      });

      await redis.publish(
        `order:${outcome.orderId}:events`,
        JSON.stringify({
          type: "order.assigned",
          order_id: outcome.orderId,
          status: outcome.status,
          rider_id: riderId,
          rider: riderPos,
          eta_seconds: etaSeconds,
          timestamp: new Date().toISOString(),
        }),
      );

      res.json({
        accepted: true,
        offer_id: offerId,
        order_id: outcome.orderId,
        rider_id: riderId,
        eta_seconds: etaSeconds,
      });
    } catch (err: unknown) {
      // Translate Postgres partial unique index violation cleanly
      if (
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        (err as { code?: string }).code === "23505"
      ) {
        return next(
          new AppError(
            409,
            "ORDER_ALREADY_ASSIGNED",
            "Order has already been assigned to another rider",
          ),
        );
      }
      next(err);
    }
  },
);
