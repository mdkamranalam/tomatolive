import { describe, expect, it } from "vitest";
import { AppError } from "../src/core/errors.js";
import {
  computeWebhookSignature,
  verifyWebhookSignature,
} from "../src/modules/payments/webhook-signature.js";

const SECRET = "whsec_aiopen_r2_test";

describe("Payment webhook HMAC verification", () => {
  it("accepts a valid signature within the replay window", () => {
    const rawBody = Buffer.from(
      JSON.stringify({
        id: "evt_1",
        type: "payment.succeeded",
        data: { order_id: "00000000-0000-0000-0000-000000000001", amount: 250 },
      }),
    );
    const now = 1_700_000_000;
    const sig = computeWebhookSignature(SECRET, now, rawBody);

    expect(() =>
      verifyWebhookSignature({
        rawBody,
        signatureHeader: `t=${now},v1=${sig}`,
        secret: SECRET,
        nowSeconds: now + 10,
      }),
    ).not.toThrow();
  });

  it("rejects a tampered body (raw bytes mismatch)", () => {
    const original = Buffer.from('{"id":"evt_1","data":{"amount":250}}');
    const tampered = Buffer.from('{"id":"evt_1","data":{"amount":2500}}');
    const now = 1_700_000_000;
    const sig = computeWebhookSignature(SECRET, now, original);

    expect(() =>
      verifyWebhookSignature({
        rawBody: tampered,
        signatureHeader: `t=${now},v1=${sig}`,
        secret: SECRET,
        nowSeconds: now,
      }),
    ).toThrowError(AppError);
  });

  it("rejects a wrong secret", () => {
    const rawBody = Buffer.from('{"id":"evt_1"}');
    const now = 1_700_000_000;
    const sig = computeWebhookSignature("wrong_secret", now, rawBody);

    expect(() =>
      verifyWebhookSignature({
        rawBody,
        signatureHeader: `t=${now},v1=${sig}`,
        secret: SECRET,
        nowSeconds: now,
      }),
    ).toThrowError(AppError);
  });

  it("rejects an expired timestamp outside the 300s replay window", () => {
    const rawBody = Buffer.from('{"id":"evt_1"}');
    const now = 1_700_000_000;
    const oldTimestamp = now - 301;
    const sig = computeWebhookSignature(SECRET, oldTimestamp, rawBody);

    expect(() =>
      verifyWebhookSignature({
        rawBody,
        signatureHeader: `t=${oldTimestamp},v1=${sig}`,
        secret: SECRET,
        nowSeconds: now,
      }),
    ).toThrowError(AppError);
  });

  it("rejects missing or malformed X-Signature headers", () => {
    const rawBody = Buffer.from("{}");
    expect(() =>
      verifyWebhookSignature({ rawBody, signatureHeader: undefined, secret: SECRET }),
    ).toThrowError(AppError);
    expect(() =>
      verifyWebhookSignature({ rawBody, signatureHeader: "bad-header", secret: SECRET }),
    ).toThrowError(AppError);
  });
});
