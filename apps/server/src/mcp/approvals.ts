import { notify } from '../services/notifications.js';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  defaultPolicy,
  ratingSchema,
  type Activity,
  type Approval,
  type ApprovalReview,
  type Connection,
} from '@reverb/shared';
import { getSessionUser, parseUserPreferences } from '../auth/session.js';
import { cards, mcpRecords, retainedMedia, trash } from '../db/schema.js';
import { undoReview } from '../routes/study.js';
import { check, DAY, digest, restoreEvent, retain, trashCards } from '../services/library.js';
import { checkNotOff, define, id, readCards, showFields, stack, tools, type Context, type Operation, type Undo } from './actions.js';
import { connection, drop, get, member, put } from './store.js';
import './learning.js';
import './trash.js';

export type Services = Pick<Context, 'handle' | 'config' | 'boards' | 'openImage'>;

/** Thrown out of the transaction, which takes back everything in it, to do an operation's slow work first. */
class LoadFirst extends Error {
  constructor(readonly load: NonNullable<Operation['load']>) {
    super();
  }
}
/**
 * Run `fn` in a transaction. If its operation has slow work, do that work
 * between two transactions, because all other requests wait for an open one.
 * The second one checks permissions, approval and items again.
 */
async function inTransaction<T>(handle: Services['handle'], fn: (loaded?: unknown) => Promise<T>, signal?: AbortSignal) {
  try {
    return await handle.transaction(() => fn());
  } catch (error) {
    if (!(error instanceof LoadFirst)) throw error;
    const loaded = await error.load(signal);
    let committed = false;
    try {
      const result = await handle.transaction(async () => {
        signal?.throwIfAborted();
        const value = await fn(loaded.data);
        signal?.throwIfAborted();
        return value;
      });
      committed = true;
      return result;
    } finally {
      await loaded.cleanup(committed);
    }
  }
}
type Entry = Activity & { undo?: Undo; userId: string; revision: number };
type Pending = {
  view: Approval;
  /** What the owner sees in reverb, if the form leaves something out. */
  ownerDetails?: string;
  hasPreview?: boolean;
  imageTargets?: Operation['imageTargets'];
  tool: string;
  input: Record<string, unknown>;
  state: string;
  userId: string;
  key: string;
  hash: string;
};
type Receipt = {
  inlineAnswer?: string;
  read?: Pick<Pending, 'tool' | 'input' | 'state'> & { resultHash: string };
  cardId?: string;
  hash: string;
  approvalId?: string;
  result?: object;
  revision: number;
};
export const decision = z.object({
  allow: z.boolean(),
  hour: z.boolean().optional(),
  rating: ratingSchema.optional(),
  /** The form closed without an answer, for example because the app could not show it. */
  unanswered: z.boolean().optional(),
});
/** The longest message that Claude shows whole. */
const MAX_FORM_MESSAGE = 4000;
/** What a form says. Claude shows it as one paragraph, so a mark stands where a line ends. */
export const formMessage = ({ summary, name, details }: Pick<Approval, 'summary' | 'name' | 'details'>) =>
  details
    ? summary + '.\nReview the following data from ' + name + ':\n' + details.replace(/\n+/g, (end) => ' ·' + end)
    : summary;
type Answer = z.infer<typeof decision>;
export type Reply = { result: object } | { approval: Approval; rating: boolean };

