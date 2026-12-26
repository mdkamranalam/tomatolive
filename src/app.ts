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

export function createApp() {
  const app = express();

  app.use(cors());

  // IMPORTANT: In Phase 3, register POST /api/payments/webhook with express.raw()
  // RIGHT HERE — before app.use(express.json()) — so HMAC verifies raw bytes!

  app.use(express.json());

  // OpenAPI docs at /docs
  const openApiPath = path.resolve(process.cwd(), 'docs/openapi.yaml');
  const openApiDoc = YAML.parse(fs.readFileSync(openApiPath, 'utf8'));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiDoc));

  // Health check verifies both Postgres and Redis
  app.get('/health', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      await redis.ping();
      res.json({ status: 'ok', postgres: 'up', redis: 'up' });
    } catch (err) {
      console.error('Health check failed:', err);
      res.status(503).json({ status: 'degraded' });
    }
  });

  app.use('/api/eval', evalRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}