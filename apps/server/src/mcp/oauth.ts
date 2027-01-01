import { randomUUID, randomBytes, createHmac } from 'node:crypto';
import {
  clientResolver,
  IdentityMismatch,
  Unavailable,
  loopback,
  redirect,
  acceptsRedirect,
  type MetadataLoader,
  type Client,
} from './metadata.js';
import OAuth from '@node-oauth/oauth2-server';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Assistant } from '@reverb/shared';
import { policySchema } from '@reverb/shared/schemas';
import type { DatabaseHandle, ReverbDb } from '../db/client.js';
import type { ServerConfig } from '../env.js';
import { librarySettings, mcpRecords } from '../db/schema.js';
import { getSessionUser, type AuthUser } from '../auth/session.js';
import { clientIp } from '../auth/clientIp.js';
import { RateLimiter } from '../services/rateLimit.js';
import { check, settings } from '../services/library.js';
import { connection, drop, get, list, member, permitted, put, revoke, updatePolicy, accountPolicy } from './store.js';

const scopes = ['reverb'];
const grants = ['authorization_code', 'refresh_token'];
const authorization = z.object({
  response_type: z.literal('code'),
  client_id: z.string().max(2048),
  redirect_uri: redirect,
  code_challenge_method: z.literal('S256'),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  state: z.string().max(2048).optional(),
  scope: z.literal('reverb').default('reverb'),
  resource: z.string(),
});
type Consent = z.infer<typeof authorization> & { name: string; userId?: string };
type Credential = { connectionId: string; clientId: string; resource: string; userId: string; expires: number };
type Used = Credential & { usedAt?: number };
type Code = Credential & { challenge: string; redirect: string };
// A reply can get lost on the way. The app then sends the same refresh token again.
const REFRESH_RETRY = 30_000;
const secret = () => randomBytes(32).toString('base64url');
function key(cfg: ServerConfig, token: string) {
  return createHmac('sha256', cfg.keys.mcpKey).update(token).digest('hex');
}

function issuerOf(cfg: ServerConfig) {
  return cfg.origin;
}
export function resourceOf(cfg: ServerConfig) {
  return issuerOf(cfg) + '/mcp';
}
export async function bearer(db: ReverbDb, cfg: ServerConfig, header?: string) {
  const token = header?.match(/^Bearer ([^ ]+)$/i)?.[1];
  if (!token) return;
  if (!cfg.isHttps && !loopback.includes(cfg.appUrl.hostname)) return;
  const auth = await get<Credential>(db, 'access', key(cfg, token));
  if (!auth || auth.resource !== resourceOf(cfg)) return;
  return connection(db, auth.connectionId, auth.userId);
}

