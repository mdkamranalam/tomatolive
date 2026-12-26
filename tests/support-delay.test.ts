import { describe, expect, it } from "vitest";
import { classifyDelay } from "../src/modules/support/support.tools.js";

describe("AI Support delay classifier", () => {
  const now = new Date("2026-12-26T12:00:00.000Z").getTime();
  const minsAgo = (m: number) => new Date(now - m * 60_000).toISOString();

  it("classifies unpaid PLACED orders as PAYMENT_PENDING", () => {
    const res = classifyDelay({
      order: {
        status: "PLACED",
        payment_status: "PENDING",
        assigned_rider_id: null,
        eta_seconds: 600,
        created_at: minsAgo(2),
        updated_at: minsAgo(2),
      },
      timeline: [],
      expiredOfferCount: 0,
      nowMs: now,
    });
    expect(res.code).toBe("PAYMENT_PENDING");
  });

  it("classifies slow ACCEPTED orders as RESTAURANT_PREP_DELAY", () => {
    const res = classifyDelay({
      order: {
        status: "ACCEPTED",
        payment_status: "SUCCEEDED",
        assigned_rider_id: null,
        eta_seconds: 600,
        created_at: minsAgo(22),
        updated_at: minsAgo(20),
      },
      timeline: [],
      expiredOfferCount: 0,
      nowMs: now,
    });
    expect(res.code).toBe("RESTAURANT_PREP_DELAY");
  });

  it("classifies READY orders with expired offers as DISPATCH_TIMEOUT", () => {
    const res = classifyDelay({
      order: {
        status: "READY",
        payment_status: "SUCCEEDED",
        assigned_rider_id: null,
        eta_seconds: 600,
        created_at: minsAgo(10),
        updated_at: minsAgo(5),
      },
      timeline: [],
      expiredOfferCount: 2,
      nowMs: now,
    });
    expect(res.code).toBe("DISPATCH_TIMEOUT");
  });

  it("classifies healthy READY/PICKED_UP orders as ON_TRACK", () => {
    const res = classifyDelay({
      order: {
        status: "PICKED_UP",
        payment_status: "SUCCEEDED",
        assigned_rider_id: "00000000-0000-0000-0000-000000000001",
        eta_seconds: 420,
        created_at: minsAgo(12),
        updated_at: minsAgo(5),
      },
      timeline: [],
      expiredOfferCount: 0,
      nowMs: now,
    });
    expect(res.code).toBe("ON_TRACK");
  });
});
