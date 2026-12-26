import fs from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import swaggerUi from 'swagger-ui-express';
import YAML from 'yaml';
import { errorHandler, notFoundHandler } from './core/errors.js';
import { pool } from './db/pool.js';
import { redis } from './db/redis.js';
import { evalRouter } from './modules/eval/eval.routes.js';
import { ordersRouter } from './modules/orders/orders.routes.js';
import { paymentsRouter } from './modules/payments/payments.routes.js';
import { ridersRouter } from './modules/riders/riders.routes.js';
import { supportRouter } from './modules/support/support.routes.js';
import { trackingRouter } from './modules/tracking/tracking.routes.js';

export function createApp() {
  const app = express();

  app.use(cors());

  // Register payment webhook with express.raw() BEFORE express.json()
  // so HMAC-SHA256 verifies the exact raw request bytes.
  app.use('/api/payments', express.raw({ type: 'application/json' }), paymentsRouter);

  app.use(express.json());

  // OpenAPI docs at /docs
  const openApiPath = path.resolve(process.cwd(), 'docs/openapi.yaml');
  const openApiDoc = YAML.parse(fs.readFileSync(openApiPath, 'utf8'));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiDoc));

  // Health check verifies both Postgres and Redis (with bounded timeouts)
  app.get('/health', async (_req, res) => {
    const withTimeout = <T,>(promise: Promise<T>, label: string, ms = 2500): Promise<T> =>
      Promise.race([
        promise,
        new Promise<T>((_, reject) =>
          setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms),
        ),
      ]);

    const checks: { postgres: string; redis: string } = {
      postgres: 'down',
      redis: 'down',
    };

    try {
      await withTimeout(pool.query('SELECT 1'), 'postgres');
      checks.postgres = 'up';
    } catch (err) {
      console.error('Health check postgres failed:', err);
    }

    try {
      await withTimeout(redis.ping(), 'redis');
      checks.redis = 'up';
    } catch (err) {
      console.error('Health check redis failed:', err);
    }

    const healthy = checks.postgres === 'up' && checks.redis === 'up';
    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      ...checks,
    });
  });

  app.use('/api/eval', evalRouter);
  app.use('/api/orders', trackingRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/riders', ridersRouter);
  app.use('/api/support', supportRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}