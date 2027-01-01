import { Hono } from 'hono';
import type { ReverbDb } from '../db/client.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';
import { loadHistory } from '../services/history.js';

/** What changed in the last 30 days. Undo is in /api/approvals, with the other answers to changes. */
export function createHistoryRoutes(db: ReverbDb, config: ServerConfig) {
  const app = new Hono();
  app.get('/', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    c.header('Cache-Control', 'no-store');
    return c.json({ activity: await loadHistory(db, session.user.id) });
  });
  return app;
}
