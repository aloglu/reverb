import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { and, eq, inArray, isNotNull, like } from 'drizzle-orm';
import { pickUniqueSlug, slugifyStackName, type ReverbDb, type TransactionRunner } from '../../db/client.js';
import { cards, media, reviewLogs, stacks, studyPresets } from '../../db/schema.js';
import type { ServerConfig } from '../../env.js';
import { detectImageFormat, getMediaDir } from '../../routes/media.js';
import { ensureDefaultPreset } from '../presets.js';
import { planImport, type ImportNotes, type PlannedPreset } from './convert.js';
import { openAnkiPackage, removeWorkDir } from './reader.js';

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const CHUNK = 400;
/** Cards (with their history) saved in one transaction. Other requests run between them. */
let cardsPerTransaction = 500;

/** Wait one turn of the event loop, so that waiting requests run. */
const yieldToOthers = () => new Promise<void>((resolve) => setImmediate(resolve));
let afterBatch: () => Promise<void> = yieldToOthers;

/** Tests: smaller batches, and a step after each batch (for example, a failure). Call with no argument to reset. */
export function setImportTestHooks(hooks?: { batchSize?: number; afterBatch?: () => Promise<void> }) {
  cardsPerTransaction = hooks?.batchSize ?? 500;
  afterBatch = hooks?.afterBatch ?? yieldToOthers;
}

/** Delete what a failed import saved: its cards (their history goes with them), new stacks and presets, and images. */
async function undoImport(
  db: ReverbDb,
  transaction: TransactionRunner,
  config: ServerConfig,
  saved: { cardIds: string[]; stackIds: string[]; presetIds: string[]; media: { id: string; ext: string }[] },
) {
  await transaction(async () => {
    for (let i = 0; i < saved.cardIds.length; i += CHUNK) await db.delete(cards).where(inArray(cards.id, saved.cardIds.slice(i, i + CHUNK)));
    for (let i = 0; i < saved.stackIds.length; i += CHUNK) await db.delete(stacks).where(inArray(stacks.id, saved.stackIds.slice(i, i + CHUNK)));
    for (let i = 0; i < saved.presetIds.length; i += CHUNK) await db.delete(studyPresets).where(inArray(studyPresets.id, saved.presetIds.slice(i, i + CHUNK)));
    for (let i = 0; i < saved.media.length; i += CHUNK) await db.delete(media).where(inArray(media.id, saved.media.slice(i, i + CHUNK).map((m) => m.id)));
  });
  for (const m of saved.media) fs.rmSync(path.join(getMediaDir(config), `${m.id}.${m.ext}`), { force: true });
}

export interface AnkiImportResult {
  stacks: { id: string; name: string; slug: string; cards: number; created: boolean }[];
  cards: number;
  reviews: number;
  /** Cards that an earlier import already brought in (same Anki note and card). */
  duplicates: number;
  presets: { name: string; created: boolean; customFsrs: boolean }[];
  images: { imported: number; missing: number; unsupported: number };
  notes: ImportNotes;
}

/** The folder for temporary import files, on the data volume (packages can be large). */
export function importTempRoot(config: ServerConfig) {
  return path.join(config.dataDir, 'import-tmp');
}

const runningImports = new Set<string>();
const MAX_PARALLEL_IMPORTS = 2;

/**
 * One import at a time for each user, from the start of the upload: claim the
 * slot before the file is written to disk. Returns the release function, or
 * why the import cannot start now.
 */
export function claimImportSlot(userId: string): (() => void) | 'busy' | 'server-busy' {
  if (runningImports.has(userId)) return 'busy';
  // A small server has little memory and disk: at most two imports at a time.
  if (runningImports.size >= MAX_PARALLEL_IMPORTS) return 'server-busy';
  runningImports.add(userId);
  return () => runningImports.delete(userId);
}

