import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { loadConfig, type ServerConfig } from './env.js';
import { openDatabase, type DatabaseHandle } from './db/client.js';
import { createAuthRoutes, createAdminRoutes } from './auth/routes.js';
import { createStackRoutes } from './routes/stacks.js';
import { createCardRoutes } from './routes/cards.js';
import { createStudyRoutes } from './routes/study.js';
import { createPreferenceRoutes } from './routes/preferences.js';
import { createStatsRoutes } from './routes/stats.js';
import { createTransferRoutes } from './routes/transfer.js';
import { createAiRoutes } from './routes/ai.js';
import type { DraftGeneratorFn } from './services/ai.js';

export function createApp(
  config: ServerConfig,
  dbHandle: DatabaseHandle,
  opts?: { aiGenerator?: DraftGeneratorFn },
) {
  const app = new Hono();

  app.get('/api/health', (c) => {
    const row = dbHandle.sqlite.prepare('SELECT 1 as ok').get() as { ok: number } | undefined;
    return c.json({
      status: 'ok',
      db: row?.ok === 1 ? 'ok' : 'error',
      rpId: config.rpId,
      origin: config.origin,
    });
  });

  app.route('/api/auth', createAuthRoutes(dbHandle.db, config));
  app.route('/api/admin', createAdminRoutes(dbHandle.db, config));
  app.route('/api/stacks', createStackRoutes(dbHandle.db, config));
  app.route('/api/cards', createCardRoutes(dbHandle.db, config));
  app.route('/api/study', createStudyRoutes(dbHandle.db, config));
  app.route('/api/me', createPreferenceRoutes(dbHandle.db, config));
  app.route('/api/stats', createStatsRoutes(dbHandle.db, config));
  app.route('/api/transfer', createTransferRoutes(dbHandle.db, config));
  app.route('/api/ai', createAiRoutes(dbHandle.db, config, opts?.aiGenerator));

  // Serve built frontend bundle in production (single-port architecture)
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const webDistDir = path.resolve(__dirname, '../../web/dist');
  if (fs.existsSync(webDistDir)) {
    app.use('/*', serveStatic({ root: path.relative(process.cwd(), webDistDir) }));
    app.get('*', (c) => {
      const indexHtml = fs.readFileSync(path.join(webDistDir, 'index.html'), 'utf8');
      return c.html(indexHtml);
    });
  }

  return app;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const config = loadConfig();
  const dbHandle = openDatabase(config.dbPath);
  const app = createApp(config, dbHandle);

  serve({ fetch: app.fetch, port: config.port }, (info) => {
    console.log(`reverb listening on http://localhost:${info.port} (APP_URL=${config.origin})`);
  });
}
