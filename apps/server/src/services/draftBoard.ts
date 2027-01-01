import { batchWhere, itemsWhere, trashBatch, check, findStackByName, sameBatchTarget, stackNameKey } from './library.js';
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { ReverbDb, TransactionRunner } from '../db/client.js';
import { aiBoards, aiDrafts, cards, stacks } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { cleanupOrphanedMedia } from '../routes/media.js';
import { createDuplicateFilter } from './duplicates.js';
export const MAX_WAITING_DRAFTS = 300;
type DraftRow = typeof aiDrafts.$inferSelect;
const leftOut = (n: number) => `Left out ${n === 1 ? '1 draft' : `${n} drafts`} that this stack has already.`;
export class DraftBoards {
  constructor(
    private readonly db: ReverbDb,
    private readonly config: ServerConfig,
    private readonly transaction: TransactionRunner,
    readonly batchId = 'main',
  ) {}

  forBatch(id = 'main') {
    check(/^[A-Za-z0-9_-]{1,100}$/.test(id), 'Invalid batch.');
    return new DraftBoards(this.db, this.config, this.transaction, id);
  }

  private rows(userId: string): Promise<DraftRow[]> {
    return this.db
      .select()
      .from(aiDrafts)
      .where(itemsWhere(userId, this.batchId))
      .orderBy(asc(aiDrafts.position), asc(aiDrafts.createdAt));
  }

  async read(userId: string) {
    let [board] = await this.db.select().from(aiBoards).where(batchWhere(userId, this.batchId)).limit(1);
    if (board?.task) {
      // The run went away with an earlier server process.
      const lost = {
        task: null,
        taskDraftId: null,
        note: 'reverb restarted while it was drafting. The cards that were ready are here.',
        noteTone: 'info' as const,
      };
      await this.db.update(aiBoards).set(lost).where(batchWhere(userId, this.batchId));
      board = { ...board, ...lost };
    }
    const drafts = await this.rows(userId);
    const existingStack = board?.stackId
      ? ((
          await this.db
            .select({ id: stacks.id, name: stacks.name })
            .from(stacks)
            .where(and(eq(stacks.id, board.stackId), eq(stacks.userId, userId)))
            .limit(1)
        )[0] ?? null)
      : null;
    let stackId = existingStack?.id ?? null;
    let stackName = existingStack?.name ?? null;
    let newStackName = board?.newStackName ?? null;
    if (!stackId && newStackName) {
      const matched = await findStackByName(this.db, userId, newStackName);
      if (matched) {
        stackId = matched.id;
        stackName = matched.name;
        newStackName = null;
      }
    }
    const targetName = stackNameKey(stackName ?? newStackName);
    const others =
      (stackId || targetName) && drafts.length && !board?.task
        ? (
            await this.db
              .select({
                front: aiDrafts.front,
                back: aiDrafts.back,
                stackId: aiBoards.stackId,
                newStackName: aiBoards.newStackName,
              })
              .from(aiDrafts)
              .innerJoin(aiBoards, and(eq(aiBoards.userId, aiDrafts.userId), eq(aiBoards.batchId, aiDrafts.batchId)))
              .where(
                and(
                  eq(aiBoards.userId, userId),
                  sql`${aiBoards.batchId} <> ${this.batchId}`,
                  eq(aiDrafts.off, false),
                  stackId ? or(eq(aiBoards.stackId, stackId), isNull(aiBoards.stackId)) : isNull(aiBoards.stackId),
                ),
              )
          ).filter((r) => sameBatchTarget(r, stackId, targetName))
        : [];
    const inBatch = createDuplicateFilter([]);
    const outside = createDuplicateFilter(others, { remembers: false });
    const repeats = drafts.filter((d) => d.front.trim() && !inBatch(d)).length;
    const elsewhere = drafts.filter((d) => d.front.trim() && !outside(d)).length;
    return {
      repeats,
      elsewhere,
      batchId: this.batchId,
      revision: board?.revision ?? 0,
      source: board?.source ?? 'ai',
      title: board?.title ?? '',
      missingStack: !!board?.stackId && !stackId,
      notes: board?.notes ?? '',
      style: board?.style ?? ('mixed' as const),
      stackId,
      newStackName,
      task: board?.task ?? null,
      taskDraftId: board?.taskDraftId ?? null,
      note: board?.note ? { text: board.note, tone: board.noteTone } : null,
      canUndo: !board?.task && drafts.some((d) => d.before !== null),
      drafts: drafts.map(
        ({ id, front, back, hint, hintOn, frontImageId, backImageId, off, revision, later, unfinished }) => ({
          id,
          front,
          back,
          hint,
          hintOn,
          frontImageId,
          backImageId,
          off,
          revision,
          later,
          unfinished,
        }),
      ),
    };
  }

  async save(userId: string, patch: Partial<typeof aiBoards.$inferInsert>, expected?: number): Promise<void> {
    await this.transaction(async () => {
      const values = { ...patch, updatedAt: Date.now() };
      const [old] = await this.db.select().from(aiBoards).where(batchWhere(userId, this.batchId));
      check(expected === undefined || expected === (old?.revision ?? 0), 'This batch changed on another device.', 409);
      check(old, 'This batch is no longer available.', 404);
      await this.db
        .update(aiBoards)
        .set({ ...values, revision: old.revision + 1 })
        .where(batchWhere(userId, this.batchId));
    });
  }

