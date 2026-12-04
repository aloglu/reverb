import {
  sqliteTable,
  text,
  integer,
  real,
  index,
  uniqueIndex,
  type AnySQLiteColumn,
} from 'drizzle-orm/sqlite-core';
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
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('idx_stacks_user_id').on(t.userId)],
);

/** Study options shared by stacks, as Anki's deck options presets. */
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
    /** FSRS parameters as a JSON array (from Anki), or null for the defaults. */
    fsrsWeights: text('fsrs_weights'),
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
    /** Tags as in Anki: names with spaces between them. Kept from imports; no UI yet. */
    tags: text('tags').notNull().default(''),
    /** Where an imported card came from, e.g. "anki:<note guid>:<card number>". */
    sourceKey: text('source_key'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_cards_user_due').on(t.userId, t.suspended, t.due),
    index('idx_cards_stack_id').on(t.stackId),
    uniqueIndex('idx_cards_user_source_key').on(t.userId, t.sourceKey).where(sql`source_key IS NOT NULL`),
  ],
);

export const reviewLogs = sqliteTable(
  'review_logs',
  {
    id: text('id').primaryKey(),
    cardId: text('card_id')
      .notNull()
      .references(() => cards.id, { onDelete: 'cascade' }),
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
