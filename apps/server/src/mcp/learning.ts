import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import {
  createPresetSchema,
  updatePresetSchema,
  DEFAULT_PRESET_OPTIONS,
  stackStudyOptionsSchema,
  studyModeSchema,
  recallModeSchema,
  ratingSchema,
  parseCloze,
  extractClozeAnswers,
  diffTypedRecall,
  type Permission,
} from '@reverb/shared';
import { parseUserPreferences } from '../auth/session.js';
import { cards, media, stacks, studyPresets, aiBoards, aiDrafts, mcpRecords } from '../db/schema.js';
import { mediaFileName, getMediaDir, storeImage } from '../routes/media.js';
import { recordReview, undoReview } from '../routes/study.js';
import { createExactFilter } from '../services/duplicates.js';
import { loadStudyPlanInput, planFor, studyDayKey } from '../services/studyPlan.js';
import { ensureDefaultPreset, schedulerForStack } from '../services/presets.js';
import { previewIntervals } from '../services/fsrs.js';
import { getTransferAdapter, ImportFieldError, MAX_IMPORT_CARDS } from '../services/transfer/index.js';
import { LibraryError, batchWhere, check, digest, makeCards } from '../services/library.js';
import {
  allowed,
  cardCount,
  define,
  id,
  readCards,
  rememberCards,
  stack,
  type Context,
  stackCards,
  type Row,
  accessibleBatch,
} from './actions.js';
import { get, put, drop, member } from './store.js';

async function user(ctx: Context) {
  return { id: ctx.userId, preferences: parseUserPreferences((await member(ctx.db, ctx.userId)).preferencesJson) };
}
const study = {
  stackId: id.optional(),
  mode: studyModeSchema.default('fsrs'),
  recall: recallModeSchema.default('flip'),
  grading: z.enum(['manual', 'assisted', 'automatic']).default('assisted'),
};
type Study = z.infer<z.ZodObject<typeof study>> & {
  id: string;
  connectionId: string;
  done: string[];
  current?: { id: string; hash: string; revealed: boolean; started: number };
  last?: { id: string; cardId: string; after: string };
};
const saveStudy = (ctx: Context, s: Study) =>
  put(ctx.db, 'study', s.id, s, ctx.userId, ctx.grant.id, Date.now() + 3600000);
