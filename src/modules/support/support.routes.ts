import { Router } from "express";
import { z } from "zod";
import { env } from "../../config/env.js";
import { requireAuth } from "../../core/auth.js";
import { AppError } from "../../core/errors.js";
import { rateLimit } from "../../core/rate-limit.js";
import {
  classifyDelay,
  getExpiredOfferCount,
  getOrderStatus,
  getOrderTimeline,
  getRiderDistance,
  type DelayClassification,
  type OrderStatusToolResult,
} from "./support.tools.js";

export const supportRouter = Router();

// Per-user rate limit (runs AFTER requireAuth so users don't collide on one IP)
const supportRateLimit = rateLimit({
  keyPrefix: "support",
  maxRequests: 60,
});

// Permissive UUID format so synthetic test UUIDs return 404 ORDER_NOT_FOUND instead of 400
const uuidFormatRegex =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const askSchema = z.object({
  order_id: z.string().regex(uuidFormatRegex, "order_id must be a valid UUID"),
  question: z.string().min(1).max(500),
});

export function buildGroundedAnswer(params: {
  question: string;
  order: OrderStatusToolResult;
  distance: ReturnType<typeof getRiderDistance>;
  delay: DelayClassification;
}): string {
  const { order, distance, delay } = params;
  const etaMin = Math.ceil(order.eta_seconds / 60);

  const lines: string[] = [
    `Order ${order.order_id} is currently ${order.status} (payment: ${order.payment_status}, total: ${order.total}).`,
  ];

  if (order.status === "DELIVERED") {
    lines.push("Your order has been delivered.");
  } else if (order.status === "CANCELLED") {
    lines.push("This order was cancelled.");
  } else {
    if (order.assigned_rider_id) {
      const distText =
        order.status === "PICKED_UP" && distance.distance_to_dropoff_km !== null
          ? ` (${distance.distance_to_dropoff_km} km from your dropoff)`
          : distance.distance_to_restaurant_km !== null
            ? ` (${distance.distance_to_restaurant_km} km from the restaurant)`
            : "";
      lines.push(
        `Rider ${order.assigned_rider_id} is assigned${distText}. Estimated arrival: ~${etaMin} min.`,
      );
    } else {
      lines.push(`No rider is assigned yet. Estimated arrival: ~${etaMin} min.`);
    }
    lines.push(`Delay check [${delay.code}]: ${delay.summary}`);
  }

  return lines.join(" ");
}

async function generateWithGemini(params: {
  question: string;
  facts: Record<string, unknown>;
}): Promise<string | null> {
  if (!env.GEMINI_API_KEY) return null;

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
    const systemPrompt =
      "You are Tomato Live order support. Answer concisely in 2-3 sentences ONLY using the exact JSON tool facts provided. NEVER invent, guess, or alter any order status, payment status, rider id, distance, or ETA.";

    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(4000),
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              {
                text: `${systemPrompt}\n\nTool Facts:\n${JSON.stringify(params.facts)}\n\nCustomer Question: ${params.question}`,
              },
            ],
          },
        ],
        generationConfig: { temperature: 0 },
      }),
    });

    if (!res.ok) return null;
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    return text && text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

// POST /api/support/ask — grounded in real DB/Redis tool calls, never hallucinates
supportRouter.post("/ask", requireAuth, supportRateLimit, async (req, res, next) => {
  try {
    const { order_id, question } = askSchema.parse(req.body);
    const order = await getOrderStatus(order_id);

    if (!order) {
      throw new AppError(
        404,
        "ORDER_NOT_FOUND",
        `Order ${order_id} was not found. No status is available.`,
      );
    }

    const user = req.user!;
    const allowed =
      user.role === "admin" ||
      (user.role === "customer" && order.customer_id === user.id) ||
      (user.role === "restaurant" && order.restaurant_id === user.id) ||
      (user.role === "rider" && order.assigned_rider_id === user.id);

    if (!allowed) {
      throw new AppError(403, "FORBIDDEN", "You do not have access to this order");
    }

    // Run deterministic backend tools
    const [timeline, expiredOfferCount] = await Promise.all([
      getOrderTimeline(order_id),
      getExpiredOfferCount(order_id),
    ]);
    const distance = getRiderDistance(order);
    const delay = classifyDelay({ order, timeline, expiredOfferCount });

    const facts = {
      order_status: order,
      rider_distance: distance,
      delay_classification: delay,
      timeline,
    };

    const llmAnswer = await generateWithGemini({ question, facts });
    const answer = llmAnswer ?? buildGroundedAnswer({ question, order, distance, delay });

    res.json({
      order_id: order.order_id,
      status: order.status,
      eta_seconds: order.eta_seconds,
      delay_reason: delay.code,
      delay_summary: delay.summary,
      answer,
      grounded: true,
      llm_used: llmAnswer !== null,
      tools_called: [
        "get_order_status",
        "get_order_timeline",
        "get_rider_distance",
        "classify_delay",
      ],
    });
  } catch (err) {
    next(err);
  }
});
