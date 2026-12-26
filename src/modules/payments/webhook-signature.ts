import crypto from "node:crypto";
import { AppError } from "../../core/errors.js";

export const DEFAULT_REPLAY_WINDOW_SECONDS = 300; // 5 minutes

export function parseSignatureHeader(header: string | undefined): {
  timestamp: number;
  signature: string;
} {
  if (!header || header.trim().length === 0) {
    throw new AppError(401, "INVALID_SIGNATURE", "Missing X-Signature header");
  }

  let tValue: string | undefined;
  let v1Value: string | undefined;

  for (const part of header.split(",")) {
    const [rawKey, ...rest] = part.trim().split("=");
    const key = rawKey?.trim();
    const val = rest.join("=").trim();
    if (key === "t") tValue = val;
    if (key === "v1") v1Value = val;
  }

  if (!tValue || !v1Value || !/^\d+$/.test(tValue) || !/^[0-9a-fA-F]+$/.test(v1Value)) {
    throw new AppError(401, "INVALID_SIGNATURE", "Malformed X-Signature header");
  }

  return {
    timestamp: Number(tValue),
    signature: v1Value.toLowerCase(),
  };
}

export function computeWebhookSignature(
  secret: string,
  timestamp: number,
  rawBody: Buffer,
): string {
  const mac = crypto.createHmac("sha256", secret);
  mac.update(`${timestamp}.`);
  mac.update(rawBody);
  return mac.digest("hex");
}

export function verifyWebhookSignature(options: {
  rawBody: Buffer;
  signatureHeader: string | undefined;
  secret: string;
  nowSeconds?: number;
  toleranceSeconds?: number;
}): { timestamp: number } {
  const {
    rawBody,
    signatureHeader,
    secret,
    nowSeconds = Math.floor(Date.now() / 1000),
    toleranceSeconds = DEFAULT_REPLAY_WINDOW_SECONDS,
  } = options;

  const { timestamp, signature } = parseSignatureHeader(signatureHeader);

  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    throw new AppError(
      401,
      "WEBHOOK_EXPIRED",
      "Webhook timestamp is outside the allowed replay window",
    );
  }

  const expectedHex = computeWebhookSignature(secret, timestamp, rawBody);
  const actualBuf = Buffer.from(signature, "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");

  // Guard length check so timingSafeEqual never throws RangeError
  if (actualBuf.length !== expectedBuf.length) {
    throw new AppError(401, "INVALID_SIGNATURE", "Webhook signature mismatch");
  }

  if (!crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    throw new AppError(401, "INVALID_SIGNATURE", "Webhook signature mismatch");
  }

  return { timestamp };
}
