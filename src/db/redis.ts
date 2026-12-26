import { Redis } from "ioredis";
import { env } from "../config/env.js";

export const redis = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: 3,
});

export function createRedisClient(): Redis {
  return new Redis(env.REDIS_URL);
}

redis.on("error", (err: Error) => {
  console.error("Redis error:", err.message || err);
});
