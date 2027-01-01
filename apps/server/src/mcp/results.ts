import { z } from 'zod';

// Discovery must describe both the normal result and the approval handoff.
// Fields are optional because a pending request has no completed payload yet.
const text = z.string(),
  number = z.number(),
  flag = z.boolean();
const identifiers = z.array(text);
const records = z.array(z.looseObject({}));
const stack = z.looseObject({ id: text, name: text, tabColor: text, count: number });
const pagination = {
  total: number.describe('Number of matches across all pages.'),
  nextOffset: number.nullable().describe('Use as offset with the same filters. Null on the last page.'),
};
const card = z.looseObject({
  id: text,
  stackId: text,
  front: text,
  back: text,
  hint: text,
  cardType: text,
  suspended: flag,
  frontImage: flag,
  backImage: flag,
  // Only with permission to read progress.
  state: text.optional().describe('new, learning, review or relearning.'),
  due: text.nullable().optional().describe('Next review, ISO 8601 in UTC. Null for a new card.'),
  lapses: number.optional().describe('How many times the learner forgot the card.'),
});
const percentage = number.nullable().describe('Percent of answers that were not Again, 0 to 100. Null without answers.');
const stats = {
  scope: identifiers.describe('IDs of the current stacks that this covers.'),
  forecast: z
    .array(z.looseObject({ day: text, count: number, today: flag }))
    .describe('Cards already in study, by the day they are scheduled for. The first day includes overdue cards.'),
};
const review = z.looseObject({
  cardId: text.nullable().describe('Null if the card was deleted.'),
  front: text.nullable().describe('Null if the card was deleted.'),
  stackId: text.nullable().describe('Can be a deleted stack.'),
  rating: number.describe('1 Again, 2 Hard, 3 Good, 4 Easy.'),
  mode: text.describe('fsrs for daily review, free for Free Practice.'),
  reviewedAt: text.describe('ISO 8601 in UTC.'),
});
const stackHealth = z.looseObject({
  id: text,
  name: text,
  totalCards: number,
  dueCount: number.describe('Cards to study today if only this stack is studied, within its own limits.'),
  dueNew: number.describe('How many of dueCount are new cards.'),
  nextDue: text.nullable().describe('When a stack with nothing due today has cards again, ISO 8601 in UTC. Null if cards are due now or none are scheduled.'),
  retentionRate: percentage,
});
const preset = z.looseObject({
  id: text,
  name: text,
  isDefault: flag,
  newPerDay: number.describe('New cards a day for each stack.'),
  reviewsPerDay: number.describe('Reviews a day for each stack. New cards count toward it too.'),
  desiredRetention: number.describe('Target chance to remember a card when it is due, 0.7 to 0.99.'),
  maximumIntervalDays: number.describe('Longest time between two reviews, in days.'),
  stackIds: identifiers,
});
const duplicates = identifiers.describe('Fronts of the cards that were left out or switched off as duplicates.');
const warnings = z
  .array(z.looseObject({ draftId: text, front: text, problems: identifiers }))
  .describe('Drafts that were kept but look wrong or repeated.');
const draftIds = identifiers.describe('One ID for each draft, in the order you sent them.');
const file = { format: text, content: text };
const fields: Record<string, z.ZodRawShape> = {
  list_stacks: { stacks: z.array(stack), ...pagination },
  get_stack: { ...stack.shape, study: z.looseObject({}) },
  search_cards: { cards: z.array(card), ...pagination },
  find_difficult_cards: { cards: z.array(card), ...pagination },
  get_card: card.shape,
  get_review_history: { scope: identifiers, reviews: z.array(review), ...pagination },
  list_changes: {
    changes: z.array(
      z.looseObject({
        activityId: text.nullable().describe('Null for a study session.'),
        by: text.describe('The name of the assistant, or “The user”.'),
        summary: text,
        details: z.array(z.looseObject({ label: text, value: text })),
        time: text.describe('ISO 8601 in UTC.'),
        undone: flag,
        canUndo: flag.describe('True if undo_action can take this change back now. Only changes of this connection, since the last change of its permissions.'),
      }),
    ),
    ...pagination,
  },
  get_forecast: stats,
  get_stats: {
    ...stats,
    dueToday: z
      .looseObject({ cards: number, newCards: number, reviews: number })
      .describe(
        'Cards to study today within the daily limits: cards is the total, reviews are cards already in study. For the account, the limits of the Default preset cap the total, so it can be less than the sum of dueCount.',
      ),
    retentionRate: percentage,
    retentionAnswers: number.describe('How many answers retentionRate counts. A small number says little.'),
    todayCount: number.describe('Reviews done today.'),
    todayMinutes: number,
    streakDays: number,
    bestStreakDays: number,
    heatmap: z.array(z.looseObject({ date: text, count: number })).describe('Reviews a day in the last 28 days.'),
    maturity: z
      .looseObject({ mature: number, learning: number, newCards: number, total: number })
      .describe('Cards by progress. Mature cards have an interval of 21 days or more, and learning is every other studied card.'),
    stackHealth: z.array(stackHealth),
    ...pagination,
  },
  create_stack: { id: text, name: text },
  rename_stack: { name: text },
  set_stack_color: { tabColor: text },
  trash_stack: { moved: number },
  create_cards: { ids: identifiers, batchId: text, draftIds, received: number, reviewUrl: text, duplicates, warnings },
  submit_drafts: { batchId: text, draftIds, received: number, reviewUrl: text, duplicates, warnings },
  list_draft_batches: { batches: records, ...pagination },
  get_draft_batch: {
    title: text,
    stackId: text.nullable().describe('The stack that the drafts go to. Null if it is not made yet.'),
    newStackName: text.nullable(),
    drafts: records,
  },
  update_drafts: { updated: number, stackId: text.nullable(), newStackName: text.nullable(), duplicates },
  discard_batch: { discarded: flag },
  start_study: {
    sessionId: text,
    available: number.describe('Cards to study now.'),
    confirmRatings: flag.describe('True if the user confirms each rating in a dialog.'),
  },
  next_card: { complete: flag, cardId: text, question: text, hint: text.describe('Show it only if the learner asks.'), hasImage: flag, recall: text },
  reveal_answer: { expected: text, back: text, hasImage: flag },
  submit_rating: { reviewLogId: text, nextDue: number.nullable() },
  undo_review: { undone: flag },
  list_trash: { items: records, ...pagination },
  get_trash_item: { kind: text, label: text, cards: records, ...pagination },
  restore_from_trash: { restored: number, name: text, batchId: text, reviewUrl: text },
  undo_action: { undone: flag, restored: number },
  end_study: { ended: flag },
  list_presets: { presets: z.array(preset) },
  create_preset: { id: text },
  set_stack_options: { updated: flag },
  preview_import: { previewId: text, summary: text, duplicates: number, duplicateFronts: duplicates, sample: records },
  import_cards: { imported: number, skipped: number, duplicates: number, duplicateFronts: duplicates },
  export_stack: file,
  attach_image: { attached: flag },
  add_images: {
    added: number,
    failed: z
      .array(z.looseObject({ cardId: text, draftId: text, side: text, url: text, reason: text }).partial())
      .describe('Images that are not on their card, and why. Try these again with another link and a new requestId.'),
  },
  get_image: { mimeType: text },
  get_request_status: {},
};
export function resultSchema(name: string) {
  return z
    .looseObject({
      status: z.union([text, number]),
      approvalId: text,
      url: text,
      expiresAt: number,
      activityId: text,
      error: text,
      ...(fields[name] ?? { updated: number, ok: flag }),
    })
    .partial();
}
