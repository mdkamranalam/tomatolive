import { Router } from "express";
import { z } from "zod";
import { env } from "../../config/env.js";
import { signToken } from "../../core/auth.js";
import { AppError } from "../../core/errors.js";
import { withTx } from "../../db/pool.js";
import { redis } from "../../db/redis.js";

export const evalRouter = Router();

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500),
  restaurants: z.number().int().min(0).max(200),
  customers: z.number().int().min(0).max(500),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

evalRouter.post("/actors", async (req, res, next) => {
  try {
    if (!env.ENABLE_EVAL_HOOKS) {
      throw new AppError(404, "NOT_FOUND", "Eval hooks are disabled");
    }

    const input = evalActorsSchema.parse(req.body);

    const result = await withTx(async (client) => {
      const riders: Array<{ id: string; token: string; capacity: number }> = [];
      const restaurants: Array<{ id: string; token: string }> = [];
      const customers: Array<{ id: string; token: string }> = [];

      for (let i = 0; i < input.riders; i++) {
        const u = await client.query<{ id: string }>(
          `INSERT INTO users (role, name) VALUES ('rider', $1) RETURNING id`,
          [`Eval Rider ${i + 1}`],
        );
        const id = u.rows[0].id;
        await client.query(
          `INSERT INTO riders (user_id, capacity) VALUES ($1, $2)`,
          [id, input.rider_capacity],
        );
        riders.push({
          id,
          token: signToken({ id, role: "rider" }),
          capacity: input.rider_capacity,
        });
      }

      for (let i = 0; i < input.restaurants; i++) {
        const u = await client.query<{ id: string }>(
          `INSERT INTO users (role, name) VALUES ('restaurant', $1) RETURNING id`,
          [`Eval Restaurant ${i + 1}`],
        );
        const id = u.rows[0].id;
        await client.query(
          `INSERT INTO restaurants (user_id, name, lat, lng) VALUES ($1, $2, $3, $4)`,
          [id, `Eval Restaurant ${i + 1}`, input.near.lat, input.near.lng],
        );
        restaurants.push({ id, token: signToken({ id, role: "restaurant" }) });
      }

      for (let i = 0; i < input.customers; i++) {
        const u = await client.query<{ id: string }>(
          `INSERT INTO users (role, name) VALUES ('customer', $1) RETURNING id`,
          [`Eval Customer ${i + 1}`],
        );
        const id = u.rows[0].id;
        customers.push({ id, token: signToken({ id, role: "customer" }) });
      }

      return { riders, restaurants, customers };
    });

    // Seed initial rider positions in Redis GEO (note: lng FIRST, lat SECOND!)
    if (result.riders.length > 0) {
      const pipeline = redis.pipeline();
      for (const r of result.riders) {
        pipeline.geoadd("riders:geo", input.near.lng, input.near.lat, r.id);
        pipeline.set(`rider:alive:${r.id}`, "1", "EX", 60);
        pipeline.hset(
          `rider:pos:${r.id}`,
          "lat",
          input.near.lat,
          "lng",
          input.near.lng,
          "ts",
          Date.now(),
        );
      }
      await pipeline.exec();
    }

    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});
