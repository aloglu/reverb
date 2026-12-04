import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
import { decodeMessage, pbFloat, pbFloats, pbMessage, pbMessages, pbNumber, pbString } from './protobuf.js';
import { openZip, type ZipReader } from './zip.js';

/** What the import reads from an Anki package (.apkg or .colpkg). */
export interface AnkiNotetype {
  id: number;
  name: string;
  cloze: boolean;
  imageOcclusion: boolean;
  fields: string[];
  templates: { name: string; qfmt: string; afmt: string }[];
}
export interface AnkiDeck {
  id: number;
  /** "Languages::Spanish" as ["Languages", "Spanish"]. */
  path: string[];
  configId: number | null;
  newLimit: number | null;
  reviewLimit: number | null;
  filtered: boolean;
}
export interface AnkiDeckConfig {
  id: number;
  name: string;
  newPerDay: number;
  reviewsPerDay: number;
  maximumInterval: number;
  desiredRetention: number;
  /** FSRS parameters (FSRS-6, else FSRS-5/4), or null for the defaults. */
  params: number[] | null;
}
export interface AnkiNote {
  id: number;
  guid: string;
  mid: number;
  tags: string[];
  fields: string[];
}
export interface AnkiCard {
  id: number;
  nid: number;
  did: number;
  odid: number;
  ord: number;
  type: number;
  queue: number;
  due: number;
  odue: number;
  ivl: number;
  factor: number;
  reps: number;
  lapses: number;
  left: number;
  flags: number;
  data: { s?: number; d?: number; lrt?: number; pos?: number };
}
export interface AnkiRevlog {
  id: number;
  cid: number;
  ease: number;
  ivl: number;
  lastIvl: number;
  factor: number;
  time: number;
  type: number;
}
export interface AnkiCollection {
  /** Collection start, in seconds: the first day's rollover (4 AM local). */
  crt: number;
  notetypes: Map<number, AnkiNotetype>;
  decks: Map<number, AnkiDeck>;
  configs: Map<number, AnkiDeckConfig>;
  notes: Map<number, AnkiNote>;
  cards: AnkiCard[];
  revlog: Map<number, AnkiRevlog[]>;
}
export interface AnkiPackage {
  collection: AnkiCollection;
  /** Read a media file by its name in the collection (e.g. "photo.jpg"). */
  /** A media file: its bytes, null if the package does not have it, or 'too-large'. */
  readMedia(name: string, maxBytes: number): Promise<Buffer | null | 'too-large'>;
  close(): void;
}

const MAX_COLLECTION_BYTES = 2 * 1024 ** 3;
const MAX_MEDIA_INDEX_BYTES = 64 * 1024 ** 2;

export class AnkiFormatError extends Error {}