async function session(ctx: Context, id: string) {
  const s = await get<Study>(ctx.db, 'study', id);
  check(s && s.connectionId === ctx.grant.id, 'Session ended. Start a new session.', 409);
  return s;
}
async function candidates(ctx: Context, s: Study) {
  if (s.stackId) await stack(ctx, s.stackId);
  const scope = s.stackId ? [s.stackId] : (await allowed(ctx)).map((r) => r.id);
  if (s.mode === 'free')
    return (
      await ctx.db
        .select({ id: cards.id })
        .from(cards)
        .where(and(eq(cards.userId, ctx.userId), inArray(cards.stackId, scope), eq(cards.suspended, false)))
        .orderBy(asc(cards.due), asc(cards.createdAt))
    )
      .map((r) => r.id)
      .filter((id) => !s.done.includes(id));
  const plan = await loadStudyPlanInput(ctx.db, ctx.userId, (await user(ctx)).preferences, Date.now(), s.stackId);
  return planFor(plan, !s.stackId);
}
async function current(ctx: Context, s: Study) {
  const item = s.current;
  check(item, 'Call next_card first.', 409);
  const [row] = await readCards(ctx, [item.id]);
  check(!row.suspended && item.hash === digest(row), 'The card changed. Request the next card.', 409);
  return row;
}
define(
  'start_study',
  'Open a study session and use its sessionId with next_card. Daily review updates schedules. Free Practice leaves them unchanged.',
  'library',
  true,
  study,
  async (ctx, p) => {
    if (p.stackId) await stack(ctx, p.stackId);
    const needs: Permission[] = p.mode === 'free' ? ['practice'] : ['progress'];
    if (p.grading === 'automatic') needs.push('automatic', 'rate');
    return {
      summary: 'Start ' + (p.mode === 'free' ? 'Free Practice' : 'daily review'),
      needs,
      stacks: p.stackId ? [p.stackId] : (await allowed(ctx)).map((r) => r.id),
      run: async () => {
        const s: Study = { ...p, id: randomUUID(), connectionId: ctx.grant.id, done: [] };
        const queue = await candidates(ctx, s);
        await saveStudy(ctx, s);
        return { sessionId: s.id, available: queue.length, grading: s.grading };
      },
    };
  },
);
define(
  'next_card',
  'Show the current question or fetch the next one after rating. Stop when complete is true. Do not show the hint with the question: say that there is one, and give it only if the learner asks.',
  'library',
  true,
  { sessionId: id },
  async (ctx, p) => {
    const s = await session(ctx, p.sessionId);
    const scope = s.stackId ? [s.stackId] : (await allowed(ctx)).map((r) => r.id);
    return {
      summary: 'Show a question',
      state: s,
      stacks: scope,
      needs: [s.mode === 'free' ? 'practice' : 'progress'],
      run: async () => {
        const ids = await candidates(ctx, s);
        const cardId = s.current && ids.includes(s.current.id) ? s.current.id : ids[0];
        if (!cardId) return { complete: true };
        const [card] = await readCards(ctx, [cardId]);
        s.current = { id: card.id, hash: digest(card), revealed: false, started: Date.now() };
        await saveStudy(ctx, s);
        return {
          cardId,
          question: parseCloze(card.front)
            .map((seg) => (seg.type === 'blank' ? '[…]' : seg.value))
            .join(''),
          hint: card.hint,
          hasImage: !!card.frontImageId,
          recall: s.recall,
        };
      },
    };
  },
);
define(
  'reveal_answer',
  'Reveal the answer after next_card. Include the learner’s typed answer to compare it with the expected text.',
  'library',
  true,
  { sessionId: id, answer: z.string().max(4000).optional() },
  async (ctx, p) => {
    const s = await session(ctx, p.sessionId);
    const row = await current(ctx, s);
    const expected = row.cardType === 'cloze' ? extractClozeAnswers(row.front).join(' ') : row.back;
    return {
      summary: 'Reveal the answer',
      needs: [s.mode === 'free' ? 'practice' : 'progress'],
      stacks: [row.stackId],
      state: { s, row },
      run: async () => {
        s.current!.revealed = true;
        await saveStudy(ctx, s);
        const u = await user(ctx);
        const intervals =
          u.preferences.showIntervals && s.mode === 'fsrs'
            ? previewIntervals(row, Date.now(), await schedulerForStack(ctx.db, ctx.userId, row.stackId))
            : undefined;
        return {
          expected,
          back: row.back,
          hasImage: !!row.backImageId,
          difference: p.answer === undefined ? undefined : diffTypedRecall(p.answer, expected),
          intervals,
        };
      },
    };
  },
);
define(
  'submit_rating',
  'After reveal_answer, submit 1 Again, 2 Hard, 3 Good or 4 Easy. Omit rating for manual grading. Assisted grading asks the learner to confirm or correct your suggestion.',
  'library',
  true,
  { sessionId: id, rating: ratingSchema.optional() },
  async (ctx, p) => {
    const s = await session(ctx, p.sessionId);
    const row = await current(ctx, s);
    check(s.grading === 'manual' || p.rating, 'Supply a rating for assisted or automatic grading.');
    const suggestion = s.grading === 'manual' ? 'Choose your rating' : ['', 'Again', 'Hard', 'Good', 'Easy'][p.rating!];
    check(s.current?.revealed, 'Reveal the answer first.');
    const needs: Permission[] = s.mode === 'free' ? ['practice'] : ['rate', 'progress'];
    if (s.grading === 'automatic') needs.push('automatic', 'rate');
    return {
      summary:
        (s.mode === 'free' ? 'Log practice' : 'Rate card') + ' · ' + row.front.slice(0, 100) + ' · ' + suggestion,
      stacks: [row.stackId],
      state: { row, s },
      needs,
      requireChoice: s.grading !== 'automatic',
      run: async (choice) => {
        check((await candidates(ctx, s)).includes(row.id), 'Card is no longer available for this review.', 409);
        const now = Date.now();
        const result = await recordReview(ctx.db, ctx.handle.transaction, await user(ctx), {
          cardId: row.id,
          mode: s.mode,
          recallMode: s.recall,
          elapsedMs: Math.min(3600000, Math.max(0, now - s.current!.started)),
          rating: ratingSchema.parse(choice ?? p.rating),
          clientReviewId: 'mcp_' + randomUUID(),
        });
        const after = digest(await readCards(ctx, [row.id]));
        s.last = { id: result.reviewLogId, cardId: row.id, after };
        s.current = undefined;
        if (s.mode === 'free') s.done.push(row.id);
        await saveStudy(ctx, s);
        ctx.undo = { type: 'review', reviewLogId: result.reviewLogId, cardId: row.id, after };
        return result;
      },
    };
  },
);
define(
  'undo_review',
  'Reverse the latest eligible rating in an open study session. Use undo_action for other changes.',
  'undo',
  true,
  { sessionId: id },
  async (ctx, p) => {
    const s = await session(ctx, p.sessionId);
    const last = s.last;
    check(last, 'No rating to undo.');
    const rows = await readCards(ctx, [last.cardId]);
    check(last.after === digest(rows), 'The card changed after this review.', 409);
    return {
      summary: 'Undo the last rating',
      state: { rows, s },
      needs: [s.mode === 'free' ? 'practice' : 'rate'],
      stacks: [rows[0].stackId],
      run: async () => {
        await undoReview(ctx.db, ctx.handle.transaction, await user(ctx), { reviewLogId: last.id });
        await ctx.db
          .update(mcpRecords)
          .set({ value: sql`json_remove(json_set(value,'$.undoable',json('false'),'$.outcome','Undone'),'$.undo')` })
          .where(
            and(
              eq(mcpRecords.connectionId, ctx.grant.id),
              eq(mcpRecords.kind, 'activity'),
              sql`json_extract(value,'$.undo.reviewLogId')=${last.id}`,
            ),
          );
        s.done = s.done.filter((id) => id !== last.cardId);
        s.last = undefined;
        s.current = undefined;
        await saveStudy(ctx, s);
        return { undone: true };
      },
    };
  },
);
define(
  'end_study',
  'End a study session and keep its recorded ratings. Use undo_review before closing to reverse the last rating.',
  'library',
  true,
  { sessionId: id },
  async (ctx, p) => {
    await session(ctx, p.sessionId);
    return {
      summary: 'End study',
      run: async () => {
        await drop(ctx.db, 'study', p.sessionId);
        return { ended: true };
      },
    };
  },
);

