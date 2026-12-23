import crypto from 'node:crypto';
import { and, asc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { AiProvider, DraftStyle } from '@reverb/shared';
import type { ReverbDb, TransactionRunner } from '../db/client.js';
import { aiBoards, aiDrafts, aiUsageLogs, cards, stacks } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import type { AuthUser } from '../auth/session.js';
import { cleanupOrphanedMedia } from '../routes/media.js';
import type { DraftTask, PromptCard } from './aiPrompt.js';
import {
  compactCardFront,
  createDuplicateFilter,
  DraftGenerationError,
  explainAiError,
  normalizeCardKey,
  pickExampleCards,
  selectExistingCardFronts,
  type DraftGeneratorFn,
  type DraftUsage,
  type GeneratedCard,
} from './ai.js';

/** So many drafts can wait at once. The cards route adds them all in one request. */
export const MAX_WAITING_DRAFTS = 300;

export type TaskKind = 'draft' | 'change' | 'redo';

export interface ActiveKey {
  provider: AiProvider;
  model: string;
  apiKey: string;
  /** The key of the server (its use counts toward the user's limits), or the user's own. */
  shared: boolean;
}

export interface StartRequest {
  kind: TaskKind;
  notes: string;
  style: DraftStyle;
  stackId: string | null;
  newStackName: string | null;
  /** For a change: what to change. */
  request?: string;
  /** For a redo: which draft. */
  draftId?: string;
}

type DraftRow = typeof aiDrafts.$inferSelect;
const usable = (d: DraftRow) => !d.off && d.front.trim() !== '';
const words = (d: { front: string; back: string; hint: string; hintOn: boolean }) => JSON.stringify([d.front, d.back, d.hint, d.hintOn]);
/** The draft as the user sees it: a hint that is switched off is not part of it. */
const asCard = (d: Pick<DraftRow, 'front' | 'back' | 'hint' | 'hintOn'>): PromptCard => ({ front: d.front, back: d.back, hint: d.hintOn ? d.hint : '' });
const leftOut = (n: number) => `Left out ${n === 1 ? '1 draft' : `${n} drafts`} that this stack has already.`;
const cardCount = (n: number) => `${n} ${n === 1 ? 'card' : 'cards'}`;

export class DraftRefused extends Error {}

/** A card that is hard to remember becomes at most this many. */
export const MAX_REWRITE_CARDS = 4;
/** A person waits for a rewrite with the sheet open, and proxies cut a request off after about 100 s. */
const REWRITE_TIMEOUT_MS = 90_000;
/** A stopped run ends at once. Do not wait longer for one that hangs. */
const STOP_LIMIT_MS = 5000;

export interface Run {
  stop: AbortController;
  /** The board was emptied: cards that still come in are not kept. */
  dropped: boolean;
  /** Resolves when the run has ended. */
  done: Promise<void>;
}

/**
 * The AI Assist board of each user, and the model runs that fill it. A run belongs to the
 * server, not to a request: the page only asks how it is going. So a locked phone, a lost
 * connection or a proxy with a short time limit cannot stop it.
 */
export class DraftBoards {
  /** One run at a time for each user. */
  private readonly runs = new Map<string, Run>();

  constructor(
    private readonly db: ReverbDb,
    private readonly config: ServerConfig,
    private readonly transaction: TransactionRunner,
    private readonly generator: DraftGeneratorFn,
  ) {}

  isRunning(userId: string): boolean {
    return this.runs.has(userId);
  }

  /**
   * Take the one place for a run. It is taken before anything else waits, so requests sent
   * together cannot all pass the spend limit. Give it back with release() if nothing starts.
   */
  reserve(userId: string): Run | null {
    if (this.runs.has(userId)) return null;
    const run: Run = { stop: new AbortController(), dropped: false, done: Promise.resolve() };
    this.runs.set(userId, run);
    return run;
  }

  release(userId: string, run: Run): void {
    if (this.runs.get(userId) === run) this.runs.delete(userId);
  }

  stop(userId: string): void {
    this.runs.get(userId)?.stop.abort();
  }

  /** Before a restore: no run may write into the restored data. Resolves to false if one does not end. */
  async stopAll(): Promise<boolean> {
    const runs = [...this.runs.values()];
    for (const run of runs) run.stop.abort();
    const ended = Promise.all(runs.map((r) => r.done)).then(() => true);
    return Promise.race([ended, new Promise<boolean>((r) => setTimeout(() => r(false), STOP_LIMIT_MS).unref())]);
  }

  private rows(userId: string): Promise<DraftRow[]> {
    return this.db.select().from(aiDrafts).where(eq(aiDrafts.userId, userId)).orderBy(asc(aiDrafts.position), asc(aiDrafts.createdAt));
  }

  async read(userId: string) {
    let [board] = await this.db.select().from(aiBoards).where(eq(aiBoards.userId, userId)).limit(1);
    if (board?.task && !this.runs.has(userId)) {
      // The run went away with an earlier server process.
      const lost = { task: null, taskDraftId: null, note: 'reverb restarted while it was drafting. The cards that were ready are here.', noteTone: 'info' as const };
      await this.db.update(aiBoards).set(lost).where(eq(aiBoards.userId, userId));
      board = { ...board, ...lost };
    }
    const drafts = await this.rows(userId);
    const stackId = board?.stackId
      ? (await this.db.select({ id: stacks.id }).from(stacks).where(and(eq(stacks.id, board.stackId), eq(stacks.userId, userId))).limit(1))[0]?.id ?? null
      : null;
    return {
      notes: board?.notes ?? '',
      style: board?.style ?? ('mixed' as const),
      stackId,
      newStackName: board?.newStackName ?? null,
      task: board?.task ?? null,
      taskDraftId: board?.taskDraftId ?? null,
      note: board?.note ? { text: board.note, tone: board.noteTone } : null,
      canUndo: !board?.task && drafts.some((d) => d.before !== null),
      drafts: drafts.map(({ id, front, back, hint, hintOn, frontImageId, backImageId, off }) => ({ id, front, back, hint, hintOn, frontImageId, backImageId, off })),
    };
  }

  async save(userId: string, patch: Partial<typeof aiBoards.$inferInsert>): Promise<void> {
    const values = { ...patch, updatedAt: Date.now() };
    await this.db
      .insert(aiBoards)
      .values({ ...values, userId })
      .onConflictDoUpdate({ target: aiBoards.userId, set: values });
  }

  /** Keep what the user chose. Another stack can have some of the drafts already. */
  async choose(userId: string, patch: Partial<typeof aiBoards.$inferInsert>): Promise<void> {
    await this.save(userId, patch);
    // A run looks at the stack when it ends.
    if ((patch.stackId === undefined && patch.newStackName === undefined) || this.isRunning(userId)) return;
    await this.transaction(async () => {
      const known = await this.leaveOutKnown(userId);
      await this.save(userId, { note: known > 0 ? leftOut(known) : null, noteTone: 'info' });
    });
  }

  /**
   * Leave out the drafts that the board's stack has already, and take back in those that were
   * left out for another stack. A draft that the user put back stays in. Returns how many
   * drafts it left out.
   */
  private async leaveOutKnown(userId: string): Promise<number> {
    const [board] = await this.db.select({ stackId: aiBoards.stackId }).from(aiBoards).where(eq(aiBoards.userId, userId)).limit(1);
    const stackId = board?.stackId ?? null;
    const isNew = createDuplicateFilter(stackId ? await this.cardsOf(userId, stackId) : [], { remembers: false });
    let count = 0;
    for (const d of await this.rows(userId)) {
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

  /** Every attempt that used tokens counts toward the monthly limits, also a stopped or failed one. */
  private async logUsage(userId: string, key: ActiveKey, usage: DraftUsage): Promise<void> {
    if (!usage.inputTokens && !usage.outputTokens) return;
    await this.db.insert(aiUsageLogs).values({
      id: `aiu_${crypto.randomUUID()}`,
      userId,
      scope: key.shared ? 'server' : 'user',
      provider: key.provider,
      model: key.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costMicroUsd: usage.costMicroUsd,
      estimated: usage.estimated,
      createdAt: Date.now(),
    });
  }

  /**
   * Cards to put in the place of one that the user keeps forgetting. Nothing is saved: the
   * user looks at them first. Unlike a draft, this belongs to its request: it is short, and
   * nobody needs it after the sheet is closed (`signal`).
   */
  async rewrite(user: AuthUser, key: ActiveKey, cardId: string, refused: PromptCard[], run: Run, signal: AbortSignal): Promise<GeneratedCard[]> {
    let ended = () => {};
    run.done = new Promise((r) => (ended = r));
    try {
      const [found] = await this.db
        .select({ card: cards, stackName: stacks.name, aiInstructions: stacks.aiInstructions })
        .from(cards)
        .innerJoin(stacks, eq(stacks.id, cards.stackId))
        .where(and(eq(cards.id, cardId), eq(cards.userId, user.id)))
        .limit(1);
      if (!found) throw new DraftRefused('This card is not there any more.');
      const { card } = found;
      if (!card.front.trim()) throw new DraftRefused('This card has only a picture on its front, so there are no words to rewrite.');
      const others = (await this.cardsOf(user.id, card.stackId)).filter((c) => c.id !== card.id);
      const old = words({ ...card, hintOn: true });

      for (let attempt = 1; ; attempt++) {
        try {
          const result = await this.generator({
            provider: key.provider,
            apiKey: key.apiKey,
            model: key.model,
            task: { kind: 'rewrite', card: asCard({ ...card, hintOn: true }), lapses: card.lapses, refused },
            notes: '',
            style: 'mixed',
            maxCards: MAX_REWRITE_CARDS,
            selectedStackName: found.stackName,
            stackInstructions: found.aiInstructions,
            existingCardFronts: selectExistingCardFronts(others, `${card.front} ${card.back}`),
            exampleCards: pickExampleCards(others),
            signal: AbortSignal.any([run.stop.signal, signal]),
            timeoutMs: REWRITE_TIMEOUT_MS,
          });
          await this.logUsage(user.id, key, result);
          const isNew = createDuplicateFilter(others);
          const good = result.cards.filter((c) => words({ ...c, hintOn: true }) !== old && isNew(c));
          // A list that broke off can miss a fact of the old card.
          if (result.cutShort) throw new DraftRefused('The AI model broke off before it was done. Try again.');
          if (good.length === 0) throw new DraftRefused('The AI model found no better version of this card.');
          return good;
        } catch (err) {
          if (err instanceof DraftRefused) throw err;
          if (err instanceof DraftGenerationError && err.usage) await this.logUsage(user.id, key, err.usage);
          const why = explainAiError(err, key.model);
          if (why.retry && attempt === 1 && !run.stop.signal.aborted && !signal.aborted) continue;
          throw new DraftRefused(why.message);
        }
      }
    } finally {
      ended();
    }
  }

  async updateDraft(userId: string, id: string, patch: Partial<Pick<DraftRow, 'front' | 'back' | 'hint' | 'hintOn' | 'frontImageId' | 'backImageId' | 'off'>>): Promise<boolean> {
    const mine = and(eq(aiDrafts.id, id), eq(aiDrafts.userId, userId));
    const [row] = await this.db.select().from(aiDrafts).where(mine).limit(1);
    if (!row) return false;
    // After the user writes in a draft, Undo must not take their words away.
    const wrote = patch.front !== undefined || patch.back !== undefined || patch.hint !== undefined;
    // Left out by the user now, whatever the stack has.
    const own = patch.off === true ? { knownIn: null } : {};
    await this.db.update(aiDrafts).set({ ...patch, ...(wrote ? { before: null } : {}), ...own }).where(mine);
    const replaced = [patch.frontImageId !== undefined && row.frontImageId, patch.backImageId !== undefined && row.backImageId];
    await cleanupOrphanedMedia(this.db, this.config, userId, replaced.map((m) => m || null));
    return true;
  }

  /** Empty the board: Start Over, or everything that was wanted is saved. */
  async clear(userId: string): Promise<void> {
    const run = this.runs.get(userId);
    if (run) {
      run.dropped = true;
      run.stop.abort();
      await Promise.race([run.done, new Promise((r) => setTimeout(r, STOP_LIMIT_MS).unref())]);
    }
    const drafts = await this.rows(userId);
    await this.db.delete(aiDrafts).where(eq(aiDrafts.userId, userId));
    await this.db.delete(aiBoards).where(eq(aiBoards.userId, userId));
    await cleanupOrphanedMedia(this.db, this.config, userId, drafts.flatMap((d) => [d.frontImageId, d.backImageId]));
  }

  /** Put back what the last change or redo replaced. */
  async undo(userId: string): Promise<void> {
    await this.transaction(async () => {
      for (const d of await this.rows(userId)) {
        if (d.before === null) continue;
        if (d.before === 'new') {
          await this.db.delete(aiDrafts).where(eq(aiDrafts.id, d.id));
          continue;
        }
        const [front, back, hint, hintOn, wasTakenOut] = JSON.parse(d.before) as [string, string, string, boolean, boolean?];
        await this.db.update(aiDrafts).set({ front, back, hint, hintOn, before: null, ...(wasTakenOut ? { off: false } : {}) }).where(eq(aiDrafts.id, d.id));
      }
      await this.save(userId, { note: null });
    });
  }

  /**
   * Check the request, note it on the board and start the run. Resolves when the run has
   * started, not when it is done.
   */
  async start(user: AuthUser, key: ActiveKey, req: StartRequest, run: Run): Promise<void> {
    const drafts = await this.rows(user.id);
    const kept = drafts.filter(usable);
    let task: DraftTask = { kind: 'draft' };
    /** The drafts that the numbers in a change stand for. */
    let targets: DraftRow[] = [];
    if (req.kind === 'redo') {
      const one = drafts.find((d) => d.id === req.draftId);
      if (!one) throw new DraftRefused('This draft is not there any more.');
      targets = [one];
      task = { kind: 'redo', draft: asCard(one) };
    } else if (req.kind === 'change') {
      if (kept.length === 0) throw new DraftRefused('There are no drafts to change.');
      targets = kept;
      task = { kind: 'change', drafts: kept.map(asCard), request: req.request ?? '' };
    }
    const room = MAX_WAITING_DRAFTS - drafts.length;
    if (req.kind === 'draft' && room <= 0) throw new DraftRefused(`${MAX_WAITING_DRAFTS} drafts are waiting. Add or remove some first.`);

    const userStacks = await this.db.select({ id: stacks.id, name: stacks.name, aiInstructions: stacks.aiInstructions }).from(stacks).where(eq(stacks.userId, user.id));
    const selected = userStacks.find((s) => s.id === req.stackId) ?? null;
    const selectedCards = selected ? await this.cardsOf(user.id, selected.id) : [];
    const [boardBefore] = await this.db.select({ stackId: aiBoards.stackId }).from(aiBoards).where(eq(aiBoards.userId, user.id)).limit(1);

    await this.transaction(async () => {
      // Undo is for the last change only.
      await this.db.update(aiDrafts).set({ before: null }).where(and(eq(aiDrafts.userId, user.id), isNotNull(aiDrafts.before)));
      await this.save(user.id, {
        notes: req.notes,
        style: req.style,
        stackId: selected?.id ?? null,
        newStackName: selected ? null : req.newStackName,
        task: req.kind,
        taskDraftId: req.kind === 'redo' ? targets[0].id : null,
        note: null,
      });
    });

    const max = user.preferences.aiMaxDraftCards;
    const params = {
      provider: key.provider,
      apiKey: key.apiKey,
      model: key.model,
      task,
      notes: req.notes,
      style: req.style,
      maxCards: req.kind === 'draft' ? Math.min(max, room) : req.kind === 'redo' ? 1 : kept.length + Math.min(max, room),
      existingStackNames: userStacks.map((s) => s.name),
      selectedStackName: selected?.name,
      stackInstructions: selected?.aiInstructions,
      existingCardFronts: selectExistingCardFronts(selectedCards, req.notes),
      exampleCards: pickExampleCards(selectedCards),
      excludeFronts: drafts.filter((d) => d.front.trim() && d.id !== req.draftId).map((d) => compactCardFront(d.front)),
      signal: run.stop.signal,
    };

    /** Why the model made no cards. A greeting or a bare link is not "covered already". */
    const nothingCame = (haveCards: boolean) => {
      const link = /https?:\/\/\S+/g;
      if (link.test(req.notes) && req.notes.replace(link, '').trim().length < 200) return 'The AI model cannot open links. Paste the text of the page instead.';
      return haveCards ? 'Nothing new to add: your cards and drafts already cover these notes.' : 'The AI model found nothing to make cards from. Name a topic, or paste some text.';
    };

    const work = async () => {
      let added = 0;
      let changed = 0;
      let skipped = 0;
      /** How many cards the stack of the drafts has. */
      let knownCards = selectedCards.length;
      let position = drafts.reduce((m, d) => Math.max(m, d.position), 0);
      let isNew: ((card: GeneratedCard) => boolean) | null = null;
      /** The stack that new cards were compared with. */
      let comparedWith = selected?.id ?? null;
      // Cards are saved one after the other, in the order in which they come.
      let saving: Promise<void> = Promise.resolve();
      let saveError: unknown;

      /** The notes name a stack: the drafts go there, and repeats are looked for there. */
      const goTo = async (name: string | undefined) => {
        const match = name ? userStacks.find((s) => normalizeCardKey(s.name) === normalizeCardKey(name)) : selected;
        if (name) await this.save(user.id, match ? { stackId: match.id, newStackName: null } : { stackId: null, newStackName: name });
        comparedWith = match?.id ?? null;
        const known = match ? (match.id === selected?.id ? selectedCards : await this.cardsOf(user.id, match.id)) : [];
        knownCards = known.length;
        return known;
      };
      const add = async (card: GeneratedCard, before: string | null) => {
        await this.db.insert(aiDrafts).values({
          id: `dft_${crypto.randomUUID()}`,
          userId: user.id,
          position: ++position,
          front: card.front,
          back: card.back,
          hint: card.hint,
          hintOn: card.hint !== '',
          before,
          createdAt: Date.now(),
        });
        added += 1;
      };
      const replace = async (target: DraftRow, card: GeneratedCard) => {
        // The newest words, in case the user wrote in the draft meanwhile.
        const [now] = await this.db.select().from(aiDrafts).where(eq(aiDrafts.id, target.id)).limit(1);
        if (!now || (now.front === card.front && now.back === card.back && now.hint === card.hint)) return;
        await this.db
          .update(aiDrafts)
          .set({ front: card.front, back: card.back, hint: card.hint, hintOn: card.hint !== '', before: now.before ?? words(now) })
          .where(eq(aiDrafts.id, target.id));
        changed += 1;
      };
      /** The request was to remove this draft. It stays in the list, left out, so the user can put it back. */
      const takeOut = async (target: DraftRow) => {
        const [now] = await this.db.select().from(aiDrafts).where(eq(aiDrafts.id, target.id)).limit(1);
        // Already left out, or changed by this same answer: a new version is not meant to go.
        if (!now || now.off || now.before !== null) return;
        const before = JSON.stringify([now.front, now.back, now.hint, now.hintOn, true]);
        await this.db.update(aiDrafts).set({ off: true, knownIn: null, before }).where(eq(aiDrafts.id, target.id));
        changed += 1;
      };
      const keep = async (card: GeneratedCard, stackName?: string) => {
        if (run.dropped) return;
        if (req.kind === 'redo') {
          // Another version that repeats a card that is there already is no help.
          const others = drafts.filter((d) => d.id !== targets[0].id && d.front.trim());
          return createDuplicateFilter([...selectedCards, ...others])(card) ? replace(targets[0], card) : undefined;
        }
        if (req.kind === 'change') {
          const target = card.replaces ? targets[card.replaces - 1] : undefined;
          return target ? replace(target, card) : add(card, 'new');
        }
        isNew ??= createDuplicateFilter([...(await goTo(stackName)), ...drafts]);
        if (isNew(card)) await add(card, null);
        else skipped += 1;
      };
      const onCard = (card: GeneratedCard, stackName?: string) => {
        saving = saving.then(() => keep(card, stackName)).catch((err) => {
          saveError ??= err;
        });
      };

      let note: string | null = null;
      let noteTone: 'info' | 'error' = 'info';
      for (let attempt = 1; ; attempt++) {
        try {
          const result = await this.generator({ ...params, onCard });
          await saving;
          if (saveError) throw saveError;
          if (!run.dropped) for (const n of result.remove ?? []) if (targets[n - 1]) await takeOut(targets[n - 1]);
          await this.logUsage(user.id, key, result);
          const got = added + changed;
          if (result.cutShort === 'error' || result.cutShort === 'length') {
            note = `The AI model broke off after ${cardCount(got)}.${req.kind === 'draft' ? ' Draft More continues from here.' : ''}`;
          } else if (result.cutShort === 'stopped') {
            note = null;
          } else if (got === 0) {
            note =
              req.kind === 'draft'
                ? nothingCame(skipped > 0 || knownCards > 0 || drafts.length > 0)
                : req.kind === 'redo'
                  ? 'The AI model found no better version of this card.'
                  : 'The AI model changed nothing. Say it in other words.';
          } else if (req.kind === 'draft' && result.cards.length >= params.maxCards) {
            note = `${params.maxCards} cards is the most for one draft. Draft More continues from here.`;
          } else if (result.unusable) {
            note = `Left out ${cardCount(result.unusable)} that the AI model wrote in a wrong form.${req.kind === 'draft' ? ' Draft More can bring them back.' : ''}`;
          } else if (skipped > 0) {
            note = skipped === 1 ? 'Left out 1 card that you have already.' : `Left out ${skipped} cards that you have already.`;
          }
          break;
        } catch (err) {
          await saving;
          if (err instanceof DraftGenerationError && err.usage) await this.logUsage(user.id, key, err.usage);
          if (run.stop.signal.aborted) break;
          const why = explainAiError(err, key.model);
          if (why.retry && attempt === 1 && added + changed === 0) continue;
          note = why.message;
          noteTone = 'error';
          break;
        }
      }
      // The notes or the user named another stack: that one can have some of the drafts already.
      const [now] = await this.db.select({ stackId: aiBoards.stackId }).from(aiBoards).where(eq(aiBoards.userId, user.id)).limit(1);
      if (now && (now.stackId !== comparedWith || now.stackId !== (boardBefore?.stackId ?? null))) {
        const known = await this.transaction(() => this.leaveOutKnown(user.id));
        if (known > 0) note ??= leftOut(known);
      }
      // Start Over deletes the board: do not bring it back.
      await this.db.update(aiBoards).set({ task: null, taskDraftId: null, note, noteTone, updatedAt: Date.now() }).where(eq(aiBoards.userId, user.id));
    };

    run.done = work()
      .catch((err) => console.error('AI draft failed:', err))
      .finally(() => this.release(user.id, run));
  }

  /**
   * The drafts in `ids` are cards now. When none of the others is wanted, the board starts
   * empty again, without the old notes. Call it in the transaction that saves the cards.
   */
  async saved(userId: string, ids: string[]): Promise<void> {
    if (ids.length > 0) await this.db.delete(aiDrafts).where(and(eq(aiDrafts.userId, userId), inArray(aiDrafts.id, ids)));
    const [left] = await this.db
      .select({ n: sql<number>`count(*)` })
      .from(aiDrafts)
      .where(and(eq(aiDrafts.userId, userId), eq(aiDrafts.off, false)));
    if (Number(left.n) === 0 && !this.isRunning(userId)) await this.clear(userId);
  }
}
