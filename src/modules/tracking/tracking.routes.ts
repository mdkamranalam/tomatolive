import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../../core/auth.js";
import { AppError } from "../../core/errors.js";
import { pool } from "../../db/pool.js";
import { redis } from "../../db/redis.js";
import { computeEtaSeconds } from "./eta.js";
import { orderEventHub } from "./pubsub.js";

export const trackingRouter = Router();

const uuidSchema = z.string().uuid();

// GET /api/orders/:id/track (Server-Sent Events)
trackingRouter.get("/:id/track", requireAuth, async (req, res, next) => {
  try {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const parsed = uuidSchema.safeParse(rawId);
    if (!parsed.success) {
      throw new AppError(400, "INVALID_ORDER_ID", "Order id must be a valid UUID");
    }
    const orderId = parsed.data;

    const result = await pool.query<{
      id: string;
      customer_id: string;
      restaurant_id: string;
      assigned_rider_id: string | null;
      status: string;
      payment_status: string;
      dropoff_lat: number;
      dropoff_lng: number;
      rest_lat: number;
      rest_lng: number;
    }>(
      `SELECT o.id, o.customer_id, o.restaurant_id, o.assigned_rider_id,
              o.status, o.payment_status, o.dropoff_lat, o.dropoff_lng,
              r.lat AS rest_lat, r.lng AS rest_lng
       FROM orders o
       JOIN restaurants r ON r.user_id = o.restaurant_id
       WHERE o.id = $1`,
      [orderId],
    );

    if (result.rowCount === 0) {
      throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
    }

    const order = result.rows[0];
    const user = req.user!;
    const allowed =
      user.role === "admin" ||
      (user.role === "customer" && order.customer_id === user.id) ||
      (user.role === "restaurant" && order.restaurant_id === user.id) ||
      (user.role === "rider" && order.assigned_rider_id === user.id);

    if (!allowed) {
      throw new AppError(403, "FORBIDDEN", "You do not have access to track this order");
    }

    // Set SSE headers (X-Accel-Buffering: no disables proxy buffering on Render/Nginx)
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const writeEvent = (eventName: string, data: unknown) => {
      if (res.writableEnded) return;
      res.write(`event: ${eventName}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    // Immediately push current snapshot so clients never wait for the next 5s ping
    let riderPos: { lat: number; lng: number } | null = null;
    if (order.assigned_rider_id) {
      const pos = await redis.hgetall(`rider:pos:${order.assigned_rider_id}`);
      if (pos.lat && pos.lng) {
        riderPos = { lat: Number(pos.lat), lng: Number(pos.lng) };
      }
    }

    const etaSeconds = computeEtaSeconds({
      status: order.status,
      rider: riderPos,
      restaurant: { lat: order.rest_lat, lng: order.rest_lng },
      dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
    });

    writeEvent("order.snapshot", {
      type: "order.snapshot",
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      assigned_rider_id: order.assigned_rider_id,
      rider: riderPos,
      restaurant: { lat: order.rest_lat, lng: order.rest_lng },
      dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
      eta_seconds: etaSeconds,
      timestamp: new Date().toISOString(),
    });

    // Forward realtime Redis Pub/Sub events for this order
    const unsubscribe = orderEventHub.subscribe(orderId, (rawMessage) => {
      try {
        const parsedMsg = JSON.parse(rawMessage) as { type?: string };
        writeEvent(parsedMsg.type ?? "order.update", parsedMsg);
      } catch {
        writeEvent("order.update", { raw: rawMessage });
      }
    });

    // Keepalive comment prevents idle proxy timeouts
    const keepalive = setInterval(() => {
      if (!res.writableEnded) {
        res.write(": keepalive\n\n");
      }
    }, 15_000);
    keepalive.unref();

    req.on("close", () => {
      clearInterval(keepalive);
      unsubscribe();
    });
  } catch (err) {
    next(err);
  }
});
