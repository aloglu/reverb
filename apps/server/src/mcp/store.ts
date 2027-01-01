import { and, eq, gt, inArray, ne } from 'drizzle-orm';
import { z } from 'zod';
import { defaultPolicy, type AccountPolicy, type Assistant } from '@reverb/shared';
import { policySchema } from '@reverb/shared/schemas';
import { mcpRecords, users } from '../db/schema.js';
import type { ReverbDb } from '../db/client.js';
import { check, settings } from '../services/library.js';

type Kind =
  | 'consent'
  | 'policy'
  | 'connection'
  | 'access'
  | 'refresh'
  | 'used'
  | 'code'
  | 'usedCode'
  | 'blocked'
  | 'pending'
  | 'activity'
  | 'libraryRevision'
  | 'temporary'
  | 'study'
  | 'result';
const forever = Number.MAX_SAFE_INTEGER;
export async function put(
  db: ReverbDb,
  kind: Kind,
  id: string,
  data: unknown,
  userId?: string,
  connectionId?: string,
  expiresAt = forever,
) {
  const value = JSON.stringify(data);
  await db
    .insert(mcpRecords)
    .values({ kind, id, userId, connectionId, value, expiresAt })
    .onConflictDoUpdate({ target: [mcpRecords.kind, mcpRecords.id], set: { value, expiresAt } });
}
export async function get<T>(db: ReverbDb, kind: Kind, id: string): Promise<T | undefined> {
  const [rec] = await db
    .select()
    .from(mcpRecords)
    .where(and(eq(mcpRecords.kind, kind), eq(mcpRecords.id, id), gt(mcpRecords.expiresAt, Date.now())));
  if (rec) return JSON.parse(rec.value) as T;
}
// The inbox poll can detect changes without recomputing study counts every 30 seconds.
export async function libraryRevision(db: ReverbDb, userId: string) {
  return (await get<string>(db, 'libraryRevision', userId)) ?? null;
}
export async function list<T>(db: ReverbDb, kind: Kind, userId: string): Promise<T[]> {
  const rows = await db
    .select()
    .from(mcpRecords)
    .where(and(eq(mcpRecords.kind, kind), eq(mcpRecords.userId, userId), gt(mcpRecords.expiresAt, Date.now())));
  return rows.map((r) => JSON.parse(r.value));
}
export async function drop(db: ReverbDb, kind: Kind, id: string) {
  await db.delete(mcpRecords).where(and(eq(mcpRecords.kind, kind), eq(mcpRecords.id, id)));
}
export async function revoke(db: ReverbDb, filter: { userId?: string; connectionId?: string }) {
  await db
    .delete(mcpRecords)
    .where(
      and(
        ne(mcpRecords.kind, 'activity'),
        ne(mcpRecords.kind, 'libraryRevision'),
        ne(mcpRecords.kind, 'blocked'),
        ne(mcpRecords.kind, 'policy'),
        filter.userId ? eq(mcpRecords.userId, filter.userId) : undefined,
        filter.connectionId ? eq(mcpRecords.connectionId, filter.connectionId) : undefined,
      ),
    );
}
export async function permitted(db: ReverbDb, userId: string) {
  return (await settings(db)).mcp && !(await get(db, 'blocked', userId));
}
const storedPolicy = policySchema.extend({ revision: z.number().int().positive() });
export async function accountPolicy(db: ReverbDb, userId: string): Promise<AccountPolicy> {
  const saved = await get<unknown>(db, 'policy', userId);
  if (saved === undefined) return { ...defaultPolicy, revision: 1 };
  // Saved before this permission existed: it stays off until the member turns it on.
  const { rights, ...rest } = saved as Partial<AccountPolicy>;
  return storedPolicy.parse({ ...rest, rights: { history: 'off', ...rights } });
}
export async function connection(db: ReverbDb, id: string, userId?: string) {
  const app = await get<Assistant>(db, 'connection', id);
  // A pre-release stack-scoped grant must never silently become account-wide.
  check(
    app && !('rights' in app) && (!userId || app.userId === userId) && (await permitted(db, app.userId)),
    'Access was revoked.',
    403,
  );
  return { ...app, ...(await accountPolicy(db, app.userId)) };
}
export async function updatePolicy(db: ReverbDb, userId: string, policy: AccountPolicy) {
  check(await permitted(db, userId), 'MCP is disabled.', 403);
  check(policy.rights.create !== 'ask', 'Choose whether to allow direct saves.');
  const old = await accountPolicy(db, userId);
  check(policy.revision === old.revision, 'Permissions changed. Reload Settings and try again.', 409);
  const next = { rights: policy.rights, revision: old.revision + 1 };
  await put(db, 'policy', userId, next, userId);
  await db
    .delete(mcpRecords)
    .where(and(eq(mcpRecords.userId, userId), inArray(mcpRecords.kind, ['pending', 'temporary', 'study'])));
  return next;
}
export async function member(db: ReverbDb, userId: string) {
  const [row] = await db.select().from(users).where(eq(users.id, userId));
  check(row, 'Member unavailable.', 403);
  return row;
}