/** Import an Anki package file for one user. */
export async function importAnkiPackage(
  db: ReverbDb,
  transaction: TransactionRunner,
  config: ServerConfig,
  userId: string,
  filePath: string,
  now = Date.now(),
): Promise<AnkiImportResult> {
  fs.mkdirSync(importTempRoot(config), { recursive: true });
  const workDir = fs.mkdtempSync(path.join(importTempRoot(config), 'work-'));
  try {
    const pkg = await openAnkiPackage(filePath, workDir);
    try {
      const existingKeys = new Set(
        (
          await db
            .select({ key: cards.sourceKey })
            .from(cards)
            .where(and(eq(cards.userId, userId), isNotNull(cards.sourceKey), like(cards.sourceKey, 'anki:%')))
        ).map((r) => r.key as string),
      );
      const plan = planImport(pkg.collection, { now, existingKeys });

      // Images: save each file once. A file with no database row is removed by the cleanup job.
      const imageNames = new Set<string>();
      for (const c of plan.cards) {
        if (c.frontImage) imageNames.add(c.frontImage);
        if (c.backImage) imageNames.add(c.backImage);
      }
      const mediaIds = new Map<string, string>();
      const mediaRows: (typeof media.$inferInsert)[] = [];
      const images = { imported: 0, missing: 0, unsupported: 0 };
      const mediaDir = getMediaDir(config);
      fs.mkdirSync(mediaDir, { recursive: true });
      for (const name of imageNames) {
        const data = await pkg.readMedia(name, MAX_IMAGE_BYTES);
        if (!data) {
          images.missing++;
          continue;
        }
        if (data === 'too-large') {
          images.unsupported++;
          continue;
        }
        const format = detectImageFormat(data);
        if (!format) {
          images.unsupported++;
          continue;
        }
        const id = `med_${crypto.randomUUID()}`;
        fs.writeFileSync(path.join(mediaDir, `${id}.${format.ext}`), data);
        mediaIds.set(name, id);
        mediaRows.push({ id, userId, mimeType: format.mimeType, ext: format.ext, sizeBytes: data.length, createdAt: now });
        images.imported++;
      }

      // Step 1, one short transaction: presets, stacks and image rows.
      const createdPresetIds: string[] = [];
      const removeImageFiles = () => {
        for (const m of mediaRows) fs.rmSync(path.join(mediaDir, `${m.id}.${m.ext}`), { force: true });
      };
      const setup = await transaction(async () => {
        // Presets: reuse one with the same name and options, else make one.
        const defaultPreset = await ensureDefaultPreset(db, userId);
        const ownPresets = await db.select().from(studyPresets).where(eq(studyPresets.userId, userId));
        const presetIds = new Map<number, string>();
        const presetReport: AnkiImportResult['presets'] = [];
        const same = (row: (typeof ownPresets)[number], p: PlannedPreset) =>
          row.newPerDay === p.newPerDay &&
          row.reviewsPerDay === p.reviewsPerDay &&
          Math.abs(row.desiredRetention - p.desiredRetention) < 1e-9 &&
          row.maximumIntervalDays === p.maximumIntervalDays &&
          (row.fsrsWeights ?? null) === (p.fsrsWeights ? JSON.stringify(p.fsrsWeights) : null);
        for (const p of plan.presets) {
          const match = ownPresets.find((row) => row.name.toLowerCase() === p.name.toLowerCase() && same(row, p));
          if (match) {
            presetIds.set(p.configId, match.id);
            presetReport.push({ name: match.name, created: false, customFsrs: match.fsrsWeights != null });
            continue;
          }
          const taken = new Set(ownPresets.map((row) => row.name.toLowerCase()));
          let name = p.name;
          for (let n = 1; taken.has(name.toLowerCase()); n++) {
            const suffix = n === 1 ? ' (Anki)' : ` (Anki ${n})`;
            name = `${p.name.slice(0, 40 - suffix.length)}${suffix}`;
          }
          const row = {
            id: `prs_${crypto.randomUUID()}`,
            userId,
            name,
            isDefault: false,
            newPerDay: p.newPerDay,
            reviewsPerDay: p.reviewsPerDay,
            desiredRetention: p.desiredRetention,
            maximumIntervalDays: p.maximumIntervalDays,
            fsrsWeights: p.fsrsWeights ? JSON.stringify(p.fsrsWeights) : null,
            createdAt: now,
            updatedAt: now,
          };
          await db.insert(studyPresets).values(row);
          ownPresets.push(row);
          presetIds.set(p.configId, row.id);
          presetReport.push({ name, created: true, customFsrs: row.fsrsWeights != null });
          createdPresetIds.push(row.id);
        }

        // Stacks: add to a stack with the same name (a second import), else make one.
        const ownStacks = await db.select().from(stacks).where(eq(stacks.userId, userId));
        const takenSlugs = new Set(ownStacks.map((s) => s.slug).filter(Boolean));
        const stackIds = new Map<number, string>();
        const stackReport: AnkiImportResult['stacks'] = [];
        let sortOrder = ownStacks.length;
        for (const s of plan.stacks) {
          const existing = ownStacks.find((row) => row.name === s.name);
          if (existing) {
            stackIds.set(s.deckId, existing.id);
            stackReport.push({ id: existing.id, name: existing.name, slug: existing.slug, cards: 0, created: false });
            continue;
          }
          const presetId = s.configId != null ? (presetIds.get(s.configId) ?? null) : null;
          const slug = pickUniqueSlug(slugifyStackName(s.name), takenSlugs);
          takenSlugs.add(slug);
          const id = `stk_${crypto.randomUUID()}`;
          await db.insert(stacks).values({
            id,
            userId,
            name: s.name,
            slug,
            tabColor: 'accent',
            sortOrder: sortOrder++,
            presetId: presetId === defaultPreset.id ? null : presetId,
            newLimit: s.newLimit,
            reviewLimit: s.reviewLimit,
            createdAt: now,
            updatedAt: now,
          });
          stackIds.set(s.deckId, id);
          stackReport.push({ id, name: s.name, slug, cards: 0, created: true });
        }

        for (let i = 0; i < mediaRows.length; i += CHUNK) await db.insert(media).values(mediaRows.slice(i, i + CHUNK));

        return { stackIds, stackReport, presetReport };
      }).catch((err) => {
        removeImageFiles();
        throw err;
      });
      const { stackIds, stackReport, presetReport } = setup;

      // Step 2: cards and their history, in small transactions. Between them,
      // other users' requests run, so a large import does not stop the server.
      let reviewCount = 0;
      const insertedCardIds: string[] = [];
      try {
        for (let first = 0; first < plan.cards.length; first += cardsPerTransaction) {
          const cardRows: (typeof cards.$inferInsert)[] = [];
          const logRows: (typeof reviewLogs.$inferInsert)[] = [];
          for (const c of plan.cards.slice(first, first + cardsPerTransaction)) {
            const stackId = stackIds.get(c.deckId)!;
            const id = `crd_${crypto.randomUUID()}`;
            cardRows.push({
              id,
              stackId,
              userId,
              cardType: c.cardType,
              // An image-only front whose image did not import: name the file, so the card is not blank.
              front: c.front || (c.frontImage && !mediaIds.has(c.frontImage) ? `[image: ${c.frontImage}]` : c.front),
              back: c.back,
              // Hint fields are one line in reverb.
              hint: c.hint.replace(/\s*\n\s*/g, ' '),
              frontImageId: c.frontImage ? (mediaIds.get(c.frontImage) ?? null) : null,
              backImageId: c.backImage ? (mediaIds.get(c.backImage) ?? null) : null,
              suspended: c.suspended,
              ...c.fsrs,
              tags: c.tags,
              sourceKey: c.sourceKey,
              createdAt: c.createdAt,
              updatedAt: now,
            });
            stackReport.find((s) => s.id === stackId)!.cards++;
            for (const r of c.reviews) {
              logRows.push({
                id: `rev_${crypto.randomUUID()}`,
                cardId: id,
                userId,
                rating: r.rating,
                mode: 'fsrs',
                recallMode: 'flip',
                elapsedMs: r.elapsedMs,
                stateBefore: r.stateBefore,
                stateAfter: r.stateAfter,
                reviewedAt: r.reviewedAt,
              });
            }
          }
          await transaction(async () => {
            for (let i = 0; i < cardRows.length; i += CHUNK) await db.insert(cards).values(cardRows.slice(i, i + CHUNK));
            for (let i = 0; i < logRows.length; i += CHUNK) await db.insert(reviewLogs).values(logRows.slice(i, i + CHUNK));
          });
          insertedCardIds.push(...cardRows.map((r) => r.id));
          reviewCount += logRows.length;
          await afterBatch();
        }
      } catch (err) {
        // Remove what this import saved, so that a failed import leaves nothing behind.
        await undoImport(db, transaction, config, {
          cardIds: insertedCardIds,
          stackIds: stackReport.filter((s) => s.created).map((s) => s.id),
          presetIds: createdPresetIds,
          media: mediaRows.map((m) => ({ id: m.id, ext: m.ext })),
        }).catch((cleanupErr) => console.error('Anki import: clean-up after a failure failed:', cleanupErr));
        throw err;
      }

      return {
        stacks: stackReport,
        cards: insertedCardIds.length,
        reviews: reviewCount,
        duplicates: plan.duplicates,
        presets: presetReport,
        images,
        notes: plan.notes,
      };
    } finally {
      pkg.close();
    }
  } finally {
    removeWorkDir(workDir);
  }
}
