import { createRedisClient } from "../../db/redis.js";

type Listener = (message: string) => void;

/**
 * Shared Redis Pub/Sub fan-out hub.
 * Uses ONE dedicated Redis subscriber connection regardless of how many
 * SSE clients are connected (critical for free-tier Redis connection limits).
 */
class OrderEventHub {
  private sub = createRedisClient();
  private channels = new Map<string, Set<Listener>>();

  constructor() {
    this.sub.on("error", (err: Error) => {
      console.error("Tracking subscriber Redis error:", err.message || err);
    });

    this.sub.on("message", (channel: string, message: string) => {
      const listeners = this.channels.get(channel);
      if (!listeners) return;
      for (const listener of listeners) {
        try {
          listener(message);
        } catch (err) {
          console.error("SSE listener error:", err);
        }
      }
    });
  }

  subscribe(orderId: string, listener: Listener): () => void {
    const channel = `order:${orderId}:events`;
    let listeners = this.channels.get(channel);
    const isFirst = !listeners;
    if (!listeners) {
      listeners = new Set();
      this.channels.set(channel, listeners);
    }
    listeners.add(listener);

    if (isFirst) {
      this.sub.subscribe(channel).catch((err) => {
        console.error(`Failed to subscribe to ${channel}:`, err);
      });
    }

    return () => {
      const current = this.channels.get(channel);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.channels.delete(channel);
        this.sub.unsubscribe(channel).catch(() => {});
      }
    };
  }

  async close(): Promise<void> {
    this.channels.clear();
    try {
      await this.sub.quit();
    } catch {
      this.sub.disconnect();
    }
  }
}

export const orderEventHub = new OrderEventHub();
