import { z } from 'zod';
import {
  APPEARANCES,
  CARD_TYPES,
  DEFAULT_USER_PREFERENCES,
  DRAFT_STYLES,
  RATINGS,
  RECALL_MODES,
  REDUCED_MOTIONS,
  SOUND_PACKS,
  STUDY_MODES,
  THEME_IDS,
  type PresetOptions,
  type UserPreferences,
} from './constants.js';
import { permissionKeys, permissionLevels, type Policy } from './connections.js';
import type { NotificationSettings } from './notifications.js';

export const themeIdSchema = z.enum(THEME_IDS);
export const appearanceSchema = z.enum(APPEARANCES);
export const reducedMotionSchema = z.enum(REDUCED_MOTIONS);
export const soundPackSchema = z.enum(SOUND_PACKS);
export const recallModeSchema = z.enum(RECALL_MODES);
export const cardTypeSchema = z.enum(CARD_TYPES);
export const studyModeSchema = z.enum(STUDY_MODES);
export const ratingSchema = z.union([
  z.literal(RATINGS[0]),
  z.literal(RATINGS[1]),
  z.literal(RATINGS[2]),
  z.literal(RATINGS[3]),
]);

const userPreferencesObjectSchema = z.object({
  theme: themeIdSchema.default(DEFAULT_USER_PREFERENCES.theme),
  appearance: appearanceSchema.default(DEFAULT_USER_PREFERENCES.appearance),
  sound: z.boolean().default(DEFAULT_USER_PREFERENCES.sound),
  soundPack: soundPackSchema.default(DEFAULT_USER_PREFERENCES.soundPack),
  textToSpeech: z.boolean().default(DEFAULT_USER_PREFERENCES.textToSpeech),
  speechVoice: z.string().trim().max(120).default(DEFAULT_USER_PREFERENCES.speechVoice),
  defaultRecall: recallModeSchema.default(DEFAULT_USER_PREFERENCES.defaultRecall),
  showIntervals: z.boolean().default(DEFAULT_USER_PREFERENCES.showIntervals),
  learnAheadMinutes: z.number().int().min(0).max(1440).default(DEFAULT_USER_PREFERENCES.learnAheadMinutes),
  reducedMotion: reducedMotionSchema.default(DEFAULT_USER_PREFERENCES.reducedMotion),
  timeZone: z.string().trim().min(1).max(64).default(DEFAULT_USER_PREFERENCES.timeZone),
}) satisfies z.ZodType<UserPreferences>;

const dailyLimit = z.number().int().min(0).max(9999);

export const presetOptionsSchema = z.object({
  newPerDay: dailyLimit,
  reviewsPerDay: dailyLimit,
  desiredRetention: z.number().min(0.7).max(0.99),
  maximumIntervalDays: z.number().int().min(1).max(36500),
}) satisfies z.ZodType<PresetOptions>;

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

export const draftStyleSchema = z.enum(DRAFT_STYLES);

export const policySchema = z.object({
  rights: z.record(z.enum(permissionKeys), z.enum(permissionLevels)),
}) satisfies z.ZodType<Policy>;

export const notificationSettings = z.strictObject({
  study: z.boolean(),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  timeZone: z
    .string()
    .max(100)
    .refine((value) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: value });
        return true;
      } catch {
        return false;
      }
    }),
  drafts: z.boolean(),
  approvals: z.boolean(),
  badge: z.boolean(),
}) satisfies z.ZodType<NotificationSettings>;
