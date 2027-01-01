import { sqliteTable, primaryKey, text, integer, real, index, uniqueIndex, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  displayName: text('display_name').notNull(),
  role: text('role', { enum: ['admin', 'member'] }).notNull().default('member'),
  preferencesJson: text('preferences_json').notNull(),
  aiAccessMode: text('ai_access_mode', { enum: ['shared', 'byok', 'off'] })
    .notNull()
    .default('off'),
  // Admin grant: may this user draft with the server's shared AI key?
  // Kept apart from aiAccessMode (the user's own choice) so a user can switch
  // between sources without losing the grant.
  aiSharedAllowed: integer('ai_shared_allowed', { mode: 'boolean' }).notNull().default(false),
  monthlyBudgetCents: integer('monthly_budget_cents').notNull().default(200),
  monthlyTokenCap: integer('monthly_token_cap').notNull().default(250000),
  createdAt: integer('created_at').notNull(),
  // The daily limits count the answers in review_logs. When the user clears the
  // history, today's counts stay here, so that the limits do not open again.
  clearedTodayJson: text('cleared_today_json'),
});

export const passkeys = sqliteTable(
  'passkeys',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    publicKey: text('public_key').notNull(),
    counter: integer('counter').notNull().default(0),
    transports: text('transports').notNull().default('[]'),
    deviceLabel: text('device_label').notNull().default('Passkey Device'),
    createdAt: integer('created_at').notNull(),
    lastUsedAt: integer('last_used_at'),
  },
  (t) => [index('idx_passkeys_user_id').on(t.userId)],
);

export const authTokens = sqliteTable(
  'auth_tokens',
  {
    id: text('id').primaryKey(),
    tokenHash: text('token_hash').notNull(),
    type: text('type', { enum: ['invite', 'recovery'] }).notNull(),
    targetUserId: text('target_user_id').references(() => users.id, { onDelete: 'cascade' }),
    createdByUserId: text('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    expiresAt: integer('expires_at').notNull(),
    usedAt: integer('used_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [uniqueIndex('idx_auth_tokens_hash').on(t.tokenHash)],
);

export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    expiresAt: integer('expires_at').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('idx_sessions_token_hash').on(t.tokenHash),
    index('idx_sessions_user_id').on(t.userId),
  ],
);

export const stacks = sqliteTable(
  'stacks',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    slug: text('slug').notNull().default(''),
    tabColor: text('tab_color').notNull().default('accent'),
    sortOrder: integer('sort_order').notNull().default(0),
    /** Study options preset. Null means the user's Default preset. */
    presetId: text('preset_id').references((): AnySQLiteColumn => studyPresets.id, { onDelete: 'set null' }),
    /** "This stack" daily limits. Null means the preset's limit. */
    newLimit: integer('new_limit'),
    reviewLimit: integer('review_limit'),
    /** "Today only" daily limits, valid on the study day in limitsTodayDay (YYYY-MM-DD). */
    newLimitToday: integer('new_limit_today'),
    reviewLimitToday: integer('review_limit_today'),
    limitsTodayDay: text('limits_today_day'),
    /** What AI Assist always does for this stack, for example a card layout. */
    aiInstructions: text('ai_instructions').notNull().default(''),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('idx_stacks_user_id').on(t.userId)],
);

/** Study options shared by stacks: each stack uses one preset. */
export const studyPresets = sqliteTable(
  'study_presets',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
    newPerDay: integer('new_per_day').notNull().default(20),
    reviewsPerDay: integer('reviews_per_day').notNull().default(200),
    desiredRetention: real('desired_retention').notNull().default(0.9),
    maximumIntervalDays: integer('maximum_interval_days').notNull().default(36500),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_study_presets_user_id').on(t.userId),
    uniqueIndex('idx_study_presets_one_default').on(t.userId).where(sql`is_default = 1`),
  ],
);