/** Open a package. `workDir` must be an empty folder that the caller removes afterwards. */
export async function openAnkiPackage(filePath: string, workDir: string): Promise<AnkiPackage> {
  let zip: ZipReader;
  try {
    zip = await openZip(filePath);
  } catch {
    throw new AnkiFormatError('This file is not an Anki package (.apkg or .colpkg).');
  }
  try {
    const modern = zip.names.has('collection.anki21b');
    const colName = modern ? 'collection.anki21b' : zip.names.has('collection.anki21') ? 'collection.anki21' : 'collection.anki2';
    if (!zip.names.has(colName)) throw new AnkiFormatError('This file is not an Anki package (.apkg or .colpkg).');
    const dbPath = path.join(workDir, 'collection.db');
    await zip.extract(colName, dbPath, MAX_COLLECTION_BYTES, modern);

    // Media list: name in the collection -> file in the zip.
    const media = new Map<string, string>();
    if (zip.names.has('media')) {
      const raw = await zip.read('media', MAX_MEDIA_INDEX_BYTES);
      if (modern) {
        // Limit the decompressed size too: a small file can expand to many GB.
        const index = zlib.zstdDecompressSync(raw, { maxOutputLength: MAX_MEDIA_INDEX_BYTES });
        const entries = pbMessages(decodeMessage(index), 1);
        entries.forEach((e, i) => {
          const name = pbString(e, 1);
          const zipName = pbNumber(e, 255);
          if (name) media.set(name, String(zipName ?? i));
        });
      } else if (raw.length > 0) {
        const map = JSON.parse(raw.toString('utf8')) as Record<string, string>;
        for (const [zipName, name] of Object.entries(map)) media.set(name, zipName);
      }
    }

    const collection = readCollection(dbPath);
    return {
      collection,
      async readMedia(name, maxBytes) {
        const zipName = media.get(name);
        if (!zipName || !zip.names.has(zipName)) return null;
        try {
          // Compressed media can be a little larger than the file itself.
          const raw = await zip.read(zipName, modern ? maxBytes + 64 * 1024 : maxBytes);
          const data = modern ? zlib.zstdDecompressSync(raw, { maxOutputLength: maxBytes }) : raw;
          return data.length > maxBytes ? 'too-large' : data;
        } catch {
          // Too large (the size checks throw), or damaged: skip this file only.
          return 'too-large';
        }
      },
      close: () => zip.close(),
    };
  } catch (err) {
    zip.close();
    if (err instanceof AnkiFormatError) throw err;
    throw new AnkiFormatError(`The package could not be read: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Newer collections declare some columns with Anki's own text order "unicase",
 * which plain SQLite does not have. This is our own copy: remove it from the
 * table definitions so SQLite can read the tables.
 */
function removeUnicase(dbPath: string) {
  const db = new DatabaseSync(dbPath);
  try {
    const has = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE sql LIKE '%unicase%'").get() as { n: number };
    if (has.n === 0) return;
    // Node's SQLite blocks schema edits in defensive mode (its default).
    (db as unknown as { enableDefensive(on: boolean): void }).enableDefensive(false);
    db.exec(
      "PRAGMA writable_schema=ON; UPDATE sqlite_master SET sql = replace(replace(sql, ' COLLATE unicase', ''), ' collate unicase', '') WHERE sql LIKE '%unicase%'; PRAGMA writable_schema=OFF;",
    );
  } finally {
    db.close();
  }
}

const num = (v: unknown) => Number(v ?? 0);

function readCollection(dbPath: string): AnkiCollection {
  removeUnicase(dbPath);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const check = db.prepare('PRAGMA quick_check').get() as { quick_check: string };
    if (check.quick_check !== 'ok') throw new AnkiFormatError('The collection in this package is damaged.');
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
    const col = db.prepare('SELECT * FROM col LIMIT 1').get() as Record<string, unknown> | undefined;
    if (!col) throw new AnkiFormatError('The package has an empty collection.');
    const split = tables.has('notetypes') && (db.prepare('SELECT count(*) AS n FROM notetypes').get() as { n: number }).n > 0;

    const notetypes = new Map<number, AnkiNotetype>();
    const decks = new Map<number, AnkiDeck>();
    const configs = new Map<number, AnkiDeckConfig>();

    if (split) {
      // Schema 18: one table each, options in protobuf.
      const fieldRows = db.prepare('SELECT ntid, ord, name FROM fields ORDER BY ntid, ord').all() as { ntid: number; name: string }[];
      const tmplRows = db.prepare('SELECT ntid, ord, name, config FROM templates ORDER BY ntid, ord').all() as {
        ntid: number;
        name: string;
        config: Uint8Array;
      }[];
      for (const r of db.prepare('SELECT id, name, config FROM notetypes').all() as { id: number; name: string; config: Uint8Array }[]) {
        const cfg = decodeMessage(r.config);
        notetypes.set(num(r.id), {
          id: num(r.id),
          name: r.name,
          cloze: pbNumber(cfg, 1) === 1,
          imageOcclusion: pbNumber(cfg, 9) === 6,
          fields: fieldRows.filter((f) => f.ntid === r.id).map((f) => f.name),
          templates: tmplRows
            .filter((t) => t.ntid === r.id)
            .map((t) => {
              const c = decodeMessage(t.config);
              return { name: t.name, qfmt: pbString(c, 1) ?? '', afmt: pbString(c, 2) ?? '' };
            }),
        });
      }
      for (const r of db.prepare('SELECT id, name, kind FROM decks').all() as { id: number; name: string; kind: Uint8Array }[]) {
        const kind = decodeMessage(r.kind);
        const normal = pbMessage(kind, 1);
        decks.set(num(r.id), {
          id: num(r.id),
          path: r.name.split('\x1f'),
          configId: normal ? (pbNumber(normal, 1) ?? 1) : null,
          newLimit: normal ? (pbNumber(normal, 7) ?? null) : null,
          reviewLimit: normal ? (pbNumber(normal, 6) ?? null) : null,
          filtered: !normal && kind.has(2),
        });
      }
      if (tables.has('deck_config')) {
        for (const r of db.prepare('SELECT id, name, config FROM deck_config').all() as { id: number; name: string; config: Uint8Array }[]) {
          const c = decodeMessage(r.config);
          const params = [pbFloats(c, 6), pbFloats(c, 5), pbFloats(c, 3)].find((p) => p.length > 0) ?? null;
          configs.set(num(r.id), {
            id: num(r.id),
            name: r.name,
            newPerDay: pbNumber(c, 9) ?? 0,
            reviewsPerDay: pbNumber(c, 10) ?? 0,
            maximumInterval: pbNumber(c, 16) || 36500,
            desiredRetention: pbFloat(c, 37) || 0.9,
            params,
          });
        }
      }
    } else {
      // Schema 11: JSON in the col table.
      const models = JSON.parse(String(col.models || '{}')) as Record<string, Record<string, any>>;
      for (const m of Object.values(models)) {
        notetypes.set(num(m.id), {
          id: num(m.id),
          name: String(m.name ?? ''),
          cloze: m.type === 1,
          imageOcclusion: m.originalStockKind === 6,
          fields: [...(m.flds ?? [])].sort((a: any, b: any) => a.ord - b.ord).map((f: any) => String(f.name)),
          templates: [...(m.tmpls ?? [])]
            .sort((a: any, b: any) => a.ord - b.ord)
            .map((t: any) => ({ name: String(t.name ?? ''), qfmt: String(t.qfmt ?? ''), afmt: String(t.afmt ?? '') })),
        });
      }
      const deckJson = JSON.parse(String(col.decks || '{}')) as Record<string, Record<string, any>>;
      for (const d of Object.values(deckJson)) {
        decks.set(num(d.id), {
          id: num(d.id),
          path: String(d.name ?? '').split('::'),
          configId: d.dyn ? null : num(d.conf ?? 1),
          newLimit: typeof d.newLimit === 'number' ? d.newLimit : null,
          reviewLimit: typeof d.reviewLimit === 'number' ? d.reviewLimit : null,
          filtered: Boolean(d.dyn),
        });
      }
      const dconf = JSON.parse(String(col.dconf || '{}')) as Record<string, Record<string, any>>;
      for (const c of Object.values(dconf)) {
        const params = [c.fsrsParams6, c.fsrsParams5, c.fsrsWeights].find((p) => Array.isArray(p) && p.length > 0) ?? null;
        configs.set(num(c.id), {
          id: num(c.id),
          name: String(c.name ?? 'Default'),
          newPerDay: num(c.new?.perDay),
          reviewsPerDay: num(c.rev?.perDay),
          maximumInterval: num(c.rev?.maxIvl) || 36500,
          desiredRetention: Number(c.desiredRetention) || 0.9,
          params: params ? params.map(Number) : null,
        });
      }
    }

    const notes = new Map<number, AnkiNote>();
    for (const r of db.prepare('SELECT id, guid, mid, tags, flds FROM notes').all() as Record<string, unknown>[]) {
      notes.set(num(r.id), {
        id: num(r.id),
        guid: String(r.guid),
        mid: num(r.mid),
        tags: String(r.tags ?? '').trim().split(/\s+/).filter(Boolean),
        fields: String(r.flds ?? '').split('\x1f'),
      });
    }

    const cards: AnkiCard[] = [];
    for (const r of db
      .prepare('SELECT id, nid, did, odid, ord, type, queue, due, odue, ivl, factor, reps, lapses, left, flags, data FROM cards ORDER BY id')
      .all() as Record<string, unknown>[]) {
      let data: AnkiCard['data'] = {};
      try {
        const parsed = r.data ? JSON.parse(String(r.data)) : {};
        if (parsed && typeof parsed === 'object') data = parsed;
      } catch {
        // Old or damaged data: no FSRS state.
      }
      cards.push({
        id: num(r.id), nid: num(r.nid), did: num(r.did), odid: num(r.odid), ord: num(r.ord), type: num(r.type),
        queue: num(r.queue), due: num(r.due), odue: num(r.odue), ivl: num(r.ivl), factor: num(r.factor),
        reps: num(r.reps), lapses: num(r.lapses), left: num(r.left), flags: num(r.flags) & 7, data,
      });
    }

    const revlog = new Map<number, AnkiRevlog[]>();
    for (const r of db.prepare('SELECT id, cid, ease, ivl, lastIvl, factor, time, type FROM revlog ORDER BY cid, id').all() as Record<string, unknown>[]) {
      const entry: AnkiRevlog = {
        id: num(r.id), cid: num(r.cid), ease: num(r.ease), ivl: num(r.ivl), lastIvl: num(r.lastIvl),
        factor: num(r.factor), time: num(r.time), type: num(r.type),
      };
      const list = revlog.get(entry.cid);
      if (list) list.push(entry);
      else revlog.set(entry.cid, [entry]);
    }

    return { crt: num(col.crt), notetypes, decks, configs, notes, cards, revlog };
  } finally {
    db.close();
  }
}

/** Remove a work folder made for openAnkiPackage. */
export function removeWorkDir(dir: string) {
  fs.rmSync(dir, { recursive: true, force: true });
}
