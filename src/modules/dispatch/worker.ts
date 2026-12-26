import { env } from "../../config/env.js";
import { createRedisClient } from "../../db/redis.js";
import {
  dispatchOrder,
  expireAndRequeueOffers,
  sweepUnassignedReadyOrders,
} from "./dispatch.service.js";

export function startDispatchWorker(): { stop: () => Promise<void> } {
  const queueClients = Array.from(
    { length: env.DISPATCH_WORKER_CONCURRENCY },
    () => createRedisClient(),
  );
  let stopped = false;
  let reaping = false;
  let sweeping = false;

  for (const client of queueClients) {
    client.on("error", (err: Error) => {
      if (!stopped) {
        console.error("Dispatch queue Redis error:", err.message || err);
      }
    });
  }

  // Parallel BRPOP loops — completely outside HTTP request lifecycle
  const loopPromises = queueClients.map((queueClient) =>
    (async () => {
      while (!stopped) {
        try {
          const result = await queueClient.brpop(
            "dispatch:queue",
            env.DISPATCH_BRPOP_TIMEOUT_SEC,
          );
          if (!result) continue;
          const orderId = result[1];
          await dispatchOrder(orderId);
        } catch (err) {
          if (!stopped) {
            console.error("Dispatch worker error:", err);
            await new Promise((r) => setTimeout(r, 500));
          }
        }
      }
    })(),
  );

  // 30s offer timeout reaper
  const reaperTimer = setInterval(async () => {
    if (stopped || reaping) return;
    reaping = true;
    try {
      await expireAndRequeueOffers();
    } catch (err) {
      console.error("Offer reaper error:", err);
    } finally {
      reaping = false;
    }
  }, env.DISPATCH_REAPER_MS);
  reaperTimer.unref();

  // Safety sweep for unassigned READY orders waiting for a rider to come online
  const sweepTimer = setInterval(async () => {
    if (stopped || sweeping) return;
    sweeping = true;
    try {
      await sweepUnassignedReadyOrders();
    } catch (err) {
      console.error("Dispatch sweep error:", err);
    } finally {
      sweeping = false;
    }
  }, env.DISPATCH_SWEEP_MS);
  sweepTimer.unref();

  return {
    async stop() {
      stopped = true;
      clearInterval(reaperTimer);
      clearInterval(sweepTimer);
      for (const client of queueClients) {
        try {
          client.disconnect();
        } catch {
          // ignore
        }
      }
      await Promise.allSettled(loopPromises);
    },
  };
}
