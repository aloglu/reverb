import {retainedMedia,trash,receipts,mcpRecords} from '../db/schema.js';
import {removeEvent} from './library.js';
import {forgetText} from './history.js';
import {isRestoring} from './restoreMode.js';
import fs from 'node:fs';
import path from 'node:path';
import { and, eq, lt, notExists, or, sql } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/client.js';
import { aiDrafts, authTokens, cards, media, sessions } from '../db/schema.js';
import { mediaFileName } from '../routes/media.js';
import type { ServerConfig } from '../env.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** An upload must be this old before cleanup removes it, so a card that is still being written keeps its image. */
const MEDIA_GRACE_MS = DAY_MS;
/** Used or expired links stay this long, then cleanup removes them. */
const TOKEN_KEEP_MS = 30 * DAY_MS;
export const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface CleanupResult {
  sessions: number;
  tokens: number;
  media: number;
  files: number;
}

/**
 * Remove data that nothing uses any more:
 * - expired sessions;
 * - invite and recovery links that expired or were used more than 30 days ago;
 * - uploaded images that no card and no draft uses, after one day;
 * - image files that have no database row (left after a crash), after one day.
 */
export async function runCleanup(handle: DatabaseHandle, config: ServerConfig, now = Date.now()): Promise<CleanupResult> {
  const { db } = handle;
  const result: CleanupResult = { sessions: 0, tokens: 0, media: 0, files: 0 };

  if (isRestoring()) return result;
  await handle.transaction(async () => {
    for (const entry of await db.select({ userId: trash.userId, id: trash.id }).from(trash).where(lt(trash.expiresAt, now)).limit(500)) {
      await forgetText(db, entry.userId, entry.id);
      await removeEvent(db, entry.userId, entry.id);
    }
    const expired = await db.delete(mcpRecords).where(lt(mcpRecords.expiresAt, now)).returning({ id: mcpRecords.id, kind: mcpRecords.kind });
    for (const entry of expired) if (entry.kind === 'activity') await db.delete(retainedMedia).where(eq(retainedMedia.eventId, entry.id));
    await db.delete(receipts).where(lt(receipts.expiresAt, now));
  });
  result.sessions = (
    await db.delete(sessions).where(lt(sessions.expiresAt, now)).returning({ id: sessions.id })
  ).length;

  const old = now - TOKEN_KEEP_MS;
  result.tokens = (
    await db
      .delete(authTokens)
      .where(or(lt(authTokens.expiresAt, old), lt(authTokens.usedAt, old)))
      .returning({ id: authTokens.id })
  ).length;

  const mediaDir = path.join(config.dataDir, 'media');
  const unused = and(
    notExists(db.select().from(retainedMedia).where(eq(retainedMedia.mediaId, media.id))),
    notExists(db.select({ x: sql`1` }).from(cards).where(eq(cards.frontImageId, media.id))),
    notExists(db.select({ x: sql`1` }).from(cards).where(eq(cards.backImageId, media.id))),
    notExists(
      db
        .select({ id: aiDrafts.id })
        .from(aiDrafts)
        .where(or(eq(aiDrafts.frontImageId, media.id), eq(aiDrafts.backImageId, media.id))),
    ),
  );
  const orphans = await db
    .select({ id: media.id, ext: media.ext })
    .from(media)
    .where(and(lt(media.createdAt, now - MEDIA_GRACE_MS), unused));
  for (const row of orphans) {
    // Delete the row first: if the file removal fails, the next run finds the file below.
    const deleted = await db
      .delete(media)
      .where(and(eq(media.id, row.id), unused))
      .returning({ id: media.id });
    if (deleted.length === 0) continue; // A card started to use it a moment ago.
    result.media++;
    // A restore has started since: the file can belong to its data. If not, a later run finds it.
    if (isRestoring()) return result;
    try {
      const name = mediaFileName(row);
      if (name) fs.unlinkSync(path.join(mediaDir, name));
    } catch {
      // Already gone.
    }
  }

  // Files without a row. Only names that look like our uploads are touched.
  let names: string[] = [];
  try {
    names = fs.readdirSync(mediaDir);
  } catch {
    names = [];
  }
  if (names.length > 0) {
    const known = new Set(
      (await db.select({ id: media.id, ext: media.ext }).from(media)).map((m) => `${m.id}.${m.ext}`),
    );
    for (const name of names) {
      if (known.has(name) || !/^med_[A-Za-z0-9-]+\.[a-z0-9]+$/.test(name)) continue;
      const filePath = path.join(mediaDir, name);
      try {
        if (fs.statSync(filePath).mtimeMs > now - MEDIA_GRACE_MS) continue;
        fs.unlinkSync(filePath);
        result.files++;
      } catch {
        // Ignore files that change while we look.
      }
    }
  }

  return result;
}

/** Run cleanup now and then every 6 hours. The timer does not keep the process alive. */
export function scheduleCleanup(handle: DatabaseHandle, config: ServerConfig): () => void {
  const run = () => {
    runCleanup(handle, config)
      .then((r) => {
        if (r.sessions + r.tokens + r.media + r.files > 0) {
          console.log(
            `cleanup: removed ${r.sessions} sessions, ${r.tokens} links, ${r.media} unused images, ${r.files} stray files`,
          );
        }
      })
      .catch((err) => console.error('cleanup failed:', err));
  };
  run();
  const timer = setInterval(run, CLEANUP_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
