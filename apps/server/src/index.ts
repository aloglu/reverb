import { notificationRoutes, startNotifications } from './services/notifications.js';
import { mcp } from './mcp/http.js';
import type { MetadataLoader } from './mcp/metadata.js';
import { oauthRoutes, controls } from './mcp/oauth.js';
import { approvals } from './mcp/approvals.js';
import {createLibraryRoutes} from './routes/library.js';
import { LibraryError } from './services/library.js';
import { ZodError } from 'zod';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { compress } from 'hono/compress';
import { secureHeaders } from 'hono/secure-headers';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { loadConfig, type ServerConfig } from './env.js';
import { openDatabase, type DatabaseHandle } from './db/client.js';
import type { OpenImage } from './services/imageLinks.js';
import { users } from './db/schema.js';
import { renewSessions } from './auth/session.js';
import { scheduleCleanup } from './services/cleanup.js';
import { createAuthRoutes, createAdminRoutes } from './auth/routes.js';
import { createStackRoutes } from './routes/stacks.js';
import { createCardRoutes } from './routes/cards.js';
import { createStudyRoutes } from './routes/study.js';
import { createPreferenceRoutes } from './routes/preferences.js';
import { createStatsRoutes } from './routes/stats.js';
import { createPresetRoutes } from './routes/presets.js';
import { createHistoryRoutes } from './routes/history.js';
import { createTransferRoutes } from './routes/transfer.js';
import { createMediaRoutes } from './routes/media.js';
import { createVersionRoutes } from './routes/version.js';
import { createBackupRoutes } from './routes/backups.js';
import { createFeedRoutes, createLinkRoutes, openToOtherSites } from './routes/links.js';
import { createSpeechRoutes } from './routes/speech.js';
import { scheduleBackups } from './services/backupSchedule.js';
import { isRestoring, restoreGate } from './services/restoreMode.js';
import { DraftBoards } from './services/draftBoard.js';
import { RateLimiter } from './services/rateLimit.js';
import { clientIp } from './auth/clientIp.js';

const webDistDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');
const indexHtmlPath = path.join(webDistDir, 'index.html');

