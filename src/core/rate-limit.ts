import type { NextFunction, Request, Response } from "express";
import { redis } from "../db/redis.js";
import { AppError } from "./errors.js";

/**
 * Redis fixed-window rate limiter (Bonus feature).
 * Fails open if Redis is momentarily unavailable so legitimate traffic isn't blocked.
 */
export function rateLimit(options: {
  keyPrefix: string;
  maxRequests: number;
  windowSeconds?: number;
}) {
  const { keyPrefix, maxRequests, windowSeconds = 60 } = options;

  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const identifier = req.user?.id ?? req.ip ?? "anonymous";
      const bucket = Math.floor(Date.now() / 1000 / windowSeconds);
      const key = `rl:${keyPrefix}:${identifier}:${bucket}`;

      const count = await redis.incr(key);
      if (count === 1) {
        await redis.expire(key, windowSeconds + 5);
      }

      const remaining = Math.max(0, maxRequests - count);
      res.setHeader("X-RateLimit-Limit", String(maxRequests));
      res.setHeader("X-RateLimit-Remaining", String(remaining));

      if (count > maxRequests) {
        const retryAfter = windowSeconds - (Math.floor(Date.now() / 1000) % windowSeconds);
        res.setHeader("Retry-After", String(retryAfter));
        return next(
          new AppError(
            429,
            "RATE_LIMITED",
            `Too many requests. Try again in ${retryAfter}s.`,
            { retry_after_seconds: retryAfter },
          ),
        );
      }

      next();
    } catch {
      // Fail open on transient Redis issues
      next();
    }
  };
}