async function presets(ctx: Context) {
  const def = await ensureDefaultPreset(ctx.db, ctx.userId);
  const all = await ctx.db.select().from(stacks).where(eq(stacks.userId, ctx.userId));
  return (await ctx.db.select().from(studyPresets).where(eq(studyPresets.userId, ctx.userId))).map((row) => {
    const uses = all.filter((s) => (s.presetId ?? def.id) === row.id);
    return { row, uses };
  });
}
define(
  'list_presets',
  'List saved study settings, their preset IDs for use with set_stack_options, and the stackIds that use each one.',
  'library',
  false,
  {},
  async (ctx) => ({
    summary: 'List study options',
    run: async () => ({
      presets: (await presets(ctx)).map(({ row: { userId, ...r }, uses }) => ({
        ...r,
        stackIds: uses.map((s) => s.id),
      })),
    }),
  }),
);
define(
  'create_preset',
  'Create a named study preset with default options. Use set_stack_options to apply it to a stack.',
  'presets',
  true,
  { name: createPresetSchema.shape.name },
  async (ctx, p) => ({
    summary: 'Create preset ' + p.name,
    run: async () => {
      const id = randomUUID(),
        now = Date.now();
      await ctx.db
        .insert(studyPresets)
        .values({ ...DEFAULT_PRESET_OPTIONS, id, name: p.name, userId: ctx.userId, createdAt: now, updatedAt: now });
      return { id };
    },
  }),
);
for (const name of ['update_preset', 'delete_preset'])
  define(
    name,
    name === 'delete_preset'
      ? 'Delete a non-default study preset. Stacks using it fall back to the default preset.'
      : 'Change a shared study preset for every stack using it. Use set_stack_options for one stack.',
    'presets',
    true,
    { presetId: id, ...(name === 'update_preset' ? { options: updatePresetSchema } : {}) },
    async (ctx, p) => {
      const entry = (await presets(ctx)).find((e) => e.row.id === p.presetId);
      check(entry, 'Preset not found. Use list_presets to find its ID.', 404);
      const remove = name === 'delete_preset';
      check(remove ? !entry.row.isDefault : !!p.options, 'Supply options or choose a non-default preset.');
      return {
        needs: ['library'],
        summary: (remove ? 'Delete ' : 'Update ') + entry.row.name + ' for ' + entry.uses.map((s) => s.name).join(', '),
        state: entry,
        stacks: entry.uses.map((s) => s.id),
        run: async () => {
          if (remove) await ctx.db.delete(studyPresets).where(eq(studyPresets.id, p.presetId));
          else
            await ctx.db
              .update(studyPresets)
              .set({ ...p.options, updatedAt: Date.now() })
              .where(eq(studyPresets.id, p.presetId));
          return { ok: true };
        },
      };
    },
  );
