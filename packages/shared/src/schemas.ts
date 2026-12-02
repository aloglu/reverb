import { z } from 'zod';

export const themeIdSchema = z.enum(['paper', 'studio']);
export type ThemeId = z.infer<typeof themeIdSchema>;

export const appearanceSchema = z.enum(['light', 'dark', 'system']);
export type Appearance = z.infer<typeof appearanceSchema>;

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

export const userPreferencesSchema = z.object({
  theme: themeIdSchema.default('paper'),
  appearance: appearanceSchema.default('light'),
  sound: z.boolean().default(true),
  defaultRecall: recallModeSchema.default('flip'),
  showIntervals: z.boolean().default(true),
});
export type UserPreferences = z.infer<typeof userPreferencesSchema>;

export const DEFAULT_USER_PREFERENCES: UserPreferences = userPreferencesSchema.parse({});

export const createStackSchema = z.object({
  name: z.string().trim().min(1).max(80),
  tabColor: z.string().trim().min(1).max(32).optional(),
});

export const createCardSchema = z.object({
  stackId: z.string().min(1),
  cardType: cardTypeSchema.default('basic'),
  front: z.string().trim().min(1).max(4000),
  back: z.string().trim().max(4000).default(''),
  hint: z.string().trim().max(500).default(''),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
});

export const generatedCardSchema = z.object({
  cardType: cardTypeSchema,
  front: z.string().min(1),
  back: z.string(),
  hint: z.string().optional().default(''),
  tags: z.array(z.string()).optional().default([]),
});

export const generatedCardsBatchSchema = z.object({
  suggestedStackName: z.string().trim().min(1).max(80).optional(),
  cards: z.array(generatedCardSchema).min(1).max(25),
});
