import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  JWT_SECRET: z.string().min(16, "JWT_SECRET must be at least 16 chars"),
  WEBHOOK_SECRET: z.string().min(1),
  ENABLE_EVAL_HOOKS: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  GEMINI_API_KEY: z.string().optional(),
  RATE_LIMIT_MAX_PER_MIN: z.coerce.number().int().positive().default(600),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error(
    "Invalid environment variables:",
    parsed.error.flatten().fieldErrors,
  );
  process.exit(1);
}

export const env = parsed.data;
