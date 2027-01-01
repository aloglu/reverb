import { randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  DEFAULT_PRESET_OPTIONS,
  parseCloze,
  extractClozeAnswers,
  diffTypedRecall,
  type Permission,
} from '@reverb/shared';
import {
  createPresetSchema,
  updatePresetSchema,
  stackStudyOptionsSchema,
  studyModeSchema,
  recallModeSchema,
  ratingSchema,
} from '@reverb/shared/schemas';
import { parseUserPreferences } from '../auth/session.js';
import { cards, media, stacks, studyPresets, aiBoards, aiDrafts, mcpRecords } from '../db/schema.js';
import { mediaFileName, getMediaDir, imageRow, storeImage } from '../routes/media.js';
import { imageLink, loadImages } from '../services/imageLinks.js';
import { recordReview, undoReview } from '../routes/study.js';
import { createExactFilter } from '../services/duplicates.js';
import { loadStudyPlanInput, planFor, studyDayKey } from '../services/studyPlan.js';
import { ensureDefaultPreset, schedulerForStack, presetValues } from '../services/presets.js';
import { describeValues } from '../services/history.js';
import { previewIntervals } from '../services/fsrs.js';
import { getTransferAdapter, ImportFieldError, MAX_IMPORT_CARDS } from '../services/transfer/index.js';
import { LibraryError, batchWhere, check, digest, makeCards } from '../services/library.js';
import {
  allowed,
  cardCount,
  checkNotOff,
  define,
  id,
  readCards,
  rememberCards,
  showCards,
  showFields,
  stack,
  type Context,
  type ImageTarget,
  stackCards,
  type Row,
  accessibleBatch,
} from './actions.js';
import { get, put, drop, member } from './store.js';

async function user(ctx: Context) {
  return { id: ctx.userId, preferences: parseUserPreferences((await member(ctx.db, ctx.userId)).preferencesJson) };
}
const study = {
  stackId: id.optional().describe('Omit to study all stacks, as Today does in reverb.'),
  mode: studyModeSchema
    .default('fsrs')
    .describe('fsrs is the daily review: the cards due today, and ratings change when they come back. free is Free Practice: any card, and the schedule stays the same.'),
  recall: recallModeSchema
    .default('flip')
    .describe('flip: the learner recalls the answer and then sees it. type: the learner writes the answer, and you send it to reveal_answer.'),
  // Until 0.6.0 an assistant chose who rates. Permissions decide now, but a cached tool list can still send this.
  grading: z.unknown().optional().meta({ deprecated: true, description: 'Ignored. Do not send it.' }),
};
/** A rating that changes the schedule needs the learner, unless both permissions let the assistant send it. */
const learnerRates = (ctx: Context, mode: string) =>
  mode === 'fsrs' && !(ctx.grant.rights.rate === 'allow' && ctx.grant.rights.automatic === 'allow');
type Study = Omit<z.infer<z.ZodObject<typeof study>>, 'grading'> & {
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
        .orderBy(sql`random()`)
    )
      .map((r) => r.id)
      .filter((id) => !s.done.includes(id));
  const plan = await loadStudyPlanInput(ctx.db, ctx.userId, (await user(ctx)).preferences, Date.now(), s.stackId);
  return planFor(plan, !s.stackId);
}
const questionOf = (row: Row) =>
  parseCloze(row.front)
    .map((seg) => (seg.type === 'blank' ? '[…]' : seg.value))
    .join('');
