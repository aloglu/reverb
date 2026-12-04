import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { Hono } from 'hono';
import type { ReverbDb, TransactionRunner } from '../db/client.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';
import { AnkiFormatError } from '../services/anki/reader.js';
import { claimImportSlot, importAnkiPackage, importTempRoot } from '../services/anki/importer.js';

class TooLargeError extends Error {}

/** Import of Anki packages. The body is the .apkg/.colpkg file itself, streamed to disk. */
export function createImportRoutes(db: ReverbDb, config: ServerConfig, transaction: TransactionRunner) {
  const app = new Hono();

  app.post('/anki', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    const declared = Number(c.req.header('content-length') ?? 0);
    const maxMb = Math.round(config.importMaxBytes / 1024 / 1024);
    if (declared > config.importMaxBytes) return c.json({ error: `The file is larger than ${maxMb} MB.` }, 413);
    if (!c.req.raw.body) return c.json({ error: 'Choose an Anki package (.apkg or .colpkg).' }, 400);
    // Claim before the upload: parallel uploads must not fill the disk first.
    fs.mkdirSync(importTempRoot(config), { recursive: true });
    // The upload, the unpacked collection and the images need about three times the file size.
    if (declared > 0) {
      const disk = fs.statfsSync(importTempRoot(config));
      if (disk.bavail * disk.bsize < declared * 3) {
        return c.json({ error: 'The server does not have enough free disk space for this file.' }, 507);
      }
    }
    const release = claimImportSlot(session.user.id);
    if (release === 'busy') return c.json({ error: 'An import is already running. Wait until it ends.' }, 409);
    if (release === 'server-busy') {
      return c.json({ error: 'Other imports are running on the server. Try again in a few minutes.' }, 409);
    }

    const upload = path.join(importTempRoot(config), `upload-${crypto.randomUUID()}.apkg`);
    try {
      let size = 0;
      const limit = new Transform({
        transform(chunk: Buffer, _enc, done) {
          size += chunk.length;
          done(size > config.importMaxBytes ? new TooLargeError() : null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(c.req.raw.body as unknown as WebReadableStream), limit, fs.createWriteStream(upload));
      if (size === 0) return c.json({ error: 'Choose an Anki package (.apkg or .colpkg).' }, 400);
      const result = await importAnkiPackage(db, transaction, config, session.user.id, upload);
      return c.json(result);
    } catch (err) {
      if (err instanceof TooLargeError) return c.json({ error: `The file is larger than ${maxMb} MB.` }, 413);
      if (err instanceof AnkiFormatError) return c.json({ error: err.message }, 400);
      console.error('Anki import failed:', err);
      return c.json({ error: 'The import failed. Nothing was saved.' }, 500);
    } finally {
      fs.rmSync(upload, { force: true });
      release();
    }
  });

  return app;
}