function tokenServer(db: ReverbDb, cfg: ServerConfig, metadata: Client) {
  const resource = resourceOf(cfg);
  // One exchange per server instance. A retry yields the same successor without storing its plain text.
  let successor: string | undefined;
  const model: OAuth.AuthorizationCodeModel & OAuth.RefreshTokenModel = {
    async getClient(id) {
      return id === metadata.client_id ? { id, grants: grants.filter((g) => metadata.grant_types.includes(g)) } : false;
    },
    async getAuthorizationCode(raw) {
      const id = key(cfg, raw);
      const used = await get<Credential>(db, 'usedCode', id);
      if (used) {
        await revoke(db, { connectionId: used.connectionId });
        return false;
      }
      const code = await get<Code>(db, 'code', id);
      if (!code || code.resource !== resource || !acceptsRedirect(metadata, code.redirect)) return false;
      return {
        authorizationCode: raw,
        codeChallenge: code.challenge,
        codeChallengeMethod: 'S256',
        redirectUri: code.redirect,
        expiresAt: new Date(code.expires),
        user: { id: code.userId, connectionId: code.connectionId },
        client: { id: code.clientId, grants },
        scope: scopes,
      };
    },
    async revokeAuthorizationCode(code) {
      const id = key(cfg, code.authorizationCode);
      const record = await get<Code>(db, 'code', id);
      if (!record) return false;
      await drop(db, 'code', id);
      await put(db, 'usedCode', id, record, record.userId, record.connectionId, record.expires);
      return true;
    },
    async saveAuthorizationCode() {
      throw new Error('Use the passkey consent endpoint.');
    },
    async generateRefreshToken() {
      return successor ?? secret();
    },
    async getRefreshToken(raw) {
      const id = key(cfg, raw);
      const used = await get<Used>(db, 'used', id);
      const retry = !!used?.usedAt && Date.now() - used.usedAt < REFRESH_RETRY;
      if (used && !retry) {
        await revoke(db, { connectionId: used.connectionId });
        return false;
      }
      successor = createHmac('sha256', cfg.keys.mcpKey).update('refresh\0').update(raw).digest('base64url');
      // It may already have rotated again. Reusing an old token after that means two parties hold it: revoke.
      if (retry && !(await get(db, 'refresh', key(cfg, successor)))) {
        await revoke(db, { connectionId: used.connectionId });
        return false;
      }
      const record = used ?? (await get<Credential>(db, 'refresh', id));
      if (!record || record.resource !== resource) return false;
      return {
        refreshToken: raw,
        refreshTokenExpiresAt: new Date(record.expires),
        client: { id: record.clientId, grants },
        scope: scopes,
        user: { id: record.userId, connectionId: record.connectionId },
      };
    },
    async revokeToken(t) {
      const id = key(cfg, t.refreshToken);
      const record = await get<Credential>(db, 'refresh', id);
      // A retry does not start the 30 seconds again.
      if (!record) return !!(await get(db, 'used', id));
      await drop(db, 'refresh', id);
      const used: Used = { ...record, usedAt: Date.now() };
      await put(db, 'used', id, used, record.userId, record.connectionId, record.expires);
      return true;
    },
    async getAccessToken() {
      return false;
    },
    async saveToken(t, client, user) {
      const grant = await connection(db, user.connectionId, user.id);
      check(client.id === grant.clientId, 'Invalid client.');
      const save = async (kind: 'refresh' | 'access', token: string, until: Date) => {
        const expires = until.getTime();
        await put(
          db,
          kind,
          key(cfg, token),
          { connectionId: grant.id, clientId: client.id, userId: grant.userId, resource, expires },
          grant.userId,
          grant.id,
          expires,
        );
      };
      await save('access', t.accessToken, t.accessTokenExpiresAt!);
      if (!client.grants.includes('refresh_token')) {
        delete t.refreshToken;
        delete t.refreshTokenExpiresAt;
      }
      if (t.refreshToken) await save('refresh', t.refreshToken, t.refreshTokenExpiresAt!);
      // A grant only lives as long as its latest usable credential.
      await db
        .update(mcpRecords)
        .set({ expiresAt: (t.refreshTokenExpiresAt ?? t.accessTokenExpiresAt!).getTime() })
        .where(and(eq(mcpRecords.kind, 'connection'), eq(mcpRecords.id, grant.id)));
      return { ...t, accessToken: t.accessToken, client, user };
    },
  };
  return new OAuth({
    model,
    requirePKCE: true,
    requireClientAuthentication: { authorization_code: false, refresh_token: false },
    accessTokenLifetime: 3600,
    refreshTokenLifetime: 30 * 86400,
    alwaysIssueNewRefreshToken: true,
  });
}

