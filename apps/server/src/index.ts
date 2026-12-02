import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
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
import { createMediaRoutes } from './routes/media.js';
import { createVersionRoutes } from './routes/version.js';
import type { DraftGeneratorFn } from './services/ai.js';

export function createApp(
  config: ServerConfig,
  dbHandle: DatabaseHandle,
  opts?: { aiGenerator?: DraftGeneratorFn },
) {
  const app = new Hono();

  app.use(
    '*',
    secureHeaders({
      xFrameOptions: 'DENY',
      xContentTypeOptions: 'nosniff',
      referrerPolicy: 'same-origin',
    }),
  );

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
  app.route('/api/media', createMediaRoutes(dbHandle.db, config));
  app.route('/api/version', createVersionRoutes(dbHandle.db, config));

  // Unmatched API paths return JSON 404 rather than SPA HTML
  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404));

  // Serve built frontend bundle in production (single-port architecture)
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const webDistDir = path.resolve(__dirname, '../../web/dist');
  const indexHtmlPath = path.join(webDistDir, 'index.html');
  if (fs.existsSync(indexHtmlPath)) {
    const cachedIndexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
    app.use('/*', serveStatic({ root: path.relative(process.cwd(), webDistDir) }));
    app.get('*', (c) => c.html(cachedIndexHtml));
  }

  return app;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const config = loadConfig();
  const dbHandle = openDatabase(config.dbPath);
  const app = createApp(config, dbHandle);

  const server = serve({ fetch: app.fetch, port: config.port, hostname: '0.0.0.0' }, (info) => {
    console.log(`reverb listening on http://0.0.0.0:${info.port} (APP_URL=${config.origin})`);
  });

  const shutdown = () => {
    server.close(() => {
      dbHandle.close();
      process.exit(0);
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