async function prepareUndo(ctx: Context, eventId: string, owner = false): Promise<Operation> {
  const { db, userId, grant } = ctx;
  const entry = await get<Entry>(db, 'activity', eventId);
  check(
    entry?.userId === userId &&
      entry.undo &&
      (owner || (entry.connectionId === grant.id && entry.revision === grant.revision)),
    'Undo is no longer available.',
    409,
  );
  const undo = entry.undo;
  const summary = 'Undo · ' + entry.summary;
  const details = '';
  if (undo.type === 'restore') {
    const [row] = await db
      .select()
      .from(trash)
      .where(and(eq(trash.id, undo.eventId), eq(trash.userId, userId)));
    check(row, 'This item is no longer in Trash.', 409);
    const data = JSON.parse(row.payload);
    const ids: string[] = data.cards.map((c: { stackId: string }) => c.stackId);
    if (data.stack) ids.push(data.stack.id);
    if (data.board?.stackId) ids.push(data.board.stackId);
    return { summary, details, state: row, stacks: ids, run: () => restoreEvent(db, userId, row.id) };
  }
  if (undo.type === 'review') {
    const [row] = await readCards(ctx, [undo.cardId]);
    check(digest([row]) === undo.after, 'The card changed after this review.', 409);
    return {
      summary,
      details,
      stacks: [row.stackId],
      state: row,
      run: async () => {
        await undoReview(
          db,
          ctx.handle.transaction,
          { id: userId, preferences: parseUserPreferences((await member(db, userId)).preferencesJson) },
          { reviewLogId: undo.reviewLogId },
        );
        return { undone: true };
      },
    };
  }
  const rows = await readCards(ctx, undo.ids);
  check(undo.after === digest(rows), 'A card changed after this action.', 409);
  const destinations = [...new Set(undo.before.map((c) => c.stackId))];
  for (const s of destinations) await stack(ctx, s);
  return {
    summary,
    details,
    state: rows,
    stacks: [...destinations, ...rows.map((c) => c.stackId)],
    run: async () => {
      if (!undo.before.length) await trashCards(db, userId, { ids: undo.ids }, owner ? 'You' : grant.name);
      for (const { id, stackId, front, back, cardType, hint, suspended, frontImageId, backImageId } of undo.before) {
        await db
          .update(cards)
          .set({ stackId, front, back, cardType, hint, suspended, frontImageId, backImageId, updatedAt: Date.now() })
          .where(eq(cards.id, id));
      }
      return { undone: true };
    },
  };
}
async function undoOperation(ctx: Context, eventId: string, owner = false) {
  const op = await prepareUndo(ctx, eventId, owner);
  return {
    ...op,
    run: async () => {
      const result = await op.run();
      await ctx.db
        .update(mcpRecords)
        .set({ value: sql`json_remove(json_set(value,'$.undoable',json('false'),'$.outcome','Undone'),'$.undo')` })
        .where(and(eq(mcpRecords.kind, 'activity'), eq(mcpRecords.id, eventId)));
      await ctx.db.delete(retainedMedia).where(eq(retainedMedia.eventId, eventId));
      return result;
    },
  };
}
define(
  'undo_action',
  'Use the activityId from this connection to undo an eligible change while the affected items are unchanged. Use undo_review for the latest session rating.',
  'undo',
  true,
  { activityId: id },
  (ctx, p) => undoOperation(ctx, p.activityId),
);

const temporaryKey = (ctx: Context, name: string, op: Operation) =>
  digest([ctx.grant.id, ctx.grant.revision, name, op.needs, [...new Set(op.stacks)].sort(), op.temporaryScope]);
const fingerprint = (ctx: Context, op: Operation) =>
  digest([ctx.grant.revision, op.needs, op.stacks, op.summary, op.state]);
function rights(ctx: Context, keys: (keyof Connection['rights'])[]) {
  checkNotOff(ctx, keys);
  return keys.some((k) => ctx.grant.rights[k] === 'ask');
}
async function saveResult(ctx: Context, key: string, r: Receipt) {
  await put(ctx.db, 'result', key, r, ctx.userId, ctx.grant.id, Date.now() + DAY);
}
async function execute(ctx: Context, name: string, op: Operation, answer?: Answer) {
  if (op.load && ctx.loaded === undefined) throw new LoadFirst(op.load);
  const result = await op.run(answer?.rating);
  if (name === 'submit_drafts' && 'batchId' in result)
    await notify(ctx.db, ctx.userId, 'drafts', String(result.batchId));
  if (!tools.get(name)!.write || ['start_study', 'end_study', 'next_card', 'reveal_answer'].includes(name))
    return result;
  const id = randomUUID(),
    time = Date.now();
  const entry: Entry = {
    id,
    time,
    revision: ctx.grant.revision,
    name: ctx.grant.name,
    userId: ctx.userId,
    connectionId: ctx.grant.id,
    summary:
      op.requireChoice && answer?.rating
        ? op.summary.replace(/ · [^·]*$/, ' · ' + ['', 'Again', 'Hard', 'Good', 'Easy'][answer.rating])
        : op.summary.slice(0, 250),
    outcome: 'Completed',
    undoable: !!ctx.undo,
    undo: ctx.undo,
  };
  await put(ctx.db, 'activity', id, entry, ctx.userId, ctx.grant.id, time + 30 * DAY);
  if (!['submit_drafts', 'update_drafts', 'discard_batch'].includes(name))
    await put(ctx.db, 'libraryRevision', ctx.userId, id, ctx.userId);
  if (ctx.undo?.type === 'cards') await retain(ctx.db, id, ctx.undo.before);
  return { ...result, activityId: id };
}

