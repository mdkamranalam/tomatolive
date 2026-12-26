import { Router } from "express";
import { z } from "zod";
import { env } from "../../config/env.js";
import { AppError } from "../../core/errors.js";
import { withTx } from "../../db/pool.js";
import { redis } from "../../db/redis.js";
import { verifyWebhookSignature } from "./webhook-signature.js";

export const paymentsRouter = Router();

const webhookEventSchema = z.object({
  id: z.string().min(1),
  type: z.enum(["payment.succeeded", "payment.failed"]),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().nonnegative(),
  }),
});

/**
 * POST /api/payments/webhook
 * Must be mounted with express.raw({ type: 'application/json' }) BEFORE express.json().
 */
paymentsRouter.post("/webhook", async (req, res, next) => {
  try {
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? {}));

    verifyWebhookSignature({
      rawBody,
      signatureHeader: req.header("X-Signature"),
      secret: env.WEBHOOK_SECRET,
    });

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody.toString("utf8"));
    } catch {
      throw new AppError(400, "INVALID_JSON", "Webhook body must be valid JSON");
    }

    const event = webhookEventSchema.parse(parsedJson);

    const result = await withTx(async (client) => {
      // Idempotency guard: primary key conflict means this event was already processed
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO webhook_events (id, event_type, order_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [event.id, event.type, event.data.order_id],
      );

      if (inserted.rowCount === 0) {
        return { duplicate: true, orderId: event.data.order_id, paymentStatus: null };
      }

      const orderRes = await client.query<{
        id: string;
        status: string;
        payment_status: string;
        total: string;
      }>(
        `SELECT id, status, payment_status, total FROM orders WHERE id = $1 FOR UPDATE`,
        [event.data.order_id],
      );

      if (orderRes.rowCount === 0) {
        throw new AppError(404, "ORDER_NOT_FOUND", "Order not found for payment webhook");
      }

      const order = orderRes.rows[0];

      if (event.type === "payment.succeeded") {
        if (Math.abs(Number(order.total) - event.data.amount) > 0.01) {
          throw new AppError(
            400,
            "AMOUNT_MISMATCH",
            "Payment amount does not match order total",
            { expected: Number(order.total), received: event.data.amount },
          );
        }

        await client.query(
          `UPDATE orders
           SET payment_status = 'SUCCEEDED', updated_at = NOW()
           WHERE id = $1`,
          [order.id],
        );

        await client.query(
          `INSERT INTO order_events (order_id, from_status, to_status, metadata)
           VALUES ($1, $2, $2, $3::jsonb)`,
          [
            order.id,
            order.status,
            JSON.stringify({
              event_id: event.id,
              payment_event: "payment.succeeded",
              amount: event.data.amount,
            }),
          ],
        );

        return { duplicate: false, orderId: order.id, paymentStatus: "SUCCEEDED" };
      }

      // payment.failed — only downgrade if still PENDING
      if (order.payment_status === "PENDING") {
        await client.query(
          `UPDATE orders
           SET payment_status = 'FAILED', updated_at = NOW()
           WHERE id = $1`,
          [order.id],
        );
      }

      return { duplicate: false, orderId: order.id, paymentStatus: "FAILED" };
    });

    if (!result.duplicate && result.paymentStatus) {
      await redis.publish(
        `order:${result.orderId}:events`,
        JSON.stringify({
          type: "payment.updated",
          order_id: result.orderId,
          payment_status: result.paymentStatus,
          timestamp: new Date().toISOString(),
        }),
      );
    }

    res.status(200).json({
      received: true,
      duplicate: result.duplicate,
      order_id: result.orderId,
      payment_status: result.paymentStatus,
    });
  } catch (err) {
    next(err);
  }
});
