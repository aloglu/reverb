import crypto from 'node:crypto';
import { Hono } from 'hono';
import { and, count, eq } from 'drizzle-orm';
import { DEFAULT_PRESET_OPTIONS } from '@reverb/shared';
import { createPresetSchema, updatePresetSchema } from '@reverb/shared/schemas';
import type { ReverbDb, TransactionRunner } from '../db/client.js';
import { stacks, studyPresets } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';
import { record, recordValues } from '../services/history.js';
import { ensureDefaultPreset, presetValues, type PresetRow } from '../services/presets.js';

function toJson(p: PresetRow, stackCount: number) {
  return {
    id: p.id,
    name: p.name,
    isDefault: p.isDefault,
    newPerDay: p.newPerDay,
    reviewsPerDay: p.reviewsPerDay,
    desiredRetention: p.desiredRetention,
    maximumIntervalDays: p.maximumIntervalDays,
    stackCount,
  };
}

/** Study options presets: each stack uses one, and a change applies to all its stacks. */
export function createPresetRoutes(db: ReverbDb, config: ServerConfig, transaction: TransactionRunner) {
  const app = new Hono();

  const ownPreset = async (userId: string, id: string) =>
    (await db.select().from(studyPresets).where(and(eq(studyPresets.id, id), eq(studyPresets.userId, userId))).limit(1))[0];

  app.get('/', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    const def = await ensureDefaultPreset(db, session.user.id);
    const [rows, usage] = await Promise.all([
      db.select().from(studyPresets).where(eq(studyPresets.userId, session.user.id)),
      db
        .select({ presetId: stacks.presetId, n: count() })
        .from(stacks)
        .where(eq(stacks.userId, session.user.id))
        .groupBy(stacks.presetId),
    ]);
    // Stacks with no preset use the Default preset.
    const known = new Set(rows.map((r) => r.id));
    const used = (p: PresetRow) =>
      usage
        .filter((u) => (u.presetId && known.has(u.presetId) ? u.presetId : def.id) === p.id)
        .reduce((sum, u) => sum + u.n, 0);
    const sorted = rows.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.createdAt - b.createdAt);
    return c.json({ presets: sorted.map((p) => toJson(p, used(p))) });
  });

  app.post('/', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    const parsed = createPresetSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid preset.' }, 400);
    await ensureDefaultPreset(db, session.user.id);

    let options: { newPerDay: number; reviewsPerDay: number; desiredRetention: number; maximumIntervalDays: number } = DEFAULT_PRESET_OPTIONS;
    if (parsed.data.cloneFrom) {
      const source = await ownPreset(session.user.id, parsed.data.cloneFrom);
      if (!source) return c.json({ error: 'Preset not found.' }, 404);
      options = source;
    }
    const now = Date.now();
    const row: PresetRow = {
      id: `prs_${crypto.randomUUID()}`,
      userId: session.user.id,
      name: parsed.data.name,
      isDefault: false,
      newPerDay: options.newPerDay,
      reviewsPerDay: options.reviewsPerDay,
      desiredRetention: options.desiredRetention,
      maximumIntervalDays: options.maximumIntervalDays,
      createdAt: now,
      updatedAt: now,
    };
    await transaction(async () => {
      await db.insert(studyPresets).values(row);
      await record(db, session.user.id, { icon: 'options', summary: 'Created the preset ' + row.name });
    });
    return c.json({ preset: toJson(row, 0) }, 201);
  });

  app.patch('/:id', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    const parsed = updatePresetSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid preset values.' }, 400);
    const existing = await ownPreset(session.user.id, c.req.param('id'));
    if (!existing) return c.json({ error: 'Preset not found.' }, 404);
    await transaction(async () => {
      const [old] = await db.select().from(studyPresets).where(eq(studyPresets.id, existing.id));
      const [now] = await db
        .update(studyPresets)
        .set({ ...parsed.data, updatedAt: Date.now() })
        .where(eq(studyPresets.id, existing.id))
        .returning();
      if (!now) return;
      const changed = presetValues(old, now);
      if (changed.length) await recordValues(db, session.user.id, 'preset', now.id, now.name, changed);
    });
    return c.json({ ok: true });
  });

  app.delete('/:id', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    const existing = await ownPreset(session.user.id, c.req.param('id'));
    if (!existing) return c.json({ error: 'Preset not found.' }, 404);
    if (existing.isDefault) return c.json({ error: 'The Default preset cannot be deleted.' }, 400);
    // Stacks that used it go back to the Default preset (the foreign key sets their preset to null).
    await transaction(async () => {
      await db.delete(studyPresets).where(eq(studyPresets.id, existing.id));
      await record(db, session.user.id, { icon: 'options', summary: 'Deleted the preset ' + existing.name });
    });
    return c.json({ ok: true });
  });

  return app;
}