async function resolve(ctx: Context, p: Pending, answer: Answer) {
  const { view, tool: name } = p;
  check(
    view.expiresAt > Date.now() && view.connectionId === ctx.grant.id && p.userId === ctx.userId,
    'Request expired.',
    409,
  );
  await drop(ctx.db, 'pending', view.id);
  let result: object = answer.unanswered
    ? { status: 'unanswered', message: 'The user did not answer, and nothing changed. Tell them, and ask before you try again with a new requestId.' }
    : { status: 'declined' };
  if (answer.allow) {
    const tool = tools.get(name)!;
    rights(ctx, [tool.permission]);
    if (name === 'add_images') {
      check(p.imageTargets, 'Request a new image approval.', 409);
      ctx.approvedImages = p.imageTargets;
    }
    const op = await tool.prepare(ctx, p.input);
    rights(ctx, op.needs ?? []);
    check(p.state === fingerprint(ctx, op), 'The item or its permissions changed. Request a new approval.', 409);
    check(!op.requireChoice || answer.rating, 'Choose a rating.');
    check(op.requireChoice || answer.rating === undefined, 'This action does not accept a rating.');
    check(!answer.hour || view.canRemember, 'Only a single approval is available.');
    if (answer.hour)
      await put(ctx.db, 'temporary', temporaryKey(ctx, name, op), true, ctx.userId, ctx.grant.id, Date.now() + 3600000);
    result = await execute(ctx, name, op, answer);
  }
  // Read results can contain entire stacks or images. Recheck access on
  // retrieval instead of retaining a copy after a move or deletion.
  const read = answer.allow && !tools.get(name)!.write && name !== 'preview_import';
  const cardId = answer.allow ? await studyCard(ctx, name, p.input) : undefined;
  await saveResult(ctx, p.key, {
    ...(read
      ? { read: { tool: name, input: p.input, state: p.state, resultHash: digest(result) } }
      : { result, cardId }),
    hash: p.hash,
    inlineAnswer: view.form ? digest([view.id, answer]) : undefined,
    revision: ctx.grant.revision,
  });
  await put(
    ctx.db,
    'result',
    'status:' + view.id,
    { key: p.key, connectionId: ctx.grant.id },
    ctx.userId,
    ctx.grant.id,
    Date.now() + DAY,
  );
  return result;
}

