import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { DEFAULT_PRESET_OPTIONS } from '@reverb/shared';
import type { ReverbDb } from '../db/client.js';
import { stacks, studyPresets } from '../db/schema.js';
import type { SchedulerOptions } from './fsrs.js';

export type PresetRow = typeof studyPresets.$inferSelect;

/** The FSRS options of a preset row. */
export function schedulerOptionsOf(p: Pick<PresetRow, 'desiredRetention' | 'maximumIntervalDays'>): SchedulerOptions {
  return { desiredRetention: p.desiredRetention, maximumIntervalDays: p.maximumIntervalDays };
}

export interface StudyLimits {
  newPerDay: number;
  reviewsPerDay: number;
}

/** Return the user's Default preset. Create it first if the user has none. */
export async function ensureDefaultPreset(db: ReverbDb, userId: string): Promise<PresetRow> {
  const found = await db
    .select()
    .from(studyPresets)
    .where(and(eq(studyPresets.userId, userId), eq(studyPresets.isDefault, true)))
    .limit(1);
  if (found[0]) return found[0];
  const now = Date.now();
  await db
    .insert(studyPresets)
    .values({ id: `prs_${crypto.randomUUID()}`, userId, name: 'Default', isDefault: true, ...DEFAULT_PRESET_OPTIONS, createdAt: now, updatedAt: now })
    .onConflictDoNothing();
  const created = await db
    .select()
    .from(studyPresets)
    .where(and(eq(studyPresets.userId, userId), eq(studyPresets.isDefault, true)))
    .limit(1);
  return created[0];
}

/** The study options of every stack of a user: the stack's own limits, else its preset's. */
export interface StudyOptions {
  defaultPreset: PresetRow;
  presets: Map<string, PresetRow>;
  /** Daily limits of a stack: "Today only" (when `day` matches), then "This stack", then the preset. */
  limitsFor(stackId: string, day?: string): StudyLimits;
  /** FSRS options from the stack's preset. */
  schedulerFor(stackId: string): SchedulerOptions;
}

export async function loadStudyOptions(db: ReverbDb, userId: string, todayKey: string): Promise<StudyOptions> {
  const defaultPreset = await ensureDefaultPreset(db, userId);
  const [presetRows, stackRows] = await Promise.all([
    db.select().from(studyPresets).where(eq(studyPresets.userId, userId)),
    db
      .select({
        id: stacks.id,
        presetId: stacks.presetId,
        newLimit: stacks.newLimit,
        reviewLimit: stacks.reviewLimit,
        newLimitToday: stacks.newLimitToday,
        reviewLimitToday: stacks.reviewLimitToday,
        limitsTodayDay: stacks.limitsTodayDay,
      })
      .from(stacks)
      .where(eq(stacks.userId, userId)),
  ]);
  const presets = new Map(presetRows.map((p) => [p.id, p]));
  const stackMap = new Map(stackRows.map((s) => [s.id, s]));
  const presetOf = (stackId: string) => {
    const presetId = stackMap.get(stackId)?.presetId;
    return (presetId && presets.get(presetId)) || defaultPreset;
  };

  return {
    defaultPreset,
    presets,
    limitsFor(stackId, day = todayKey) {
      const preset = presetOf(stackId);
      const s = stackMap.get(stackId);
      const today = s?.limitsTodayDay === day;
      return {
        newPerDay: (today ? s?.newLimitToday : null) ?? s?.newLimit ?? preset.newPerDay,
        reviewsPerDay: (today ? s?.reviewLimitToday : null) ?? s?.reviewLimit ?? preset.reviewsPerDay,
      };
    },
    schedulerFor(stackId) {
      return schedulerOptionsOf(presetOf(stackId));
    },
  };
}

/** FSRS options for one stack, with one small query (used for each review). */
export async function schedulerForStack(db: ReverbDb, userId: string, stackId: string): Promise<SchedulerOptions> {
  const rows = await db
    .select({
      desiredRetention: studyPresets.desiredRetention,
      maximumIntervalDays: studyPresets.maximumIntervalDays,
    })
    .from(stacks)
    .innerJoin(studyPresets, eq(stacks.presetId, studyPresets.id))
    .where(and(eq(stacks.id, stackId), eq(stacks.userId, userId)))
    .limit(1);
  return schedulerOptionsOf(rows[0] ?? (await ensureDefaultPreset(db, userId)));
}

/** What differs between two versions of a preset, in the words of Settings. */
export function presetValues(old: PresetRow, now: PresetRow) {
  const all = (p: PresetRow) => ({
    Name: p.name,
    'New per Day': String(p.newPerDay),
    'Daily Reviews': String(p.reviewsPerDay),
    Retention: Number((p.desiredRetention * 100).toFixed(2)) + '%',
    'Max Interval': p.maximumIntervalDays + (p.maximumIntervalDays === 1 ? ' day' : ' days'),
  });
  const after: Record<string, string> = all(now);
  return Object.entries(all(old)).flatMap(([label, before]) => (before === after[label] ? [] : [{ label, before, after: after[label] }]));
}
