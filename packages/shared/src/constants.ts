export const THEME_IDS = [
  'prism', 'carmine', 'sienna', 'ochre', 'viridian', 'teal', 'indigo', 'mauve', 'rose', 'ash',
  // A soft light in the middle of the room (styles/glow.css).
  'glow-aegean', 'glow-arctic', 'glow-aurora', 'glow-ayshe', 'glow-dusk', 'glow-ember',
  'glow-firefly', 'glow-honey', 'glow-lagoon', 'glow-lamplight', 'glow-midnight', 'glow-moonlight',
  'glow-orchid', 'glow-pride', 'glow-sunset', 'glow-trans',
] as const;
export type ThemeId = (typeof THEME_IDS)[number];

/** Themes of older versions, each with the one that took its place. index.html has the same list. */
const OLD_THEMES: Record<string, ThemeId> = { paper: 'prism', sepia: 'mauve', studio: 'ash', sage: 'viridian', ocean: 'indigo', slate: 'indigo', plum: 'mauve' };
export function currentThemeId(theme: unknown): unknown {
  return typeof theme === 'string' && Object.hasOwn(OLD_THEMES, theme) ? OLD_THEMES[theme] : theme;
}

export const APPEARANCES = ['light', 'dark', 'system'] as const;
export type Appearance = (typeof APPEARANCES)[number];

export const REDUCED_MOTIONS = ['system', 'on', 'off'] as const;
export type ReducedMotion = (typeof REDUCED_MOTIONS)[number];

export const SOUND_PACKS = ['paper', 'chime', 'droplet', 'mechanical', 'wood', 'off'] as const;
export type SoundPack = (typeof SOUND_PACKS)[number];

export const RECALL_MODES = ['flip', 'type'] as const;
export type RecallMode = (typeof RECALL_MODES)[number];

export const CARD_TYPES = ['basic', 'cloze'] as const;
export type CardType = (typeof CARD_TYPES)[number];

export const STUDY_MODES = ['fsrs', 'free'] as const;
export type StudyMode = (typeof STUDY_MODES)[number];

export const RATINGS = [1, 2, 3, 4] as const;
export type RatingValue = (typeof RATINGS)[number];

export const DRAFT_STYLES = ['mixed', 'basic', 'cloze'] as const;
export type DraftStyle = (typeof DRAFT_STYLES)[number];

export interface UserPreferences {
  theme: ThemeId;
  appearance: Appearance;
  sound: boolean;
  soundPack: SoundPack;
  textToSpeech: boolean;
  speechVoice: string;
  defaultRecall: RecallMode;
  showIntervals: boolean;
  /**
   * Learn ahead limit: when nothing else is left to study, cards in learning
   * that are due within this many minutes are shown early. 0 = always wait.
   */
  learnAheadMinutes: number;
  reducedMotion: ReducedMotion;
  /** IANA time zone of the user's device. The study day starts at 4 AM in this zone. */
  timeZone: string;
}

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  theme: 'prism',
  appearance: 'light',
  sound: false,
  soundPack: 'off',
  textToSpeech: false,
  speechVoice: '',
  defaultRecall: 'flip',
  showIntervals: true,
  learnAheadMinutes: 20,
  reducedMotion: 'system',
  timeZone: 'UTC',
};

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

export interface PresetOptions {
  newPerDay: number;
  reviewsPerDay: number;
  desiredRetention: number;
  maximumIntervalDays: number;
}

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

export const stackColorKeys = ['accent', 'easy', 'good', 'hard', 'plum', 'teal', 'rose', 'slate'] as const;
export const stackHexColor = /^#[0-9a-fA-F]{6}$/;

/** Maximum notes length for a draft batch. */
export const MAX_DRAFT_NOTES = 50_000;

export function isOneOf<const T extends readonly string[]>(list: T, value: unknown): value is T[number] {
  return typeof value === 'string' && (list as readonly string[]).includes(value);
}
