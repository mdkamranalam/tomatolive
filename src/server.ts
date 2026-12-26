import { createApp } from './app.js';
import { env } from './config/env.js';
import { pool } from './db/pool.js';
import { redis } from './db/redis.js';

const app = createApp();

const server = app.listen(env.PORT, () => {
  console.log(`Tomato Live listening on http://localhost:${env.PORT}`);
  console.log(`OpenAPI docs: http://localhost:${env.PORT}/docs`);
});

// Graceful shutdown — closes HTTP, Redis, and Postgres cleanly
async function shutdown() {
  console.log('Shutting down...');
  server.close(async () => {
    await redis.quit();
    await pool.end();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);