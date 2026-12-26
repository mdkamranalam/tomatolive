import { createApp } from './app.js';
import { env } from './config/env.js';
import { pool } from './db/pool.js';
import { redis } from './db/redis.js';
import { startDispatchWorker } from './modules/dispatch/worker.js';
import { orderEventHub } from './modules/tracking/pubsub.js';

const app = createApp();
const dispatchWorker = startDispatchWorker();

const server = app.listen(env.PORT, () => {
  console.log(`Tomato Live listening on http://localhost:${env.PORT}`);
  console.log(`OpenAPI docs: http://localhost:${env.PORT}/docs`);
});

server.on('error', (err) => {
  console.error('HTTP server error:', err);
  process.exit(1);
});

// Graceful shutdown — closes keep-alive sockets so restarts never hang
let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down...`);

  const forceExit = setTimeout(() => {
    console.error('Forced exit after timeout');
    process.exit(0);
  }, 2000);
  forceExit.unref();

  server.closeAllConnections?.();
  server.close(async () => {
    try {
      await dispatchWorker.stop();
      await Promise.allSettled([orderEventHub.close(), redis.quit(), pool.end()]);
    } finally {
      clearTimeout(forceExit);
      process.exit(0);
    }
  });
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