export const cards = sqliteTable(
  'cards',
  {
    id: text('id').primaryKey(),
    stackId: text('stack_id')
      .notNull()
      .references(() => stacks.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    cardType: text('card_type', { enum: ['basic', 'cloze'] }).notNull().default('basic'),
    front: text('front').notNull(),
    back: text('back').notNull().default(''),
    hint: text('hint').notNull().default(''),
    frontImageId: text('front_image_id'),
    backImageId: text('back_image_id'),
    suspended: integer('suspended', { mode: 'boolean' }).notNull().default(false),
    // FSRS scheduling state
    due: integer('due').notNull(),
    stability: real('stability').notNull().default(0),
    difficulty: real('difficulty').notNull().default(0),
    elapsedDays: integer('elapsed_days').notNull().default(0),
    scheduledDays: integer('scheduled_days').notNull().default(0),
    learningSteps: integer('learning_steps').notNull().default(0),
    reps: integer('reps').notNull().default(0),
    lapses: integer('lapses').notNull().default(0),
    state: integer('state').notNull().default(0),
    lastReview: integer('last_review'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_cards_user_due').on(t.userId, t.suspended, t.due),
    index('idx_cards_stack_id').on(t.stackId),
    index('idx_cards_front_image_id').on(t.frontImageId).where(sql`front_image_id IS NOT NULL`),
    index('idx_cards_back_image_id').on(t.backImageId).where(sql`back_image_id IS NOT NULL`),
  ],
);

export const reviewLogs = sqliteTable(
  'review_logs',
  {
    id: text('id').primaryKey(),
    // Study history stays when a card or a stack is deleted: only the link to the card goes.
    cardId: text('card_id').references(() => cards.id, { onDelete: 'set null' }),
    // The stack of the card when it was answered. Used when the card is gone.
    // No foreign key: it still names a deleted stack, so its answers count toward today's total.
    stackId: text('stack_id'),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    clientReviewId: text('client_review_id'),
    rating: integer('rating').notNull(),
    mode: text('mode', { enum: ['fsrs', 'free'] }).notNull().default('fsrs'),
    recallMode: text('recall_mode', { enum: ['flip', 'type'] }).notNull().default('flip'),
    elapsedMs: integer('elapsed_ms').notNull().default(0),
    stateBefore: integer('state_before').notNull(),
    stateAfter: integer('state_after').notNull(),
    previousStateJson: text('previous_state_json'),
    reviewedAt: integer('reviewed_at').notNull(),
  },
  (t) => [
    index('idx_review_logs_user_date').on(t.userId, t.reviewedAt),
    // Without it, deleting a card reads the whole table to find the card's answers.
    index('idx_review_logs_card_id').on(t.cardId),
    index('idx_review_logs_card_latest').on(t.userId, t.cardId, t.reviewedAt),
    uniqueIndex('idx_review_logs_user_client_id').on(t.userId, t.clientReviewId),
  ],
);

export const aiKeys = sqliteTable(
  'ai_keys',
  {
    id: text('id').primaryKey(),
    scope: text('scope', { enum: ['server', 'user'] }).notNull(),
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider', { enum: ['openai', 'anthropic', 'google', 'openrouter'] }).notNull(),
    model: text('model').notNull(),
    encryptedKey: text('encrypted_key').notNull(),
    iv: text('iv').notNull(),
    authTag: text('auth_tag').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('idx_ai_keys_scope_user').on(t.scope, t.userId)],
);

export const aiUsageLogs = sqliteTable(
  'ai_usage_logs',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    scope: text('scope', { enum: ['server', 'user'] }).notNull().default('server'),
    provider: text('provider', { enum: ['openai', 'anthropic', 'google', 'openrouter'] }).notNull(),
    model: text('model').notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    costMicroUsd: integer('cost_micro_usd').notNull().default(0),
    estimated: integer('estimated', { mode: 'boolean' }).notNull().default(true),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('idx_ai_usage_user_date').on(t.userId, t.createdAt)],
);

// Keep the legacy SQL names. Each board is now an independent draft batch.
export const aiBoards = sqliteTable('ai_boards', {
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  batchId: text('batch_id').notNull().default('main'),
  title: text('title').notNull().default(''),
  source: text('source', {enum:['manual','ai','mcp']}).notNull().default('ai'),
  connectionId: text('connection_id'),
  label: text('label').notNull().default(''),
  revision: integer('revision').notNull().default(1),
  notes: text('notes').notNull().default(''),
  style: text('style', { enum: ['mixed', 'basic', 'cloze'] }).notNull().default('mixed'),
  /** The stack that the drafts go to. No foreign key: a deleted stack reads as none. */
  stackId: text('stack_id'),
  /** The name of a stack that is not made yet. */
  newStackName: text('new_stack_name'),
  /** What the model does now, or null. */
  task: text('task', { enum: ['draft', 'change', 'redo'] }),
  /** The draft that is being redone. */
  taskDraftId: text('task_draft_id'),
  /** What the last run has to say, for example why it failed. */
  note: text('note'),
  noteTone: text('note_tone', { enum: ['info', 'error'] }).notNull().default('info'),
  updatedAt: integer('updated_at').notNull(),
}, t => [primaryKey({columns:[t.userId,t.batchId]}), index('idx_batch_recent').on(t.userId,t.updatedAt),index('idx_batch_stack').on(t.userId,t.stackId)]);

export const aiDrafts = sqliteTable(
  'ai_drafts',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    batchId: text('batch_id').notNull().default('main'),
    revision: integer('revision').notNull().default(1),
    unfinished: integer('unfinished',{mode:'boolean'}).notNull().default(false),
    later: integer('later',{mode:'boolean'}).notNull().default(false),
    position: integer('position').notNull(),
    front: text('front').notNull().default(''),
    back: text('back').notNull().default(''),
    hint: text('hint').notNull().default(''),
    /** The hint line shows (and is saved). Off keeps its words for later. */
    hintOn: integer('hint_on', { mode: 'boolean' }).notNull().default(false),
    frontImageId: text('front_image_id'),
    backImageId: text('back_image_id'),
    /** Left out: stays in the list, is not added. */
    off: integer('off', { mode: 'boolean' }).notNull().default(false),
    /** The stack that has this card already, if reverb left the draft out for it. The user can still put it back. */
    knownIn: text('known_in'),
    /** For Undo: the words before the last change (JSON), or "new" if the change made this draft. */
    before: text('before'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('idx_ai_drafts_user').on(t.userId, t.position), index('idx_batch_items').on(t.userId,t.batchId,t.position)],
);

export const media = sqliteTable(
  'media',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    mimeType: text('mime_type').notNull(),
    ext: text('ext').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('idx_media_user_id').on(t.userId)],
);

