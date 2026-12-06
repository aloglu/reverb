import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { DatabaseHandle } from '../db/client.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';
import { BACKUP_NAME, createBackup, listBackups, runAlone } from '../services/backup.js';
import { KEEP_CHOICES, readBackupSettings, writeBackupSettings } from '../services/backupSchedule.js';
import {
  applyRestore,
  BackupFileError,
  discardStaging,
  inspectBackup,
  checkSpace,
  dataBytes,
  newStaging,
} from '../services/restore.js';
import { RestoreBusyError } from '../services/restoreMode.js';

const settingsSchema = z.object({
  frequency: z.enum(['off', 'daily', 'weekly']),
  keep: z.number().int().refine((n) => KEEP_CHOICES.includes(n)),
});

/** Backups: admin only. A backup holds every member's data. */
export function createBackupRoutes(handle: DatabaseHandle, config: ServerConfig) {
  const app = new Hono();
  // One backup or restore at a time, shared with the automatic backups.
  const alone = runAlone;
  const BUSY = { error: 'A backup or restore is running. Try again in a moment.' };

  app.use('*', async (c, next) => {
    const session = await getSessionUser(c, handle.db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    if (session.user.role !== 'admin') return c.json({ error: 'Admin access required.' }, 403);
    await next();
  });

  /**
   * A backup, a check or a restore can work for minutes and send nothing
   * meanwhile. The 2-minute idle limit of the server (index.ts) must not close
   * the connection under it. It comes back when the answer is sent. (Not
   * while an upload comes in: an upload that stopped must still close.)
   */
  const noIdleLimit = async <T>(c: Context, work: () => Promise<T>): Promise<T> => {
    const socket = (c.env as { incoming?: IncomingMessage } | undefined)?.incoming?.socket;
    if (!socket) return work();
    const limit = socket.timeout ?? 0;
    socket.setTimeout(0);
    try {
      return await work();
    } finally {
      socket.setTimeout(limit);
    }
  };

  app.get('/', (c) =>
    c.json({
      backups: listBackups(config.backupDir),
      settings: readBackupSettings(config),
      keepChoices: KEEP_CHOICES,
    }),
  );

  app.put('/settings', async (c) => {
    const parsed = settingsSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid backup settings.' }, 400);
    writeBackupSettings(config, parsed.data);
    return c.json({ settings: parsed.data });
  });

  app.post('/', async (c) => {
    const { keep } = readBackupSettings(config);
    const result = await noIdleLimit(c, () => alone(() => createBackup(handle, config.dataDir, config.backupDir, { keep })));
    if (!result) return c.json(BUSY, 409);
    return c.json({ name: result.name, bytes: result.bytes });
  });

  app.get('/:name', (c) => {
    const name = c.req.param('name');
    if (!BACKUP_NAME.test(name)) return c.json({ error: 'Not found' }, 404);
    const file = path.join(config.backupDir, name);
    if (!fs.existsSync(file)) return c.json({ error: 'Not found' }, 404);
    const stream = Readable.toWeb(fs.createReadStream(file)) as ReadableStream;
    return new Response(stream, {
      headers: {
        'content-type': 'application/zip',
        'content-length': String(fs.statSync(file).size),
        'content-disposition': `attachment; filename="${name}"`,
        'cache-control': 'no-store',
      },
    });
  });

  /** Upload a backup file and check it. Nothing changes yet. */
  app.post('/inspect', async (c) => {
    const body = c.req.raw.body;
    if (!body) return c.json({ error: 'Choose a backup file.' }, 400);
    const result = await alone(async () => {
      // Room for the upload, about as much again unpacked, and a safety backup of the data now.
      const stated = Number(c.req.header('content-length'));
      const length = Number.isFinite(stated) && stated > 0 ? stated : 0;
      checkSpace(config.dataDir, 2 * length + dataBytes(config.dataDir));
      const staging = newStaging(config.dataDir);
      try {
        // Without a stated length, check the space as the upload comes in.
        let size = 0;
        let checked = 0;
        const limit = new Transform({
          transform(chunk: Buffer, _enc, done) {
            size += chunk.length;
            try {
              if (size - checked > 64 * 1024 ** 2) {
                checked = size;
                checkSpace(config.dataDir, size);
              }
              done(null, chunk);
            } catch (err) {
              done(err as Error);
            }
          },
        });
        await pipeline(Readable.fromWeb(body as import('node:stream/web').ReadableStream), limit, fs.createWriteStream(staging.upload));
        return await noIdleLimit(c, () => inspectBackup(config.dataDir, staging.id));
      } catch (err) {
        discardStaging(config.dataDir, staging.id);
        throw err;
      }
    }).catch((err: unknown) => (err instanceof BackupFileError ? { error: err.message } : Promise.reject(err)));
    if (!result) return c.json(BUSY, 409);
    if ('error' in result) return c.json(result, 400);
    return c.json(result);
  });

  app.delete('/inspect/:id', async (c) => {
    const done = await alone(async () => discardStaging(config.dataDir, c.req.param('id')));
    if (done === null) return c.json(BUSY, 409);
    return c.json({ ok: true });
  });

  /** Replace all data with a checked backup. Everyone signs in again after it. */
  app.post('/restore/:id', async (c) => {
    const result = await noIdleLimit(c, () => alone(() => applyRestore(handle, config.dataDir, config.backupDir, c.req.param('id')))).catch(
      (err: unknown) => (err instanceof BackupFileError || err instanceof RestoreBusyError ? { error: err.message } : Promise.reject(err)),
    );
    if (!result) return c.json(BUSY, 409);
    if ('error' in result) return c.json(result, 400);
    return c.json(result);
  });

  return app;
}
