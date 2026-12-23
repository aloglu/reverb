import { z } from 'zod';

export const themeIdSchema = z.enum(['paper', 'studio', 'sage', 'ocean', 'plum']);
export type ThemeId = z.infer<typeof themeIdSchema>;

export const appearanceSchema = z.enum(['light', 'dark', 'system']);
export type Appearance = z.infer<typeof appearanceSchema>;

export const reducedMotionSchema = z.enum(['system', 'on', 'off']);
export type ReducedMotion = z.infer<typeof reducedMotionSchema>;

export const soundPackSchema = z.enum(['paper', 'chime', 'droplet', 'mechanical', 'wood', 'off']);
export type SoundPack = z.infer<typeof soundPackSchema>;

export const recallModeSchema = z.enum(['flip', 'type']);
export type RecallMode = z.infer<typeof recallModeSchema>;

export const cardTypeSchema = z.enum(['basic', 'cloze']);
export type CardType = z.infer<typeof cardTypeSchema>;

export const studyModeSchema = z.enum(['fsrs', 'free']);
export type StudyMode = z.infer<typeof studyModeSchema>;

export const ratingSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
]);
export type RatingValue = z.infer<typeof ratingSchema>;

export const aiAccessModeSchema = z.enum(['shared', 'byok', 'off']);
export type AiAccessMode = z.infer<typeof aiAccessModeSchema>;

export const aiProviderSchema = z.enum(['openai', 'anthropic', 'google', 'openrouter']);
export type AiProvider = z.infer<typeof aiProviderSchema>;

/** Allowed per-draft AI card ceilings; 25 is the safe default, higher values require an intentional setting change. */
export const AI_MAX_DRAFT_CARDS_CHOICES = [25, 50, 75, 100] as const;
export const DEFAULT_MAX_DRAFT_CARDS = AI_MAX_DRAFT_CARDS_CHOICES[0];
/** The highest ceiling a user can opt into for one AI draft request. */
export const MAX_DRAFT_CARDS = AI_MAX_DRAFT_CARDS_CHOICES[AI_MAX_DRAFT_CARDS_CHOICES.length - 1];
export const aiMaxDraftCardsSchema = z.union([
  z.literal(25),
  z.literal(50),
  z.literal(75),
  z.literal(100),
]);
export type AiMaxDraftCards = z.infer<typeof aiMaxDraftCardsSchema>;

const userPreferencesObjectSchema = z.object({
  theme: themeIdSchema.default('paper'),
  appearance: appearanceSchema.default('light'),
  sound: z.boolean().default(true),
  soundPack: soundPackSchema.default('paper'),
  defaultRecall: recallModeSchema.default('flip'),
  showIntervals: z.boolean().default(true),
  /**
   * Learn ahead limit: when nothing else is left to study, cards in learning
   * that are due within this many minutes are shown early. 0 = always wait.
   */
  learnAheadMinutes: z.number().int().min(0).max(1440).default(20),
  reducedMotion: reducedMotionSchema.default('system'),
  /** Maximum number of cards one AI Assist request may draft at a time. */
  aiMaxDraftCards: aiMaxDraftCardsSchema.default(DEFAULT_MAX_DRAFT_CARDS),
  /** IANA time zone of the user's device. The study day starts at 4 AM in this zone. */
  timeZone: z.string().trim().min(1).max(64).default('UTC'),
});

// Study options presets: each stack uses one. These are the options of the Default preset.
export const DEFAULT_PRESET_OPTIONS = {
  /** New cards introduced each day, for each stack. */
  newPerDay: 20,
  /** Reviews each day, for each stack. New cards count toward this limit too. */
  reviewsPerDay: 200,
  /** FSRS target: the chance to remember a card when it is due. */
  desiredRetention: 0.9,
  /** The longest interval between two reviews, in days. */
  maximumIntervalDays: 36500,
} as const;

const dailyLimit = z.number().int().min(0).max(9999);

export const presetOptionsSchema = z.object({
  newPerDay: dailyLimit,
  reviewsPerDay: dailyLimit,
  desiredRetention: z.number().min(0.7).max(0.99),
  maximumIntervalDays: z.number().int().min(1).max(36500),
});
export type PresetOptions = z.infer<typeof presetOptionsSchema>;

export const presetNameSchema = z.string().trim().min(1).max(40);