export function oauthRoutes(handle: DatabaseHandle, cfg: ServerConfig, load?: MetadataLoader) {
  const { db, transaction: tx } = handle;
  const app = new Hono();
  const issuer = issuerOf(cfg),
    resource = resourceOf(cfg);
  const limit = new RateLimiter(60, 300000);
  const resolve = clientResolver(load);
  async function metadata(id: string) {
    try {
      return await resolve(id);
    } catch (error) {
      if (error instanceof IdentityMismatch)
        await tx(async () => {
          const rows = await db.select().from(mcpRecords).where(eq(mcpRecords.kind, 'connection'));
          for (const row of rows) if (JSON.parse(row.value).clientId === id) await revoke(db, { connectionId: row.id });
        });
      return error instanceof Unavailable ? 'unavailable' : 'invalid';
    }
  }
  for (const path of ['/oauth/*', '/.well-known/*'])
    app.use(path, bodyLimit({ maxSize: 65536 }), async (c, next) => {
      c.header('Cache-Control', 'no-store');
      if (!(await settings(db)).mcp || (!cfg.isHttps && !loopback.includes(cfg.appUrl.hostname)))
        return c.json({ error: 'Not available' }, 404);
      if (limit.hit(clientIp(c, cfg.trustProxyHops))) return c.json({ error: 'slow_down' }, 429);
      c.header('Access-Control-Allow-Origin', '*');
      c.header('Access-Control-Allow-Headers', 'Content-Type');
      c.header('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
      if (c.req.method === 'OPTIONS') return c.body(null, 204);
      await next();
    });
  const resourceMetadata = {
    resource,
    authorization_servers: [issuer],
    scopes_supported: scopes,
    bearer_methods_supported: ['header'],
  };
  app.get('/.well-known/oauth-protected-resource/mcp', (c) => c.json(resourceMetadata));
  app.get('/.well-known/oauth-protected-resource', (c) => c.json(resourceMetadata));
  app.get('/.well-known/oauth-authorization-server', (c) =>
    c.json({
      issuer,
      authorization_endpoint: issuer + '/oauth/authorize',
      token_endpoint: issuer + '/oauth/token',
      revocation_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint: issuer + '/oauth/revoke',
      response_types_supported: ['code'],
      grant_types_supported: grants,
      scopes_supported: scopes,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    }),
  );
  app.get('/oauth/authorize', async (c) => {
    const values = new URL(c.req.url).searchParams;
    if (new Set(values.keys()).size !== values.size) return c.json({ error: 'invalid_request' }, 400);
    const parsed = authorization.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: 'invalid_request' }, 400);
    const a = parsed.data;
    if (a.resource !== resource) return c.json({ error: 'invalid_target' }, 400);
    const client = await metadata(a.client_id);
    if (client === 'unavailable') return c.json({ error: 'temporarily_unavailable' }, 503);
    if (client === 'invalid' || !acceptsRedirect(client, a.redirect_uri))
      return c.json({ error: 'invalid_client' }, 400);
    const id = secret();
    await put(db, 'consent', id, { ...a, name: client.client_name }, undefined, undefined, Date.now() + 600000);
    return c.redirect('/connect?authorize=' + id);
  });
  app.post('/oauth/token', async (c) => {
    if (c.req.header('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded')
      return c.json({ error: 'invalid_request' }, 400);
    c.header('Pragma', 'no-cache');
    const raw = await c.req.text();
    const params = new URLSearchParams(raw);
    if (new Set(params.keys()).size !== params.size) return c.json({ error: 'invalid_request' }, 400);
    const body = Object.fromEntries(params);
    if (body.scope && body.scope !== 'reverb') return c.json({ error: 'invalid_scope' }, 400);
    if (body.resource !== resource) return c.json({ error: 'invalid_target' }, 400);
    if (!grants.includes(body.grant_type)) return c.json({ error: 'unsupported_grant_type' }, 400);
    if (
      !body.client_id ||
      ['client_secret', 'client_assertion', 'client_assertion_type'].some((k) => params.has(k)) ||
      c.req.header('authorization') !== undefined
    )
      return c.json({ error: 'invalid_client' }, 400);
    // Only fetch metadata for known credentials. Never hold a SQLite transaction over the network.
    const exchange = body.grant_type === 'authorization_code';
    const credential = exchange ? body.code : body.refresh_token;
    if (!credential) return c.json({ error: 'invalid_request' }, 400);
    const hash = key(cfg, credential);
    const record = exchange
      ? ((await get<Code>(db, 'code', hash)) ?? (await get<Code>(db, 'usedCode', hash)))
      : ((await get<Credential>(db, 'refresh', hash)) ?? (await get<Credential>(db, 'used', hash)));
    if (!record || record.resource !== resource || record.clientId !== body.client_id)
      return c.json({ error: 'invalid_grant' }, 400);
    const client = await metadata(record.clientId);
    if (client === 'unavailable') return c.json({ error: 'temporarily_unavailable' }, 503);
    if (client === 'invalid' || !client.grant_types.includes(body.grant_type))
      return c.json({ error: 'invalid_client' }, 400);
    // OAuth 2.1 omits redirect_uri on exchange. If sent it must still match exactly.
    if (exchange && !params.has('redirect_uri')) body.redirect_uri = (record as Code).redirect;
    const server = tokenServer(db, cfg, client);
    return tx(async () => {
      const res = new OAuth.Response();
      try {
        await server.token(
          new OAuth.Request({
            method: 'POST',
            headers: { ...c.req.header(), 'content-length': String(Buffer.byteLength(raw)) },
            body,
            query: {},
          }),
          res,
        );
        return c.json(res.body);
      } catch (error) {
        // Commit consumption of failed codes and refresh token replay revocations.
        if (error instanceof OAuth.OAuthError && error.code < 500) return c.json({ error: error.name }, 400);
        throw error;
      }
    });
  });
  app.post('/oauth/revoke', async (c) => {
    const body = new URLSearchParams(await c.req.text());
    if (!body.get('token') || !body.get('client_id') || new Set(body.keys()).size !== body.size)
      return c.json({ error: 'invalid_request' }, 400);
    if (body.has('client_secret') || body.has('client_assertion') || c.req.header('authorization') !== undefined)
      return c.json({ error: 'invalid_client' }, 400);
    const id = key(cfg, body.get('token')!);
    await tx(async () => {
      const record =
        (await get<Credential>(db, 'access', id)) ??
        (await get<Credential>(db, 'refresh', id)) ??
        (await get<Credential>(db, 'used', id));
      if (record && record.clientId === body.get('client_id')) await revoke(db, { connectionId: record.connectionId });
    });
    return c.body(null, 200);
  });
  app.all('/oauth/*', (c) => c.json({ error: 'Not found' }, 404));
  return app;
}