/** SHA-256 hashes of the inline scripts in index.html, so the CSP allows exactly those scripts. */
function inlineScriptHashes(html: string): string[] {
  return [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(
    (m) => `'sha256-${crypto.createHash('sha256').update(m[1], 'utf8').digest('base64')}'`,
  );
}

export function createApp(
  config: ServerConfig,
  dbHandle: DatabaseHandle,
  opts?: { signInLimit?: RateLimiter; speechLimit?: RateLimiter; feedLimit?: RateLimiter; loadMetadata?: MetadataLoader; openRouterUrl?: string; openImage?: OpenImage },
) {
  const app = new Hono();
  const indexHtml = fs.existsSync(indexHtmlPath) ? fs.readFileSync(indexHtmlPath, 'utf8') : null;

  // Text (pages, scripts, API answers) is compressed here: not every reverse proxy does it.
  app.use('*', compress());

  // Before the headers below, which would keep other websites from showing a shared image.
  app.use('/api/feed/*', openToOtherSites);
  // Settings returns secret addresses. Include errors from the checks below.
  app.use('/api/links/*', async (c, next) => {
    await next();
    c.res.headers.set('Cache-Control', 'no-store');
  });

  app.use(
    '*',
    secureHeaders({
      xFrameOptions: 'DENY',
      xContentTypeOptions: 'nosniff',
      referrerPolicy: 'same-origin',
    }),
  );

  // The browser runs only scripts from this server (plus the theme script in
  // index.html, allowed by its hash). Nothing is loaded from other servers.
  // A response that sets its own, stricter policy (uploaded images) keeps it.
  const appCsp = [
    "default-src 'self'",
    `script-src 'self'${indexHtml ? ' ' + inlineScriptHashes(indexHtml).join(' ') : ''}`,
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob: data:",
    "connect-src 'self'",
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
  app.use('*', async (c, next) => {
    await next();
    if (!c.res.headers.has('content-security-policy')) {
      c.res.headers.set('content-security-policy', appCsp);
    }
  });

  // While a restore swaps the data, other API requests wait outside (503).
  app.use('/api/*', restoreGate);
  app.use('/api/*', renewSessions(dbHandle.db, config));

  // Sign-in, setup and invite/recovery links work without a session, so limit
  // them by client address: 30 requests in 5 minutes is far more than a person needs.
  const signInLimit = opts?.signInLimit ?? new RateLimiter(30, 5 * 60 * 1000);
  app.use('/api/auth/*', async (c, next) => {
    const p = c.req.path;
    if (p.startsWith('/api/auth/setup/') || p.startsWith('/api/auth/login/') || p.startsWith('/api/auth/token/')) {
      const wait = signInLimit.hit(clientIp(c, config.trustProxyHops));
      if (wait > 0) {
        c.header('Retry-After', String(wait));
        return c.json({ error: `Too many sign-in attempts. Try again in ${Math.ceil(wait / 60)} min.` }, 429);
      }
    }
    return next();
  });

  app.onError((err, c) => {
    if (err instanceof LibraryError) return c.json({ error: err.message }, err.status);
    if (err instanceof ZodError) return c.json({ error: 'Check the supplied fields.' }, 400);
    if (c.req.path.startsWith('/oauth/') || c.req.path === '/mcp' || c.req.path.startsWith('/api/approvals')) {
      return c.json({ error: 'server_error' }, 500);
    }
    console.error('Unhandled server error:', err);
    return c.json({ error: 'Internal server error' }, 500);
  });

  // CSRF defense-in-depth: reject cross-origin state-changing API requests
  app.use('/api/*', async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      const origin = c.req.header('origin');
      if (origin && origin !== config.origin) {
        return c.json({ error: 'Cross-origin request rejected.' }, 403);
      }
    }
    return next();
  });

  // Enforce request body limits before buffering in memory
  app.use('/api/media/*', bodyLimit({ maxSize: 6 * 1024 * 1024, onError: (c) => c.json({ error: 'Image must be smaller than 5 MB.' }, 413) }));
  app.use('/api/transfer/*', bodyLimit({ maxSize: 6 * 1024 * 1024, onError: (c) => c.json({ error: 'Import file is too large.' }, 413) }));
  app.use('/api/*', async (c, next) => {
    // Media and transfer have their own, larger limits (above). A backup upload
    // streams to disk and has its own limit (routes/backups.ts).
    if (c.req.path.startsWith('/api/media') || c.req.path.startsWith('/api/transfer') || c.req.path === '/api/backups/inspect') {
      return next();
    }
    const maxSize = c.req.path === '/api/library/drafts/copy' ? 16 * 1024 * 1024 : 1024 * 1024;
    return bodyLimit({ maxSize, onError: (ctx) => ctx.json({ error: 'Request body too large.' }, 413) })(c, next);
  });

  app.get('/api/health', (c) => {
    // A restore closes the database for a moment, on purpose. The server is
    // healthy: a health check must not report an error, or restart it.
    if (isRestoring()) return c.json({ status: 'restoring', db: 'restoring' });
    try {
      const row = dbHandle.sqlite.prepare('SELECT 1 as ok').get() as { ok: number } | undefined;
      if (row?.ok !== 1) return c.json({ status: 'error', db: 'error' }, 503);
      return c.json({
        status: 'ok',
        db: 'ok',
      });
    } catch {
      return c.json({ status: 'error', db: 'error' }, 503);
    }
  });

  const boards = new DraftBoards(dbHandle.db, config, dbHandle.transaction);
  const services = { handle: dbHandle, boards, config, openImage: opts?.openImage };
  for (const path of ['/oauth/*', '/.well-known/*', '/mcp']) app.use(path, restoreGate);
  app.all('/mcp', mcp(services));
  app.route('/', oauthRoutes(dbHandle, config, opts?.loadMetadata));
  app.route('/api/connections', controls(dbHandle, config));
  app.route('/api/approvals', approvals(services));
  app.route('/api/history', createHistoryRoutes(dbHandle.db, config));
  app.route('/api/library', createLibraryRoutes(dbHandle.db, config, dbHandle.transaction, boards));
  app.route('/api/auth', createAuthRoutes(dbHandle.db, config, dbHandle.transaction));
  app.route('/api/admin', createAdminRoutes(dbHandle.db, config));
  app.route('/api/stacks', createStackRoutes(dbHandle.db, config, dbHandle.transaction));
  app.route('/api/cards', createCardRoutes(dbHandle.db, config, dbHandle.transaction));
  app.route('/api/study', createStudyRoutes(dbHandle.db, config, dbHandle.transaction));
  app.route('/api/notifications', notificationRoutes(dbHandle, config));
  app.route('/api/me', createPreferenceRoutes(dbHandle.db, config));
  app.route('/api/stats', createStatsRoutes(dbHandle.db, config, dbHandle.transaction));
  app.route('/api/presets', createPresetRoutes(dbHandle.db, config, dbHandle.transaction));
  app.route('/api/transfer', createTransferRoutes(dbHandle.db, config, dbHandle.transaction));
  app.route('/api/media', createMediaRoutes(dbHandle.db, config));
  app.route('/api/version', createVersionRoutes(dbHandle.db, config));
  app.route('/api/backups', createBackupRoutes(dbHandle, config, async () => true));
  app.route('/api/links', createLinkRoutes(dbHandle, config));
  app.route('/api/feed', createFeedRoutes(dbHandle.db, config, opts?.feedLimit));
  app.route('/api/speech', createSpeechRoutes(dbHandle.db, config, { openRouterUrl: opts?.openRouterUrl, speechLimit: opts?.speechLimit }));

  // Unmatched API paths return JSON 404 rather than SPA HTML
  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404));

  // Serve built frontend bundle in production (single-port architecture)
  if (indexHtml) {
    const cachedIndexHtml = indexHtml;
    app.use('/*', async (c, next) => {
      await next();
      if (!c.res.ok || c.res.headers.has('cache-control')) return;
      // Files in /assets/ have a hash of their content in the name: a new
      // version has a new name, so the browser can keep them. The page and the
      // service worker must always be the newest.
      const file = c.req.path;
      const keep =
        c.req.query('authorize') || c.req.query('approval')
          ? 'no-store'
          : file.startsWith('/assets/')
            ? 'public, max-age=31536000, immutable'
            : /\.(png|svg)$/.test(file)
              ? 'public, max-age=86400'
              : 'no-cache';
      c.res.headers.set('Cache-Control', keep);
    });
    app.use('/*', serveStatic({ root: path.relative(process.cwd(), webDistDir) }));
    // A missing script or style is an error. The app page in its place would be cached as a script.
    app.get('/assets/*', (c) => c.text('Not found', 404));
    app.get('*', (c) => c.html(cachedIndexHtml));
  }

  return app;
}