define(
  'set_stack_options',
  'Select a preset or override daily limits for one stack without editing a shared preset.',
  'presets',
  true,
  { stackId: id, options: stackStudyOptionsSchema },
  async (ctx, p) => {
    const s = await stack(ctx, p.stackId);
    if (p.options.presetId)
      check(
        (await presets(ctx)).some((e) => e.row.id === p.options.presetId),
        'Preset not found. Use list_presets to find its ID.',
        404,
      );
    return {
      needs: ['library'],
      summary: 'Change study options for ' + s.name,
      state: s,
      stacks: [s.id],
      run: async () => {
        const day = studyDayKey(Date.now(), (await user(ctx)).preferences.timeZone);
        const o = p.options;
        const today = o.newLimitToday !== undefined || o.reviewLimitToday !== undefined;
        await ctx.db
          .update(stacks)
          .set({
            ...o,
            ...(today
              ? {
                  limitsTodayDay: day,
                  newLimitToday: o.newLimitToday === undefined && s.limitsTodayDay !== day ? null : o.newLimitToday,
                  reviewLimitToday:
                    o.reviewLimitToday === undefined && s.limitsTodayDay !== day ? null : o.reviewLimitToday,
                }
              : {}),
            updatedAt: Date.now(),
          })
          .where(eq(stacks.id, s.id));
        return { updated: true };
      },
    };
  },
);

const format = z.enum(['json', 'csv']);
const file = { stackId: id, format, content: z.string().max(5000000) };
for (const name of ['preview_import', 'import_cards'])
  define(
    name,
    name === 'preview_import'
      ? 'Check a JSON or CSV import and return a sample and previewId without saving cards. duplicates counts the cards left out because the stack or file already has them, and duplicateFronts names the first 50.'
      : 'Save cards from preview_import. Supply the same stackId, format and content with the returned previewId within 30 minutes.',
    'import',
    name === 'import_cards',
    { ...file, ...(name === 'import_cards' ? { previewId: id } : {}) },
    async (ctx, p) => {
      check(
        ctx.grant.rights.create === 'allow',
        'An import saves cards directly, and “Add cards directly” is off in reverb. Use submit_drafts instead, or ask the user to turn it on in Settings → Connections → Edit.',
        403,
      );
      const st = await stack(ctx, p.stackId);
      let parsed;
      try {
        parsed = getTransferAdapter(p.format)!.parse(p.content);
      } catch (err) {
        if (err instanceof ImportFieldError) throw new LibraryError(err.message);
        throw new LibraryError('Choose a valid JSON or CSV file with up to 5,000 cards.');
      }
      check(
        parsed.cards.length && parsed.cards.length <= MAX_IMPORT_CARDS,
        'Choose a valid stack file with up to 5,000 cards.',
      );
      const isNew = createExactFilter(await stackCards(ctx, st.id));
      const duplicateFronts: string[] = [];
      let duplicates = 0;
      const fresh = parsed.cards.filter((card) => {
        if (isNew(card)) return true;
        if (duplicates++ < 50) duplicateFronts.push(card.front);
        return false;
      });
      const previewId = digest([ctx.grant.revision, st.id, p.format, p.content, fresh]);
      if (name === 'import_cards')
        check(
          p.previewId === previewId && (await get(ctx.db, 'result', 'preview:' + ctx.grant.id + previewId)),
          'Preview this file before importing.',
        );
      const summary =
        cardCount(fresh.length) +
        ' to ' +
        st.name +
        ', ' +
        parsed.skipped +
        ' skipped' +
        (duplicates ? ', ' + duplicates + ' already there' : '');
      return {
        summary: name === 'import_cards' ? 'Import ' + summary : 'Preview ' + summary,
        state: [st, previewId],
        stacks: [st.id],
        needs: name === 'import_cards' ? ['create', 'library'] : ['library'],
        run: async () => {
          if (name === 'preview_import') {
            await put(
              ctx.db,
              'result',
              'preview:' + ctx.grant.id + previewId,
              true,
              ctx.userId,
              ctx.grant.id,
              Date.now() + 1800000,
            );
            return { previewId, summary, duplicates, duplicateFronts, sample: fresh.slice(0, 5) };
          }
          const ids = await makeCards(ctx.db, ctx.userId, st.id, fresh);
          const paused = ids.filter((_, i) => fresh[i].suspended);
          if (paused.length) await ctx.db.update(cards).set({ suspended: true }).where(inArray(cards.id, paused));
          if (ids.length) await rememberCards(ctx, ids);
          return { imported: ids.length, skipped: parsed.skipped, duplicates, duplicateFronts };
        },
      };
    },
  );