export const librarySettings = sqliteTable('library_settings', {
  id: integer('id').primaryKey(),
  retention: integer('retention').notNull().default(30),
  maxBatches: integer('max_batches').notNull().default(100),
  mcp: integer('mcp', { mode: 'boolean' }).notNull().default(false),
});

export const trash = sqliteTable(
  'trash',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['stack', 'cards', 'drafts'] }).notNull(),
    label: text('label').notNull(),
    actor: text('actor').notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    payload: text('payload').notNull(),
  },
  (t) => [index('idx_trash_user').on(t.userId, t.createdAt), index('idx_trash_expiry').on(t.expiresAt)],
);

export const retainedMedia = sqliteTable(
  'retained_media',
  {
    eventId: text('event_id').notNull(),
    mediaId: text('media_id')
      .notNull()
      .references(() => media.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.eventId, t.mediaId] }), index('idx_retained_media').on(t.mediaId)],
);

export const receipts = sqliteTable(
  'receipts',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    id: text('id').notNull(),
    result: text('result').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.id] })],
);

// Short-lived OAuth state, per-connection grants and requests. The kind and key
// identify a record. Credentials are indexed by digest, never by bearer value.
export const mcpRecords = sqliteTable(
  'mcp_records',
  {
    kind: text('kind').notNull(),
    id: text('id').notNull(),
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id'),
    value: text('value').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.kind, t.id] }),
    index('idx_mcp_owner').on(t.userId, t.kind),
    index('idx_mcp_connection').on(t.connectionId),
    index('idx_mcp_expiry').on(t.expiresAt),
  ],
);

/** Read-only links: a secret address that shows cards to a device, website or script. */
export const readOnlyLinks = sqliteTable(
  'read_only_links',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    isOn: integer('is_on', { mode: 'boolean' }).notNull().default(true),
    /** Every stack, with the ones made later. */
    allStacks: integer('all_stacks', { mode: 'boolean' }).notNull().default(false),
    /** A JSON list. No foreign key: a stack that returns from Trash is in the link again. */
    stackIds: text('stack_ids').notNull().default('[]'),
    /** Finds the link of an address. */
    codeHash: text('code_hash').notNull(),
    /** The code, encrypted, so that its owner can copy the address again. */
    code: text('code').notNull(),
    iv: text('iv').notNull(),
    authTag: text('auth_tag').notNull(),
    lastUsedAt: integer('last_used_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [uniqueIndex('idx_read_only_links_code').on(t.codeHash), index('idx_read_only_links_user').on(t.userId)],
);

// Browser subscriptions have the same lifetime as the session that registered them.
export const pushDevices = sqliteTable('push_devices', {
  id: text('id').primaryKey(),
  sessionId: text('session_id')
    .notNull()
    .references(() => sessions.id, { onDelete: 'cascade' }),
  subscription: text('subscription').notNull(),
  settings: text('settings').notNull(),
  lastDay: text('last_day'),
});

export const pushQueue = sqliteTable(
  'push_queue',
  {
    deviceId: text('device_id')
      .notNull()
      .references(() => pushDevices.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['study', 'drafts', 'approvals'] }).notNull(),
    target: text('target').notNull(),
    expiresAt: integer('expires_at').notNull(),
    nextAttempt: integer('next_attempt').notNull(),
  },
  (t) => [primaryKey({ columns: [t.deviceId, t.kind, t.target] })],
);
