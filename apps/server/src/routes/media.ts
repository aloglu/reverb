import { LibraryError } from '../services/library.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { and, eq, inArray, isNotNull, or } from 'drizzle-orm';
import type { ReverbDb } from '../db/client.js';
import { aiDrafts, cards, media, retainedMedia } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';

const MAX_MEDIA_BYTES = 5 * 1024 * 1024; // 5 MB

export function getMediaDir(config: ServerConfig): string {
  return path.join(config.dataDir, 'media');
}

/** The image types reverb keeps, as detectImageFormat finds them. */
const MEDIA_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

/**
 * The file name of an image in the media folder, or null if the database row
 * is not one that reverb made. Rows from a restored backup are not trusted:
 * a name with "/" or ".." would point outside the media folder.
 */
export function mediaFileName(row: { id: string; ext: string }): string | null {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(row.id) || !(row.ext in MEDIA_TYPES)) return null;
  return `${row.id}.${row.ext}`;
}

/** True if a file name in the media folder is an image as reverb names it. */
export function isMediaFile(name: string): boolean {
  const dot = name.lastIndexOf('.');
  return dot > 0 && mediaFileName({ id: name.slice(0, dot), ext: name.slice(dot + 1) }) === name;
}

/** True if a media row from a database is one that reverb made (name and type). */
export function mediaRowOk(row: { id: string; ext: string; mime_type?: string; mimeType?: string }): boolean {
  const mime = row.mime_type ?? row.mimeType;
  return mediaFileName(row) !== null && mime === MEDIA_TYPES[row.ext];
}

/**
 * Detect actual image format from file magic bytes (never trust client MIME headers).
 */
export function detectImageFormat(buf: Buffer): { mimeType: string; ext: string } | null {
  if (buf.byteLength < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { mimeType: 'image/png', ext: 'png' };
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }

  // GIF87a or GIF89a
  if (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return { mimeType: 'image/gif', ext: 'gif' };
  }

  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }

  return null;
}

/**
 * Delete media rows and files on disk that no card and no draft uses.
 */
export async function cleanupOrphanedMedia(
  db: ReverbDb,
  config: ServerConfig,
  userId: string,
  candidateIds: (string | null | undefined)[],
): Promise<void> {
  const uniqueIds = [...new Set(candidateIds.filter((id): id is string => Boolean(id)))];
  if (uniqueIds.length === 0) return;

  // One read of the user's cards with images, not one for each image.
  const usedRows = await db
    .select({ front: cards.frontImageId, back: cards.backImageId })
    .from(cards)
    .where(and(eq(cards.userId, userId), or(isNotNull(cards.frontImageId), isNotNull(cards.backImageId))));
  const draftRows = await db
    .select({ front: aiDrafts.frontImageId, back: aiDrafts.backImageId })
    .from(aiDrafts)
    .where(eq(aiDrafts.userId, userId));
  const used = new Set([...usedRows, ...draftRows].flatMap((r) => [r.front, r.back]));

  for (const mediaId of uniqueIds) {
    if (used.has(mediaId)) continue;
    if ((await db.select().from(retainedMedia).where(eq(retainedMedia.mediaId, mediaId)).limit(1)).length) continue;

    const rows = await db
      .select()
      .from(media)
      .where(and(eq(media.id, mediaId), eq(media.userId, userId)))
      .limit(1);
    if (rows.length === 0) continue;

    const row = rows[0];
    const name = mediaFileName(row);
    try {
      if (name) fs.unlinkSync(path.join(getMediaDir(config), name));
    } catch {
      // Ignore already-removed file
    }
    await db.delete(media).where(eq(media.id, row.id));
  }
}

export async function collectCardMediaIds(
  db: ReverbDb,
  userId: string,
  cardIds: string[],
): Promise<string[]> {
  if (cardIds.length === 0) return [];
  const rows = await db
    .select({ frontImageId: cards.frontImageId, backImageId: cards.backImageId })
    .from(cards)
    .where(and(eq(cards.userId, userId), inArray(cards.id, cardIds)));
  const ids: string[] = [];
  for (const r of rows) {
    if (r.frontImageId) ids.push(r.frontImageId);
    if (r.backImageId) ids.push(r.backImageId);
  }
  return ids;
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

    if (file.size <= 0 || file.size > MAX_MEDIA_BYTES) {
      return c.json({ error: 'Image must be smaller than 5 MB.' }, 400);
    }

    const buf = Buffer.from(await file.arrayBuffer());
    const { id, detected } = await storeImage(db, config, session.user.id, buf);
    return c.json(
      {
        id,
        url: `/api/media/${id}`,
        mimeType: detected.mimeType,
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
    const name = mediaFileName(row);
    if (!name || !mediaRowOk(row)) return c.json({ error: 'Image not found.' }, 404);
    const filePath = path.join(getMediaDir(config), name);
    if (!fs.existsSync(filePath)) return c.json({ error: 'Image file missing.' }, 404);

    const data = fs.readFileSync(filePath);
    return new Response(data, {
      status: 200,
      headers: {
        'Content-Type': row.mimeType,
        'Cache-Control': 'private, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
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
    if ((await db.select().from(retainedMedia).where(eq(retainedMedia.mediaId, id)).limit(1)).length)
      return c.json({ error: 'This image is still needed for recovery.' }, 409);
    // Clear any references to this image, so no card and no draft keeps a dangling ID
    await db
      .update(cards)
      .set({ frontImageId: null })
      .where(and(eq(cards.userId, session.user.id), eq(cards.frontImageId, row.id)));
    await db
      .update(cards)
      .set({ backImageId: null })
      .where(and(eq(cards.userId, session.user.id), eq(cards.backImageId, row.id)));
    await db
      .update(aiDrafts)
      .set({ frontImageId: null })
      .where(and(eq(aiDrafts.userId, session.user.id), eq(aiDrafts.frontImageId, row.id)));
    await db
      .update(aiDrafts)
      .set({ backImageId: null })
      .where(and(eq(aiDrafts.userId, session.user.id), eq(aiDrafts.backImageId, row.id)));

    const name = mediaFileName(row);
    try {
      if (name) fs.unlinkSync(path.join(getMediaDir(config), name));
    } catch {
      // Ignore already-deleted file
    }

    await db.delete(media).where(eq(media.id, row.id));
    return c.json({ ok: true });
  });

  return app;
}

export async function storeImage(db: ReverbDb, config: ServerConfig, userId: string, buf: Buffer) {
  if (!buf.length || buf.length > MAX_MEDIA_BYTES) throw new LibraryError('Image must be smaller than 5 MB.');
  const detected = detectImageFormat(buf);
  if (!detected) {
    throw new LibraryError('Only valid PNG, JPEG, WebP, or GIF images are supported.');
  }

  const id = `med_${crypto.randomUUID()}`;
  const dir = getMediaDir(config);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.${detected.ext}`), buf);

  await db.insert(media).values({
    id,
    userId: userId,
    mimeType: detected.mimeType,
    ext: detected.ext,
    sizeBytes: buf.byteLength,
    createdAt: Date.now(),
  });

  return { id, detected };
}
