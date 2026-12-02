import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import type { ReverbDb } from '../db/client.js';
import { media } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';

const MAX_MEDIA_BYTES = 5 * 1024 * 1024; // 5 MB

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

function getMediaDir(config: ServerConfig): string {
  return path.join(config.dataDir, 'media');
}

export function createMediaRoutes(db: ReverbDb, config: ServerConfig) {
  const app = new Hono();

  app.post('/', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const body = await c.req.parseBody().catch(() => null);
    const file = body?.file;
    if (!(file instanceof File)) {
      return c.json({ error: 'Attach an image file.' }, 400);
    }

    const ext = MIME_TO_EXT[file.type];
    if (!ext) {
      return c.json({ error: 'Only PNG, JPEG, WebP, or GIF images are supported.' }, 400);
    }

    if (file.size <= 0 || file.size > MAX_MEDIA_BYTES) {
      return c.json({ error: 'Image must be smaller than 5 MB.' }, 400);
    }

    const buf = Buffer.from(await file.arrayBuffer());
    const id = `med_${crypto.randomUUID()}`;
    const dir = getMediaDir(config);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.${ext}`), buf);

    await db.insert(media).values({
      id,
      userId: session.user.id,
      mimeType: file.type,
      ext,
      sizeBytes: buf.byteLength,
      createdAt: Date.now(),
    });

    return c.json(
      {
        id,
        url: `/api/media/${id}`,
        mimeType: file.type,
        sizeBytes: buf.byteLength,
      },
      201,
    );
  });

  app.get('/:id', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const id = c.req.param('id');
    const found = await db
      .select()
      .from(media)
      .where(and(eq(media.id, id), eq(media.userId, session.user.id)))
      .limit(1);
    if (found.length === 0) return c.json({ error: 'Image not found.' }, 404);

    const row = found[0];
    const filePath = path.join(getMediaDir(config), `${row.id}.${row.ext}`);
    if (!fs.existsSync(filePath)) return c.json({ error: 'Image file missing.' }, 404);

    const data = fs.readFileSync(filePath);
    return new Response(data, {
      status: 200,
      headers: {
        'Content-Type': row.mimeType,
        'Cache-Control': 'private, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  app.delete('/:id', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const id = c.req.param('id');
    const found = await db
      .select()
      .from(media)
      .where(and(eq(media.id, id), eq(media.userId, session.user.id)))
      .limit(1);
    if (found.length === 0) return c.json({ error: 'Image not found.' }, 404);

    const row = found[0];
    const filePath = path.join(getMediaDir(config), `${row.id}.${row.ext}`);
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Ignore already-deleted file
    }

    await db.delete(media).where(eq(media.id, row.id));
    return c.json({ ok: true });
  });

  return app;
}