export function controls(handle: DatabaseHandle, cfg: ServerConfig) {
  const { db, transaction: tx } = handle;
  const app = new Hono<{ Variables: { user: AuthUser } }>();
  app.use('*', async (c, next) => {
    const session = await getSessionUser(c, db, cfg);
    if (!session) return c.json({ error: 'Sign in first.' }, 401);
    c.set('user', session.user);
    c.header('Cache-Control', 'no-store');
    await next();
  });
  app.get('/', async (c) => {
    const u = c.get('user');
    const enabled = (await settings(db)).mcp;
    const allowed = await permitted(db, u.id);
    return c.json({
      enabled,
      allowed,
      url: resourceOf(cfg),
      policy: allowed ? await accountPolicy(db, u.id) : null,
      connections: allowed
        ? (await list<Assistant>(db, 'connection', u.id)).map(({ id, name, domain, createdAt, clientId }) => ({
            id,
            name,
            domain,
            createdAt,
            clientId,
          }))
        : [],
      blocked:
        u.role === 'admin'
          ? (await db.select({ id: mcpRecords.id }).from(mcpRecords).where(eq(mcpRecords.kind, 'blocked'))).map(
              (r) => r.id,
            )
          : [],
    });
  });
  app.patch('/admin', async (c) => {
    check(c.get('user').role === 'admin', 'Administrator access required.', 403);
    const { enabled, userId } = z
      .object({ enabled: z.boolean(), userId: z.string().optional() })
      .parse(await c.req.json());
    await tx(async () => {
      if (userId) {
        check((await member(db, userId)).role === 'member', 'Select a member.');
        if (enabled) await drop(db, 'blocked', userId);
        else await put(db, 'blocked', userId, true, userId);
      } else {
        check(
          !enabled || cfg.isHttps || loopback.includes(cfg.appUrl.hostname),
          'Set APP_URL to an HTTPS address first.',
        );
        await db.update(librarySettings).set({ mcp: enabled }).where(eq(librarySettings.id, 1));
      }
      if (!enabled) await revoke(db, { userId });
    });
    return c.json({ ok: true });
  });
  app.get('/consent/:id', async (c) => {
    const id = c.req.param('id'),
      userId = c.get('user').id;
    return tx(async () => {
      const a = await get<Consent>(db, 'consent', id);
      check(
        a && (!a.userId || a.userId === userId) && (await permitted(db, userId)),
        'This connection request has expired or is disabled.',
        403,
      );
      // The visible consent and the final decision must use the same account.
      if (!a.userId)
        await db
          .update(mcpRecords)
          .set({ userId, value: JSON.stringify({ ...a, userId }) })
          .where(and(eq(mcpRecords.kind, 'consent'), eq(mcpRecords.id, id)));
      return c.json({
        policy: await accountPolicy(db, userId),
        userId,
        name: a.name,
        domain: new URL(a.redirect_uri).host,
        clientId: a.client_id,
      });
    });
  });
  app.post('/consent/:id', async (c) => {
    const userId = c.get('user').id;
    const answer = z
      .object({ allow: z.boolean(), revision: z.number().int().optional() })
      .strict()
      .parse(await c.req.json());
    return tx(async () => {
      const id = c.req.param('id');
      const a = await get<Consent>(db, 'consent', id);
      check(a && a.userId === userId && (await permitted(db, userId)), 'This request has expired or is disabled.', 403);
      await drop(db, 'consent', id);
      const destination = new URL(a.redirect_uri);
      if (a.state !== undefined) destination.searchParams.set('state', a.state);
      destination.searchParams.set('iss', cfg.origin);
      if (answer.allow) {
        check(
          answer.revision === (await accountPolicy(db, userId)).revision,
          'Permissions changed. Reload to review them before connecting.',
          409,
        );
        const grant: Assistant = {
          id: randomUUID(),
          clientId: a.client_id,
          userId,
          name: a.name,
          domain: destination.host,
          createdAt: Date.now(),
        };
        const code = secret(),
          expires = Date.now() + 90000;
        await put(db, 'connection', grant.id, grant, userId, grant.id, expires);
        const data: Code = {
          clientId: a.client_id,
          userId,
          connectionId: grant.id,
          resource: resourceOf(cfg),
          expires,
          redirect: a.redirect_uri,
          challenge: a.code_challenge,
        };
        await put(db, 'code', key(cfg, code), data, userId, grant.id, expires);
        destination.searchParams.set('code', code);
      } else destination.searchParams.set('error', 'access_denied');
      return c.json({ redirect: destination.href });
    });
  });
  app.patch('/permissions', async (c) => {
    const policy = policySchema
      .extend({ revision: z.number().int().positive() })
      .strict()
      .parse(await c.req.json());
    return c.json(await tx(() => updatePolicy(db, c.get('user').id, policy)));
  });
  app.delete('/:id', async (c) => {
    await tx(() => revoke(db, { connectionId: c.req.param('id'), userId: c.get('user').id }));
    return c.json({ ok: true });
  });
  return app;
}