const answerOf = (row: Row) => (row.cardType === 'cloze' ? extractClozeAnswers(row.front).join(' ') : row.back);
async function current(ctx: Context, s: Study) {
  const item = s.current;
  check(item, 'Call next_card first.', 409);
  const [row] = await readCards(ctx, [item.id]);
  check(!row.suspended && item.hash === digest(row), 'The card changed. Request the next card.', 409);
  return row;
}
define(
  'start_study',
  'Open a study session with the user and return its sessionId. For each card call next_card and ask the question, then reveal_answer after the user answers, then submit_rating. If confirmRatings is true, the user confirms each rating in a dialog.',
  'library',
  true,
  study,
  async (ctx, p) => {
    const only = p.stackId ? await stack(ctx, p.stackId) : null;
    // Say it now, not after the learner has answered the first card.
    if (p.mode === 'fsrs') checkNotOff(ctx, ['rate']);
    const needs: Permission[] = p.mode === 'free' ? ['practice'] : ['progress'];
    return {
      summary: 'Start ' + (p.mode === 'free' ? 'Free Practice' : 'daily review') + (only ? ' of ' + only.name : ''),
      details: '',
      needs,
      stacks: p.stackId ? [p.stackId] : (await allowed(ctx)).map((r) => r.id),
      run: async () => {
        const { grading: _, ...options } = p;
        const s: Study = { ...options, id: randomUUID(), connectionId: ctx.grant.id, done: [] };
        const queue = await candidates(ctx, s);
        await saveStudy(ctx, s);
        return { sessionId: s.id, available: queue.length, confirmRatings: learnerRates(ctx, s.mode) };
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
      details: '',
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
          question: questionOf(card),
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
    const expected = answerOf(row);
    return {
      summary: 'Reveal the answer',
      details: '',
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
  'After reveal_answer, submit 1 Again, 2 Hard, 3 Good or 4 Easy. If the user says a rating, send that one and never your own instead. If they do not, suggest one from their answer. If a dialog opens, the user confirms or corrects the rating there. Use undo_review to correct a wrong rating.',
  'library',
  true,
  { sessionId: id, rating: ratingSchema.optional() },
  async (ctx, p) => {
    const s = await session(ctx, p.sessionId);
    const row = await current(ctx, s);
    const requireChoice = learnerRates(ctx, s.mode);
    check(requireChoice || p.rating, 'Supply a rating.');
    const suggestion = p.rating ? ['', 'Again', 'Hard', 'Good', 'Easy'][p.rating] : 'Choose your rating';
    check(s.current?.revealed, 'Reveal the answer first.');
    const needs: Permission[] = s.mode === 'free' ? ['practice'] : ['rate', 'progress'];
    return {
      summary:
        (s.mode === 'free' ? 'Log practice' : 'Rate card') + ' · ' + row.front.slice(0, 100) + ' · ' + suggestion,
      stacks: [row.stackId],
      state: { row, s },
      needs,
      requireChoice,
      suggested: p.rating,
      details: 'Question: ' + (questionOf(row) || 'Picture card') + '\nAnswer: ' + (answerOf(row) || 'Picture'),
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
      details: '',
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
      details: '',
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
    details: '',
    run: async () => {
      const id = randomUUID(),
        now = Date.now();
      await ctx.db
        .insert(studyPresets)
        .values({ ...DEFAULT_PRESET_OPTIONS, id, name: p.name, userId: ctx.userId, createdAt: now, updatedAt: now });
      ctx.done = { icon: 'options', summary: 'Created the preset ' + p.name };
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
        summary: (remove ? 'Delete ' : 'Update ') + entry.row.name + ' for ' + (entry.uses.map((s) => s.name).join(', ') || 'no stacks'),
        details: p.options ? showFields(p.options, entry.row) : '',
        state: entry,
        stacks: entry.uses.map((s) => s.id),
        run: async () => {
          if (remove) await ctx.db.delete(studyPresets).where(eq(studyPresets.id, p.presetId));
          else
            await ctx.db
              .update(studyPresets)
              .set({ ...p.options, updatedAt: Date.now() })
              .where(eq(studyPresets.id, p.presetId));
          ctx.done = remove
            ? { icon: 'options', summary: 'Deleted the preset ' + entry.row.name }
            : describeValues('preset', entry.row.name, presetValues(entry.row, { ...entry.row, ...p.options }));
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
    const { presetId, ...limits } = p.options;
    const all = presetId === undefined ? [] : await presets(ctx);
    const nameOf = (id: string | null) => all.find((e) => (id ? e.row.id === id : e.row.isDefault))?.row.name;
    // The limits for today count only on the day they were set.
    const day = studyDayKey(Date.now(), (await user(ctx)).preferences.timeZone);
    const now = s.limitsTodayDay === day ? s : { ...s, newLimitToday: null, reviewLimitToday: null };
    if (presetId) check(nameOf(presetId), 'Preset not found. Use list_presets to find its ID.', 404);
    return {
      needs: ['library'],
      summary: 'Change study options for ' + s.name,
      details: [
        presetId === undefined ? '' : `Preset: ${nameOf(s.presetId) ?? 'none'} → ${nameOf(presetId)}`,
        showFields(limits, now),
      ].filter(Boolean).join('\n'),
      state: s,
      stacks: [s.id],
      run: async () => {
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
        const was: Record<string, unknown> = now;
        const shown = (v: unknown) => (v === null ? 'Not set' : String(v));
        ctx.done = describeValues('stack', s.name, [
          ...(presetId === undefined ? [] : [{ label: 'Preset', before: nameOf(s.presetId) ?? 'Default', after: nameOf(presetId)! }]),
          ...Object.entries(limits).flatMap(([key, v]) => (v === undefined ? [] : [{ label: limitNames[key], before: shown(was[key]), after: shown(v) }])),
        ].filter((v) => v.before !== v.after));
        return { updated: true };
      },
    };
  },
);

const limitNames: Record<string, string> = {
  newLimit: 'New per Day',
  reviewLimit: 'Daily Reviews',
  newLimitToday: 'New Today',
  reviewLimitToday: 'Reviews Today',
};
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
        details: showCards(fresh),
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
          else ctx.done = null;
          if (ctx.done) {
            ctx.done.summary = ctx.done.summary.replace('Added', 'Imported');
            ctx.done.plain = ctx.done.plain?.replace('Added', 'Imported');
          }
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
      details: 'Format: ' + p.format,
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
/** A first image can arrive while the user types. Replacing one invalidates old edits to that image. */
async function putOnDrafts(ctx: Context, batchId: string, images: { id: string; side: ImageSide; mediaId: string }[]) {
  for (const { id, side, mediaId } of images)
    await ctx.db.update(aiDrafts).set({
      [side]: mediaId,
      revision: sql`revision + (${aiDrafts[side]} IS NOT NULL)`,
    }).where(eq(aiDrafts.id, id));
  await ctx.db
    .update(aiBoards)
    .set({ revision: sql`revision+1`, updatedAt: Date.now() })
    .where(batchWhere(ctx.userId, batchId));
}
type ImageSide = 'frontImageId' | 'backImageId';
const sideOf = (side: 'front' | 'back'): ImageSide => (side === 'front' ? 'frontImageId' : 'backImageId');

define(
  'add_images',
  'Put images from the web on cards or drafts. reverb downloads each link once and keeps its own copy. Use draftId from submit_drafts, or cardId for a saved card, not both in one call. Give the https address of an image file (PNG, JPEG, GIF or WebP, up to 5 MB, best about 1000 pixels wide), for example from Wikimedia Commons. Take links from a page or a search result: do not guess them. Images in failed were not added: tell the user, or try another link. Then look at the images with get_image, because a link can show something else.',
  'images',
  true,
  {
    images: z
      .array(
        z.strictObject({
          cardId: id.optional(),
          draftId: id.optional(),
          side: z.enum(['front', 'back']),
          url: z.string().trim().min(1).max(2048),
          replace: z.boolean().default(false).describe('Set to true to change an image that is there already.'),
        }),
      )
      .min(1)
      .max(20),
  },
  async (ctx, p) => {
    const onDrafts = !!p.images[0].draftId;
    check(
      p.images.every((i) => !!i.draftId === onDrafts && !!i.cardId === !onDrafts),
      'Give each image a draftId or a cardId, the same kind for all images in one call.',
    );
    const targetOf = (i: (typeof p.images)[number]) => (i.draftId ?? i.cardId)!;
    check(
      new Set(p.images.map((i) => targetOf(i) + i.side)).size === p.images.length,
      'Give at most one image for each side of a card.',
    );
    const images = p.images.map((image, i) => {
      const url = imageLink(image.url);
      check(url, `Link ${i + 1} is not the https address of an image on a website.`);
      return { ...image, url, side: image.side, key: sideOf(image.side), target: targetOf(image) };
    });
    const loaded = ctx.loaded as Awaited<ReturnType<typeof loadForUser>>['data'] | undefined;
    // Each pass can narrow the list. A newly eligible side never joins it, even for the same URL.
    const expected = loaded?.targets ?? ctx.approvedImages;
    const ids = [...new Set((expected ?? images).map((i) => i.target))];
    const batchOf = new Map<string, string>();
    const stackOf = new Map<string, string | null>();
    const other = new Set<string>();
    let rows: { id: string; front: string; frontImageId: string | null; backImageId: string | null }[];
    if (onDrafts) {
      const found = await ctx.db
        .select()
        .from(aiDrafts)
        .where(and(eq(aiDrafts.userId, ctx.userId), inArray(aiDrafts.id, ids)));
      for (const batchId of new Set(found.map((r) => r.batchId))) {
        const batch = await accessibleBatch(ctx, batchId);
        if (batch.needs.length) other.add(batchId);
        stackOf.set(batchId, batch.board.stackId);
      }
      found.forEach((r) => batchOf.set(r.id, r.batchId));
      rows = found;
    } else {
      const found = expected
        ? await ctx.db.select().from(cards).where(and(eq(cards.userId, ctx.userId), inArray(cards.id, ids)))
        : await readCards(ctx, ids);
      found.forEach((r) => stackOf.set(r.id, r.stackId));
      rows = found;
    }

    const byId = new Map(rows.map((r) => [r.id, r]));
    const targets: ImageTarget[] = [];
    const problem = (i: (typeof images)[number]) => {
      const before = expected?.find((t) => t.target === i.target && t.side === i.side && t.url === i.url);
      if (expected && !before) return 'This side was not selected for download. Request it again.';
      const row = byId.get(i.target);
      if (!row) return onDrafts
        ? 'This draft is not in Drafts any more. If the user added it, find the card with search_cards and use cardId.'
        : 'This card is no longer available.';
      const previous = row[i.key];
      if (previous && !i.replace) return 'This side has an image already. Set replace to true only if the user wants to change it.';
      const batchId = batchOf.get(i.target);
      const stackId = stackOf.get(batchId ?? i.target)!;
      const otherDrafts = !!batchId && other.has(batchId);
      if (before && (before.previous !== previous || before.stackId !== stackId ||
          before.batchId !== batchId || before.otherDrafts !== otherDrafts))
        return 'The image or its destination changed. Check this side and try again.';
      targets.push({ target: i.target, side: i.side, url: i.url, previous, front: row.front, stackId, batchId, otherDrafts });
      return null;
    };
    const fail = (i: Pick<ImageTarget, 'target' | 'side' | 'url'>, reason: string) => ({
      [onDrafts ? 'draftId' : 'cardId']: i.target,
      side: i.side,
      url: i.url,
      reason,
    });
    const reasons = images.map((i, n) => loaded?.reasons[n] ?? problem(i));
    const failed = images.flatMap((i, n) => reasons[n] ? [fail(i, reasons[n])] : []);
    check(targets.length, failed[0]?.reason ?? 'There is nothing to add.', 409);

    // Keep the original preview and permission scope even if one of its targets has since changed.
    const shown = ctx.approvedImages ?? expected ?? targets;
    const preview = shown.map(({ front, side, url, previous }) => ({ front, side, url, replaces: !!previous }));
    const batches = [...new Set(shown.map((t) => t.batchId).filter(Boolean))].sort();
    const needs: Permission[] = onDrafts ? [] : ['edit', 'library'];
    if (onDrafts) {
      if (shown.some((t) => t.otherDrafts)) needs.push('otherDrafts');
      if (needs.length || images.some((i) => i.replace)) needs.push('manageDrafts');
    }
    return {
      summary: onDrafts ? 'Add images to drafts' : 'Add images to cards',
      // The whole link shows: the site alone does not say what the assistant sends to it.
      details: preview
        .map((i, n) => `${n + 1}. ${i.replaces ? 'Replace' : 'Add'} ${i.side} image · ${i.front || 'Picture card'}\n${i.url}`)
        .join('\n'),
      preview: { kind: 'images', images: preview },
      imageTargets: targets,
      stacks: [...new Set(shown.flatMap((t) => t.stackId ? [t.stackId] : []))],
      temporaryScope: digest([batches, shown.some((t) => !!t.previous)]),
      needs,
      load: (signal) => loadForUser(ctx, targets, reasons, signal),
      run: async () => {
        const { files, used } = loaded!;
        const added: { id: string; side: ImageSide; mediaId: string }[] = [];
        for (const i of targets) {
          const image = files.get(i.url)!;
          if (typeof image === 'string') {
            failed.push(fail(i, image));
            continue;
          }
          if (!used.has(image.id)) await ctx.db.insert(media).values(image);
          used.add(image.id);
          added.push({ id: i.target, side: sideOf(i.side), mediaId: image.id });
        }
        if (!added.length) ctx.done = null;
        else if (onDrafts) {
          for (const batchId of new Set(added.map((a) => batchOf.get(a.id)!)))
            await putOnDrafts(ctx, batchId, added.filter((a) => batchOf.get(a.id) === batchId));
          ctx.done = { icon: 'image', drafts: true, summary: 'Added ' + (added.length === 1 ? '1 image' : added.length + ' images') + ' to drafts' };
        } else {
          const changed = [...new Set(added.map((a) => a.id))];
          const before = await readCards(ctx, changed);
          for (const { id, side, mediaId } of added)
            await ctx.db.update(cards).set({ [side]: mediaId, updatedAt: Date.now() }).where(eq(cards.id, id));
          await rememberCards(ctx, changed, before);
        }
        return { added: added.length, failed };
      },
    };
  },
);

/** One set of downloads at a time for each member: the images are in memory until they are saved. */
const loading = new Set<string>();
async function loadForUser(ctx: Context, targets: ImageTarget[], reasons: (string | null)[], signal?: AbortSignal) {
  check(!loading.has(ctx.userId), 'Other images are still being added. Try again in a moment.', 429);
  loading.add(ctx.userId);
  const files = new Map<string, ReturnType<typeof imageRow> | string>();
  const used = new Set<string>();
  const dir = getMediaDir(ctx.config);
  const cleanup = async (committed: boolean) => {
    for (const row of files.values()) {
      if (typeof row === 'string' || (committed && used.has(row.id))) continue;
      // The daily orphan check also covers a crash or a failed unlink.
      await unlink(join(dir, mediaFileName(row)!)).catch(() => {});
    }
  };
  try {
    const images = await loadImages(targets.map((t) => t.url), signal, ctx.openImage);
    await mkdir(dir, { recursive: true });
    // Cleanup leaves new files alone for a day. Backups include only committed rows,
    // so the whole file must be in place before the transaction can publish it.
    for (const [url, image] of images) {
      if (typeof image === 'string') {
        files.set(url, image);
        continue;
      }
      const row = imageRow(ctx.userId, image);
      files.set(url, row);
      await writeFile(join(dir, mediaFileName(row)!), image, { signal });
    }
    return { data: { targets, reasons, files, used }, cleanup };
  } catch (error) {
    await cleanup(false);
    throw error;
  } finally {
    loading.delete(ctx.userId);
  }
}

for (const name of ['attach_image', 'get_image'])
  define(
    name,
    (name === 'get_image'
      ? 'Read an existing front or back image.'
      : 'For programs that send the file itself: attach or replace a front or back image with base64 PNG, JPEG, GIF or WebP data up to 5 MiB. For an image from the web use add_images: an assistant cannot write out a photo as text.') +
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
      const side = sideOf(p.side);
      const file = name === 'get_image' && row[side]
        ? (await ctx.db.select().from(media).where(and(eq(media.id, row[side]), eq(media.userId, ctx.userId))))[0]
        : undefined;
      const fileName = file && mediaFileName(file);
      const dir = getMediaDir(ctx.config);
      // To look at an image in its own draft, an assistant needs no second permission.
      const own = name === 'get_image' && !data?.needs.length;
      const needs: Permission[] = data
        ? [...(own ? [] : ['manageDrafts' as const]), ...data.needs]
        : name === 'attach_image'
          ? ['edit', 'library']
          : [];
      return {
        summary: (name === 'get_image' ? 'Read ' : 'Attach ') + p.side + ' image',
        details: 'Card: ' + (row.front || 'Picture card'),
        // As in update_drafts: later text can be the user's own.
        formDetails: data && ('revision' in row && row.revision > 1 || data.needs.length) ? '' : undefined,
        state: row,
        needs,
        stacks: data?.stacks ?? [(row as Row).stackId],
        temporaryScope: data?.board.batchId,
        load:
          name === 'get_image' && file && fileName
            ? async (signal) => {
                try {
                  const data = (await readFile(join(dir, fileName), { signal })).toString('base64');
                  return { data: { id: file.id, mimeType: file.mimeType, data }, cleanup: async () => {} };
                } catch (err) {
                  if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT')
                    return { data: { id: file.id, missing: true }, cleanup: async () => {} };
                  throw err;
                }
              }
            : undefined,
        run: async () => {
          if (name === 'get_image') {
            check(file && fileName, 'Image unavailable.', 404);
            const loaded = ctx.loaded as { id: string; mimeType?: string; data?: string; missing?: boolean } | undefined;
            check(loaded && loaded.id === file.id, 'The image changed. Try again.', 409);
            check(!loaded.missing && loaded.data !== undefined && loaded.mimeType, 'Image unavailable.', 404);
            return { mimeType: loaded.mimeType, data: loaded.data };
          }
          check(p.data && z.base64().safeParse(p.data).success, 'Supply valid base64 image data.');
          const { id } = await storeImage(ctx.db, ctx.config, ctx.userId, Buffer.from(p.data, 'base64'));
          if (data) {
            await putOnDrafts(ctx, data.board.batchId, [{ id: row.id, side, mediaId: id }]);
            ctx.done = { icon: 'image', drafts: true, summary: 'Added 1 image to drafts' };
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
