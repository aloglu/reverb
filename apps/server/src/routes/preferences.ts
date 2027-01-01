import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { userPreferencesSchema } from '@reverb/shared/schemas';
import type { ReverbDb } from '../db/client.js';
import { users } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';

export function createPreferenceRoutes(db: ReverbDb, config: ServerConfig) {
  const app = new Hono();

  app.patch('/preferences', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const patch = await c.req.json().catch(() => null);
    if (!patch || typeof patch !== 'object') {
      return c.json({ error: 'Invalid preferences payload.' }, 400);
    }

    const merged = userPreferencesSchema.safeParse({
      ...session.user.preferences,
      ...patch,
    });
    if (!merged.success) {
      return c.json({ error: 'Invalid preference values.' }, 400);
    }

    await db
      .update(users)
      .set({ preferencesJson: JSON.stringify(merged.data) })
      .where(eq(users.id, session.user.id));

    return c.json({ preferences: merged.data });
  });

  return app;
}
