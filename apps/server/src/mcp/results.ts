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
});
const stats = { scope: identifiers, forecast: records };
const duplicates = identifiers.describe('Fronts of the cards that were left out or switched off as duplicates.');
const file = { format: text, content: text };
const fields: Record<string, z.ZodRawShape> = {
  list_stacks: { stacks: z.array(stack), ...pagination },
  get_stack: { ...stack.shape, study: z.looseObject({}) },
  search_cards: { cards: z.array(card), ...pagination },
  find_difficult_cards: { cards: z.array(card), ...pagination },
  get_card: card.shape,
  get_review_history: { scope: identifiers, reviews: records, ...pagination },
  get_forecast: stats,
  get_stats: {
    ...stats,
    retentionRate: number.nullable(),
    todayCount: number,
    streakDays: number,
    stackHealth: records,
    ...pagination,
  },
  create_stack: { id: text, name: text },
  rename_stack: { name: text },
  set_stack_color: { tabColor: text },
  trash_stack: { moved: number },
  create_cards: { ids: identifiers, batchId: text, received: number, reviewUrl: text, duplicates },
  submit_drafts: { batchId: text, received: number, reviewUrl: text, duplicates },
  list_draft_batches: { batches: records, ...pagination },
  get_draft_batch: { drafts: records },
  discard_batch: { discarded: flag },
  start_study: { sessionId: text, available: number, grading: text },
  next_card: { complete: flag, cardId: text, question: text, hint: text, hasImage: flag, recall: text },
  reveal_answer: { expected: text, back: text, hasImage: flag },
  submit_rating: { reviewLogId: text, nextDue: number.nullable() },
  undo_review: { undone: flag },
  list_trash: { items: records, ...pagination },
  get_trash_item: { kind: text, label: text, cards: records, ...pagination },
  restore_from_trash: { restored: number, name: text, batchId: text, reviewUrl: text },
  undo_action: { undone: flag, restored: number },
  end_study: { ended: flag },
  list_presets: { presets: records },
  create_preset: { id: text },
  set_stack_options: { updated: flag },
  preview_import: { previewId: text, summary: text, duplicates: number, duplicateFronts: duplicates, sample: records },
  import_cards: { imported: number, skipped: number, duplicates: number, duplicateFronts: duplicates },
  export_stack: file,
  attach_image: { attached: flag },
  get_image: { mimeType: text, data: text },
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
