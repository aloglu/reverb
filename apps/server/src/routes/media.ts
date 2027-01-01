import { LibraryError } from '../services/library.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { and, eq, inArray, isNotNull, notExists, or, sql } from 'drizzle-orm';
import type { ReverbDb } from '../db/client.js';
import { aiDrafts, cards, media, retainedMedia } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';

export const MAX_MEDIA_BYTES = 5 * 1024 * 1024; // 5 MB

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
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(row.id) || !Object.hasOwn(MEDIA_TYPES, row.ext)) return null;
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

/** The image file of a media row, or null if there is none. An image never changes: its browser can keep it. */
export function imageResponse(config: ServerConfig, row: typeof media.$inferSelect, feed?: Request): Response | null {
  const name = mediaFileName(row);
  if (!name || !mediaRowOk(row)) return null;
  const file = path.join(getMediaDir(config), name);
  if (!fs.existsSync(file)) return null;
  const headers = new Headers({ 'Cache-Control': 'private, max-age=31536000, immutable' });
  if (feed) {
    // Each image has its own immutable ID. The link still needs to grant access on every use.
    const tag = '"' + row.id + '"';
    headers.set('Cache-Control', 'private, no-cache');
    headers.set('ETag', tag);
    if (feed.headers.get('if-none-match')?.split(',').some((t) => t.trim().replace(/^W\//, '') === tag))
      return new Response(null, { status: 304, headers });
  }
  headers.set('Content-Type', row.mimeType);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
  return new Response(fs.readFileSync(file), { headers });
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

    const image = imageResponse(config, found[0]);
    if (!image) return c.json({ error: 'Image not found.' }, 404);
    image.headers.set('Vary', 'Cookie');
    return image;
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
    // Test references in the DELETE itself so a new attachment cannot slip between checks.
    const removed = await db.delete(media).where(and(
      eq(media.id, id),
      eq(media.userId, session.user.id),
      notExists(db.select().from(retainedMedia).where(eq(retainedMedia.mediaId, id))),
      notExists(db.select({ x: sql`1` }).from(cards).where(eq(cards.frontImageId, id))),
      notExists(db.select({ x: sql`1` }).from(cards).where(eq(cards.backImageId, id))),
      notExists(db.select().from(aiDrafts).where(or(eq(aiDrafts.frontImageId, id), eq(aiDrafts.backImageId, id)))),
    )).returning({ id: media.id });
    if (!removed.length) return c.json({ error: 'This image is still in use.' }, 409);

    const name = mediaFileName(row);
    try {
      if (name) fs.unlinkSync(path.join(getMediaDir(config), name));
    } catch {
      // Ignore already-deleted file
    }

    return c.json({ ok: true });
  });

  return app;
}

export function imageRow(userId: string, buf: Buffer) {
  if (!buf.length || buf.length > MAX_MEDIA_BYTES) throw new LibraryError('Image must be smaller than 5 MB.');
  const detected = detectImageFormat(buf);
  if (!detected) {
    throw new LibraryError('Only valid PNG, JPEG, WebP, or GIF images are supported.');
  }

  return { id: 'med_' + crypto.randomUUID(), userId, ...detected, sizeBytes: buf.byteLength, createdAt: Date.now() };
}

export async function storeImage(db: ReverbDb, config: ServerConfig, userId: string, buf: Buffer) {
  const row = imageRow(userId, buf);
  const dir = getMediaDir(config);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, mediaFileName(row)!), buf);
  await db.insert(media).values(row);
  return { id: row.id, detected: { mimeType: row.mimeType, ext: row.ext } };
}