export const createPresetSchema = z.object({
  name: presetNameSchema,
  /** Copy the options of this preset. Without it, the new preset has the default options. */
  cloneFrom: z.string().optional(),
});

export const updatePresetSchema = presetOptionsSchema.partial().extend({
  name: presetNameSchema.optional(),
});

/**
 * Study options of one stack. presetId null = the Default preset.
 * Limits: null = not set. "Today only" beats "This stack", which beats the preset.
 */
export const stackStudyOptionsSchema = z.object({
  presetId: z.string().nullable().optional(),
  newLimit: dailyLimit.nullable().optional(),
  reviewLimit: dailyLimit.nullable().optional(),
  newLimitToday: dailyLimit.nullable().optional(),
  reviewLimitToday: dailyLimit.nullable().optional(),
});

/**
 * A card becomes a "leech" after this many lapses (times forgotten). The
 * warning comes again at every half threshold after that.
 */
export const LEECH_THRESHOLD = 8;

/** True when a lapse that brings the card to `lapses` should show the leech warning. */
export function isLeechWarning(lapses: number, threshold = LEECH_THRESHOLD): boolean {
  if (lapses < threshold) return false;
  return (lapses - threshold) % Math.max(1, Math.ceil(threshold / 2)) === 0;
}

/** A card is "mature" when its interval is this many days or more. */
export const MATURE_INTERVAL_DAYS = 21;

/** The hour (local time) when a new study day starts: late enough for night study. */
export const STUDY_DAY_START_HOUR = 4;

export const userPreferencesSchema = z.preprocess((raw) => {
  if (raw && typeof raw === 'object') {
    const obj = { ...(raw as Record<string, unknown>) };
    if (!('soundPack' in obj) && 'sound' in obj) {
      obj.soundPack = obj.sound === false ? 'off' : 'paper';
    }
    if (obj.theme === 'slate') obj.theme = 'ocean';
    if (obj.theme === 'sepia') obj.theme = 'plum';
    return obj;
  }
  return raw;
}, userPreferencesObjectSchema);
export type UserPreferences = z.infer<typeof userPreferencesObjectSchema>;

export const DEFAULT_USER_PREFERENCES: UserPreferences = userPreferencesSchema.parse({});

export const createStackSchema = z.object({
  name: z.string().trim().min(1).max(80),
  tabColor: z.string().trim().min(1).max(32).optional(),
});

export const createCardSchema = z.object({
  stackId: z.string().min(1),
  cardType: cardTypeSchema.default('basic'),
  // Empty only when the card has a front image; the route checks this.
  front: z.string().trim().max(4000),
  back: z.string().trim().max(4000).default(''),
  hint: z.string().trim().max(500).default(''),
  frontImageId: z.string().min(1).max(120).nullable().optional(),
  backImageId: z.string().min(1).max(120).nullable().optional(),
});

/** The longest notes one AI draft takes: about 25 pages of text. */
export const MAX_DRAFT_NOTES = 50_000;
/** The longest saved AI instructions of a stack, and the longest "change these drafts" request. */
export const MAX_AI_INSTRUCTIONS = 1_000;
export const draftStyleSchema = z.enum(['mixed', 'basic', 'cloze']);
export type DraftStyle = z.infer<typeof draftStyleSchema>;

/**
 * The shape that the AI model must answer in. Every field is required, and there are no
 * length or count limits: OpenAI refuses optional fields, and with a limit in the shape one
 * bad card would throw away the whole answer. The server checks each card on its own
 * (services/ai.ts).
 */
const generatedCardSchema = z.object({
  cardType: cardTypeSchema,
  front: z.string().describe('The question, or for cloze the whole sentence with {{the hidden part}}.'),
  back: z.string().describe('The answer. Empty for cloze, unless a short note helps.'),
  hint: z.string().describe('Usually empty.'),
});
export const generatedCardsSchema = z.object({
  suggestedStackName: z.string().nullable().describe('The stack that the user names in the notes, or null.'),
  cards: z.array(generatedCardSchema),
});
/** The same for a change of drafts: each card says which draft it replaces. */
export const changedCardsSchema = z.object({
  cards: z.array(
    generatedCardSchema.extend({
      replaces: z.number().nullable().describe('The number of the draft that this card replaces, or null for a new card.'),
    }),
  ),
  remove: z.array(z.number()).describe('The numbers of the drafts to take out. Usually empty.'),
});