async function studyCard(ctx: Context, name: string, input: Record<string, unknown>) {
  if (name !== 'next_card' && name !== 'reveal_answer') return;
  return (await get<{ current?: { id: string } }>(ctx.db, 'study', String(input.sessionId)))?.current?.id;
}
async function replay(ctx: Context, receipt: Receipt) {
  if (receipt.cardId) await readCards(ctx, [receipt.cardId]);
  if (!receipt.read) return receipt.result;
  const { tool: name, input, state } = receipt.read;
  const tool = tools.get(name)!;
  check(!tool.write, 'Invalid receipt.');
  rights(ctx, [tool.permission]);
  const op = await tool.prepare(ctx, input);
  rights(ctx, op.needs ?? []);
  check(state === fingerprint(ctx, op), 'This request changed. Request a new approval.', 409);
  const result = await op.run();
  check(digest(result) === receipt.read.resultHash, 'The result changed. Request a new approval.', 409);
  return result;
}
export async function call(
  services: Services,
  grant: Connection,
  name: string,
  args: unknown,
  form: boolean,
  response?: { id: string; answer: Answer },
  signal?: AbortSignal,
): Promise<Reply> {
  const { handle } = services;
  return inTransaction(handle, async (loaded) => {
    signal?.throwIfAborted();
    const db = handle.db;
    const active = await connection(db, grant.id, grant.userId);
    check(active.revision === grant.revision, 'Permissions changed. Reconnect.', 403);
    const ctx: Context = { ...services, db, grant: active, userId: grant.userId, loaded };
    if (name === 'get_request_status') {
      const { approvalId } = z.object({ approvalId: id }).parse(args);
      const pending = await get<Pending>(db, 'pending', approvalId);
      if (pending?.view.connectionId === grant.id) return { result: { status: 'pending' } };
      const status = await get<{ key: string; connectionId: string }>(db, 'result', 'status:' + approvalId);
      const receipt = status?.connectionId === grant.id && (await get<Receipt>(db, 'result', status.key));
      return {
        result: (receipt && receipt.revision === active.revision && (await replay(ctx, receipt))) || {
          status: 'unavailable',
        },
      };
    }
    // Apply the current policy on the server, even for assistants with a cached tool list.
    if (name === 'create_cards' && active.rights.create !== 'allow') {
      const { requestId, stackId, cards } = tools.get(name)!.schema.parse(args);
      name = 'submit_drafts';
      args = { requestId, stackId, drafts: cards };
    }
    const tool = tools.get(name);
    check(tool, 'Unknown tool.');
    const ask = rights(ctx, [tool.permission]);
    const input = tool.schema.parse(args);
    const hash = digest([name, input]);
    const key = digest([grant.id, tool.write ? input.requestId : (response?.id ?? randomUUID())]);
    if (response) {
      const answer = decision.parse(response.answer);
      const p = await get<Pending>(db, 'pending', response.id);
      // The reply can be lost after the transaction commits. Replay only the same decision.
      if (form && !p && tool.write) {
        const saved = await get<Receipt>(db, 'result', key);
        if (
          saved?.result &&
          saved.hash === hash &&
          saved.revision === active.revision &&
          saved.inlineAnswer === digest([response.id, answer])
        )
          return { result: (await replay(ctx, saved))! };
      }
      check(
        form && p && p.view.form && p.hash === hash && p.view.connectionId === grant.id,
        'Invalid or expired form.',
        409,
      );
      const result = await resolve(ctx, p, answer);
      signal?.throwIfAborted();
      return { result };
    }
    const old = tool.write ? await get<Receipt>(db, 'result', key) : undefined;
    if (old) {
      check(
        old.hash === hash && old.revision === active.revision,
        'Request ID already used. Check activity before trying again.',
        409,
      );
      if (old.result) return { result: (await replay(ctx, old))! };
      const p = await get<Pending>(db, 'pending', old.approvalId!);
      check(p, 'Approval expired. Use a new request ID.', 409);
      if (p.view.form && !form) {
        p.view.form = false;
        p.view.details = p.ownerDetails ?? p.view.details;
        await notify(db, ctx.userId, 'approvals', p.view.id, p.view.expiresAt);
        await put(db, 'pending', p.view.id, p, ctx.userId, grant.id, p.view.expiresAt);
      }
      return { approval: p.view, rating: p.view.rating };
    }
    const op = await tool.prepare(ctx, input);
    const askMore = rights(ctx, op.needs ?? []);
    const approved = await get(db, 'temporary', temporaryKey(ctx, name, op));
    if (op.requireChoice || ((ask || askMore) && !approved)) {
      const [count] = await db
        .select({ n: sql<number>`count(*)` })
        .from(mcpRecords)
        .where(
          and(eq(mcpRecords.kind, 'pending'), eq(mcpRecords.connectionId, grant.id), sql`expires_at > ${Date.now()}`),
        );
      check(count.n < 20, 'Finish pending approvals first.', 429);
      const id = randomUUID(),
        expiresAt = Date.now() + 600000;
      const details = op.details ?? showFields(input);
      const inForm = op.formDetails ?? details;
      const useForm =
        form &&
        active.rights.library === 'allow' &&
        (!op.needs?.includes('otherDrafts') || active.rights.otherDrafts === 'allow') &&
        formMessage({ summary: op.summary, name: grant.name, details: inForm }).length <= MAX_FORM_MESSAGE;
      const view: Approval = {
        id,
        connectionId: grant.id,
        name: grant.name,
        summary: op.summary,
        details: useForm ? inForm : details,
        expiresAt,
        canRemember:
          !op.requireChoice &&
          !['trash_cards', 'trash_stack', 'discard_batch', 'import_cards', 'export_stack', 'delete_preset'].includes(
            name,
          ),
        // An assistant sees the form contents before the owner can answer.
        // Keep private names, previous text and other sources in reverb until approved.
        form: useForm,
        rating: !!op.requireChoice,
        suggested: op.suggested,
      };
      // Store the fingerprint, not another copy of a potentially large stack.
      // Only a signed-in owner can load a structured preview.
      if (op.preview && !view.form) view.details = '';
      const p: Pending = {
        key,
        hash,
        tool: name,
        state: fingerprint(ctx, op),
        userId: ctx.userId,
        view,
        ownerDetails: useForm && inForm !== details ? details : undefined,
        input,
        hasPreview: !!op.preview,
        imageTargets: op.imageTargets,
      };
      await put(db, 'pending', id, p, ctx.userId, grant.id, expiresAt);
      if (!view.form) await notify(db, ctx.userId, 'approvals', id, expiresAt);
      if (tool.write) await saveResult(ctx, key, { hash, approvalId: id, revision: grant.revision });
      return { approval: view, rating: !!op.requireChoice };
    }
    signal?.throwIfAborted();
    const result = await execute(ctx, name, op);
    signal?.throwIfAborted();
    if (tool.write)
      await saveResult(ctx, key, { hash, result, cardId: await studyCard(ctx, name, input), revision: grant.revision });
    return { result };
  }, signal);
}
export function approvals(services: Services) {
  const { handle, config } = services;
  const { db, transaction } = handle;
  const app = new Hono<{ Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Sign in first.' }, 401);
    c.set('userId', session.user.id);
    c.header('Cache-Control', 'no-store');
    await next();
  });
  app.get('/', async (c) => {
    const userId = c.get('userId');
    const summaries = await db
      .select({ summary: sql<string>`json_remove(json_extract(value,'$.view'),'$.details')` })
      .from(mcpRecords)
      .where(
        and(
          eq(mcpRecords.kind, 'pending'),
          eq(mcpRecords.userId, userId),
          sql`expires_at > ${Date.now()} and json_extract(value,'$.view.form')=0`,
        ),
      )
      .orderBy(mcpRecords.expiresAt);
    const pending = summaries.map((r) => JSON.parse(r.summary));
    const entries = await db
      .select({ value: sql<string>`json_remove(value,'$.undo','$.userId')` })
      .from(mcpRecords)
      .where(and(eq(mcpRecords.userId, userId), eq(mcpRecords.kind, 'activity'), sql`expires_at > ${Date.now()}`))
      .orderBy(sql`expires_at DESC`)
      .limit(100);
    return c.json({ pending, activity: entries.map((e) => JSON.parse(e.value)) });
  });
  app.get('/:id', async (c) => {
    const p = await get<Pending>(db, 'pending', c.req.param('id'));
    check(p && p.userId === c.get('userId') && !p.view.form, 'This request has expired or was already handled.', 404);
    const grant = await connection(db, p.view.connectionId, p.userId);
    let preview: ApprovalReview['preview'];
    if (p.hasPreview) {
      if (p.tool === 'add_images') check(p.imageTargets, 'Request a new image approval.', 409);
      const ctx = { ...services, db, grant, userId: p.userId, approvedImages: p.imageTargets };
      const op = await tools.get(p.tool)!.prepare(ctx, p.input);
      check(p.state === fingerprint(ctx, op), 'The item or its permissions changed. Request a new approval.', 409);
      preview = op.preview;
    }
    return c.json({
      ...p.view,
      userId: p.userId,
      domain: new URL(grant.clientId).host,
      preview,
    } satisfies ApprovalReview);
  });
  app.post('/:id', async (c) => {
    const answer = decision.parse(await c.req.json());
    const userId = c.get('userId');
    // No signal: what the user approved finishes, also when they close the page.
    return inTransaction(handle, async (loaded) => {
      const p = await get<Pending>(db, 'pending', c.req.param('id'));
      check(p && p.userId === userId && !p.view.form, 'This request has expired or was already handled.', 409);
      const grant = await connection(db, p.view.connectionId, userId);
      const result = await resolve({ ...services, db, userId, grant, loaded }, p, answer);
      // Some images can fail. The page says so.
      const images = 'added' in result && 'failed' in result ? { added: result.added, failed: (result.failed as unknown[]).length } : {};
      return c.json({ ok: true, ...images });
    });
  });
  app.post('/:id/undo', async (c) => {
    const userId = c.get('userId');
    return transaction(async () => {
      const grant: Connection = {
        ...defaultPolicy,
        id: '',
        userId,
        name: 'You',
        domain: '',
        revision: 0,
        createdAt: 0,
        clientId: '',
      };
      const op = await undoOperation({ ...services, db, userId, grant }, c.req.param('id'), true);
      const result = await op.run();
      await put(db, 'libraryRevision', userId, randomUUID(), userId);
      return c.json(result);
    });
  });
  return app;
}