define(
  'export_stack',
  'Download one stack as JSON or CSV text. Images are excluded. Use get_image for individual images.',
  'export',
  false,
  { stackId: id, format },
  async (ctx, p) => {
    const st = await stack(ctx, p.stackId);
    const rows = await ctx.db.select().from(cards).where(eq(cards.stackId, st.id));
    return {
      summary: 'Export ' + st.name + ' · ' + rows.length + ' cards',
      needs: ['library'],
      state: rows,
      stacks: [st.id],
      run: async () => {
        const content = getTransferAdapter(p.format)!.serialize(
          st.name,
          rows.map(({ front, back, hint, cardType, suspended }) => ({ front, back, hint, cardType, suspended })),
        );
        check(Buffer.byteLength(content) <= 5000000, 'This export is too large. Export it in reverb.');
        return { format: p.format, content };
      },
    };
  },
);
for (const name of ['attach_image', 'get_image'])
  define(
    name,
    (name === 'get_image'
      ? 'Read an existing front or back image.'
      : 'Attach or replace a front or back image with base64 PNG, JPEG, GIF or WebP data up to 5 MiB.') +
      ' Supply cardId for a saved card or batchId and draftId for a draft.',
    name === 'get_image' ? 'library' : 'images',
    name === 'attach_image',
    {
      cardId: id.optional(),
      batchId: id.optional(),
      draftId: id.optional(),
      side: z.enum(['front', 'back']),
      ...(name === 'attach_image' ? { data: z.string().min(1).max(6990510) } : {}),
    },
    async (ctx, p) => {
      check(
        p.cardId ? !p.batchId && !p.draftId : p.batchId && p.draftId,
        'Supply either cardId or both batchId and draftId.',
      );
      const data = p.batchId ? await accessibleBatch(ctx, p.batchId) : null;
      const row = data
        ? data.rows.find((r) => r.id === p.draftId)
        : p.cardId
          ? (await readCards(ctx, [p.cardId]))[0]
          : null;
      check(row, 'Choose an available card or draft.');
      const side = p.side === 'front' ? 'frontImageId' : 'backImageId';
      const needs: Permission[] = data
        ? ['manageDrafts', ...data.needs]
        : name === 'attach_image'
          ? ['edit', 'library']
          : [];
      return {
        summary: (name === 'get_image' ? 'Read ' : 'Attach ') + p.side + ' image',
        state: row,
        needs,
        stacks: data?.stacks ?? [(row as Row).stackId],
        run: async () => {
          if (name === 'get_image') {
            const [file] = await ctx.db
              .select()
              .from(media)
              .where(and(eq(media.id, row[side] ?? ''), eq(media.userId, ctx.userId)));
            const path = file && mediaFileName(file);
            check(path, 'Image unavailable.', 404);
            return {
              mimeType: file.mimeType,
              data: (await readFile(join(getMediaDir(ctx.config), path))).toString('base64'),
            };
          }
          check(p.data && z.base64().safeParse(p.data).success, 'Supply valid base64 image data.');
          const { id } = await storeImage(ctx.db, ctx.config, ctx.userId, Buffer.from(p.data, 'base64'));
          if (data) {
            await ctx.db
              .update(aiDrafts)
              .set({ [side]: id, revision: sql`revision+1` })
              .where(eq(aiDrafts.id, row.id));
            await ctx.db
              .update(aiBoards)
              .set({ revision: data.board.revision + 1, updatedAt: Date.now() })
              .where(batchWhere(ctx.userId, data.board.batchId));
          } else {
            await ctx.db
              .update(cards)
              .set({ [side]: id, updatedAt: Date.now() })
              .where(eq(cards.id, row.id));
            await rememberCards(ctx, [row.id], [row as Row]);
          }
          return { attached: true };
        },
      };
    },
  );