/** A connection with no data in either direction for this long closes. */
export const IDLE_LIMIT_MS = 2 * 60 * 1000;

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) startServer();
export function startServer(loadMetadata?: MetadataLoader, opts?: { openRouterUrl?: string; openImage?: OpenImage }) {
  const config = loadConfig();
  const dbHandle = openDatabase(config.dbPath);
  const app = createApp(config, dbHandle, { loadMetadata, openRouterUrl: opts?.openRouterUrl, openImage: opts?.openImage });
  const stopNotifications = startNotifications(dbHandle, config);
  const stopCleanup = scheduleCleanup(dbHandle, config);
  const stopBackups = scheduleBackups(dbHandle, config);

  const server = serve(
    {
      fetch: app.fetch,
      port: config.port,
      hostname: '0.0.0.0',
      // No time limit for a whole request: a large backup upload can take longer
      // than Node's default of 5 minutes. The headers keep a 60 s limit (set here:
      // Node's default for it would follow requestTimeout down to 0, no limit).
      serverOptions: { requestTimeout: 0, headersTimeout: 60_000 },
    },
    (info) => {
      console.log(`reverb listening on http://0.0.0.0:${info.port} (APP_URL=${config.origin})`);
      // An empty instance: the code proves that the person who sets it up runs this server.
      void dbHandle.db.select({ id: users.id }).from(users).limit(1).then((found) => {
        if (found.length === 0) console.log(`\nFirst-run setup: open ${config.origin} and enter this setup code: ${config.setupCode}\n`);
      });
    },
  );
  // A connection that sends and gets nothing for 2 minutes closes: a phone
  // that lost its signal, or an upload that stopped. (A whole request has no
  // time limit, so a large upload that still sends data can go on.)
  server.setTimeout(IDLE_LIMIT_MS);

  const shutdown = () => {
    stopNotifications();
    stopCleanup();
    stopBackups();
    const forceTimer = setTimeout(() => {
      dbHandle.close();
      process.exit(0);
    }, 5000);
    forceTimer.unref();
    if ('closeIdleConnections' in server && typeof server.closeIdleConnections === 'function') {
      server.closeIdleConnections();
    }
    server.close(() => {
      clearTimeout(forceTimer);
      dbHandle.close();
      process.exit(0);
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