  /** Keep what the user chose. Another stack can have some of the drafts already. */
  async choose(userId: string, patch: Partial<typeof aiBoards.$inferInsert>, expected?: number): Promise<void> {
    let resolved = patch;
    if (!patch.stackId && patch.newStackName) {
      const matched = await findStackByName(this.db, userId, patch.newStackName);
      if (matched) resolved = { ...patch, stackId: matched.id, newStackName: null };
    }
    await this.save(userId, resolved, expected);
    if (resolved.stackId === undefined && resolved.newStackName === undefined) return;
    await this.transaction(async () => {
      const known = await this.checkDuplicates(userId);
      await this.save(userId, { note: known > 0 ? leftOut(known) : null, noteTone: 'info' });
    });
  }

  /**
   * Leave out the drafts that the board's stack has already, and take back in those that were
   * left out for another stack. A draft that the user put back stays in. Returns how many
   * drafts it left out.
   */
  async checkDuplicates(userId: string): Promise<number> {
    const [board] = await this.db
      .select({ stackId: aiBoards.stackId, newStackName: aiBoards.newStackName })
      .from(aiBoards)
      .where(batchWhere(userId, this.batchId))
      .limit(1);
    let stackId = board?.stackId ?? null;
    if (!stackId && board?.newStackName) {
      stackId = (await findStackByName(this.db, userId, board.newStackName))?.id ?? null;
    }
    const isNew = createDuplicateFilter(stackId ? await this.cardsOf(userId, stackId) : [], { remembers: false });
    let count = 0;
    for (const d of await this.rows(userId)) {
      // Older duplicate checks could flag a deferred draft for deletion.
      if (d.later) {
        if (d.off || d.knownIn)
          await this.db.update(aiDrafts).set({ off: false, knownIn: null }).where(eq(aiDrafts.id, d.id));
        continue;
      }
      const known = d.front.trim() !== '' && !isNew(d);
      if (known && d.knownIn !== stackId && (!d.off || d.knownIn)) {
        await this.db.update(aiDrafts).set({ off: true, knownIn: stackId }).where(eq(aiDrafts.id, d.id));
        count += 1;
      } else if (!known && d.knownIn) {
        await this.db.update(aiDrafts).set({ off: false, knownIn: null }).where(eq(aiDrafts.id, d.id));
      }
    }
    return count;
  }

  private cardsOf(userId: string, stackId: string) {
    return this.db
      .select({ id: cards.id, front: cards.front, back: cards.back, hint: cards.hint, createdAt: cards.createdAt })
      .from(cards)
      .where(and(eq(cards.stackId, stackId), eq(cards.userId, userId)));
  }

  async updateDraft(
    userId: string,
    id: string,
    patch: Partial<
      Pick<DraftRow, 'front' | 'back' | 'hint' | 'hintOn' | 'frontImageId' | 'backImageId' | 'off' | 'later'>
    >,
    expected: number,
  ): Promise<boolean> {
    const mine = and(eq(aiDrafts.id, id), itemsWhere(userId, this.batchId));
    const [row] = await this.db.select().from(aiDrafts).where(mine).limit(1);
    if (!row) return false;
    check(expected === row.revision, 'This draft changed on another device. Reopen the batch.', 409);
    // After the user writes in a draft, Undo must not take their words away.
    const wrote = patch.front !== undefined || patch.back !== undefined || patch.hint !== undefined;
    // Left out by the user now, whatever the stack has.
    const own = patch.later
      ? { off: false, knownIn: null }
      : patch.off ? { later: false, knownIn: null } : {};
    const updated = await this.db
      .update(aiDrafts)
      .set({ ...patch, revision: sql`revision + 1`, ...(wrote ? { before: null } : {}), ...own })
      .where(and(mine, eq(aiDrafts.revision, expected)))
      .returning({ id: aiDrafts.id });
    check(updated.length, 'This draft changed on another device. Reopen the batch.', 409);
    await this.db.update(aiBoards).set({ updatedAt: Date.now() }).where(batchWhere(userId, this.batchId));
    const replaced = [
      patch.frontImageId !== undefined && row.frontImageId,
      patch.backImageId !== undefined && row.backImageId,
    ];
    await cleanupOrphanedMedia(
      this.db,
      this.config,
      userId,
      replaced.map((m) => m || null),
    );
    return true;
  }

  /** Returns the item in Trash that the discarded drafts went to. */
  async clear(userId: string, discard = true): Promise<string | null> {
    if (discard) return this.transaction(() => trashBatch(this.db, userId, this.batchId));
    const drafts = await this.rows(userId);
    await this.db.delete(aiDrafts).where(itemsWhere(userId, this.batchId));
    await this.db.delete(aiBoards).where(batchWhere(userId, this.batchId));
    await cleanupOrphanedMedia(
      this.db,
      this.config,
      userId,
      drafts.flatMap((d) => [d.frontImageId, d.backImageId]),
    );
    return null;
  }
  async saved(userId: string, ids: string[]): Promise<void> {
    if (ids.length > 0)
      await this.db.delete(aiDrafts).where(and(itemsWhere(userId, this.batchId), inArray(aiDrafts.id, ids)));
    const [left] = await this.db
      .select({ n: sql<number>`count(*)` })
      .from(aiDrafts)
      .where(and(itemsWhere(userId, this.batchId), or(eq(aiDrafts.off, false), eq(aiDrafts.later, true))));
    if (Number(left.n) === 0) await this.clear(userId, false);
  }
}
